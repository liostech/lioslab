//! ARMv7-M (Cortex-M3) interpreter: Thumb and Thumb-2, the exception model
//! with 16 priority levels, grouping, PRIMASK, FAULTMASK and BASEPRI, and the
//! System Control Space. Configurable faults all arrive as HardFault unless
//! firmware enables UsageFault.
//!
//! Cycle counts approximate the Cortex-M3 with zero-wait-state flash.
#![no_std]

use lio_core::Bus;

mod fpu;
mod thumb;
mod thumb2;

pub const EXC_NMI: u32 = 2;
pub const EXC_HARDFAULT: u32 = 3;
pub const EXC_USAGEFAULT: u32 = 6;
pub const EXC_SVCALL: u32 = 11;
pub const EXC_PENDSV: u32 = 14;
pub const EXC_SYSTICK: u32 = 15;

const SP: usize = 13;
const LR: usize = 14;
const PC: usize = 15;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Step {
    Ok,
    /// In WFI/WFE with nothing to wake it; no cycles were consumed.
    Sleeping,
    /// A BKPT instruction is at PC.
    Bkpt,
    Lockup,
}

/// Why an instruction did not complete normally.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Stop {
    Undef,
    NoCoprocessor,
    BadState,
    DivZero,
    Unaligned,
    Bkpt,
}

pub(crate) type Res = Result<(), Stop>;

pub struct Cpu {
    /// r[13] is the active stack pointer, r[15] the next instruction.
    pub r: [u32; 16],
    pub n: bool,
    pub z: bool,
    pub c: bool,
    pub v: bool,
    pub q: bool,
    it: u8,
    pub ipsr: u32,
    pub primask: bool,
    pub faultmask: bool,
    pub basepri: u8,
    pub control: u32,
    sp_other: u32,
    pub cycles: u64,
    pub sleeping: bool,
    waiting_event: bool,
    pub event: bool,
    pub sev: bool,
    locked: bool,
    pub reset_requested: bool,
    pub fault_pc: u32,
    /// Bit n = exception number n.
    pub pending: u128,
    pub active: u128,
    /// Interrupt line levels, set by the SoC.
    pub irq_lines: u128,
    enable: u128,
    ipr: [u8; 112],
    shpr: [u8; 12],
    pub vtor: u32,
    scr: u32,
    ccr: u32,
    shcsr: u32,
    cfsr: u32,
    hfsr: u32,
    prigroup: u32,
    demcr: u32,
    dwt_ctrl: u32,
    dwt_base: u64,
    exclusive: Option<u32>,
    syst_csr: u32,
    syst_rvr: u32,
    syst_cvr: u32,
    scs_accesses: u32,
    /// Enable Cortex-M33 (ARMv8-M Mainline + FPv5-SP single-precision FPU).
    pub m33: bool,
    pub s: [f32; 32],
    pub fpscr: u32,
    pub cpacr: u32,
    fpccr: u32,
    fpcar: u32,
    fpdscr: u32,
    pub msplim: u32,
    pub psplim: u32,
}

impl Default for Cpu {
    fn default() -> Self {
        Self::new()
    }
}

#[inline]
pub(crate) fn add_with_carry(a: u32, b: u32, carry: bool) -> (u32, bool, bool) {
    let wide = a as u64 + b as u64 + carry as u64;
    let res = wide as u32;
    (res, wide > 0xFFFF_FFFF, ((a ^ res) & (b ^ res)) >> 31 != 0)
}

impl Cpu {
    pub const fn new() -> Self {
        Cpu {
            r: [0; 16],
            n: false,
            z: false,
            c: false,
            v: false,
            q: false,
            it: 0,
            ipsr: 0,
            primask: false,
            faultmask: false,
            basepri: 0,
            control: 0,
            sp_other: 0,
            cycles: 0,
            sleeping: false,
            waiting_event: false,
            event: false,
            sev: false,
            locked: false,
            reset_requested: false,
            fault_pc: 0,
            pending: 0,
            active: 0,
            irq_lines: 0,
            enable: 0xFFFF,
            ipr: [0; 112],
            shpr: [0; 12],
            vtor: 0,
            scr: 0,
            ccr: 0x200,
            shcsr: 0,
            cfsr: 0,
            hfsr: 0,
            prigroup: 0,
            demcr: 0,
            dwt_ctrl: 0,
            dwt_base: 0,
            exclusive: None,
            syst_csr: 0,
            syst_rvr: 0,
            syst_cvr: 0,
            scs_accesses: 0,
            m33: false,
            s: [0.0; 32],
            fpscr: 0,
            cpacr: 0,
            fpccr: 0xC000_0000, // ASPEN | LSPEN
            fpcar: 0,
            fpdscr: 0,
            msplim: 0,
            psplim: 0,
        }
    }

    pub fn reset<B: Bus>(&mut self, bus: &mut B, vector_base: u32) {
        let (cycles, m33) = (self.cycles, self.m33);
        *self = Self::new();
        self.cycles = cycles;
        self.m33 = m33;
        self.vtor = vector_base;
        self.r[SP] = bus.read32(vector_base) & !3;
        self.r[PC] = bus.read32(vector_base.wrapping_add(4)) & !1;
        self.r[LR] = 0xFFFF_FFFF;
    }

    pub fn xpsr(&self) -> u32 {
        (self.n as u32) << 31
            | (self.z as u32) << 30
            | (self.c as u32) << 29
            | (self.v as u32) << 28
            | (self.q as u32) << 27
            | (self.it as u32 & 3) << 25
            | 1 << 24
            | (self.it as u32 >> 2) << 10
            | self.ipsr
    }

    fn set_flags(&mut self, v: u32) {
        self.n = v >> 31 != 0;
        self.z = v >> 30 & 1 != 0;
        self.c = v >> 29 & 1 != 0;
        self.v = v >> 28 & 1 != 0;
        self.q = v >> 27 & 1 != 0;
    }

    #[inline]
    fn using_psp(&self) -> bool {
        self.ipsr == 0 && self.control & 2 != 0
    }
    pub fn msp(&self) -> u32 {
        if self.using_psp() { self.sp_other } else { self.r[SP] }
    }
    pub fn psp(&self) -> u32 {
        if self.using_psp() { self.r[SP] } else { self.sp_other }
    }
    fn set_msp(&mut self, v: u32) {
        if self.using_psp() { self.sp_other = v } else { self.r[SP] = v }
    }
    fn set_psp(&mut self, v: u32) {
        if self.using_psp() { self.r[SP] = v } else { self.sp_other = v }
    }

    // ---- bus access ----

    #[inline]
    pub(crate) fn rd32<B: Bus>(&mut self, bus: &mut B, a: u32) -> u32 {
        if a >> 20 == 0xE00 { self.scs_read(a & !3) } else { bus.read32(a) }
    }
    #[inline]
    pub(crate) fn rd16<B: Bus>(&mut self, bus: &mut B, a: u32) -> u32 {
        if a >> 20 == 0xE00 { self.scs_read(a & !3) >> ((a & 2) * 8) & 0xFFFF } else { bus.read16(a) as u32 }
    }
    #[inline]
    pub(crate) fn rd8<B: Bus>(&mut self, bus: &mut B, a: u32) -> u32 {
        if a >> 20 == 0xE00 { self.scs_read(a & !3) >> ((a & 3) * 8) & 0xFF } else { bus.read8(a) as u32 }
    }
    #[inline]
    pub(crate) fn wr32<B: Bus>(&mut self, bus: &mut B, a: u32, v: u32) {
        if a >> 20 == 0xE00 { self.scs_write(a & !3, v) } else { bus.write32(a, v) }
    }
    #[inline]
    pub(crate) fn wr16<B: Bus>(&mut self, bus: &mut B, a: u32, v: u32) {
        if a >> 20 == 0xE00 {
            self.wr8(bus, a, v & 0xFF);
            self.wr8(bus, a + 1, v >> 8 & 0xFF);
        } else {
            bus.write16(a, v as u16)
        }
    }
    #[inline]
    pub(crate) fn wr8<B: Bus>(&mut self, bus: &mut B, a: u32, v: u32) {
        if a >> 20 != 0xE00 {
            return bus.write8(a, v as u8);
        }
        self.scs_accesses = self.scs_accesses.wrapping_add(1);
        match a {
            0xE000_E400..=0xE000_E46F => self.ipr[(a - 0xE000_E400) as usize] = v as u8 & 0xF0,
            0xE000_ED18..=0xE000_ED23 => self.shpr[(a - 0xE000_ED18) as usize] = v as u8 & 0xF0,
            0xE000_ED28..=0xE000_ED2B => self.cfsr &= !((v & 0xFF) << ((a & 3) * 8)),
            _ => {}
        }
    }
    /// Any alignment, as ordinary loads allow.
    pub(crate) fn rd32u<B: Bus>(&mut self, bus: &mut B, a: u32) -> u32 {
        match a & 3 {
            0 => self.rd32(bus, a),
            2 => self.rd16(bus, a) | self.rd16(bus, a.wrapping_add(2)) << 16,
            _ => (0..4).fold(0, |v, k| v | self.rd8(bus, a.wrapping_add(k)) << (k * 8)),
        }
    }
    pub(crate) fn rd16u<B: Bus>(&mut self, bus: &mut B, a: u32) -> u32 {
        if a & 1 == 0 { self.rd16(bus, a) } else { self.rd8(bus, a) | self.rd8(bus, a.wrapping_add(1)) << 8 }
    }
    pub(crate) fn wr32u<B: Bus>(&mut self, bus: &mut B, a: u32, v: u32) {
        match a & 3 {
            0 => self.wr32(bus, a, v),
            2 => {
                self.wr16(bus, a, v & 0xFFFF);
                self.wr16(bus, a.wrapping_add(2), v >> 16);
            }
            _ => (0..4).for_each(|k| self.wr8(bus, a.wrapping_add(k), v >> (k * 8) & 0xFF)),
        }
    }
    pub(crate) fn wr16u<B: Bus>(&mut self, bus: &mut B, a: u32, v: u32) {
        if a & 1 == 0 {
            self.wr16(bus, a, v & 0xFFFF)
        } else {
            self.wr8(bus, a, v & 0xFF);
            self.wr8(bus, a.wrapping_add(1), v >> 8 & 0xFF);
        }
    }

    fn word(b: &[u8], i: usize) -> u32 {
        (0..4).fold(0, |v, k| v | (b.get(i + k).copied().unwrap_or(0) as u32) << (k * 8))
    }

    /// Side-effect-free read of the System Control Space.
    pub fn scs_peek(&self, a: u32) -> u32 {
        let bank = |v: u128| (v >> 16 >> (a >> 2 & 7).min(3).wrapping_mul(32)) as u32;
        match a {
            0xE000_1000 => self.dwt_ctrl | 0x4000_0000,
            0xE000_1004 => if self.dwt_ctrl & 1 != 0 { self.cycles.wrapping_sub(self.dwt_base) as u32 } else { self.dwt_base as u32 },
            0xE000_E004 => 1,
            0xE000_E010 => self.syst_csr,
            0xE000_E014 => self.syst_rvr,
            0xE000_E018 => self.syst_cvr,
            0xE000_E01C => 0x4000_2328,
            0xE000_E100..=0xE000_E10C | 0xE000_E180..=0xE000_E18C => bank(self.enable),
            0xE000_E200..=0xE000_E20C | 0xE000_E280..=0xE000_E28C => bank(self.pending),
            0xE000_E300..=0xE000_E30C => bank(self.active),
            0xE000_E400..=0xE000_E46C => Self::word(&self.ipr, (a - 0xE000_E400) as usize),
            0xE000_ED00 => if self.m33 { 0x410F_D214 } else { 0x411F_C231 },
            0xE000_ED04 => {
                let mut v = self.ipsr;
                if let Some(e) = self.highest_pending() {
                    v |= e << 12;
                }
                v |= ((self.active & (self.active.wrapping_sub(1)) == 0) as u32) << 11;
                v |= ((self.pending >> EXC_SYSTICK & 1) as u32) << 26 | ((self.pending >> EXC_PENDSV & 1) as u32) << 28;
                v | ((self.pending & self.enable) >> 16 != 0) as u32 * (1 << 22)
            }
            0xE000_ED08 => self.vtor,
            0xE000_ED0C => 0xFA05_0000 | self.prigroup << 8,
            0xE000_ED10 => self.scr,
            0xE000_ED14 => self.ccr,
            0xE000_ED18..=0xE000_ED20 => Self::word(&self.shpr, (a - 0xE000_ED18) as usize),
            0xE000_ED24 => {
                let act = |e: u32, b: u32| ((self.active >> e & 1) as u32) << b;
                self.shcsr | act(6, 3) | act(11, 7) | act(14, 10) | act(15, 11)
            }
            0xE000_ED28 => self.cfsr,
            0xE000_ED2C => self.hfsr,
            0xE000_ED40 => 0x30,
            0xE000_ED44 => 0x200,
            0xE000_ED60 => 0x0110_1110,
            0xE000_ED64 => 0x0211_1000,
            0xE000_ED68 => 0x2111_2231,
            0xE000_ED6C => 0x0111_1110,
            0xE000_ED70 => 0x0131_0132,
            0xE000_ED88 => if self.m33 { self.cpacr } else { 0 },
            0xE000_EDFC => self.demcr,
            0xE000_EF34 => if self.m33 { self.fpccr } else { 0 },
            0xE000_EF38 => if self.m33 { self.fpcar } else { 0 },
            0xE000_EF3C => if self.m33 { self.fpdscr } else { 0 },
            0xE000_EF40 => if self.m33 { 0x1011_0021 } else { 0 }, // MVFR0 (FPv5-SP)
            0xE000_EF44 => if self.m33 { 0x1100_0011 } else { 0 }, // MVFR1
            0xE000_EF48 => if self.m33 { 0x0000_0040 } else { 0 }, // MVFR2
            _ => 0,
        }
    }

    fn scs_read(&mut self, a: u32) -> u32 {
        self.scs_accesses = self.scs_accesses.wrapping_add(1);
        let v = self.scs_peek(a);
        if a == 0xE000_E010 {
            self.syst_csr &= !(1 << 16);
        }
        v
    }

    fn scs_write(&mut self, a: u32, v: u32) {
        self.scs_accesses = self.scs_accesses.wrapping_add(1);
        let bank = (v as u128) << 16 << (a >> 2 & 3) * 32;
        match a {
            0xE000_1000 => {
                if (v ^ self.dwt_ctrl) & 1 != 0 {
                    // While stopped the base holds the count itself.
                    self.dwt_base = self.cycles.wrapping_sub(self.dwt_base);
                }
                self.dwt_ctrl = v & 1;
            }
            0xE000_1004 => {
                self.dwt_base = if self.dwt_ctrl & 1 != 0 { self.cycles.wrapping_sub(v as u64) } else { v as u64 };
            }
            0xE000_E010 => self.syst_csr = self.syst_csr & 1 << 16 | v & 7,
            0xE000_E014 => self.syst_rvr = v & 0xFF_FFFF,
            0xE000_E018 => {
                self.syst_cvr = 0;
                self.syst_csr &= !(1 << 16);
            }
            0xE000_E100..=0xE000_E10C => self.enable |= bank,
            0xE000_E180..=0xE000_E18C => self.enable &= !bank,
            0xE000_E200..=0xE000_E20C => self.pending |= bank,
            0xE000_E280..=0xE000_E28C => self.pending &= !bank,
            0xE000_E400..=0xE000_E46C => {
                for (k, b) in v.to_le_bytes().iter().enumerate() {
                    self.ipr[(a - 0xE000_E400) as usize + k] = b & 0xF0;
                }
            }
            0xE000_ED04 => {
                let mut bit = |b: u32, e: u32, set: bool| {
                    if v >> b & 1 != 0 {
                        if set { self.pending |= 1 << e } else { self.pending &= !(1 << e) }
                    }
                };
                bit(31, EXC_NMI, true);
                bit(28, EXC_PENDSV, true);
                bit(27, EXC_PENDSV, false);
                bit(26, EXC_SYSTICK, true);
                bit(25, EXC_SYSTICK, false);
            }
            0xE000_ED08 => self.vtor = v & 0xFFFF_FF80,
            0xE000_ED0C => {
                if v >> 16 == 0x05FA {
                    self.prigroup = v >> 8 & 7;
                    self.reset_requested |= v & 4 != 0;
                }
            }
            0xE000_ED10 => self.scr = v & 0x16,
            0xE000_ED14 => self.ccr = v & 0x31B,
            0xE000_ED18..=0xE000_ED20 => {
                for (k, b) in v.to_le_bytes().iter().enumerate() {
                    self.shpr[(a - 0xE000_ED18) as usize + k] = b & 0xF0;
                }
            }
            0xE000_ED24 => self.shcsr = v & 0x7_0000,
            0xE000_ED28 => self.cfsr &= !v,
            0xE000_ED2C => self.hfsr &= !v,
            0xE000_ED88 if self.m33 => self.cpacr = v & 0x00F0_FFFF,
            0xE000_EDFC => self.demcr = v,
            0xE000_EF00 => self.pending |= 1 << (16 + (v & 0x7F).min(111)),
            0xE000_EF34 if self.m33 => self.fpccr = (self.fpccr & 0x3FFF_FFFF) | (v & 0xC000_0000),
            0xE000_EF38 if self.m33 => self.fpcar = v & !7,
            0xE000_EF3C if self.m33 => self.fpdscr = v & 0x07C0_0000,
            _ => {}
        }
    }

    // ---- SysTick ----

    #[inline]
    fn systick_advance(&mut self, mut n: u64) {
        if self.syst_csr & 1 == 0 {
            return;
        }
        while n > 0 {
            if self.syst_cvr == 0 {
                self.syst_cvr = self.syst_rvr;
                n -= 1;
                if self.syst_rvr == 0 {
                    return;
                }
            } else if n >= self.syst_cvr as u64 {
                n -= self.syst_cvr as u64;
                self.syst_cvr = 0;
                self.syst_csr |= 1 << 16;
                if self.syst_csr & 2 != 0 {
                    self.pending |= 1 << EXC_SYSTICK;
                }
            } else {
                self.syst_cvr -= n as u32;
                n = 0;
            }
        }
    }

    pub fn locked(&self) -> bool {
        self.locked
    }

    pub fn cycles_until_systick(&self) -> Option<u64> {
        if self.syst_csr & 3 != 3 || self.syst_rvr == 0 {
            return None;
        }
        Some(if self.syst_cvr == 0 { self.syst_rvr as u64 + 1 } else { self.syst_cvr as u64 })
    }

    pub fn advance_idle(&mut self, n: u64) {
        self.cycles += n;
        self.systick_advance(n);
    }

    /// State outside `r[..]` that decides what the next instruction does.
    #[inline]
    pub fn fingerprint(&self) -> [u32; 4] {
        let ctrl = self.primask as u32
            | (self.faultmask as u32) << 1
            | (self.event as u32) << 2
            | (self.exclusive.is_some() as u32) << 3
            | self.control << 4
            | (self.basepri as u32) << 8;
        let mut f = self.scs_accesses;
        if self.m33 && (self.control & 4 != 0) {
            f = f.wrapping_add(self.fpscr);
            for &v in &self.s {
                f = f.rotate_left(3) ^ v.to_bits();
            }
        }
        [self.xpsr(), ctrl, self.sp_other, f]
    }

    // ---- exceptions ----

    fn prio(&self, exc: u32) -> i32 {
        match exc {
            1 => -3,
            2 => -2,
            3 => -1,
            4..=15 => self.shpr[exc as usize - 4] as i32,
            n => self.ipr[(n as usize - 16).min(111)] as i32,
        }
    }

    /// The part of a priority that decides preemption.
    fn group(&self, p: i32) -> i32 {
        if p < 0 { p } else { p & !((2 << self.prigroup) - 1) }
    }

    fn exec_prio(&self) -> i32 {
        let mut p = 256;
        let mut a = self.active;
        while a != 0 {
            p = p.min(self.group(self.prio(a.trailing_zeros())));
            a &= a - 1;
        }
        if self.basepri != 0 {
            p = p.min(self.group(self.basepri as i32));
        }
        if self.primask {
            p = p.min(0);
        }
        if self.faultmask {
            p = p.min(-1);
        }
        p
    }

    fn highest_pending(&self) -> Option<u32> {
        let mut pend = self.pending & self.enable;
        let mut best = None;
        let mut best_p = i32::MAX;
        while pend != 0 {
            let e = pend.trailing_zeros();
            let p = self.prio(e);
            if p < best_p {
                best_p = p;
                best = Some(e);
            }
            pend &= pend - 1;
        }
        best
    }

    fn exception_entry<B: Bus>(&mut self, bus: &mut B, exc: u32) {
        let fp_ext = self.m33 && (self.control & 4 != 0);
        let sp = self.r[SP];
        let frame_size = if fp_ext { 0x68 } else { 0x20 };
        let frame = sp.wrapping_sub(frame_size) & !4;
        let regs = [self.r[0], self.r[1], self.r[2], self.r[3], self.r[12], self.r[LR], self.r[PC], self.xpsr() | (sp & 4) << 7];
        for (i, v) in regs.iter().enumerate() {
            self.wr32(bus, frame.wrapping_add(i as u32 * 4) & !3, *v);
        }
        if fp_ext {
            for i in 0..16 {
                self.wr32(bus, frame.wrapping_add(0x20 + i as u32 * 4) & !3, self.s[i].to_bits());
            }
            self.wr32(bus, frame.wrapping_add(0x60) & !3, self.fpscr);
            self.control &= !4;
        }
        self.r[SP] = frame;
        let base_ret = if self.ipsr != 0 {
            0xFFFF_FFF1
        } else if self.control & 2 != 0 {
            0xFFFF_FFFD
        } else {
            0xFFFF_FFF9
        };
        self.r[LR] = if fp_ext { base_ret & !(1 << 4) } else { base_ret };
        if self.using_psp() {
            core::mem::swap(&mut self.r[SP], &mut self.sp_other);
        }
        self.control &= !2;
        self.ipsr = exc;
        self.it = 0;
        self.exclusive = None;
        self.event = true;
        self.active |= 1 << exc;
        self.pending &= !(1 << exc);
        let vec = self.vtor.wrapping_add(exc * 4);
        self.r[PC] = self.rd32(bus, vec) & !1;
        self.cycles += 12;
        self.systick_advance(12);
    }

    fn exception_return<B: Bus>(&mut self, bus: &mut B, ret: u32) {
        self.active &= !(1u128 << self.ipsr);
        if self.ipsr != EXC_NMI {
            self.faultmask = false;
        }
        self.event = true;
        self.exclusive = None;
        let to_psp = ret & 0xF == 0xD;
        if to_psp {
            core::mem::swap(&mut self.r[SP], &mut self.sp_other);
        }
        let fp_ext = self.m33 && (ret & (1 << 4) == 0);
        let frame = self.r[SP];
        let mut regs = [0u32; 8];
        for (i, slot) in regs.iter_mut().enumerate() {
            *slot = self.rd32(bus, frame.wrapping_add(i as u32 * 4) & !3);
        }
        if fp_ext {
            for i in 0..16 {
                self.s[i] = f32::from_bits(self.rd32(bus, frame.wrapping_add(0x20 + i as u32 * 4) & !3));
            }
            self.fpscr = self.rd32(bus, frame.wrapping_add(0x60) & !3);
            self.control |= 4;
        } else if self.m33 {
            self.control &= !4;
        }
        self.r[..4].copy_from_slice(&regs[..4]);
        self.r[12] = regs[4];
        self.r[LR] = regs[5];
        self.r[PC] = regs[6] & !1;
        let x = regs[7];
        let frame_size = if fp_ext { 0x68 } else { 0x20 };
        self.r[SP] = frame.wrapping_add(frame_size) | x >> 7 & 4;
        self.set_flags(x);
        self.it = (x >> 25 & 3 | (x >> 10 & 0x3F) << 2) as u8;
        self.ipsr = if ret & 8 != 0 { 0 } else { x & 0x1FF };
        if to_psp {
            self.control |= 2;
        }
        self.cycles += 10;
        self.systick_advance(10);
    }

    fn fault(&mut self, pc: u32, s: Stop) -> Step {
        self.fault_pc = pc;
        self.cfsr |= match s {
            Stop::Undef => 1 << 16,
            Stop::BadState => 1 << 17,
            Stop::NoCoprocessor => 1 << 19,
            Stop::Unaligned => 1 << 24,
            _ => 1 << 25,
        };
        let usage = self.shcsr >> 18 & 1 != 0 && self.group(self.prio(EXC_USAGEFAULT)) < self.exec_prio();
        if usage {
            self.pending |= 1 << EXC_USAGEFAULT;
            return Step::Ok;
        }
        if self.exec_prio() <= -1 {
            self.locked = true;
            return Step::Lockup;
        }
        self.hfsr |= 1 << 30;
        self.pending |= 1 << EXC_HARDFAULT;
        Step::Ok
    }

    // ---- execution helpers ----

    #[inline]
    pub(crate) fn set_nz(&mut self, v: u32) {
        self.n = v >> 31 != 0;
        self.z = v == 0;
    }

    /// Register as an operand: PC reads as the instruction address plus 4.
    #[inline]
    pub(crate) fn reg(&self, n: u32, pc: u32) -> u32 {
        if n == 15 { pc.wrapping_add(4) } else { self.r[n as usize] }
    }

    pub(crate) fn cond(&self, c: u32) -> bool {
        let r = match c >> 1 {
            0 => self.z,
            1 => self.c,
            2 => self.n,
            3 => self.v,
            4 => self.c && !self.z,
            5 => self.n == self.v,
            6 => self.n == self.v && !self.z,
            _ => return true,
        };
        r != (c & 1 != 0)
    }

    /// Branch to an address whose bit 0 selects Thumb, or an exception return.
    pub(crate) fn bx<B: Bus>(&mut self, bus: &mut B, to: u32) -> Res {
        if to >> 28 == 0xF && self.ipsr != 0 {
            self.exception_return(bus, to);
            return Ok(());
        }
        self.r[PC] = to & !1;
        self.cycles += 2;
        if to & 1 == 0 {
            return Err(Stop::BadState);
        }
        Ok(())
    }

    pub(crate) fn branch(&mut self, to: u32) {
        self.r[PC] = to & !1;
        self.cycles += 2;
    }

    /// SVC raises its exception at once.
    pub(crate) fn svc(&mut self) {
        self.pending |= 1 << EXC_SVCALL;
    }

    pub fn step<B: Bus>(&mut self, bus: &mut B) -> Step {
        if self.locked {
            return Step::Lockup;
        }
        self.pending |= self.irq_lines & !self.active;
        if self.pending & self.enable != 0 {
            if let Some(e) = self.highest_pending() {
                if self.group(self.prio(e)) < self.exec_prio() {
                    self.sleeping = false;
                    self.exception_entry(bus, e);
                    return Step::Ok;
                }
            }
        }
        if self.sleeping {
            if self.pending & self.enable != 0 || (self.waiting_event && self.event) {
                if self.waiting_event {
                    self.event = false;
                }
                self.sleeping = false;
            } else {
                return Step::Sleeping;
            }
        }
        let pc = self.r[PC];
        let before = self.cycles;
        self.cycles += 1;
        let op = bus.read16(pc) as u32;
        let it = self.it;
        let skip = it != 0 && !self.cond(it as u32 >> 4);
        let wide = op >> 11 >= 0x1D;
        self.r[PC] = pc.wrapping_add(if wide { 4 } else { 2 });
        if it != 0 {
            self.it = if it & 7 == 0 { 0 } else { it & 0xE0 | it << 1 & 0x1F };
        }
        let res = if skip {
            Ok(())
        } else if wide {
            let lo = bus.read16(pc.wrapping_add(2)) as u32;
            self.thumb2(bus, op, lo, pc, it != 0)
        } else {
            self.thumb(bus, op, pc, it != 0)
        };
        self.systick_advance(self.cycles - before);
        match res {
            Ok(()) => Step::Ok,
            Err(Stop::Bkpt) => {
                self.r[PC] = pc;
                self.it = it;
                Step::Bkpt
            }
            Err(s) => {
                // A bad branch target faults at the target, the rest in place.
                if s != Stop::BadState {
                    self.r[PC] = pc;
                    self.it = it;
                }
                self.fault(pc, s)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Ram([u8; 0x2000]);
    impl Bus for Ram {
        fn read8(&mut self, a: u32) -> u8 { self.0.get(a as usize).copied().unwrap_or(0) }
        fn read16(&mut self, a: u32) -> u16 {
            u16::from_le_bytes([self.read8(a), self.read8(a + 1)])
        }
        fn read32(&mut self, a: u32) -> u32 {
            u32::from_le_bytes([self.read8(a), self.read8(a + 1), self.read8(a + 2), self.read8(a + 3)])
        }
        fn write8(&mut self, a: u32, v: u8) { if let Some(p) = self.0.get_mut(a as usize) { *p = v; } }
        fn write16(&mut self, a: u32, v: u16) {
            let b = v.to_le_bytes();
            self.write8(a, b[0]);
            self.write8(a + 1, b[1]);
        }
        fn write32(&mut self, a: u32, v: u32) {
            let b = v.to_le_bytes();
            for i in 0..4 { self.write8(a + i, b[i as usize]); }
        }
    }

    fn write_t2(ram: &mut Ram, addr: u32, h: u16, l: u16) {
        ram.write16(addr, h);
        ram.write16(addr + 2, l);
    }

    #[test]
    fn cortex_m33_dsp_multiply_extend_pkh_and_tt() {
        let mut ram = Ram([0; 0x2000]);
        let mut pc = 0x100u32;
        // SMMUL r3, r0, r1 (0xFB50 0xF301): high 32 bits of (1_000_000 * 0x6666_6667_i32) -> 400_000
        write_t2(&mut ram, pc, 0xFB50, 0xF301); pc += 4;
        // SXTAB r4, r2, r0 (0xFA42 0xF480): r2 + sign_extend8(r0)
        write_t2(&mut ram, pc, 0xFA42, 0xF480); pc += 4;
        // UXTB16 r5, r6 (0xFA3F 0xF586): zero-extend bytes 0 and 2 of r6
        write_t2(&mut ram, pc, 0xFA3F, 0xF586); pc += 4;
        // PKHBT r7, r8, r9, lsl #16 (0xEAC8 0x4709) -> low16(r8) | (low16(r9) << 16)
        write_t2(&mut ram, pc, 0xEAC8, 0x4709); pc += 4;
        // UMAAL r10, r11, r12, r2 (0xFBE_C 0xAB62)
        write_t2(&mut ram, pc, 0xFBEC, 0xAB62); pc += 4;
        // TT r2, r0 (0xE840 0xF200): must NOT execute STREX
        write_t2(&mut ram, pc, 0xE840, 0xF200);

        let mut cpu = Cpu::new();
        cpu.m33 = true;
        cpu.r[PC] = 0x100;
        cpu.r[SP] = 0x1800;
        cpu.r[0] = 0x0000_00FE; // -2 as i8, 254 as i32
        cpu.r[1] = 0x4000_0000; // 2^30 -> (254 * 2^30) >> 32 = 63
        cpu.r[2] = 100;
        cpu.r[6] = 0xAABB_CCDD;
        cpu.r[8] = 0x1111_2222;
        cpu.r[9] = 0x3333_4444;
        cpu.r[10] = 10;
        cpu.r[11] = 20;
        cpu.r[12] = 30;

        for _ in 0..6 {
            assert_eq!(cpu.step(&mut ram), Step::Ok);
            assert_eq!(cpu.cfsr, 0);
        }
        assert_eq!(cpu.r[3], 63);
        assert_eq!(cpu.r[4], 98);
        assert_eq!(cpu.r[5], 0x00BB_00DD);
        assert_eq!(cpu.r[7], 0x4444_2222);
        // UMAAL: 30 * 100 + 10 + 20 = 3030
        assert_eq!(cpu.r[10], 3030);
        assert_eq!(cpu.r[11], 0);
        assert_ne!(cpu.r[2], 0); // TT wrote region attributes
    }
}
