//! Xtensa LX6/LX7 interpreter as configured in the ESP32 and ESP32-S3:
//! windowed registers, zero-overhead loops, MAC16, 32-bit multiply and divide,
//! single-precision FPU, seven interrupt levels and three cycle timers.
//!
//! Interrupt routing is the SoC's business: it sets `Cpu::lines`.
//! On ESP32-S3 (`Cpu::pie = true`), the 128-bit PIE SIMD extension is enabled.
#![cfg_attr(not(test), no_std)]

use lio_core::gear::Gear;
use lio_core::Bus;

mod fpu;
mod pie;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Step {
    Ok,
    /// In WAITI with no interrupt to wake it. No cycles consumed.
    Sleeping,
    /// A BREAK instruction.
    Bkpt,
}

const PS_EXCM: u32 = 1 << 4;
const PS_UM: u32 = 1 << 5;
const PS_WOE: u32 = 1 << 18;

const EXC_ILLEGAL: u32 = 0;
const EXC_SYSCALL: u32 = 1;
const EXC_LEVEL1: u32 = 4;
const EXC_ALLOCA: u32 = 5;
const EXC_DIV0: u32 = 6;
const EXC_CP0: u32 = 32;

/// Priority level of each of the 32 interrupts.
const INT_LEVEL: [u8; 32] =
    [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 3, 1, 1, 7, 3, 5, 1, 1, 2, 2, 2, 3, 3, 4, 4, 5, 3, 4, 3, 4, 5];
/// Interrupts at each level.
const LEVEL_MASK: [u32; 8] = {
    let mut m = [0; 8];
    let mut i = 0;
    while i < 32 {
        m[INT_LEVEL[i] as usize] |= 1 << i;
        i += 1;
    }
    m
};
const EDGE: u32 = 1 << 10 | 1 << 22 | 1 << 28 | 1 << 30;
const TIMER_INT: [u32; 3] = [6, 15, 16];
/// Interrupts inside the core; the matrix cannot drive them.
const INTERNAL: u32 = 1 << 6 | 1 << 7 | 1 << 11 | 1 << 15 | 1 << 16 | 1 << 29;

const B4CONST: [u32; 16] =
    [0xFFFF_FFFF, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 32, 64, 128, 256];
const B4CONSTU: [u32; 16] = [32768, 65536, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 32, 64, 128, 256];

pub struct Cpu {
    ar: [u32; 64],
    pub pc: u32,
    pub cycles: u64,
    pub sleeping: bool,
    /// Level-triggered interrupt lines from the SoC, by interrupt number.
    pub lines: u32,
    last_lines: u32,
    /// Latched (edge, software and timer) interrupts.
    latched: u32,
    pub intenable: u32,
    pub ps: u32,
    wb: u32,
    ws: u32,
    /// Registers usable before the window overflows: 4, 8, 12 or 16.
    limit: u32,
    lbeg: u32,
    lend: u32,
    lcount: u32,
    sar: u32,
    br: u32,
    scompare: u32,
    acc: i64,
    m: [u32; 4],
    epc: [u32; 8],
    eps: [u32; 8],
    excsave: [u32; 8],
    depc: u32,
    pub vecbase: u32,
    pub exccause: u32,
    excvaddr: u32,
    cpenable: u32,
    misc: [u32; 4],
    ccompare: [u32; 3],
    cmp_at: [u64; 3],
    next_cmp: u64,
    cc_off: u32,
    pub gear: Gear,
    sr: [u32; 256],
    ur: [u32; 256],
    pub prid: u32,
    f: [f32; 16],
    /// Exact results travelling through a divide or square-root sequence.
    exact: [Option<f32>; 16],
    pub fault_pc: u32,
    pub fault_count: u32,
    /// Enable ESP32-S3 PIE 128-bit SIMD / vector instructions.
    pub pie: bool,
    pub pie_state: pie::Pie,
    /// Interrupt state must be re-evaluated before the next instruction.
    check: bool,
}

impl Cpu {
    pub const fn new() -> Self {
        Cpu {
            ar: [0; 64],
            pc: 0x4000_0400,
            cycles: 0,
            sleeping: false,
            lines: 0,
            last_lines: 0,
            latched: 0,
            intenable: 0,
            ps: 0x1F,
            wb: 0,
            ws: 1,
            limit: 16,
            lbeg: 0,
            lend: 0,
            lcount: 0,
            sar: 0,
            br: 0,
            scompare: 0,
            acc: 0,
            m: [0; 4],
            epc: [0; 8],
            eps: [0; 8],
            excsave: [0; 8],
            depc: 0,
            vecbase: 0x4000_0000,
            exccause: 0,
            excvaddr: 0,
            cpenable: 0,
            misc: [0; 4],
            ccompare: [0; 3],
            cmp_at: [u64::MAX; 3],
            next_cmp: u64::MAX,
            cc_off: 0,
            gear: Gear::new(),
            sr: [0; 256],
            ur: [0; 256],
            prid: 0,
            f: [0.0; 16],
            exact: [None; 16],
            fault_pc: 0,
            fault_count: 0,
            pie: false,
            pie_state: pie::Pie::new(),
            check: true,
        }
    }

    pub fn reset(&mut self) {
        let (cycles, prid, gear, pie) = (self.cycles, self.prid, self.gear, self.pie);
        *self = Cpu::new();
        self.cycles = cycles;
        self.prid = prid;
        self.gear = gear;
        self.pie = pie;
        self.cc_off = 0u32.wrapping_sub(gear.core_at(cycles) as u32);
    }

    /// Window register `n` (0..16) of the current frame.
    #[inline]
    pub fn a(&self, n: u32) -> u32 {
        self.ar[(self.wb * 4 + n) as usize & 63]
    }
    #[inline]
    fn set(&mut self, n: u32, v: u32) {
        self.ar[(self.wb * 4 + n) as usize & 63] = v;
    }

    pub fn special(&self, n: u32) -> u32 {
        self.rsr(n)
    }

    /// Asleep with nothing about to wake it.
    pub fn idle(&self) -> bool {
        self.sleeping && !self.check
    }

    /// When the core wants attention by itself.
    pub fn next_timer(&self) -> u64 {
        self.next_cmp
    }

    /// The SoC changed `lines`.
    pub fn set_lines(&mut self, lines: u32) {
        self.lines = lines & !INTERNAL;
        self.latched |= self.lines & !self.last_lines & EDGE;
        self.last_lines = self.lines;
        self.check = true;
    }

    fn pending(&self) -> u32 {
        (self.lines & !EDGE | self.latched) & self.intenable
    }

    /// Highest interrupt level that may be taken now (0 = none).
    fn irq_level(&self) -> u32 {
        let p = self.pending();
        if p == 0 {
            return 0;
        }
        let cur = (self.ps & 15).max(if self.ps & PS_EXCM != 0 { 3 } else { 0 });
        for l in (cur + 1..=7).rev() {
            if p & LEVEL_MASK[l as usize] != 0 {
                return l;
            }
        }
        0
    }

    fn update_limit(&mut self) {
        // Bits wb+1.. of windowstart, rotated so that bit 0 is wb+1.
        self.limit = if self.ps & (PS_WOE | PS_EXCM) != PS_WOE {
            16
        } else {
            let w = (self.ws | self.ws << 16) >> (self.wb + 1);
            match w & 7 {
                0 => 16,
                w => 4 + 4 * w.trailing_zeros(),
            }
        };
    }

    fn set_ps(&mut self, v: u32) {
        self.ps = v;
        self.update_limit();
        self.check = true;
    }

    #[cold]
    fn window_overflow(&mut self) -> Step {
        let w = (self.ws | self.ws << 16) >> (self.wb + 1);
        let n = 1 + (w & 7).trailing_zeros();
        let m = (self.wb + n) & 15;
        let next = (self.ws | self.ws << 16) >> (m + 1);
        self.epc[1] = self.pc;
        self.ps = self.ps & !(0xF << 8) | self.wb << 8 | PS_EXCM;
        self.pc = self.vecbase
            + if next & 1 != 0 {
                0x000
            } else if next & 2 != 0 {
                0x080
            } else {
                0x100
            };
        self.wb = m;
        self.update_limit();
        self.cycles += 2;
        Step::Ok
    }

    /// Raise a general exception at the current instruction.
    pub fn exception(&mut self, cause: u32) -> Step {
        if cause != EXC_SYSCALL && cause != EXC_ALLOCA && cause != EXC_LEVEL1 && cause != EXC_CP0 {
            self.fault_pc = self.pc;
            self.fault_count = self.fault_count.wrapping_add(1);
        }
        self.sleeping = false;
        self.exccause = cause;
        if self.ps & PS_EXCM != 0 {
            self.depc = self.pc;
            self.pc = self.vecbase + 0x3C0;
        } else {
            self.epc[1] = self.pc;
            self.pc = self.vecbase + if self.ps & PS_UM != 0 { 0x340 } else { 0x300 };
            self.set_ps(self.ps | PS_EXCM);
        }
        self.cycles += 3;
        Step::Ok
    }

    fn interrupt(&mut self, level: u32) -> Step {
        self.sleeping = false;
        if level == 1 {
            return self.exception(EXC_LEVEL1);
        }
        let l = level as usize;
        self.epc[l] = self.pc;
        self.eps[l] = self.ps;
        self.pc = self.vecbase + [0, 0, 0x180, 0x1C0, 0x200, 0x240, 0x280, 0x2C0][l];
        if level == 7 {
            self.latched &= !(1 << 14);
        }
        self.set_ps(self.ps & !15 | level | PS_EXCM);
        self.cycles += 3;
        Step::Ok
    }

    fn arm_timer(&mut self, i: usize, v: u32) {
        self.ccompare[i] = v;
        self.latched &= !(1 << TIMER_INT[i]);
        let d = v.wrapping_sub(self.ccount());
        self.cmp_at[i] = self.cycles + self.gear.ticks(if d == 0 { 1 << 32 } else { d as u64 });
        self.recalc_cmp();
        self.check = true;
    }
    fn ccount(&self) -> u32 {
        (self.gear.core_at(self.cycles) as u32).wrapping_add(self.cc_off)
    }

    /// Change the clock of the core.
    pub fn shift(&mut self, ratio: u32) {
        let was = self.gear.ratio() as u128;
        self.gear.shift(self.cycles, ratio);
        for at in &mut self.cmp_at {
            if *at != u64::MAX {
                let left = at.saturating_sub(self.cycles) as u128;
                *at = self.cycles + (left * ratio as u128).div_ceil(was) as u64;
            }
        }
        self.recalc_cmp();
    }
    fn recalc_cmp(&mut self) {
        self.next_cmp = self.cmp_at[0].min(self.cmp_at[1]).min(self.cmp_at[2]);
    }
    fn fire_timers(&mut self) {
        for i in 0..3 {
            if self.cycles >= self.cmp_at[i] {
                self.latched |= 1 << TIMER_INT[i];
                self.cmp_at[i] += self.gear.ticks(1 << 32);
            }
        }
        self.recalc_cmp();
        self.check = true;
    }

    fn rsr(&self, n: u32) -> u32 {
        match n {
            0 => self.lbeg,
            1 => self.lend,
            2 => self.lcount,
            3 => self.sar,
            4 => self.br,
            12 => self.scompare,
            16 => self.acc as u32,
            17 => (self.acc >> 32) as i8 as u32,
            32..=35 => self.m[n as usize - 32],
            72 => self.wb,
            73 => self.ws,
            177..=183 => self.epc[n as usize - 176],
            192 => self.depc,
            194..=199 => self.eps[n as usize - 192],
            209..=215 => self.excsave[n as usize - 208],
            224 => self.cpenable,
            226 => self.lines & !EDGE | self.latched,
            228 => self.intenable,
            230 => self.ps,
            231 => self.vecbase,
            232 => self.exccause,
            234 => self.ccount(),
            235 => self.prid,
            238 => self.excvaddr,
            240..=242 => self.ccompare[n as usize - 240],
            244..=247 => self.misc[n as usize - 244],
            _ => self.sr[n as usize & 255],
        }
    }

    fn wsr(&mut self, n: u32, v: u32) {
        match n {
            0 => self.lbeg = v,
            1 => self.lend = v,
            2 => self.lcount = v,
            3 => self.sar = v & 63,
            4 => self.br = v & 0xFFFF,
            12 => self.scompare = v,
            16 => self.acc = self.acc & !0xFFFF_FFFF | v as i64,
            17 => self.acc = self.acc & 0xFFFF_FFFF | (v as i8 as i64) << 32,
            32..=35 => self.m[n as usize - 32] = v,
            72 => {
                self.wb = v & 15;
                self.update_limit();
            }
            73 => {
                self.ws = v & 0xFFFF;
                self.update_limit();
            }
            177..=183 => self.epc[n as usize - 176] = v,
            192 => self.depc = v,
            194..=199 => self.eps[n as usize - 192] = v,
            209..=215 => self.excsave[n as usize - 208] = v,
            224 => self.cpenable = v,
            226 => {
                self.latched |= v & (EDGE | 1 << 7 | 1 << 29);
                self.check = true;
            }
            227 => {
                self.latched &= !(v & (EDGE | 1 << 7 | 1 << 29));
                self.check = true;
            }
            228 => {
                self.intenable = v;
                self.check = true;
            }
            230 => self.set_ps(v & 0x7_0FFF),
            231 => self.vecbase = v & !0x3FF,
            232 => self.exccause = v,
            234 => {
                self.cc_off = v.wrapping_sub(self.gear.core_at(self.cycles) as u32);
                for i in 0..3 {
                    let pending = self.latched & 1 << TIMER_INT[i];
                    self.arm_timer(i, self.ccompare[i]);
                    self.latched |= pending;
                }
            }
            235 => {}
            238 => self.excvaddr = v,
            240..=242 => self.arm_timer(n as usize - 240, v),
            244..=247 => self.misc[n as usize - 244] = v,
            _ => self.sr[n as usize & 255] = v,
        }
    }

    /// Execute one instruction, or take a pending interrupt.
    pub fn step<B: Bus>(&mut self, bus: &mut B) -> Step {
        if self.cycles >= self.next_cmp {
            self.fire_timers();
        }
        if self.check {
            self.check = false;
            let l = self.irq_level();
            if l != 0 {
                return self.interrupt(l);
            }
        }
        if self.sleeping {
            return Step::Sleeping;
        }
        self.execute(bus)
    }

    #[inline(always)]
    fn execute<B: Bus>(&mut self, bus: &mut B) -> Step {
        let pc = self.pc;
        let op = bus.fetch32(pc);
        let t = op >> 4 & 15;
        let s = op >> 8 & 15;
        let r = op >> 12 & 15;
        let op0 = op & 15;
        let len = if op0 < 8 { 3 } else if op0 < 14 { 2 } else if self.pie { 4 } else { 2 };
        let mut next = pc.wrapping_add(len);
        let mut taken = false;

        macro_rules! chk {
            ($($n:expr),*) => {
                if false $(|| $n >= self.limit)* {
                    return self.window_overflow();
                }
            };
        }
        macro_rules! jump {
            ($to:expr) => {{
                next = $to;
                taken = true;
            }};
        }

        match op0 {
            0 => {
                let op1 = op >> 16 & 15;
                let op2 = op >> 20 & 15;
                match op1 {
                    0 => match op2 {
                        0 => match r {
                            0 => match t {
                                // RET
                                8 => jump!(self.a(0)),
                                // RETW
                                9 => return self.retw(),
                                // JX
                                10 => {
                                    chk!(s);
                                    jump!(self.a(s));
                                }
                                // CALLX0/4/8/12
                                12 => {
                                    chk!(s);
                                    let to = self.a(s);
                                    self.set(0, next);
                                    jump!(to);
                                }
                                13..=15 => {
                                    let n = t - 12;
                                    chk!(s, n * 4);
                                    let to = self.a(s);
                                    self.set(n * 4, n << 30 | next & 0x3FFF_FFFF);
                                    self.ps = self.ps & !(3 << 16) | n << 16;
                                    jump!(to);
                                }
                                _ => return self.exception(EXC_ILLEGAL),
                            },
                            // MOVSP
                            1 => {
                                chk!(s, t);
                                let below = (self.ws | self.ws << 16) >> (self.wb + 13) & 7;
                                if below == 0 {
                                    return self.exception(EXC_ALLOCA);
                                }
                                let v = self.a(s);
                                self.set(t, v);
                            }
                            // Synchronisation, MEMW, NOP
                            2 => {}
                            3 => match t {
                                0 => match s {
                                    // RFE, RFUE
                                    0 | 1 => {
                                        self.set_ps(self.ps & !PS_EXCM);
                                        jump!(self.epc[1]);
                                    }
                                    2 => jump!(self.depc),
                                    // RFWO, RFWU
                                    4 | 5 => {
                                        if s == 4 {
                                            self.ws &= !(1 << self.wb);
                                        } else {
                                            self.ws |= 1 << self.wb;
                                        }
                                        self.wb = self.ps >> 8 & 15;
                                        self.set_ps(self.ps & !PS_EXCM);
                                        jump!(self.epc[1]);
                                    }
                                    _ => return self.exception(EXC_ILLEGAL),
                                },
                                // RFI
                                1 => {
                                    let l = s as usize & 7;
                                    self.set_ps(self.eps[l]);
                                    jump!(self.epc[l]);
                                }
                                _ => return self.exception(EXC_ILLEGAL),
                            },
                            4 => return Step::Bkpt,
                            5 => {
                                if s == 0 {
                                    return self.exception(EXC_SYSCALL);
                                }
                            }
                            // RSIL
                            6 => {
                                chk!(t);
                                let old = self.ps;
                                self.set(t, old);
                                self.set_ps(old & !15 | s);
                            }
                            // WAITI
                            7 => {
                                self.set_ps(self.ps & !15 | s);
                                self.sleeping = true;
                            }
                            8 => {
                                let v = self.br >> s & 15 != 0;
                                self.set_br(t, v);
                            }
                            9 => {
                                let v = self.br >> s & 15 == 15;
                                self.set_br(t, v);
                            }
                            10 => {
                                let v = self.br >> s & 255 != 0;
                                self.set_br(t, v);
                            }
                            11 => {
                                let v = self.br >> s & 255 == 255;
                                self.set_br(t, v);
                            }
                            _ => return self.exception(EXC_ILLEGAL),
                        },
                        4 => match r {
                            0 => {
                                chk!(s);
                                self.sar = self.a(s) & 31;
                            }
                            1 => {
                                chk!(s);
                                self.sar = 32 - (self.a(s) & 31);
                            }
                            2 => {
                                chk!(s);
                                self.sar = (self.a(s) & 3) * 8;
                            }
                            3 => {
                                chk!(s);
                                self.sar = 32 - (self.a(s) & 3) * 8;
                            }
                            4 => self.sar = s | (t & 1) << 4,
                            // RER, WER: external registers (debug module)
                            6 => {
                                chk!(s, t);
                                self.set(t, 0);
                            }
                            7 => {}
                            8 => {
                                self.wb = self.wb.wrapping_add(t) & 15;
                                self.update_limit();
                            }
                            14 => {
                                chk!(s, t);
                                let v = self.a(s) as i32;
                                let n = (if v < 0 { !v } else { v } as u32).leading_zeros();
                                self.set(t, n.max(1) - 1);
                            }
                            15 => {
                                chk!(s, t);
                                let v = self.a(s).leading_zeros();
                                self.set(t, v);
                            }
                            _ => return self.exception(EXC_ILLEGAL),
                        },
                        // TLB instructions: identity mapping (only probe/read ops write a[t]; WITLB/WDTLB must not clobber a[t])
                        5 => {
                            if matches!(r, 5 | 6 | 7 | 13 | 14 | 15) {
                                chk!(s, t);
                                let v = self.a(s);
                                self.set(t, v);
                            }
                        }
                        6 => {
                            chk!(r, t);
                            let v = self.a(t) as i32;
                            match s {
                                0 => self.set(r, v.wrapping_neg() as u32),
                                1 => self.set(r, v.wrapping_abs() as u32),
                                _ => return self.exception(EXC_ILLEGAL),
                            }
                        }
                        7 => return self.exception(EXC_ILLEGAL),
                        _ => {
                            chk!(r, s, t);
                            let (x, y) = (self.a(s), self.a(t));
                            let v = match op2 {
                                1 => x & y,
                                2 => x | y,
                                3 => x ^ y,
                                8 => x.wrapping_add(y),
                                9 => (x << 1).wrapping_add(y),
                                10 => (x << 2).wrapping_add(y),
                                11 => (x << 3).wrapping_add(y),
                                12 => x.wrapping_sub(y),
                                13 => (x << 1).wrapping_sub(y),
                                14 => (x << 2).wrapping_sub(y),
                                _ => (x << 3).wrapping_sub(y),
                            };
                            self.set(r, v);
                        }
                    },
                    1 => match op2 {
                        0 | 1 => {
                            chk!(r, s);
                            let sa = 32 - (t | (op2 & 1) << 4);
                            let v = if sa >= 32 { 0 } else { self.a(s) << sa };
                            self.set(r, v);
                        }
                        2 | 3 => {
                            chk!(r, t);
                            let v = (self.a(t) as i32) >> (s | (op2 & 1) << 4);
                            self.set(r, v as u32);
                        }
                        4 => {
                            chk!(r, t);
                            let v = self.a(t) >> s;
                            self.set(r, v);
                        }
                        6 => {
                            chk!(t);
                            let n = op >> 8 & 255;
                            let v = self.a(t);
                            let old = self.rsr(n);
                            self.wsr(n, v);
                            // Writing the window registers moves the frame, but
                            // nobody exchanges those.
                            self.set(t, old);
                        }
                        8 => {
                            chk!(r, s, t);
                            let w = (self.a(s) as u64) << 32 | self.a(t) as u64;
                            self.set(r, (w >> self.sar) as u32);
                        }
                        9 => {
                            chk!(r, t);
                            let v = if self.sar >= 32 { 0 } else { self.a(t) >> self.sar };
                            self.set(r, v);
                        }
                        10 => {
                            chk!(r, s);
                            let w = (self.a(s) as u64) << 32;
                            self.set(r, (w >> self.sar) as u32);
                        }
                        11 => {
                            chk!(r, t);
                            let v = (self.a(t) as i32) >> self.sar.min(31);
                            self.set(r, v as u32);
                        }
                        12 => {
                            chk!(r, s, t);
                            let v = (self.a(s) & 0xFFFF) * (self.a(t) & 0xFFFF);
                            self.set(r, v);
                        }
                        13 => {
                            chk!(r, s, t);
                            let v = self.a(s) as i16 as i32 * self.a(t) as i16 as i32;
                            self.set(r, v as u32);
                        }
                        7 | 15 => {}
                        _ => return self.exception(EXC_ILLEGAL),
                    },
                    2 => match op2 {
                        0..=4 => {
                            let x = self.br >> s & 1 != 0;
                            let y = self.br >> t & 1 != 0;
                            let v = match op2 {
                                0 => x && y,
                                1 => x && !y,
                                2 => x || y,
                                3 => x || !y,
                                _ => x != y,
                            };
                            self.set_br(r, v);
                        }
                        5 => return self.exception(EXC_ILLEGAL),
                        _ => {
                            chk!(r, s, t);
                            let (x, y) = (self.a(s), self.a(t));
                            let v = match op2 {
                                6 => (x < y) as u32,
                                7 => ((x as i32) < y as i32) as u32,
                                8 => x.wrapping_mul(y),
                                10 => ((x as u64 * y as u64) >> 32) as u32,
                                11 => ((x as i32 as i64 * y as i32 as i64) >> 32) as u32,
                                12..=15 if y == 0 => return self.exception(EXC_DIV0),
                                12 => x / y,
                                13 => (x as i32).wrapping_div(y as i32) as u32,
                                14 => x % y,
                                15 => (x as i32).wrapping_rem(y as i32) as u32,
                                _ => return self.exception(EXC_ILLEGAL),
                            };
                            if op2 >= 12 {
                                self.cycles += 4;
                            }
                            self.set(r, v);
                        }
                    },
                    3 => match op2 {
                        0 => {
                            chk!(t);
                            let v = self.rsr(op >> 8 & 255);
                            self.set(t, v);
                        }
                        1 => {
                            chk!(t);
                            let v = self.a(t);
                            self.wsr(op >> 8 & 255, v);
                        }
                        2 => {
                            chk!(r, s);
                            let sh = 24 - t;
                            let v = (self.a(s) << sh) as i32 >> sh;
                            self.set(r, v as u32);
                        }
                        3 => {
                            chk!(r, s);
                            let max = (1i32 << (t + 7)) - 1;
                            let v = (self.a(s) as i32).clamp(-max - 1, max);
                            self.set(r, v as u32);
                        }
                        4..=7 => {
                            chk!(r, s, t);
                            let (x, y) = (self.a(s), self.a(t));
                            let v = match op2 {
                                4 => (x as i32).min(y as i32) as u32,
                                5 => (x as i32).max(y as i32) as u32,
                                6 => x.min(y),
                                _ => x.max(y),
                            };
                            self.set(r, v);
                        }
                        8..=11 => {
                            chk!(r, s, t);
                            let c = self.a(t) as i32;
                            let go = match op2 {
                                8 => c == 0,
                                9 => c != 0,
                                10 => c < 0,
                                _ => c >= 0,
                            };
                            if go {
                                let v = self.a(s);
                                self.set(r, v);
                            }
                        }
                        12 | 13 => {
                            chk!(r, s);
                            if (self.br >> t & 1 != 0) == (op2 == 13) {
                                let v = self.a(s);
                                self.set(r, v);
                            }
                        }
                        14 => {
                            chk!(r);
                            let u = s << 4 | t;
                            let v = if self.pie {
                                self.pie_state.rur(u).unwrap_or(self.ur[u as usize])
                            } else {
                                self.ur[u as usize]
                            };
                            self.set(r, v);
                        }
                        _ => {
                            chk!(t);
                            let u = op >> 8 & 255;
                            let v = self.a(t);
                            if self.pie {
                                self.pie_state.wur(u, v);
                            }
                            self.ur[u as usize] = v;
                        }
                    },
                    4 | 5 => {
                        chk!(r, t);
                        let v = self.a(t) >> (s | (op1 & 1) << 4) & ((2u32 << op2) - 1);
                        self.set(r, v);
                    }
                    6 | 7 if self.pie => {
                        if let Some(st) = self.pie_op0_64(bus, op) {
                            return st;
                        }
                    }
                    8 | 10 | 11 if self.cpenable & 1 == 0 => return self.exception(EXC_CP0),
                    8 => {
                        chk!(s, t);
                        let base = self.a(s);
                        let post = op2 & 1 != 0;
                        let addr = if post { base } else { base.wrapping_add(self.a(t)) };
                        match op2 {
                            0 | 1 => {
                                let v = load32(bus, addr);
                                self.set_f(r, f32::from_bits(v));
                            }
                            4 | 5 => store32(bus, addr, self.f[r as usize].to_bits()),
                            _ => return self.exception(EXC_ILLEGAL),
                        }
                        if post {
                            self.set(s, base.wrapping_add(self.a(t)));
                        }
                    }
                    9 => {
                        chk!(s, t);
                        let addr = self.a(s).wrapping_add(r << 2).wrapping_sub(64);
                        match op2 {
                            0 => {
                                let v = bus.read32(addr);
                                self.set(t, v);
                            }
                            4 => bus.write32(addr, self.a(t)),
                            _ => return self.exception(EXC_ILLEGAL),
                        }
                    }
                    10 => {
                        // Conversions move values between the register files.
                        match op2 {
                            8..=11 | 14 => chk!(r),
                            12 | 13 => chk!(s),
                            15 if t == 4 => chk!(r),
                            15 if t == 5 => chk!(s),
                            _ => {}
                        }
                        if !self.fp0(op2, r, s, t) {
                            return self.exception(EXC_ILLEGAL);
                        }
                    }
                    11 => {
                        if matches!(op2, 8..=11) {
                            chk!(t);
                        }
                        if !self.fp1(op2, r, s, t) {
                            return self.exception(EXC_ILLEGAL);
                        }
                    }
                    _ => return self.exception(EXC_ILLEGAL),
                }
            }
            // L32R
            1 => {
                chk!(t);
                let addr = (pc.wrapping_add(3) & !3).wrapping_add(op >> 6 & 0x3_FFFC | 0xFFFC_0000);
                let v = bus.read32(addr);
                self.set(t, v);
            }
            2 => {
                let imm = op >> 16 & 255;
                match r {
                    // MOVI
                    10 => {
                        chk!(t);
                        let v = ((s << 8 | imm) << 20) as i32 >> 20;
                        self.set(t, v as u32);
                    }
                    // Cache operations
                    7 => {}
                    _ => {
                        chk!(s, t);
                        let base = self.a(s);
                        match r {
                            12 => self.set(t, base.wrapping_add(imm as i8 as u32)),
                            13 => self.set(t, base.wrapping_add((imm as i8 as u32) << 8)),
                            0 => {
                                let v = bus.read8(base.wrapping_add(imm)) as u32;
                                self.set(t, v);
                            }
                            1 => {
                                let v = load16(bus, base.wrapping_add(imm << 1)) as u32;
                                self.set(t, v);
                            }
                            9 => {
                                let v = load16(bus, base.wrapping_add(imm << 1)) as i16 as u32;
                                self.set(t, v);
                            }
                            2 | 11 => {
                                let v = load32(bus, base.wrapping_add(imm << 2));
                                self.set(t, v);
                            }
                            4 => bus.write8(base.wrapping_add(imm), self.a(t) as u8),
                            5 => store16(bus, base.wrapping_add(imm << 1), self.a(t) as u16),
                            6 | 15 => store32(bus, base.wrapping_add(imm << 2), self.a(t)),
                            // S32C1I
                            14 => {
                                let addr = base.wrapping_add(imm << 2);
                                let old = bus.read32(addr);
                                if old == self.scompare {
                                    bus.write32(addr, self.a(t));
                                }
                                self.set(t, old);
                                self.cycles += 2;
                            }
                            _ => return self.exception(EXC_ILLEGAL),
                        }
                    }
                }
            }
            3 => {
                if self.cpenable & 1 == 0 {
                    return self.exception(EXC_CP0);
                }
                chk!(s);
                let base = self.a(s);
                let off = (op >> 16 & 255) << 2;
                let post = r & 8 != 0;
                let addr = if post { base } else { base.wrapping_add(off) };
                match r {
                    0 | 8 => {
                        let v = load32(bus, addr);
                        self.set_f(t, f32::from_bits(v));
                    }
                    4 | 12 => store32(bus, addr, self.f[t as usize].to_bits()),
                    _ => return self.exception(EXC_ILLEGAL),
                }
                if post {
                    self.set(s, base.wrapping_add(off));
                }
            }
            4 => {
                let st = if self.pie { self.pie_x24(bus, op) } else { self.mac16(bus, op) };
                if let Some(st) = st {
                    return st;
                }
            }
            // CALLn
            5 => {
                let n = t & 3;
                let to = (pc & !3).wrapping_add(call_offset(op)).wrapping_add(4);
                if n == 0 {
                    self.set(0, next);
                } else {
                    chk!(n * 4);
                    self.set(n * 4, n << 30 | next & 0x3FFF_FFFF);
                    self.ps = self.ps & !(3 << 16) | n << 16;
                }
                jump!(to);
            }
            6 => {
                let n = t & 3;
                let m = t >> 2;
                let imm8 = (op >> 16) as i8 as u32;
                match n {
                    0 => jump!(j_target(pc, op)),
                    1 => {
                        chk!(s);
                        let v = self.a(s) as i32;
                        let go = match m {
                            0 => v == 0,
                            1 => v != 0,
                            2 => v < 0,
                            _ => v >= 0,
                        };
                        if go {
                            jump!(pc.wrapping_add(4).wrapping_add(((op << 8) as i32 >> 20) as u32));
                        }
                    }
                    2 => {
                        chk!(s);
                        let v = self.a(s);
                        let k = B4CONST[r as usize];
                        let go = match m {
                            0 => v == k,
                            1 => v != k,
                            2 => (v as i32) < k as i32,
                            _ => v as i32 >= k as i32,
                        };
                        if go {
                            jump!(pc.wrapping_add(4).wrapping_add(imm8));
                        }
                    }
                    _ => match m {
                        // ENTRY
                        0 => {
                            let inc = self.ps >> 16 & 3;
                            if s > 3 || self.ps & (PS_WOE | PS_EXCM) != PS_WOE {
                                return self.exception(EXC_ILLEGAL);
                            }
                            chk!(inc * 4 + s);
                            let v = self.a(s).wrapping_sub((op >> 12 & 0xFFF) << 3);
                            self.set(inc * 4 + s, v);
                            self.wb = (self.wb + inc) & 15;
                            self.ws |= 1 << self.wb;
                            self.update_limit();
                        }
                        1 => match r {
                            0 | 1 => {
                                if (self.br >> s & 1) == r {
                                    jump!(pc.wrapping_add(4).wrapping_add(imm8));
                                }
                            }
                            8..=10 => {
                                chk!(s);
                                let v = self.a(s);
                                self.lbeg = next;
                                self.lend = pc.wrapping_add(4).wrapping_add(op >> 16 & 255);
                                let skip = match r {
                                    9 => v == 0,
                                    10 => v as i32 <= 0,
                                    _ => false,
                                };
                                if skip {
                                    jump!(self.lend);
                                } else {
                                    self.lcount = v.wrapping_sub(1);
                                }
                            }
                            _ => return self.exception(EXC_ILLEGAL),
                        },
                        _ => {
                            chk!(s);
                            let lt = self.a(s) < B4CONSTU[r as usize];
                            if lt == (m == 2) {
                                jump!(pc.wrapping_add(4).wrapping_add(imm8));
                            }
                        }
                    },
                }
            }
            7 => {
                chk!(s);
                let x = self.a(s);
                // BBCI/BBSI have no second register.
                let go = if r & 6 == 6 {
                    let bit = (r & 1) << 4 | t;
                    (x >> bit & 1 != 0) == (r & 8 != 0)
                } else {
                    chk!(t);
                    let y = self.a(t);
                    let c = match r & 7 {
                        0 => x & y == 0,
                        1 => x == y,
                        2 => (x as i32) < y as i32,
                        3 => x < y,
                        4 => x & y == y,
                        _ => x >> (y & 31) & 1 == 0,
                    };
                    c != (r & 8 != 0)
                };
                if go {
                    jump!(pc.wrapping_add(4).wrapping_add((op >> 16) as i8 as u32));
                }
            }
            8 => {
                chk!(s, t);
                let v = load32(bus, self.a(s).wrapping_add(r << 2));
                self.set(t, v);
            }
            9 => {
                chk!(s, t);
                store32(bus, self.a(s).wrapping_add(r << 2), self.a(t));
            }
            10 => {
                chk!(r, s, t);
                let v = self.a(s).wrapping_add(self.a(t));
                self.set(r, v);
            }
            11 => {
                chk!(r, s);
                let k = if t == 0 { u32::MAX } else { t };
                let v = self.a(s).wrapping_add(k);
                self.set(r, v);
            }
            12 => {
                chk!(s);
                if t & 8 == 0 {
                    let i = (t & 7) << 4 | r;
                    self.set(s, if i >= 96 { i.wrapping_sub(128) } else { i });
                } else {
                    let i = (t & 3) << 4 | r;
                    if (self.a(s) == 0) == (t & 4 == 0) {
                        jump!(pc.wrapping_add(4).wrapping_add(i));
                    }
                }
            }
            13 => match r {
                0 => {
                    chk!(s, t);
                    let v = self.a(s);
                    self.set(t, v);
                }
                15 => match t {
                    0 => jump!(self.a(0)),
                    1 => return self.retw(),
                    2 => return Step::Bkpt,
                    3 => {}
                    _ => return self.exception(EXC_ILLEGAL),
                },
                _ => return self.exception(EXC_ILLEGAL),
            },
            14 | 15 if self.pie => {
                if let Some(st) = self.pie_f32(bus, pie::format32_slot(op)) {
                    return st;
                }
            }
            _ => return self.exception(EXC_ILLEGAL),
        }
        if taken {
            self.cycles += 2;
        } else {
            self.cycles += 1;
            if next == self.lend && self.lcount != 0 && self.ps & PS_EXCM == 0 {
                self.lcount -= 1;
                next = self.lbeg;
            }
        }
        self.pc = next;
        Step::Ok
    }

    #[inline]
    fn set_br(&mut self, n: u32, v: bool) {
        self.br = self.br & !(1 << n) | (v as u32) << n;
    }

    fn retw(&mut self) -> Step {
        let a0 = self.a(0);
        let n = a0 >> 30;
        if n == 0 || self.ps & (PS_WOE | PS_EXCM) != PS_WOE {
            return self.exception(EXC_ILLEGAL);
        }
        let owb = self.wb;
        let to = (owb.wrapping_sub(n)) & 15;
        if self.ws >> to & 1 != 0 {
            self.ws &= !(1 << owb);
            self.wb = to;
            self.pc = self.pc & 0xC000_0000 | a0 & 0x3FFF_FFFF;
            self.ps = self.ps & !(3 << 16) | n << 16;
            self.update_limit();
            self.cycles += 2;
        } else {
            self.epc[1] = self.pc;
            self.ps = self.ps & !(0xF << 8) | owb << 8 | PS_EXCM;
            self.wb = to;
            self.pc = self.vecbase + [0, 0x040, 0x0C0, 0x140][n as usize];
            self.update_limit();
            self.cycles += 2;
        }
        Step::Ok
    }

    pub(crate) fn mac16<B: Bus>(&mut self, bus: &mut B, op: u32) -> Option<Step> {
        let t = op >> 4 & 15;
        let s = op >> 8 & 15;
        let r = op >> 12 & 15;
        let op1 = op >> 16 & 15;
        let op2 = op >> 20 & 15;
        let valid = matches!(op2, 2 | 3 | 6)
            || (op2 == 7 && r == 0)
            || (matches!(op2, 0 | 1 | 4 | 5) && (8..=11).contains(&op1))
            || (matches!(op2, 8 | 9) && op1 == 0);
        if !valid {
            return Some(self.exception(EXC_ILLEGAL));
        }
        // Operand sources: x is AR[s] or MR[r bit 2], y is AR[t] or MR[2 + t bit 2].
        let x_ar = matches!(op2, 3 | 7);
        let y_ar = matches!(op2, 4 | 5 | 6 | 7);
        let load = matches!(op2, 0 | 1 | 4 | 5 | 8 | 9);
        if (x_ar || load) && s >= self.limit || y_ar && t >= self.limit {
            return Some(self.window_overflow());
        }
        let half = |v: u32, hi: bool| if hi { v >> 16 } else { v & 0xFFFF };
        if op2 < 8 {
            let x = if x_ar { self.a(s) } else { self.m[(r >> 2 & 1) as usize] };
            let y = if y_ar { self.a(t) } else { self.m[2 + (t >> 2 & 1) as usize] };
            let x = half(x, op1 & 1 != 0);
            let y = half(y, op1 & 2 != 0);
            let signed = x as i16 as i64 * y as i16 as i64;
            let v = match op1 >> 2 {
                0 => (x * y) as i64,
                1 => signed,
                2 => self.acc + signed,
                _ => self.acc - signed,
            };
            // 40-bit accumulator.
            self.acc = v << 24 >> 24;
        }
        if load {
            let addr = if matches!(op2, 0 | 4 | 8) { self.a(s).wrapping_add(4) } else { self.a(s).wrapping_sub(4) };
            self.m[(r & 3) as usize] = bus.read32(addr);
            self.set(s, addr);
        }
        None
    }
}

impl Default for Cpu {
    fn default() -> Self {
        Self::new()
    }
}

/// Sign-extended word offset of CALLn, in bytes.
#[inline]
fn call_offset(op: u32) -> u32 {
    (((op << 8) as i32 >> 14) << 2) as u32
}

#[inline]
fn j_target(pc: u32, op: u32) -> u32 {
    pc.wrapping_add(4).wrapping_add(((op << 8) as i32 >> 14) as u32)
}

#[inline]
fn load16<B: Bus>(bus: &mut B, a: u32) -> u16 {
    if a & 1 == 0 {
        bus.read16(a)
    } else {
        bus.read8(a) as u16 | (bus.read8(a.wrapping_add(1)) as u16) << 8
    }
}

#[inline]
fn load32<B: Bus>(bus: &mut B, a: u32) -> u32 {
    if a & 3 == 0 {
        return bus.read32(a);
    }
    let mut v = 0;
    for i in 0..4 {
        v |= (bus.read8(a.wrapping_add(i)) as u32) << (8 * i);
    }
    v
}

#[inline]
fn store16<B: Bus>(bus: &mut B, a: u32, v: u16) {
    if a & 1 == 0 {
        bus.write16(a, v);
    } else {
        bus.write8(a, v as u8);
        bus.write8(a.wrapping_add(1), (v >> 8) as u8);
    }
}

#[inline]
fn store32<B: Bus>(bus: &mut B, a: u32, v: u32) {
    if a & 3 == 0 {
        return bus.write32(a, v);
    }
    for i in 0..4 {
        bus.write8(a.wrapping_add(i), (v >> (8 * i)) as u8);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Ram(Vec<u8>);
    impl Bus for Ram {
        fn read8(&mut self, a: u32) -> u8 {
            self.0[a as usize]
        }
        fn read16(&mut self, a: u32) -> u16 {
            self.0[a as usize] as u16 | (self.0[a as usize + 1] as u16) << 8
        }
        fn read32(&mut self, a: u32) -> u32 {
            self.read16(a) as u32 | (self.read16(a + 2) as u32) << 16
        }
        fn write8(&mut self, a: u32, v: u8) {
            self.0[a as usize] = v
        }
        fn write16(&mut self, a: u32, v: u16) {
            self.0[a as usize..a as usize + 2].copy_from_slice(&v.to_le_bytes())
        }
        fn write32(&mut self, a: u32, v: u32) {
            self.0[a as usize..a as usize + 4].copy_from_slice(&v.to_le_bytes())
        }
    }

    fn run(code: &[u8], steps: usize, setup: impl Fn(&mut Cpu)) -> Cpu {
        let mut ram = Ram(vec![0; 0x4000]);
        ram.0[0x100..0x100 + code.len()].copy_from_slice(code);
        let mut cpu = Cpu::new();
        cpu.pc = 0x100;
        cpu.set_ps(PS_WOE);
        setup(&mut cpu);
        for _ in 0..steps {
            cpu.step(&mut ram);
        }
        cpu
    }

    #[test]
    fn moves_and_adds() {
        // movi a2, 100 ; addi a3, a2, -1 ; add.n a4, a2, a3 ; sub a5, a2, a3 ; extui a6, a4, 1, 4
        let c = run(
            &[0x22, 0xA0, 0x64, 0x32, 0xC2, 0xFF, 0x3A, 0x42, 0x30, 0x52, 0xC0, 0x40, 0x61, 0x34],
            5,
            |_| {},
        );
        assert_eq!((c.a(2), c.a(3), c.a(4), c.a(5)), (100, 99, 199, 1));
        assert_eq!(c.a(6), (199 >> 1) & 15);
    }

    #[test]
    fn window_overflow_vectors() {
        // entry a1, 32 with the next frame occupied
        let c = run(&[0x36, 0x41, 0x00], 1, |c| {
            c.set_ps(PS_WOE | 1 << 16);
            c.ws = 0b11;
            c.update_limit();
            c.vecbase = 0x1000;
        });
        assert_eq!(c.pc, 0x1000 + 0x100); // next start is frame 0: 15 frames on, so 12 regs
        assert_eq!(c.wb, 1);
        assert_eq!(c.epc[1], 0x100);
    }

    #[test]
    fn hardware_loop() {
        // movi.n a2, 5 ; movi.n a3, 0 ; loop a2, +1 ; addi.n a3, a3, 1 (2 bytes, loop end)
        let c = run(&[0x0C, 0x52, 0x0C, 0x03, 0x76, 0x82, 0x01, 0x1B, 0x33], 8, |_| {});
        assert_eq!(c.a(3), 5);
    }

    #[test]
    fn exact_division() {
        let mut c = Cpu::new();
        c.f[1] = 10.0;
        c.f[2] = 3.0;
        c.f[7] = 3.0;
        c.fp0(15, 7, 1, 13); // mkdadj.s f7, f1
        c.fp0(15, 0, 7, 15); // addexpm.s f0, f7
        c.fp0(7, 0, 9, 6); // divn.s f0, f9, f6
        assert_eq!(c.f[0], 10.0f32 / 3.0);
    }

    /// QEMU's cores lack these, so tests/isa.rs leaves them out.
    #[test]
    fn high_multiply_and_divide() {
        let op = |op2: u32, a: u32, b: u32| {
            let w = op2 << 20 | 2 << 16 | 4 << 12 | 2 << 8 | 3 << 4;
            run(&w.to_le_bytes()[..3], 1, |c| {
                c.set(2, a);
                c.set(3, b);
            })
            .a(4)
        };
        let values = [0, 1, 2, 7, 1000, 0x7FFF_FFFF, 0x8000_0000, 0xFFFF_FFFE, 0xFFFF_FFFF, 0x1234_5678, 0xDEAD_BEEF];
        for a in values {
            for b in values {
                assert_eq!(op(10, a, b), (a as u64 * b as u64 >> 32) as u32);
                assert_eq!(op(11, a, b), (a as i32 as i64 * b as i32 as i64 >> 32) as u32);
                if b != 0 {
                    assert_eq!(op(12, a, b), a / b);
                    assert_eq!(op(13, a, b), (a as i32).wrapping_div(b as i32) as u32);
                    assert_eq!(op(14, a, b), a % b);
                    assert_eq!(op(15, a, b), (a as i32).wrapping_rem(b as i32) as u32);
                }
            }
        }
    }

    /// Against the host's fused operation, where one exists in hardware.
    #[test]
    fn fused_multiply_add() {
        let mut seed = 1u32;
        let mut rnd = || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed
        };
        for _ in 0..200_000 {
            let (a, b) = (f32::from_bits(rnd()), f32::from_bits(rnd()));
            // Close to the product, where rounding matters.
            let c = if rnd() & 1 == 0 { f32::from_bits(rnd()) } else { -(a * b) * (1.0 + (rnd() >> 20) as f32 / 65536.0) };
            let (got, want) = (fpu::fma(a, b, c), a.mul_add(b, c));
            assert!(got.to_bits() == want.to_bits() || got.is_nan() && want.is_nan(), "{a:e} {b:e} {c:e}: {got:e} {want:e}");
        }
    }

    /// Encode a 29-bit ESP32-S3 format_32 slot word back to its raw 32-bit instruction bytes.
    fn encode_format32(slot: u32) -> [u8; 4] {
        let mut raw = 0xEu32; // op0 bits [3:1] = 0b111
        raw |= (slot & 0xFF) << 4;
        raw |= ((slot >> 8) & 0xF) << 20;
        raw |= slot & 0xF000;
        raw |= (slot >> 16) & 1;
        raw |= ((slot >> 17) & 0xF) << 16;
        raw |= ((slot >> 21) & 0xFF) << 24;
        assert_eq!(pie::format32_slot(raw), slot);
        raw.to_le_bytes()
    }

    #[test]
    fn esp32s3_pie_simd_dot_product_and_vector_ops() {
        let mut ram = [0u8; 4096];
        // Prepare two 16-byte int16 vectors at 0x200 and 0x220:
        // a = [1, 2, 3, 4, 5, 6, 7, 8], b = [10, 20, 30, 40, 50, 60, 70, 80]
        // dot(a, b) = 10 + 40 + 90 + 160 + 250 + 360 + 490 + 640 = 2040
        for i in 0..8usize {
            let a = (i as i16 + 1).to_le_bytes();
            let b = ((i as i16 + 1) * 10).to_le_bytes();
            ram[0x200 + i * 2..0x200 + i * 2 + 2].copy_from_slice(&a);
            ram[0x220 + i * 2..0x220 + i * 2 + 2].copy_from_slice(&b);
        }
        // Build real ESP32-S3 PIE instruction stream at 0x100:
        let mut code = Vec::new();
        let push24 = |buf: &mut Vec<u8>, w: u32| buf.extend_from_slice(&w.to_le_bytes()[..3]);
        // 1. ee.zero.accx (0x250804)
        push24(&mut code, 0x250804);
        // 2. ee.vld.128.ip q0, a2, 16 -> val 0x830004 | qu=0 | as=2<<4 | imm16=(1)<<8
        push24(&mut code, 0x830004 | (2 << 4) | (1 << 8));
        // 3. ee.vld.128.ip q1, a3, 16 -> val 0x830004 | qu=1 (bit15=1) | as=3<<4 | imm16=(1)<<8
        push24(&mut code, 0x830004 | (1 << 15) | (3 << 4) | (1 << 8));
        // 4. ee.vadds.s16 q2, q0, q1 -> val 0x8E0064 | qa=2 (bit20=1) | qx=0 | qy=1 (bit11=1)
        push24(&mut code, 0x8E0064 | (1 << 20) | (1 << 11));
        // 5. ee.vst.128.ip q2, a4, 16 -> val 0x8A0004 | qv=2 (bit20=1) | as=4<<4 | imm16=(1)<<8
        push24(&mut code, 0x8A0004 | (1 << 20) | (4 << 4) | (1 << 8));
        // 6. ee.vmulas.s16.accx q0, q1 -> val 0x1A0084 | qx=0 | qy=1 (bit11=1)
        push24(&mut code, 0x1A0084 | (1 << 11));
        // 7. ee.srs.accx a5, a6, 0 -> val 0x7E1004 | au=5<<8 | as=6<<4 | sel2=0
        push24(&mut code, 0x7E1004 | (5 << 8) | (6 << 4));
        // 8. Fused 32-bit format_32: ee.vmulas.s16.accx.ld.ip q3, a2, 16, q0, q1
        //    slot = 0x1E00_0000 | qu=3<<20 | qx=0<<14 | qy=1<<11 | imm16=1<<4 | as=2
        code.extend_from_slice(&encode_format32(0x1E00_0000 | (3 << 20) | (1 << 11) | (1 << 4) | 2));
        // 9. rur a7, ACCX_0 (u=0 -> op0=0, op1=3, op2=14, r=7, s=0, t=0)
        push24(&mut code, (14 << 20) | (3 << 16) | (7 << 12));

        ram[0x100..0x100 + code.len()].copy_from_slice(&code);
        let mut bus = Ram(ram.to_vec());
        let mut cpu = Cpu::new();
        cpu.pie = true;
        cpu.pc = 0x100;
        cpu.set(2, 0x200);
        cpu.set(3, 0x220);
        cpu.set(4, 0x240);
        cpu.set(6, 0); // shift = 0
        for _ in 0..9 {
            assert_eq!(cpu.step(&mut bus), Step::Ok);
            assert_eq!(cpu.fault_count, 0, "unexpected fault at pc=0x{:x}", cpu.fault_pc);
        }
        // Check post-increments
        assert_eq!(cpu.a(2), 0x220); // incremented twice by 16
        assert_eq!(cpu.a(3), 0x230);
        assert_eq!(cpu.a(4), 0x250);
        // Check saturating vector add stored at 0x240: [11, 22, 33, 44, 55, 66, 77, 88]
        for i in 0..8usize {
            let got = i16::from_le_bytes([bus.0[0x240 + i * 2], bus.0[0x240 + i * 2 + 1]]);
            assert_eq!(got, (i as i16 + 1) * 11);
        }
        // Check dot product after first vmulas (a5) and after second fused vmulas (a7)
        assert_eq!(cpu.a(5), 2040);
        assert_eq!(cpu.a(7), 4080);
    }

    #[test]
    fn esp32s3_pie_unaligned_usar_and_src_q() {
        let mut ram = [0u8; 4096];
        for i in 0..32u8 {
            ram[0x200 + i as usize] = i + 1;
        }
        let mut code = Vec::new();
        let push24 = |buf: &mut Vec<u8>, w: u32| buf.extend_from_slice(&w.to_le_bytes()[..3]);
        // ee.ld.128.usar.ip q0, a2, 16 (with a2 = 0x203 -> SAR_BYTE = 3, loads 0x200..0x210)
        push24(&mut code, 0x810004 | (2 << 4) | (1 << 8));
        // ee.vld.128.ip q1, a2, 16 (loads aligned 0x210..0x220)
        push24(&mut code, 0x830004 | (1 << 15) | (2 << 4) | (1 << 8));
        // ee.src.q q2, q0, q1 (qa=2<<4 | qs0=0<<12 | qs1=1 (bit15=1))
        push24(&mut code, 0xCC0304 | (2 << 4) | (1 << 15));
        // rur a3, SAR_BYTE (u=13 -> s=0, t=13<<4, r=3<<12)
        push24(&mut code, (14 << 20) | (3 << 16) | (3 << 12) | (13 << 4));

        ram[0x100..0x100 + code.len()].copy_from_slice(&code);
        let mut bus = Ram(ram.to_vec());
        let mut cpu = Cpu::new();
        cpu.pie = true;
        cpu.pc = 0x100;
        cpu.set(2, 0x203);
        for _ in 0..4 {
            assert_eq!(cpu.step(&mut bus), Step::Ok);
        }
        assert_eq!(cpu.a(3), 3);
        // q2 should contain bytes [4, 5, ..., 19] (starting at unaligned address 0x203!)
        let expected: [u8; 16] = core::array::from_fn(|i| (i as u8) + 4);
        assert_eq!(cpu.pie_state.q[2], expected);
    }

    #[test]
    fn esp32s3_pie_qacc_and_zip_unzip() {
        let mut ram = [0u8; 4096];
        let mut code = Vec::new();
        let push24 = |buf: &mut Vec<u8>, w: u32| buf.extend_from_slice(&w.to_le_bytes()[..3]);
        // ee.zero.qacc
        push24(&mut code, 0x250844);
        // ee.vmulas.s16.qacc q0, q1 (0x1A2084 | qx=0 | qy=1<<11)
        push24(&mut code, 0x1A2084 | (1 << 11));
        // ee.srcmb.s16.qacc q2, a2, 0 (0xCD7204 | qu=2(bit20) | as=2<<4 | sel2=0)
        push24(&mut code, 0xCD7204 | (1 << 20) | (2 << 4));
        // ee.vzip.16 q0, q1 (0xCC03B4 | qs0=0<<12 | qs1=1(bit15))
        push24(&mut code, 0xCC03B4 | (1 << 15));
        // ee.vunzip.16 q0, q1 (0xCC0384 | qs0=0<<12 | qs1=1(bit15))
        push24(&mut code, 0xCC0384 | (1 << 15));

        ram[0x100..0x100 + code.len()].copy_from_slice(&code);
        let mut bus = Ram(ram.to_vec());
        let mut cpu = Cpu::new();
        cpu.pie = true;
        cpu.pc = 0x100;
        cpu.set(2, 1); // shift right by 1
        for i in 0..8usize {
            let a = ((i as i16 + 1) * 10).to_le_bytes();
            let b = ((i as i16 + 1) * 4).to_le_bytes();
            cpu.pie_state.q[0][2 * i..2 * i + 2].copy_from_slice(&a);
            cpu.pie_state.q[1][2 * i..2 * i + 2].copy_from_slice(&b);
        }
        let orig0 = cpu.pie_state.q[0];
        let orig1 = cpu.pie_state.q[1];
        for _ in 0..5 {
            assert_eq!(cpu.step(&mut bus), Step::Ok);
            assert_eq!(cpu.fault_count, 0);
        }
        // q2[i] = ((i+1)*10 * (i+1)*4) >> 1 = (i+1)^2 * 20
        for i in 0..8usize {
            let got = i16::from_le_bytes([cpu.pie_state.q[2][2 * i], cpu.pie_state.q[2][2 * i + 1]]);
            assert_eq!(got, ((i as i16 + 1) * (i as i16 + 1)) * 20);
        }
        // zip then unzip restores q0 and q1 identically
        assert_eq!(cpu.pie_state.q[0], orig0);
        assert_eq!(cpu.pie_state.q[1], orig1);
    }

    #[test]
    fn esp32s3_pie_and_mac16_coexist() {
        let mut ram = [0u8; 4096];
        let mut code = Vec::new();
        let push24 = |buf: &mut Vec<u8>, w: u32| buf.extend_from_slice(&w.to_le_bytes()[..3]);
        // mul.aa.ll a10, a9  (0x740a94): acc = 128 * 3 = 384
        push24(&mut code, 0x740a94);
        // mula.aa.ll a10, a9 (0x780a94): acc += 128 * 3 = 768 (exact opcode from ESP32-S3 crash dump)
        push24(&mut code, 0x780a94);
        // rsr.acclo a8       (0x031080): a8 = acc as u32
        push24(&mut code, 0x031080);
        // muls.aa.ll a10, a9 (0x7c0a94): acc -= 128 * 3 = 384
        push24(&mut code, 0x7c0a94);
        // rsr.acclo a11      (0x0310b0): a11 = acc as u32
        push24(&mut code, 0x0310b0);
        // ee.zero.accx       (0x250804): PIE instruction still works alongside MAC16
        push24(&mut code, 0x250804);

        ram[0x100..0x100 + code.len()].copy_from_slice(&code);
        let mut bus = Ram(ram.to_vec());
        let mut cpu = Cpu::new();
        cpu.pie = true;
        cpu.pc = 0x100;
        cpu.pie_state.accx = 999;
        cpu.set(9, 3);
        cpu.set(10, 128);
        for _ in 0..6 {
            assert_eq!(cpu.step(&mut bus), Step::Ok);
            assert_eq!(cpu.fault_count, 0);
        }
        assert_eq!(cpu.a(8), 768);
        assert_eq!(cpu.a(11), 384);
        assert_eq!(cpu.pie_state.accx, 0);
    }

    #[test]
    fn fp_postinc_tlb_and_loop_skip() {
        let mut ram = [0u8; 4096];
        let mut code = Vec::new();
        let push24 = |buf: &mut Vec<u8>, w: u32| buf.extend_from_slice(&w.to_le_bytes()[..3]);
        // ssip f0, a2, 4 (op0=3, r=12, s=2, t=0, imm8=1 -> 0x01C203): stores f0 at [a2], then a2 += 4
        push24(&mut code, 0x01C203);
        // lsip f1, a3, 4 (op0=3, r=8, s=3, t=1, imm8=1 -> 0x018313): loads f1 from [a3], then a3 += 4
        push24(&mut code, 0x018313);
        // wdtlb a4, a5 (op0=0, op1=0, op2=5, r=11, s=5, t=4 -> 0x50B540): must NOT overwrite a4
        push24(&mut code, 0x50B540);
        // loopnez a6, +4 (op0=6, t=7, r=9, s=6, imm8=4 -> 0x049676): when a6==0, skips without corrupting lcount
        push24(&mut code, 0x049676);

        ram[0x100..0x100 + code.len()].copy_from_slice(&code);
        let mut bus = Ram(ram.to_vec());
        let mut cpu = Cpu::new();
        cpu.cpenable = 1;
        cpu.pc = 0x100;
        cpu.f[0] = 3.25;
        cpu.set(2, 0x200);
        cpu.set(3, 0x200);
        cpu.set(4, 0xDEAD_BEEF);
        cpu.set(5, 0x4000_0000);
        cpu.set(6, 0);
        cpu.lcount = 7;

        for _ in 0..4 {
            assert_eq!(cpu.step(&mut bus), Step::Ok);
            assert_eq!(cpu.fault_count, 0);
        }
        assert_eq!(cpu.a(2), 0x204);
        assert_eq!(cpu.a(3), 0x204);
        assert_eq!(cpu.f[1], 3.25);
        assert_eq!(cpu.a(4), 0xDEAD_BEEF);
        assert_eq!(cpu.lcount, 7);
    }
}
