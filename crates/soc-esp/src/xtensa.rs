//! ESP32 and ESP32-S3: two Xtensa cores at 240 MHz.

use crate::sys::{Mem, Sys};
use crate::Chip;
use cpu_xtensa::{Cpu, Step};
use lio_core::*;

/// Cycles one core runs before the other gets its turn.
const QUANTUM: u64 = 64;

pub struct EspXtensa {
    cpu: [Cpu; 2],
    sys: Sys,
    bps: Breakpoints,
    core1_was_on: bool,
}

struct XBus<'a>(&'a mut Sys);

#[inline]
fn le32(m: &[u8], i: usize) -> u32 {
    match m.get(i..i + 4) {
        Some(b) => u32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        None => 0,
    }
}

/// Where an address lives.
enum At {
    Ram(usize),
    Psram(usize),
    Rtc(usize),
    Rom(usize),
    Flash(usize),
    Io(usize, usize),
    /// Unmapped flash page: reads as zero.
    Hole,
    None,
}

impl Sys {
    #[inline]
    fn x_map(&self, a: u32) -> At {
        match self.chip {
            Chip::Esp32 => match a >> 20 {
                0x3FF => match a {
                    0x3FFA_E000..=0x3FFF_FFFF => At::Ram((a - 0x3FFA_E000) as usize + 0x30000),
                    0x3FF9_0000..=0x3FF9_FFFF => At::Rom((a - 0x3FF9_0000) as usize + 0x60000),
                    0x3FF8_0000..=0x3FF8_1FFF => At::Rtc((a - 0x3FF8_0000) as usize),
                    0x3FF4_0000..=0x3FF7_FFFF => {
                        let o = (a - 0x3FF4_0000) as usize;
                        At::Io(o >> 12, o & 0xFFF)
                    }
                    0x3FF0_0000..=0x3FF1_FFFF => {
                        let o = (a - 0x3FF0_0000) as usize + 0xC0000;
                        At::Io(o >> 12, o & 0xFFF)
                    }
                    _ => At::None,
                },
                0x400 => match a {
                    0x400D_0000.. => self.esp32_flash(a),
                    0x4007_0000..=0x4009_FFFF => At::Ram((a - 0x4007_0000) as usize),
                    // SRAM1 as seen by the instruction bus runs backwards.
                    0x400A_0000..=0x400B_FFFF => {
                        At::Ram((0x3FFF_FFFC - (a & !3) + 0x400A_0000 - 0x3FFA_E000) as usize + 0x30000 + (a as usize & 3))
                    }
                    0x4000_0000..=0x4006_FFFF => At::Rom((a - 0x4000_0000) as usize),
                    0x400C_0000..=0x400C_1FFF => At::Rtc((a - 0x400C_0000) as usize),
                    _ => At::None,
                },
                0x3F4..=0x3F7 | 0x401..=0x40B => self.esp32_flash(a),
                0x500 if a < 0x5000_2000 => At::Rtc((a - 0x5000_0000) as usize + 0x2000),
                0x600 if a < 0x6004_0000 => At::Io((a >> 12 & 0x3F) as usize, (a & 0xFFF) as usize),
                _ => At::None,
            },
            _ => match a >> 24 {
                0x42 | 0x43 | 0x3C | 0x3D => {
                    let e = self.mmu[(a >> 16 & 0x1FF) as usize];
                    if e & 0x4000 != 0 {
                        return At::Hole;
                    }
                    let off = (e as usize & 0x3FFF) << 16 | (a as usize & 0xFFFF);
                    if e & 0x8000 != 0 {
                        if off < self.mem.psram.len() { At::Psram(off) } else { At::Hole }
                    } else {
                        At::Flash(off)
                    }
                }
                0x40 => match a {
                    0x4037_0000..=0x403D_FFFF => At::Ram((a - 0x4037_0000) as usize),
                    0x4000_0000..=0x4005_FFFF => At::Rom((a - 0x4000_0000) as usize),
                    _ => At::None,
                },
                0x3F => match a {
                    0x3FC8_8000..=0x3FCF_FFFF => At::Ram((a - 0x3FC8_8000) as usize + 0x18000),
                    0x3FF0_0000..=0x3FF1_FFFF => At::Rom((a - 0x3FF0_0000) as usize + 0x40000),
                    _ => At::None,
                },
                0x60 => match a {
                    0x600F_E000..=0x600F_FFFF => At::Rtc((a - 0x600F_E000) as usize),
                    0x6000_0000..=0x600D_FFFF => At::Io((a >> 12 & 0xFF) as usize, (a & 0xFFF) as usize),
                    _ => At::None,
                },
                0x50 if a < 0x5000_2000 => At::Rtc((a - 0x5000_0000) as usize + 0x2000),
                _ => At::None,
            },
        }
    }

    fn esp32_flash(&self, a: u32) -> At {
        let page = match a {
            0x3F40_0000..=0x3F7F_FFFF => (a - 0x3F40_0000) >> 16,
            _ => 64 + ((a - 0x4000_0000) >> 16),
        } as usize;
        let t = if self.core == 0 { &self.mmu } else { &self.mmu1 };
        let e = t[page & 511];
        if e & 0x100 != 0 {
            return At::Hole;
        }
        At::Flash((e as usize & 0xFF) << 16 | (a as usize & 0xFFFF))
    }

    fn x_read(&mut self, a: u32, peek: bool) -> u32 {
        match self.x_map(a) {
            At::Ram(o) => le32(self.mem.ram, o),
            At::Psram(o) => le32(self.mem.psram, o),
            At::Flash(o) => le32(self.mem.flash, o),
            At::Rom(o) => le32(self.mem.rom, o),
            At::Rtc(o) => le32(self.mem.rtc, o),
            At::Io(blk, off) => self.io_read(a, blk, off & 0xFFC, peek),
            At::Hole => 0,
            At::None => {
                if !peek {
                    self.unmodelled += 1;
                    self.last_unmodelled = a;
                }
                0
            }
        }
    }

    #[inline]
    fn x_mem(&self, a: u32) -> Option<u32> {
        match self.x_map(a) {
            At::Ram(o) => Some(le32(self.mem.ram, o)),
            At::Psram(o) => Some(le32(self.mem.psram, o)),
            At::Flash(o) => Some(le32(self.mem.flash, o)),
            At::Rom(o) => Some(le32(self.mem.rom, o)),
            At::Rtc(o) => Some(le32(self.mem.rtc, o)),
            _ => None,
        }
    }

    fn x_write(&mut self, a: u32, size: usize, val: u32) {
        match self.x_map(a) {
            At::Ram(o) => {
                if let Some(m) = self.mem.ram.get_mut(o..o + size) {
                    m.copy_from_slice(&val.to_le_bytes()[..size]);
                }
            }
            At::Psram(o) => {
                if let Some(m) = self.mem.psram.get_mut(o..o + size) {
                    m.copy_from_slice(&val.to_le_bytes()[..size]);
                }
            }
            At::Rtc(o) => {
                if let Some(m) = self.mem.rtc.get_mut(o..o + size) {
                    m.copy_from_slice(&val.to_le_bytes()[..size]);
                }
            }
            At::Io(blk, off) => {
                let off4 = off & 0xFFC;
                let v = if size == 4 {
                    val
                } else {
                    let sh = 8 * (a & 3);
                    let mask = (if size == 1 { 0xFF } else { 0xFFFF }) << sh;
                    let fifo = off4 == 0 && matches!(blk, 0 | 0x10 | 0x2E | 0x38);
                    let old = if fifo { 0 } else { self.io_read(a, blk, off4, true) };
                    old & !mask | val << sh & mask
                };
                self.io_write(a, blk, off4, v);
            }
            At::Rom(_) | At::Flash(_) | At::Hole => {}
            At::None => {
                self.unmodelled += 1;
                self.last_unmodelled = a;
            }
        }
    }

    fn x_fetch_page(&mut self, a: u32) {
        let page = a & 0xFFFF_0000;
        let at = self.x_map(page);
        let end = self.x_map(page + 0xFFFC);
        let slice = match (at, end) {
            (At::Ram(o), At::Ram(e)) if e == o + 0xFFFC => self.mem.ram.get(o..o + 0x10000),
            (At::Psram(o), At::Psram(e)) if e == o + 0xFFFC => self.mem.psram.get(o..o + 0x10000),
            (At::Rom(o), At::Rom(e)) if e == o + 0xFFFC => self.mem.rom.get(o..o + 0x10000),
            (At::Flash(o), At::Flash(_)) => self.mem.flash.get(o..o + 0x10000),
            _ => None,
        };
        match slice {
            Some(s) => {
                self.iptr[self.core] = s.as_ptr();
                self.ipage[self.core] = page >> 16;
            }
            None => self.ipage[self.core] = u32::MAX,
        }
    }

    /// Interrupt lines the matrix raises on a core.
    fn x_lines(&self, core: usize) -> u32 {
        let (blk, base) = match (self.chip, core) {
            (Chip::Esp32, 0) => (0xC0, 0x104),
            (Chip::Esp32, _) => (0xC0, 0x218),
            (_, 0) => (0xC2, 0),
            _ => (0xC2, 0x800),
        };
        let mut v = 0;
        for w in 0..4 {
            let mut s = self.sources[core][w];
            while s != 0 {
                let n = w * 32 + s.trailing_zeros() as usize;
                s &= s - 1;
                v |= 1 << (self.reg(blk, base + n * 4) & 31);
            }
        }
        v
    }
}

impl Bus for XBus<'_> {
    #[inline]
    fn read8(&mut self, a: u32) -> u8 {
        if let Some(v) = self.0.x_mem(a & !3) {
            return (v >> (8 * (a & 3))) as u8;
        }
        (self.0.x_read(a & !3, false) >> (8 * (a & 3))) as u8
    }
    #[inline]
    fn read16(&mut self, a: u32) -> u16 {
        if let Some(v) = self.0.x_mem(a & !3) {
            return (v >> (8 * (a & 2))) as u16;
        }
        (self.0.x_read(a & !3, false) >> (8 * (a & 2))) as u16
    }
    #[inline]
    fn read32(&mut self, a: u32) -> u32 {
        // Literals sit next to the code that loads them.
        let s = &mut *self.0;
        if a >> 16 == s.ipage[s.core] {
            return unsafe { (s.iptr[s.core].add((a & 0xFFFC) as usize) as *const u32).read_unaligned() };
        }
        s.x_read(a & !3, false)
    }
    #[inline]
    fn fetch32(&mut self, a: u32) -> u32 {
        let s = &mut *self.0;
        if a >> 16 == s.ipage[s.core] && a & 0xFFFF <= 0xFFFC {
            // `iptr` covers the whole page; see `x_fetch_page`.
            return unsafe { (s.iptr[s.core].add((a & 0xFFFF) as usize) as *const u32).read_unaligned() };
        }
        s.x_fetch_page(a);
        let lo = s.x_mem(a & !3).unwrap_or(0);
        let sh = 8 * (a & 3);
        if sh == 0 {
            return lo;
        }
        let hi = s.x_mem((a & !3).wrapping_add(4)).unwrap_or(0);
        lo >> sh | hi << (32 - sh)
    }
    #[inline]
    fn write8(&mut self, a: u32, v: u8) {
        self.0.x_write(a, 1, v as u32)
    }
    #[inline]
    fn write16(&mut self, a: u32, v: u16) {
        self.0.x_write(a, 2, v as u32)
    }
    #[inline]
    fn write32(&mut self, a: u32, v: u32) {
        self.0.x_write(a, 4, v)
    }
}

impl EspXtensa {
    pub fn new(chip: Chip, mem: Mem, regs: &'static mut [u32]) -> Self {
        let mut m = EspXtensa {
            cpu: [const { Cpu::new() }; 2],
            sys: Sys::new(chip, mem, regs),
            bps: Breakpoints::new(),
            core1_was_on: false,
        };
        m.cpu[0].prid = 0xCDCD;
        m.cpu[1].prid = 0xABAB;
        let pie = chip == Chip::S3;
        m.cpu[0].pie = pie;
        m.cpu[1].pie = pie;
        m.restart(1);
        m.sys.pads.clear_events();
        m
    }

    pub fn set_flash(&mut self, flash: &'static mut [u8]) {
        self.sys.mem.flash = flash;
        self.sys.ipage = [0; 2];
        self.sys.iptr = [core::ptr::null(); 2];
    }

    pub fn set_cam_frame(&mut self, data: &'static [u8], len: usize, fmt: u32) {
        self.sys.set_cam_frame(data, len, fmt);
    }

    fn restart(&mut self, cause: u32) {
        let now = self.cpu[0].cycles.max(self.cpu[1].cycles);
        for c in &mut self.cpu {
            c.cycles = now;
            c.reset();
        }
        self.core1_was_on = false;
        self.sys.now = now;
        self.sys.core = 0;
        self.sys.reset_periph(cause);
    }

    fn route(&mut self) {
        self.sys.sources_changed = false;
        for k in 0..2 {
            let l = self.sys.x_lines(k);
            self.cpu[k].set_lines(l);
        }
    }

    fn core1_gate(&mut self) {
        let on = self.sys.core1_on;
        if on != self.core1_was_on {
            self.core1_was_on = on;
            self.cpu[1].cycles = self.cpu[0].cycles;
            if on {
                self.cpu[1].reset();
                self.sys.sources_changed = true;
            }
        }
    }

    /// Let the core that is behind run for a while.
    #[inline(always)]
    fn burst(&mut self, end: u64, single: bool) -> Stop {
        let dual = self.core1_was_on;
        let k = (dual && self.cpu[1].cycles < self.cpu[0].cycles) as usize;
        let now = self.cpu[k].cycles;
        if self.sys.due(now) {
            self.sys.prepare(now);
        }
        if let Some(until) = self.sys.check_sleep(now) {
            let next = end.min(until).min(self.sys.pads.wake).max(now + 1);
            self.cpu[0].cycles = next;
            if dual {
                self.cpu[1].cycles = next;
            }
            self.sys.now = next;
            return Stop::Budget;
        }
        if let Some(cause) = self.sys.reset.take() {
            self.restart(cause);
            return Stop::Reset;
        }
        if self.sys.ratio != self.cpu[k].gear.ratio() {
            for c in &mut self.cpu {
                c.shift(self.sys.ratio);
            }
        }
        if self.sys.sources_changed {
            self.route();
        }
        self.sys.core = k;
        let slow = self.cpu[k].gear.slow();
        let mut lim = end.min(self.sys.next_event());
        if dual {
            // Two sleeping cores may skip ahead together.
            let other = &self.cpu[1 - k];
            let horizon = if other.idle() { other.cycles.max(now) + (1 << 20) } else { other.cycles.max(now) + QUANTUM };
            lim = lim.min(horizon);
        }
        loop {
            let before = self.cpu[k].cycles;
            self.sys.now = before;
            match self.cpu[k].step(&mut XBus(&mut self.sys)) {
                Step::Ok => {
                    if slow {
                        let c = &mut self.cpu[k];
                        c.cycles += c.gear.extra(c.cycles - before);
                    }
                }
                Step::Sleeping => {
                    let c = &mut self.cpu[k];
                    c.cycles = lim.min(c.next_timer()).max(c.cycles + 1);
                    break;
                }
                Step::Bkpt => return Stop::Bkpt,
            }
            if single || self.sys.attention() || self.cpu[k].cycles >= lim {
                break;
            }
        }
        if self.sys.core1_on != self.core1_was_on {
            self.core1_gate();
        }
        if let Some(cause) = self.sys.reset.take() {
            self.restart(cause);
            return Stop::Reset;
        }
        Stop::Budget
    }
}

impl Machine for EspXtensa {
    fn reset(&mut self) {
        self.restart(1);
    }
    fn run(&mut self, max_cycles: u64) -> Stop {
        let end = self.cycles().saturating_add(max_cycles);
        self.sys.pads.poll(self.cycles());
        self.sys.touch();
        let single = self.bps.any();
        let mut first = true;
        while self.cycles() < end {
            if single && !first {
                let k = (self.core1_was_on && self.cpu[1].cycles < self.cpu[0].cycles) as usize;
                if !self.cpu[k].sleeping && self.bps.hit(self.cpu[k].pc) {
                    return Stop::Breakpoint;
                }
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
        self.sys.pads.poll(self.cycles());
        self.sys.touch();
        // One instruction of core 0.
        for _ in 0..100_000 {
            let before = (self.cpu[0].pc, self.cpu[0].cycles, self.cpu[0].sleeping);
            let s = self.burst(u64::MAX, true);
            let after = &self.cpu[0];
            if s != Stop::Budget || after.cycles != before.1 && !(before.2 && after.sleeping) {
                return s;
            }
        }
        Stop::Budget
    }
    /// Virtual time of whichever core is behind.
    fn cycles(&self) -> u64 {
        if self.core1_was_on { self.cpu[0].cycles.min(self.cpu[1].cycles) } else { self.cpu[0].cycles }
    }
    fn clock_hz(&self) -> u32 {
        self.sys.chip.hz() as u32
    }
    fn pads(&mut self) -> &mut Pads {
        &mut self.sys.pads
    }
    fn breakpoints(&mut self) -> &mut Breakpoints {
        &mut self.bps
    }
    /// a0-a15, pc, ps, sar, exccause, windowbase; core 1 follows at 21.
    fn reg(&self, id: u32) -> u64 {
        let Some(c) = self.cpu.get(id as usize / 21) else { return 0 };
        (match id % 21 {
            n @ 0..=15 => c.a(n),
            16 => c.pc,
            17 => c.ps,
            18 => c.special(3),
            19 => c.exccause,
            _ => c.special(72),
        }) as u64
    }
    fn peek32(&mut self, addr: u32) -> u32 {
        self.sys.x_read(addr & !3, true)
    }
    fn stat(&self, id: u32) -> u32 {
        match id {
            0 => (self.cpu[0].sleeping && (!self.core1_was_on || self.cpu[1].sleeping)) as u32,
            2 => self.cpu[0].fault_pc,
            3 => self.sys.unmodelled,
            4 => self.sys.last_unmodelled,
            _ => 0,
        }
    }
}
