//! ESP32-C3: one RV32IMC core at 160 MHz.

use crate::sys::{Mem, Sys};
use crate::Chip;
use cpu_rv32::{Cpu, Step};
use lio_core::*;

pub struct Esp32C3 {
    cpu: Cpu,
    sys: Sys,
    bps: Breakpoints,
    /// Latched edge-triggered CPU interrupts.
    latched: u32,
}

struct C3Bus<'a>(&'a mut Sys);

#[inline]
fn le32(m: &[u8], i: usize) -> u32 {
    match m.get(i..i + 4) {
        Some(b) => u32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        None => 0,
    }
}

impl Sys {
    /// Flash offset behind a cached address.
    #[inline]
    fn c3_flash(&self, a: u32) -> Option<usize> {
        let e = self.mmu[(a >> 16 & 0x7F) as usize];
        if e & 0x100 != 0 {
            return None;
        }
        Some((e as usize) << 16 | (a as usize & 0xFFFF))
    }

    /// 32-bit aligned read of anything that is not a peripheral.
    #[inline]
    fn c3_mem(&self, a: u32) -> Option<u32> {
        match a >> 24 {
            0x42 | 0x3C if a & 0x0080_0000 == 0 => Some(match self.c3_flash(a) {
                Some(o) => le32(self.mem.flash, o),
                None => 0,
            }),
            0x40 => match a {
                0x4000_0000..=0x4005_FFFF => Some(le32(self.mem.rom, (a - 0x4000_0000) as usize)),
                0x4037_C000..=0x403D_FFFF => Some(le32(self.mem.ram, (a - 0x4037_C000) as usize)),
                _ => None,
            },
            0x3F => match a {
                0x3FC8_0000..=0x3FCD_FFFF => Some(le32(self.mem.ram, (a - 0x3FC8_0000) as usize + 0x4000)),
                0x3FF0_0000..=0x3FF1_FFFF => Some(le32(self.mem.rom, (a - 0x3FF0_0000) as usize + 0x40000)),
                _ => None,
            },
            0x50 if a < 0x5000_2000 => Some(le32(self.mem.rtc, (a - 0x5000_0000) as usize)),
            _ => None,
        }
    }

    fn c3_read(&mut self, a: u32, peek: bool) -> u32 {
        if let Some(v) = self.c3_mem(a) {
            return v;
        }
        match a {
            0x6000_0000..=0x600D_FFFF => {
                let o = a - 0x6000_0000;
                let (blk, off) = ((o >> 12) as usize, (o & 0xFFC) as usize);
                if blk == 0xC2 {
                    return self.c3_intc_read(off);
                }
                self.io_read(a, blk, off, peek)
            }
            _ => {
                if !peek {
                    self.unmodelled += 1;
                    self.last_unmodelled = a;
                }
                0
            }
        }
    }

    fn c3_intc_read(&self, off: usize) -> u32 {
        match off {
            0xF8 => self.sources[0][0],
            0xFC => self.sources[0][1],
            0x110 => self.c3_lines(),
            _ => self.reg(0xC2, off),
        }
    }

    /// CPU interrupt lines raised by the matrix.
    fn c3_lines(&self) -> u32 {
        let mut v = 0;
        for w in 0..2 {
            let mut s = self.sources[0][w];
            while s != 0 {
                let n = w * 32 + s.trailing_zeros() as usize;
                s &= s - 1;
                v |= 1 << (self.reg(0xC2, n * 4) & 31);
            }
        }
        v & !1
    }

    /// Remember where the page of `a` lives, if all 64 KB are backed.
    fn c3_fetch_page(&mut self, a: u32) {
        let page = a & 0xFFFF_0000;
        let slice: Option<&[u8]> = match page {
            0x4200_0000..=0x427F_0000 => self.c3_flash(page).and_then(|o| self.mem.flash.get(o..o + 0x10000)),
            0x4000_0000..=0x4005_0000 => {
                let o = (page - 0x4000_0000) as usize;
                self.mem.rom.get(o..o + 0x10000)
            }
            0x4038_0000..=0x403D_0000 => {
                let o = (page - 0x4037_C000) as usize;
                self.mem.ram.get(o..o + 0x10000)
            }
            _ => None,
        };
        match slice {
            Some(s) => {
                self.iptr[0] = s.as_ptr();
                self.ipage[0] = page >> 16;
            }
            None => self.ipage[0] = u32::MAX,
        }
    }

    fn ram_slot(&mut self, a: u32) -> Option<&mut [u8]> {
        match a {
            0x3FC8_0000..=0x3FCD_FFFF => self.mem.ram.get_mut((a - 0x3FC8_0000) as usize + 0x4000..),
            0x4037_C000..=0x403D_FFFF => self.mem.ram.get_mut((a - 0x4037_C000) as usize..),
            0x5000_0000..=0x5000_1FFF => self.mem.rtc.get_mut((a - 0x5000_0000) as usize..),
            _ => None,
        }
    }

    fn c3_write(&mut self, a: u32, size: usize, val: u32) {
        if let Some(m) = self.ram_slot(a) {
            if m.len() >= size {
                m[..size].copy_from_slice(&val.to_le_bytes()[..size]);
            }
            return;
        }
        match a {
            0x6000_0000..=0x600D_FFFF => {
                let o = a - 0x6000_0000;
                let (blk, off) = ((o >> 12) as usize, (o & 0xFFC) as usize);
                let v = if size == 4 {
                    val
                } else {
                    // Byte strobes: merge with what is stored.
                    let sh = 8 * (a & 3);
                    let mask = (if size == 1 { 0xFF } else { 0xFFFF }) << sh;
                    let old = if off == 0 && matches!(blk, 0 | 0x10 | 0x43) { 0 } else { self.c3_read(a & !3, true) };
                    old & !mask | val << sh & mask
                };
                self.io_write(a, blk, off, v);
            }
            0x4000_0000..=0x4005_FFFF | 0x3FF0_0000..=0x3FF1_FFFF => {}
            _ => {
                self.unmodelled += 1;
                self.last_unmodelled = a;
            }
        }
    }
}

impl Bus for C3Bus<'_> {
    #[inline]
    fn read8(&mut self, a: u32) -> u8 {
        if let Some(v) = self.0.c3_mem(a & !3) {
            return (v >> (8 * (a & 3))) as u8;
        }
        (self.0.c3_read(a & !3, false) >> (8 * (a & 3))) as u8
    }
    #[inline]
    fn read16(&mut self, a: u32) -> u16 {
        if let Some(v) = self.0.c3_mem(a & !3) {
            return (v >> (8 * (a & 2))) as u16;
        }
        (self.0.c3_read(a & !3, false) >> (8 * (a & 2))) as u16
    }
    #[inline]
    fn read32(&mut self, a: u32) -> u32 {
        self.0.c3_read(a, false)
    }
    #[inline]
    fn fetch32(&mut self, a: u32) -> u32 {
        let s = &mut *self.0;
        if a >> 16 == s.ipage[0] && a & 0xFFFF <= 0xFFFC {
            // `iptr` covers the whole page; see `c3_fetch_page`.
            return unsafe { (s.iptr[0].add((a & 0xFFFF) as usize) as *const u32).read_unaligned() };
        }
        s.c3_fetch_page(a);
        self.read16(a) as u32 | (self.read16(a.wrapping_add(2)) as u32) << 16
    }
    #[inline]
    fn write8(&mut self, a: u32, v: u8) {
        self.0.c3_write(a, 1, v as u32)
    }
    #[inline]
    fn write16(&mut self, a: u32, v: u16) {
        self.0.c3_write(a, 2, v as u32)
    }
    #[inline]
    fn write32(&mut self, a: u32, v: u32) {
        self.0.c3_write(a, 4, v)
    }
}

impl Esp32C3 {
    pub fn new(mem: Mem, regs: &'static mut [u32]) -> Self {
        let mut m = Esp32C3 {
            cpu: Cpu::new(),
            sys: Sys::new(Chip::C3, mem, regs),
            bps: Breakpoints::new(),
            latched: 0,
        };
        m.restart(1);
        m.sys.pads.clear_events();
        m
    }

    pub fn set_flash(&mut self, flash: &'static mut [u8]) {
        self.sys.mem.flash = flash;
        self.sys.ipage = [0; 2];
        self.sys.iptr = [core::ptr::null(); 2];
    }

    fn restart(&mut self, cause: u32) {
        self.cpu.reset(0x4000_0000);
        self.sys.now = self.cpu.cycles;
        self.latched = 0;
        self.sys.reset_periph(cause);
    }

    /// Pick the interrupt the core should take, if any.
    fn route(&mut self) {
        let s = &mut self.sys;
        s.sources_changed = false;
        let lines = s.c3_lines();
        let edge = s.reg(0xC2, 0x108);
        self.latched = self.latched & edge & !s.reg(0xC2, 0x10C) | lines & edge;
        s.set_reg(0xC2, 0x10C, 0);
        let pending = (lines & !edge | self.latched) & s.reg(0xC2, 0x104);
        let thresh = s.reg(0xC2, 0x194);
        let mut best = None;
        let mut best_pri = 0;
        for n in 1..32 {
            if pending >> n & 1 != 0 {
                let pri = s.reg(0xC2, 0x114 + 4 * n) & 15;
                if pri >= thresh.max(1) && pri > best_pri {
                    best_pri = pri;
                    best = Some(n as u32);
                }
            }
        }
        self.cpu.irq = best;
    }

    /// Run until `end`, an outside event, or (with `single`) one instruction.
    #[inline(always)]
    fn burst(&mut self, end: u64, single: bool) -> Stop {
        let now = self.cpu.cycles;
        if self.sys.due(now) {
            self.sys.prepare(now);
        }
        if let Some(until) = self.sys.check_sleep(now) {
            let next = end.min(until).min(self.sys.pads.wake).max(now + 1);
            self.cpu.cycles = next;
            self.sys.now = next;
            return Stop::Budget;
        }
        if let Some(cause) = self.sys.reset.take() {
            self.restart(cause);
            return Stop::Reset;
        }
        if self.sys.sources_changed {
            self.route();
        }
        if self.sys.ratio != self.cpu.gear.ratio() {
            self.cpu.gear.shift(now, self.sys.ratio);
        }
        let slow = self.cpu.gear.slow();
        let lim = end.min(self.sys.next_event());
        loop {
            let before = self.cpu.cycles;
            self.sys.now = before;
            match self.cpu.step(&mut C3Bus(&mut self.sys)) {
                Step::Ok => {
                    if slow {
                        self.cpu.cycles += self.cpu.gear.extra(self.cpu.cycles - before);
                    }
                }
                Step::Sleeping => {
                    self.cpu.cycles = lim.max(self.cpu.cycles + 1);
                    break;
                }
                Step::Bkpt => return Stop::Bkpt,
            }
            if single || self.sys.attention() || self.cpu.cycles >= lim {
                break;
            }
        }
        if let Some(cause) = self.sys.reset.take() {
            self.restart(cause);
            return Stop::Reset;
        }
        Stop::Budget
    }
}

impl Machine for Esp32C3 {
    fn reset(&mut self) {
        self.restart(1);
    }
    fn run(&mut self, max_cycles: u64) -> Stop {
        let end = self.cpu.cycles.saturating_add(max_cycles);
        self.sys.pads.poll(self.cpu.cycles);
        self.sys.touch();
        let single = self.bps.any();
        let mut first = true;
        while self.cpu.cycles < end {
            if single && !first && !self.cpu.sleeping && self.bps.hit(self.cpu.pc) {
                return Stop::Breakpoint;
            }
            first = false;
            match self.burst(end, single) {
                Stop::Budget => {}
                s => return s,
            }
        }
        Stop::Budget
    }
    fn step(&mut self) -> Stop {
        self.sys.pads.poll(self.cpu.cycles);
        self.sys.touch();
        for _ in 0..1000 {
            let asleep = self.cpu.sleeping;
            let s = self.burst(u64::MAX, true);
            if s != Stop::Budget || !asleep || !self.cpu.sleeping {
                return s;
            }
        }
        Stop::Budget
    }
    fn cycles(&self) -> u64 {
        self.cpu.cycles
    }
    fn clock_hz(&self) -> u32 {
        Chip::C3.hz() as u32
    }
    fn pads(&mut self) -> &mut Pads {
        &mut self.sys.pads
    }
    fn breakpoints(&mut self) -> &mut Breakpoints {
        &mut self.bps
    }
    /// x0-x31, then pc, mstatus, mcause, mepc, mtvec.
    fn reg(&self, id: u32) -> u64 {
        (match id {
            0..=31 => self.cpu.x[id as usize],
            32 => self.cpu.pc,
            33 => self.cpu.mstatus,
            34 => self.cpu.mcause,
            35 => self.cpu.mepc,
            36 => self.cpu.mtvec,
            _ => 0,
        }) as u64
    }
    fn peek32(&mut self, addr: u32) -> u32 {
        self.sys.c3_read(addr & !3, true)
    }
    fn stat(&self, id: u32) -> u32 {
        match id {
            0 => self.cpu.sleeping as u32,
            2 => self.cpu.fault_pc,
            3 => self.sys.unmodelled,
            4 => self.sys.last_unmodelled,
            _ => 0,
        }
    }
}
