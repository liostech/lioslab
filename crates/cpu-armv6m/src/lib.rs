//! ARMv6-M (Cortex-M0/M0+) interpreter.
//!
//! Covers the full Thumb instruction set of the architecture, the exception
//! model (entry, return, priorities, PRIMASK) and the core's own System
//! Control Space: SysTick, NVIC and the SCB registers firmware touches.
//!
//! Cycle counts follow the Cortex-M0+ approximately (1 for data processing,
//! 2 for loads, stores and taken branches). They are good enough for timing
//! loops to land close to real hardware, not cycle-exact.
#![cfg_attr(not(test), no_std)]

use lio_core::Bus;

pub const EXC_NMI: u32 = 2;
pub const EXC_HARDFAULT: u32 = 3;
pub const EXC_SVCALL: u32 = 11;
pub const EXC_PENDSV: u32 = 14;
pub const EXC_SYSTICK: u32 = 15;

const SP: usize = 13;
const LR: usize = 14;
const PC: usize = 15;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Step {
    Ok,
    /// Core is in WFI/WFE with nothing to wake it. No cycles were consumed;
    /// the caller decides how far to fast-forward.
    Sleeping,
    /// A BKPT instruction is at PC. PC is left pointing at it.
    Bkpt,
    /// Fault while already handling HardFault or NMI. The core is dead until reset.
    Lockup,
}

pub struct Cpu {
    /// r[13] is the active stack pointer, r[15] the address of the next instruction.
    pub r: [u32; 16],
    pub n: bool,
    pub z: bool,
    pub c: bool,
    pub v: bool,
    pub ipsr: u32,
    pub primask: bool,
    pub control: u32,
    /// The stack pointer that is not currently in r[13].
    sp_other: u32,
    pub cycles: u64,
    pub sleeping: bool,
    /// Asleep in WFE rather than WFI: an event also wakes it.
    pub waiting_event: bool,
    /// The event register.
    pub event: bool,
    /// SEV was executed; the SoC clears this and raises `event` on every core.
    pub sev: bool,
    pub locked: bool,
    pub reset_requested: bool,
    /// Address of the last instruction that raised a HardFault.
    pub fault_pc: u32,

    /// Bit n = exception number n (16 + IRQ number for interrupts).
    pub pending: u64,
    pub active: u64,
    /// Level of each external interrupt line, set by the SoC before each step.
    pub irq_lines: u32,
    pub nvic_enable: u32,
    ipr: [u8; 32],
    shpr2: u32,
    shpr3: u32,
    pub vtor: u32,
    scr: u32,
    /// Accesses to the System Control Space so far.
    pub scs_accesses: u32,
    syst_csr: u32,
    syst_rvr: u32,
    syst_cvr: u32,
}

impl Default for Cpu {
    fn default() -> Self {
        Self::new()
    }
}

#[inline]
fn add_with_carry(a: u32, b: u32, carry: bool) -> (u32, bool, bool) {
    let wide = a as u64 + b as u64 + carry as u64;
    let res = wide as u32;
    let c = wide > 0xFFFF_FFFF;
    let v = ((a ^ res) & (b ^ res)) >> 31 != 0;
    (res, c, v)
}

impl Cpu {
    pub const fn new() -> Self {
        Cpu {
            r: [0; 16],
            n: false,
            z: false,
            c: false,
            v: false,
            ipsr: 0,
            primask: false,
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
            nvic_enable: 0,
            ipr: [0; 32],
            shpr2: 0,
            shpr3: 0,
            vtor: 0,
            scr: 0,
            scs_accesses: 0,
            syst_csr: 0,
            syst_rvr: 0,
            syst_cvr: 0,
        }
    }

    /// Reset the core and load SP and PC from the vector table at `vector_base`.
    /// Virtual time (`cycles`) keeps running across resets.
    pub fn reset<B: Bus>(&mut self, bus: &mut B, vector_base: u32) {
        let cycles = self.cycles;
        *self = Self::new();
        self.cycles = cycles;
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
            | 1 << 24
            | self.ipsr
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

    // ---- bus access; the Private Peripheral Bus belongs to the core ----

    #[inline]
    fn rd32<B: Bus>(&mut self, bus: &mut B, a: u32) -> u32 {
        if a >= 0xE000_0000 { self.scs_read(a & !3) } else { bus.read32(a) }
    }
    #[inline]
    fn rd16<B: Bus>(&mut self, bus: &mut B, a: u32) -> u32 {
        if a >= 0xE000_0000 {
            (self.scs_read(a & !3) >> ((a & 2) * 8)) & 0xFFFF
        } else {
            bus.read16(a) as u32
        }
    }
    #[inline]
    fn rd8<B: Bus>(&mut self, bus: &mut B, a: u32) -> u32 {
        if a >= 0xE000_0000 {
            (self.scs_read(a & !3) >> ((a & 3) * 8)) & 0xFF
        } else {
            bus.read8(a) as u32
        }
    }
    #[inline]
    fn wr32<B: Bus>(&mut self, bus: &mut B, a: u32, v: u32) {
        if a >= 0xE000_0000 { self.scs_write(a & !3, v) } else { bus.write32(a, v) }
    }
    #[inline]
    fn wr16<B: Bus>(&mut self, bus: &mut B, a: u32, v: u32) {
        if a < 0xE000_0000 {
            bus.write16(a, v as u16)
        }
    }
    #[inline]
    fn wr8<B: Bus>(&mut self, bus: &mut B, a: u32, v: u32) {
        if a >= 0xE000_0000 {
            // Only the NVIC priority bytes are meaningfully byte-writable.
            if (0xE000_E400..0xE000_E420).contains(&a) {
                self.ipr[(a - 0xE000_E400) as usize] = v as u8 & 0xC0;
            }
        } else {
            bus.write8(a, v as u8)
        }
    }

    /// Side-effect-free read of a core register in the System Control Space.
    pub fn scs_peek(&self, a: u32) -> u32 {
        match a {
            0xE000_E010 => self.syst_csr,
            0xE000_E014 => self.syst_rvr,
            0xE000_E018 => self.syst_cvr,
            0xE000_E01C => 0x4000_0000,
            0xE000_E100 | 0xE000_E180 => self.nvic_enable,
            0xE000_E200 | 0xE000_E280 => (self.pending >> 16) as u32,
            0xE000_E400..=0xE000_E41C => {
                let i = (a - 0xE000_E400) as usize;
                u32::from_le_bytes([self.ipr[i], self.ipr[i + 1], self.ipr[i + 2], self.ipr[i + 3]])
            }
            0xE000_ED00 => 0x410C_C601,
            0xE000_ED04 => {
                let mut v = self.ipsr & 0x1FF;
                if let Some(e) = self.highest_pending() {
                    v |= e << 12;
                }
                if self.pending & (1 << EXC_SYSTICK) != 0 {
                    v |= 1 << 26;
                }
                if self.pending & (1 << EXC_PENDSV) != 0 {
                    v |= 1 << 28;
                }
                if self.pending >> 16 != 0 {
                    v |= 1 << 22;
                }
                v
            }
            0xE000_ED08 => self.vtor,
            0xE000_ED0C => 0xFA05_0000,
            0xE000_ED10 => self.scr,
            0xE000_ED14 => 0x208,
            0xE000_ED1C => self.shpr2,
            0xE000_ED20 => self.shpr3,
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
        match a {
            0xE000_E010 => self.syst_csr = (self.syst_csr & (1 << 16)) | (v & 7),
            0xE000_E014 => self.syst_rvr = v & 0x00FF_FFFF,
            0xE000_E018 => {
                self.syst_cvr = 0;
                self.syst_csr &= !(1 << 16);
            }
            0xE000_E100 => self.nvic_enable |= v,
            0xE000_E180 => self.nvic_enable &= !v,
            0xE000_E200 => self.pending |= (v as u64) << 16,
            0xE000_E280 => self.pending &= !((v as u64) << 16),
            0xE000_E400..=0xE000_E41C => {
                let i = (a - 0xE000_E400) as usize;
                for (k, b) in v.to_le_bytes().iter().enumerate() {
                    self.ipr[i + k] = b & 0xC0;
                }
            }
            0xE000_ED04 => {
                if v & (1 << 31) != 0 {
                    self.pending |= 1 << EXC_NMI;
                }
                if v & (1 << 28) != 0 {
                    self.pending |= 1 << EXC_PENDSV;
                }
                if v & (1 << 27) != 0 {
                    self.pending &= !(1 << EXC_PENDSV);
                }
                if v & (1 << 26) != 0 {
                    self.pending |= 1 << EXC_SYSTICK;
                }
                if v & (1 << 25) != 0 {
                    self.pending &= !(1 << EXC_SYSTICK);
                }
            }
            0xE000_ED08 => self.vtor = v & !0xFF,
            0xE000_ED0C => {
                if v >> 16 == 0x05FA && v & 4 != 0 {
                    self.reset_requested = true;
                }
            }
            0xE000_ED10 => self.scr = v & 0x16,
            0xE000_ED1C => self.shpr2 = v & 0xC000_0000,
            0xE000_ED20 => self.shpr3 = v & 0xC0C0_0000,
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

    /// Cycles until SysTick next raises its exception, if it is going to.
    pub fn cycles_until_systick(&self) -> Option<u64> {
        if self.syst_csr & 3 != 3 || self.syst_rvr == 0 {
            return None;
        }
        Some(if self.syst_cvr == 0 { self.syst_rvr as u64 + 1 } else { self.syst_cvr as u64 })
    }

    /// Let `n` cycles pass without executing anything (used while sleeping).
    pub fn advance_idle(&mut self, n: u64) {
        self.cycles += n;
        self.systick_advance(n);
    }

    /// What the next instructions depend on besides memory.
    #[inline]
    pub fn fingerprint(&self) -> [u32; 4] {
        [self.xpsr(), self.primask as u32 | (self.event as u32) << 1 | self.control << 2, self.sp_other, self.scs_accesses]
    }

    // ---- exceptions ----

    fn prio(&self, exc: u32) -> i32 {
        match exc {
            1 => -3,
            2 => -2,
            3 => -1,
            11 => (self.shpr2 >> 30) as i32,
            14 => ((self.shpr3 >> 22) & 3) as i32,
            15 => (self.shpr3 >> 30) as i32,
            n if n >= 16 => (self.ipr[(n - 16) as usize & 31] >> 6) as i32,
            _ => 0,
        }
    }

    fn exec_prio(&self) -> i32 {
        let mut p = if self.primask { 0 } else { 4 };
        let mut a = self.active;
        while a != 0 {
            let e = a.trailing_zeros();
            p = p.min(self.prio(e));
            a &= a - 1;
        }
        p
    }

    #[inline]
    fn enabled_pending(&self) -> u64 {
        self.pending & (0xFFFF | (self.nvic_enable as u64) << 16)
    }

    /// Asleep with nothing to wake it, given the interrupt lines.
    pub fn parked(&self, irq_lines: u32) -> bool {
        self.sleeping
            && !self.event
            && (self.enabled_pending() | (irq_lines & self.nvic_enable) as u64) == 0
            && self.cycles_until_systick().is_none()
    }

    fn highest_pending(&self) -> Option<u32> {
        let mut pend = self.enabled_pending();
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

    fn exception_to_take(&self) -> Option<u32> {
        let e = self.highest_pending()?;
        if self.prio(e) < self.exec_prio() { Some(e) } else { None }
    }

    fn exception_entry<B: Bus>(&mut self, bus: &mut B, exc: u32) {
        let sp = self.r[SP];
        let frame = sp.wrapping_sub(0x20) & !4;
        let xpsr = self.xpsr() | ((sp & 4) << 7);
        let regs = [self.r[0], self.r[1], self.r[2], self.r[3], self.r[12], self.r[LR], self.r[PC], xpsr];
        for (i, v) in regs.iter().enumerate() {
            self.wr32(bus, frame.wrapping_add(i as u32 * 4), *v);
        }
        self.r[SP] = frame;
        self.r[LR] = if self.ipsr != 0 {
            0xFFFF_FFF1
        } else if self.control & 2 != 0 {
            0xFFFF_FFFD
        } else {
            0xFFFF_FFF9
        };
        if self.using_psp() {
            core::mem::swap(&mut self.r[SP], &mut self.sp_other);
        }
        self.control &= !2;
        self.ipsr = exc;
        self.event = true;
        self.active |= 1 << exc;
        self.pending &= !(1 << exc);
        let vec = self.vtor.wrapping_add(exc * 4);
        self.r[PC] = self.rd32(bus, vec) & !1;
        self.cycles += 15;
        self.systick_advance(15);
    }

    fn exception_return<B: Bus>(&mut self, bus: &mut B, exc_return: u32) {
        self.active &= !(1u64 << self.ipsr);
        self.event = true;
        // Leaving handler mode: r[13] holds MSP right now.
        let to_psp = exc_return & 0xF == 0xD;
        let to_thread = exc_return & 0x8 != 0;
        if to_psp {
            core::mem::swap(&mut self.r[SP], &mut self.sp_other);
        }
        let frame = self.r[SP];
        let mut regs = [0u32; 8];
        for (i, slot) in regs.iter_mut().enumerate() {
            *slot = self.rd32(bus, frame.wrapping_add(i as u32 * 4));
        }
        self.r[0] = regs[0];
        self.r[1] = regs[1];
        self.r[2] = regs[2];
        self.r[3] = regs[3];
        self.r[12] = regs[4];
        self.r[LR] = regs[5];
        self.r[PC] = regs[6] & !1;
        let xpsr = regs[7];
        self.r[SP] = frame.wrapping_add(0x20) | ((xpsr >> 7) & 4);
        self.n = xpsr >> 31 != 0;
        self.z = (xpsr >> 30) & 1 != 0;
        self.c = (xpsr >> 29) & 1 != 0;
        self.v = (xpsr >> 28) & 1 != 0;
        self.ipsr = if to_thread { 0 } else { xpsr & 0x3F };
        if to_psp {
            self.control |= 2;
        }
    }

    fn hard_fault(&mut self, pc: u32) -> Step {
        self.fault_pc = pc;
        if self.active & ((1 << EXC_HARDFAULT) | (1 << EXC_NMI)) != 0 {
            self.locked = true;
            return Step::Lockup;
        }
        self.pending |= 1 << EXC_HARDFAULT;
        Step::Ok
    }

    #[inline]
    fn set_nz(&mut self, v: u32) {
        self.n = v >> 31 != 0;
        self.z = v == 0;
    }

    #[inline]
    fn cond(&self, c: u32) -> bool {
        match c {
            0 => self.z,
            1 => !self.z,
            2 => self.c,
            3 => !self.c,
            4 => self.n,
            5 => !self.n,
            6 => self.v,
            7 => !self.v,
            8 => self.c && !self.z,
            9 => !self.c || self.z,
            10 => self.n == self.v,
            11 => self.n != self.v,
            12 => !self.z && self.n == self.v,
            13 => self.z || self.n != self.v,
            _ => true,
        }
    }

    /// Execute one instruction, or take one pending exception.
    pub fn step<B: Bus>(&mut self, bus: &mut B) -> Step {
        if self.locked {
            return Step::Lockup;
        }
        // Level-sensitive lines pend again as soon as their handler is not active.
        self.pending |= ((self.irq_lines as u64) << 16) & !self.active;

        if self.pending != 0 {
            if let Some(exc) = self.exception_to_take() {
                self.sleeping = false;
                self.exception_entry(bus, exc);
                return Step::Ok;
            }
        }
        if self.sleeping {
            // WFI wakes on any enabled pending interrupt, even when PRIMASK blocks taking it.
            if self.enabled_pending() != 0 || (self.waiting_event && self.event) {
                if self.waiting_event {
                    self.event = false;
                }
                self.sleeping = false;
            } else {
                return Step::Sleeping;
            }
        }

        let pc = self.r[PC];
        let op = bus.read16(pc) as u32;
        let mut next = pc.wrapping_add(2);
        let mut cyc: u64 = 1;
        // `Some(addr)` when the instruction writes PC.
        let mut branch: Option<u32> = None;

        macro_rules! reg {
            ($n:expr) => {{
                let n = $n as usize;
                if n == PC { pc.wrapping_add(4) } else { self.r[n] }
            }};
        }

        match op >> 11 {
            // LSLS / MOVS Rd, Rm
            0b00000 => {
                let imm = (op >> 6) & 31;
                let v = self.r[((op >> 3) & 7) as usize];
                let res = if imm == 0 {
                    v
                } else {
                    self.c = (v >> (32 - imm)) & 1 != 0;
                    v << imm
                };
                self.r[(op & 7) as usize] = res;
                self.set_nz(res);
            }
            // LSRS imm
            0b00001 => {
                let imm = (op >> 6) & 31;
                let v = self.r[((op >> 3) & 7) as usize];
                let res = if imm == 0 {
                    self.c = v >> 31 != 0;
                    0
                } else {
                    self.c = (v >> (imm - 1)) & 1 != 0;
                    v >> imm
                };
                self.r[(op & 7) as usize] = res;
                self.set_nz(res);
            }
            // ASRS imm
            0b00010 => {
                let imm = (op >> 6) & 31;
                let v = self.r[((op >> 3) & 7) as usize];
                let res = if imm == 0 {
                    self.c = v >> 31 != 0;
                    ((v as i32) >> 31) as u32
                } else {
                    self.c = (v >> (imm - 1)) & 1 != 0;
                    ((v as i32) >> imm) as u32
                };
                self.r[(op & 7) as usize] = res;
                self.set_nz(res);
            }
            // ADDS / SUBS, register or 3-bit immediate
            0b00011 => {
                let a = self.r[((op >> 3) & 7) as usize];
                let field = (op >> 6) & 7;
                let b = if op & 0x400 != 0 { field } else { self.r[field as usize] };
                let (res, c, v) =
                    if op & 0x200 != 0 { add_with_carry(a, !b, true) } else { add_with_carry(a, b, false) };
                self.r[(op & 7) as usize] = res;
                self.set_nz(res);
                self.c = c;
                self.v = v;
            }
            // MOVS imm8
            0b00100 => {
                let res = op & 0xFF;
                self.r[((op >> 8) & 7) as usize] = res;
                self.set_nz(res);
            }
            // CMP imm8
            0b00101 => {
                let (res, c, v) = add_with_carry(self.r[((op >> 8) & 7) as usize], !(op & 0xFF), true);
                self.set_nz(res);
                self.c = c;
                self.v = v;
            }
            // ADDS imm8
            0b00110 => {
                let rd = ((op >> 8) & 7) as usize;
                let (res, c, v) = add_with_carry(self.r[rd], op & 0xFF, false);
                self.r[rd] = res;
                self.set_nz(res);
                self.c = c;
                self.v = v;
            }
            // SUBS imm8
            0b00111 => {
                let rd = ((op >> 8) & 7) as usize;
                let (res, c, v) = add_with_carry(self.r[rd], !(op & 0xFF), true);
                self.r[rd] = res;
                self.set_nz(res);
                self.c = c;
                self.v = v;
            }
            0b01000 => {
                if op & 0x400 == 0 {
                    // Data processing, low registers
                    let rd = (op & 7) as usize;
                    let a = self.r[rd];
                    let b = self.r[((op >> 3) & 7) as usize];
                    match (op >> 6) & 0xF {
                        0 => {
                            let res = a & b;
                            self.r[rd] = res;
                            self.set_nz(res);
                        }
                        1 => {
                            let res = a ^ b;
                            self.r[rd] = res;
                            self.set_nz(res);
                        }
                        2 => {
                            let n = b & 0xFF;
                            let res = if n == 0 {
                                a
                            } else if n < 32 {
                                self.c = (a >> (32 - n)) & 1 != 0;
                                a << n
                            } else {
                                self.c = n == 32 && a & 1 != 0;
                                0
                            };
                            self.r[rd] = res;
                            self.set_nz(res);
                        }
                        3 => {
                            let n = b & 0xFF;
                            let res = if n == 0 {
                                a
                            } else if n < 32 {
                                self.c = (a >> (n - 1)) & 1 != 0;
                                a >> n
                            } else {
                                self.c = n == 32 && a >> 31 != 0;
                                0
                            };
                            self.r[rd] = res;
                            self.set_nz(res);
                        }
                        4 => {
                            let n = b & 0xFF;
                            let res = if n == 0 {
                                a
                            } else if n < 32 {
                                self.c = (a >> (n - 1)) & 1 != 0;
                                ((a as i32) >> n) as u32
                            } else {
                                self.c = a >> 31 != 0;
                                ((a as i32) >> 31) as u32
                            };
                            self.r[rd] = res;
                            self.set_nz(res);
                        }
                        5 => {
                            let (res, c, v) = add_with_carry(a, b, self.c);
                            self.r[rd] = res;
                            self.set_nz(res);
                            self.c = c;
                            self.v = v;
                        }
                        6 => {
                            let (res, c, v) = add_with_carry(a, !b, self.c);
                            self.r[rd] = res;
                            self.set_nz(res);
                            self.c = c;
                            self.v = v;
                        }
                        7 => {
                            let n = b & 0xFF;
                            let res = if n == 0 {
                                a
                            } else {
                                let res = a.rotate_right(n & 31);
                                self.c = res >> 31 != 0;
                                res
                            };
                            self.r[rd] = res;
                            self.set_nz(res);
                        }
                        8 => self.set_nz(a & b),
                        9 => {
                            let (res, c, v) = add_with_carry(!b, 0, true);
                            self.r[rd] = res;
                            self.set_nz(res);
                            self.c = c;
                            self.v = v;
                        }
                        10 => {
                            let (res, c, v) = add_with_carry(a, !b, true);
                            self.set_nz(res);
                            self.c = c;
                            self.v = v;
                        }
                        11 => {
                            let (res, c, v) = add_with_carry(a, b, false);
                            self.set_nz(res);
                            self.c = c;
                            self.v = v;
                        }
                        12 => {
                            let res = a | b;
                            self.r[rd] = res;
                            self.set_nz(res);
                        }
                        13 => {
                            let res = a.wrapping_mul(b);
                            self.r[rd] = res;
                            self.set_nz(res);
                        }
                        14 => {
                            let res = a & !b;
                            self.r[rd] = res;
                            self.set_nz(res);
                        }
                        _ => {
                            let res = !b;
                            self.r[rd] = res;
                            self.set_nz(res);
                        }
                    }
                } else {
                    // Special data and branch-exchange, high registers allowed
                    let rd = ((op & 7) | ((op >> 4) & 8)) as usize;
                    let rm = ((op >> 3) & 0xF) as usize;
                    match (op >> 8) & 3 {
                        0 => {
                            let res = reg!(rd).wrapping_add(reg!(rm));
                            if rd == PC {
                                next = res & !1;
                                cyc += 1;
                            } else {
                                self.r[rd] = if rd == SP { res & !3 } else { res };
                            }
                        }
                        1 => {
                            let (res, c, v) = add_with_carry(reg!(rd), !reg!(rm), true);
                            self.set_nz(res);
                            self.c = c;
                            self.v = v;
                        }
                        2 => {
                            let res = reg!(rm);
                            if rd == PC {
                                next = res & !1;
                                cyc += 1;
                            } else {
                                self.r[rd] = if rd == SP { res & !3 } else { res };
                            }
                        }
                        _ => {
                            let target = reg!(rm);
                            if op & 0x80 != 0 {
                                // BLX Rm: never triggers EXC_RETURN, faults if bit 0 == 0
                                if target & 1 == 0 {
                                    return self.hard_fault(pc);
                                }
                                self.r[LR] = next | 1;
                                next = target & !1;
                                cyc += 1;
                            } else {
                                branch = Some(target);
                            }
                        }
                    }
                }
            }
            // LDR Rt, [PC, #imm8]
            0b01001 => {
                let addr = (pc.wrapping_add(4) & !3).wrapping_add((op & 0xFF) << 2);
                self.r[((op >> 8) & 7) as usize] = self.rd32(bus, addr);
                cyc = 2;
            }
            // Load/store with register offset
            0b01010 | 0b01011 => {
                let rt = (op & 7) as usize;
                let addr =
                    self.r[((op >> 3) & 7) as usize].wrapping_add(self.r[((op >> 6) & 7) as usize]);
                match (op >> 9) & 7 {
                    0 => self.wr32(bus, addr, self.r[rt]),
                    1 => self.wr16(bus, addr, self.r[rt]),
                    2 => self.wr8(bus, addr, self.r[rt]),
                    3 => self.r[rt] = self.rd8(bus, addr) as u8 as i8 as i32 as u32,
                    4 => self.r[rt] = self.rd32(bus, addr),
                    5 => self.r[rt] = self.rd16(bus, addr),
                    6 => self.r[rt] = self.rd8(bus, addr),
                    _ => self.r[rt] = self.rd16(bus, addr) as u16 as i16 as i32 as u32,
                }
                cyc = 2;
            }
            // STR / LDR imm5
            0b01100 | 0b01101 => {
                let rt = (op & 7) as usize;
                let addr = self.r[((op >> 3) & 7) as usize].wrapping_add(((op >> 6) & 31) << 2);
                if op & 0x800 != 0 {
                    self.r[rt] = self.rd32(bus, addr);
                } else {
                    self.wr32(bus, addr, self.r[rt]);
                }
                cyc = 2;
            }
            // STRB / LDRB imm5
            0b01110 | 0b01111 => {
                let rt = (op & 7) as usize;
                let addr = self.r[((op >> 3) & 7) as usize].wrapping_add((op >> 6) & 31);
                if op & 0x800 != 0 {
                    self.r[rt] = self.rd8(bus, addr);
                } else {
                    self.wr8(bus, addr, self.r[rt]);
                }
                cyc = 2;
            }
            // STRH / LDRH imm5
            0b10000 | 0b10001 => {
                let rt = (op & 7) as usize;
                let addr = self.r[((op >> 3) & 7) as usize].wrapping_add(((op >> 6) & 31) << 1);
                if op & 0x800 != 0 {
                    self.r[rt] = self.rd16(bus, addr);
                } else {
                    self.wr16(bus, addr, self.r[rt]);
                }
                cyc = 2;
            }
            // STR / LDR SP-relative
            0b10010 | 0b10011 => {
                let rt = ((op >> 8) & 7) as usize;
                let addr = self.r[SP].wrapping_add((op & 0xFF) << 2);
                if op & 0x800 != 0 {
                    self.r[rt] = self.rd32(bus, addr);
                } else {
                    self.wr32(bus, addr, self.r[rt]);
                }
                cyc = 2;
            }
            // ADR
            0b10100 => {
                self.r[((op >> 8) & 7) as usize] =
                    (pc.wrapping_add(4) & !3).wrapping_add((op & 0xFF) << 2);
            }
            // ADD Rd, SP, #imm8
            0b10101 => {
                self.r[((op >> 8) & 7) as usize] = self.r[SP].wrapping_add((op & 0xFF) << 2);
            }
            // Miscellaneous
            0b10110 | 0b10111 => match (op >> 8) & 0xF {
                0 => {
                    let imm = (op & 0x7F) << 2;
                    self.r[SP] = if op & 0x80 != 0 {
                        self.r[SP].wrapping_sub(imm)
                    } else {
                        self.r[SP].wrapping_add(imm)
                    };
                }
                2 => {
                    let v = self.r[((op >> 3) & 7) as usize];
                    self.r[(op & 7) as usize] = match (op >> 6) & 3 {
                        0 => v as u16 as i16 as i32 as u32,
                        1 => v as u8 as i8 as i32 as u32,
                        2 => v & 0xFFFF,
                        _ => v & 0xFF,
                    };
                }
                4 | 5 => {
                    let list = op & 0xFF;
                    let with_lr = op & 0x100 != 0;
                    let count = list.count_ones() + with_lr as u32;
                    let mut addr = self.r[SP].wrapping_sub(count * 4);
                    self.r[SP] = addr;
                    for i in 0..8 {
                        if list & (1 << i) != 0 {
                            self.wr32(bus, addr, self.r[i]);
                            addr = addr.wrapping_add(4);
                        }
                    }
                    if with_lr {
                        self.wr32(bus, addr, self.r[LR]);
                    }
                    cyc = 1 + count as u64;
                }
                6 if op & 0xFFEF == 0xB662 => self.primask = op & 0x10 != 0,
                0xA if (op >> 6) & 3 != 2 => {
                    let v = self.r[((op >> 3) & 7) as usize];
                    self.r[(op & 7) as usize] = match (op >> 6) & 3 {
                        0 => v.swap_bytes(),
                        1 => ((v & 0x00FF_00FF) << 8) | ((v & 0xFF00_FF00) >> 8),
                        _ => (v as u16).swap_bytes() as i16 as i32 as u32,
                    };
                }
                0xC | 0xD => {
                    let list = op & 0xFF;
                    let with_pc = op & 0x100 != 0;
                    let count = list.count_ones() + with_pc as u32;
                    let mut addr = self.r[SP];
                    for i in 0..8 {
                        if list & (1 << i) != 0 {
                            self.r[i] = self.rd32(bus, addr);
                            addr = addr.wrapping_add(4);
                        }
                    }
                    if with_pc {
                        branch = Some(self.rd32(bus, addr));
                        addr = addr.wrapping_add(4);
                    }
                    self.r[SP] = addr;
                    // With the branch's extra cycle, 3 + N.
                    cyc = 1 + count as u64 + with_pc as u64;
                }
                0xE => return Step::Bkpt,
                0xF if op & 0xF == 0 => {
                    match (op >> 4) & 0xF {
                        2 => {
                            if self.event {
                                self.event = false;
                            } else {
                                self.sleeping = true;
                                self.waiting_event = true;
                            }
                            cyc = 2;
                        }
                        3 => {
                            self.sleeping = true;
                            self.waiting_event = false;
                            cyc = 2;
                        }
                        4 => self.sev = true,
                        _ => {} // NOP, YIELD
                    }
                }
                _ => return self.hard_fault(pc),
            },
            // STMIA
            0b11000 => {
                let rn = ((op >> 8) & 7) as usize;
                let list = op & 0xFF;
                let mut addr = self.r[rn];
                for i in 0..8 {
                    if list & (1 << i) != 0 {
                        self.wr32(bus, addr, self.r[i]);
                        addr = addr.wrapping_add(4);
                    }
                }
                self.r[rn] = addr;
                cyc = 1 + list.count_ones() as u64;
            }
            // LDMIA
            0b11001 => {
                let rn = ((op >> 8) & 7) as usize;
                let list = op & 0xFF;
                let mut addr = self.r[rn];
                for i in 0..8 {
                    if list & (1 << i) != 0 {
                        self.r[i] = self.rd32(bus, addr);
                        addr = addr.wrapping_add(4);
                    }
                }
                if list & (1 << rn) == 0 {
                    self.r[rn] = addr;
                }
                cyc = 1 + list.count_ones() as u64;
            }
            // Conditional branch, UDF, SVC
            0b11010 | 0b11011 => match (op >> 8) & 0xF {
                0xE => return self.hard_fault(pc),
                0xF => {
                    if self.prio(EXC_SVCALL) >= self.exec_prio() {
                        return self.hard_fault(pc);
                    }
                    self.pending |= 1 << EXC_SVCALL;
                }
                c => {
                    if self.cond(c) {
                        let off = ((op & 0xFF) as u8 as i8 as i32) << 1;
                        next = pc.wrapping_add(4).wrapping_add(off as u32);
                        cyc = 2;
                    }
                }
            },
            // B
            0b11100 => {
                let off = (((op & 0x7FF) << 21) as i32) >> 20;
                next = pc.wrapping_add(4).wrapping_add(off as u32);
                cyc = 2;
            }
            // 32-bit encodings
            0b11110 => {
                let op2 = bus.read16(pc.wrapping_add(2)) as u32;
                next = pc.wrapping_add(4);
                if op2 & 0xD000 == 0xD000 {
                    // BL
                    let s = (op >> 10) & 1;
                    let i1 = !(((op2 >> 13) & 1) ^ s) & 1;
                    let i2 = !(((op2 >> 11) & 1) ^ s) & 1;
                    let imm = (s << 24) | (i1 << 23) | (i2 << 22) | ((op & 0x3FF) << 12) | ((op2 & 0x7FF) << 1);
                    let off = ((imm << 7) as i32) >> 7;
                    self.r[LR] = next | 1;
                    next = pc.wrapping_add(4).wrapping_add(off as u32);
                    cyc = 3;
                } else if op & 0xFFF0 == 0xF380 && op2 & 0xD000 == 0x8000 {
                    // MSR
                    let val = self.r[(op & 0xF) as usize];
                    match op2 & 0xFF {
                        0..=3 => {
                            self.n = val >> 31 != 0;
                            self.z = (val >> 30) & 1 != 0;
                            self.c = (val >> 29) & 1 != 0;
                            self.v = (val >> 28) & 1 != 0;
                        }
                        8 => self.set_msp(val & !3),
                        9 => self.set_psp(val & !3),
                        16 => self.primask = val & 1 != 0,
                        20 => {
                            if self.ipsr == 0 {
                                if (self.control ^ val) & 2 != 0 {
                                    core::mem::swap(&mut self.r[SP], &mut self.sp_other);
                                }
                                self.control = val & 3;
                            } else {
                                self.control = (self.control & 2) | (val & 1);
                            }
                        }
                        _ => {}
                    }
                    cyc = 3;
                } else if op == 0xF3EF && op2 & 0xD000 == 0x8000 {
                    // MRS
                    let sysm = op2 & 0xFF;
                    let val = match sysm {
                        0..=7 => {
                            let mut v = 0;
                            if sysm & 1 != 0 {
                                v |= self.ipsr;
                            }
                            if sysm & 4 == 0 {
                                v |= self.xpsr() & 0xF000_0000;
                            }
                            v
                        }
                        8 => self.msp(),
                        9 => self.psp(),
                        16 => self.primask as u32,
                        20 => self.control,
                        _ => 0,
                    };
                    self.r[((op2 >> 8) & 0xF) as usize] = val;
                    cyc = 3;
                } else if op == 0xF3BF {
                    // DSB, DMB, ISB
                    cyc = 3;
                } else {
                    return self.hard_fault(pc);
                }
            }
            _ => return self.hard_fault(pc),
        }

        match branch {
            Some(target) => {
                cyc += 1;
                if self.ipsr != 0 && target >> 28 == 0xF {
                    self.exception_return(bus, target);
                } else {
                    self.r[PC] = target & !1;
                }
            }
            None => self.r[PC] = next,
        }
        let cyc = cyc.wrapping_add(bus.take_wait() as i64 as u64);
        self.cycles += cyc;
        self.systick_advance(cyc);
        Step::Ok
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
            u16::from_le_bytes([self.0[a as usize], self.0[a as usize + 1]])
        }
        fn read32(&mut self, a: u32) -> u32 {
            let a = a as usize;
            u32::from_le_bytes([self.0[a], self.0[a + 1], self.0[a + 2], self.0[a + 3]])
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

    /// Vector table at 0 (SP = 0x1000), code at 0x100.
    fn machine(code: &[u16]) -> (Cpu, Ram) {
        let mut ram = Ram(vec![0; 0x2000]);
        ram.write32(0, 0x1000);
        ram.write32(4, 0x101);
        for (i, w) in code.iter().enumerate() {
            ram.write16(0x100 + i as u32 * 2, *w);
        }
        let mut cpu = Cpu::new();
        cpu.reset(&mut ram, 0);
        (cpu, ram)
    }

    fn run(cpu: &mut Cpu, ram: &mut Ram, steps: usize) {
        for _ in 0..steps {
            assert_eq!(cpu.step(ram), Step::Ok);
        }
    }

    #[test]
    fn reset_loads_sp_and_pc() {
        let (cpu, _) = machine(&[]);
        assert_eq!(cpu.r[SP], 0x1000);
        assert_eq!(cpu.r[PC], 0x100);
    }

    #[test]
    fn arithmetic_flags() {
        // movs r0,#1 ; subs r0,#1 ; subs r0,#1 ; movs r1,#0x7f ; lsls r1,r1,#24 ; adds r1,r1,r1
        let (mut cpu, mut ram) = machine(&[0x2001, 0x3801, 0x3801, 0x217F, 0x0609, 0x1849]);
        run(&mut cpu, &mut ram, 2);
        assert!(cpu.z && cpu.c && !cpu.n);
        run(&mut cpu, &mut ram, 1);
        assert_eq!(cpu.r[0], 0xFFFF_FFFF);
        assert!(cpu.n && !cpu.c && !cpu.z);
        run(&mut cpu, &mut ram, 3);
        assert_eq!(cpu.r[1], 0xFE00_0000);
        assert!(cpu.v && cpu.n && !cpu.c);
    }

    #[test]
    fn loop_with_conditional_branch() {
        // movs r0,#0 ; movs r1,#5 ; loop: adds r0,r0,r1 ; subs r1,#1 ; bne loop ; bkpt
        let (mut cpu, mut ram) = machine(&[0x2000, 0x2105, 0x1840, 0x3901, 0xD1FC, 0xBE00]);
        let mut n = 0;
        while cpu.step(&mut ram) == Step::Ok {
            n += 1;
            assert!(n < 100);
        }
        assert_eq!(cpu.r[0], 15);
        assert_eq!(cpu.r[PC], 0x10A);
    }

    #[test]
    fn call_and_return() {
        // 0x100: bl 0x108 ; bkpt ; nop ; 0x108: push {r4,lr} ; movs r4,#7 ; mov r0,r4 ; pop {r4,pc}
        let (mut cpu, mut ram) =
            machine(&[0xF000, 0xF802, 0xBE00, 0xBF00, 0xB510, 0x2407, 0x4620, 0xBD10]);
        cpu.r[4] = 99;
        run(&mut cpu, &mut ram, 5);
        assert_eq!(cpu.step(&mut ram), Step::Bkpt);
        assert_eq!(cpu.r[0], 7);
        assert_eq!(cpu.r[4], 99);
        assert_eq!(cpu.r[SP], 0x1000);
        assert_eq!(cpu.r[PC], 0x104);
    }

    #[test]
    fn literal_load_and_store() {
        // ldr r0,[pc,#4] ; ldr r1,[pc,#8] ; str r0,[r1] ; bkpt ; .word 0xDEADBEEF ; .word 0x800
        let (mut cpu, mut ram) = machine(&[0x4801, 0x4902, 0x6008, 0xBE00, 0xBEEF, 0xDEAD, 0x0800, 0x0000]);
        run(&mut cpu, &mut ram, 3);
        assert_eq!(ram.read32(0x800), 0xDEAD_BEEF);
    }

    #[test]
    fn svc_enters_and_returns_from_handler() {
        // 0x100: movs r0,#1 ; svc 0 ; adds r0,#1 ; bkpt
        // 0x180 handler: adds r0,#10 (stacked r0 is restored on return) ; bx lr
        let (mut cpu, mut ram) = machine(&[0x2001, 0xDF00, 0x3001, 0xBE00]);
        ram.write32(EXC_SVCALL * 4, 0x181);
        ram.write16(0x180, 0x300A);
        ram.write16(0x182, 0x4770);
        run(&mut cpu, &mut ram, 2);
        // Next step takes the exception.
        run(&mut cpu, &mut ram, 1);
        assert_eq!(cpu.ipsr, EXC_SVCALL);
        assert_eq!(cpu.r[PC], 0x180);
        assert_eq!(cpu.r[LR], 0xFFFF_FFF9);
        assert_eq!(cpu.r[SP], 0x1000 - 0x20);
        run(&mut cpu, &mut ram, 2);
        assert_eq!(cpu.ipsr, 0);
        assert_eq!(cpu.r[PC], 0x104);
        assert_eq!(cpu.r[SP], 0x1000);
        assert_eq!(cpu.r[0], 1);
        run(&mut cpu, &mut ram, 1);
        assert_eq!(cpu.r[0], 2);
    }

    #[test]
    fn systick_wakes_wfi() {
        // 0x100: wfi ; b . (0x102)
        let (mut cpu, mut ram) = machine(&[0xBF30, 0xE7FE]);
        ram.write32(EXC_SYSTICK * 4, 0x181);
        ram.write16(0x180, 0x4770);
        cpu.scs_write(0xE000_E014, 99);
        cpu.scs_write(0xE000_E010, 7);
        run(&mut cpu, &mut ram, 1);
        assert_eq!(cpu.step(&mut ram), Step::Sleeping);
        let until = cpu.cycles_until_systick().unwrap();
        cpu.advance_idle(until);
        run(&mut cpu, &mut ram, 1);
        assert_eq!(cpu.ipsr, EXC_SYSTICK);
        assert!(!cpu.sleeping);
    }

    #[test]
    fn primask_blocks_interrupt_until_cleared() {
        // cpsid i ; nop ; cpsie i ; nop
        let (mut cpu, mut ram) = machine(&[0xB672, 0xBF00, 0xB662, 0xBF00]);
        ram.write32((16 + 3) * 4, 0x181);
        ram.write16(0x180, 0x4770);
        cpu.scs_write(0xE000_E100, 1 << 3);
        run(&mut cpu, &mut ram, 1);
        cpu.irq_lines = 1 << 3;
        run(&mut cpu, &mut ram, 1);
        assert_eq!(cpu.ipsr, 0);
        run(&mut cpu, &mut ram, 1);
        run(&mut cpu, &mut ram, 1);
        assert_eq!(cpu.ipsr, 19);
    }

    #[test]
    fn undefined_instruction_raises_hardfault() {
        let (mut cpu, mut ram) = machine(&[0xDE00]);
        ram.write32(EXC_HARDFAULT * 4, 0x181);
        ram.write16(0x180, 0xDE00);
        run(&mut cpu, &mut ram, 2);
        assert_eq!(cpu.ipsr, EXC_HARDFAULT);
        assert_eq!(cpu.fault_pc, 0x100);
        // A second fault inside the HardFault handler is a lockup.
        assert_eq!(cpu.step(&mut ram), Step::Lockup);
    }
}
