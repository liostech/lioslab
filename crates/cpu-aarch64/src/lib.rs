//! ARMv8-A AArch64 interpreter: base instructions, scalar FP, Advanced SIMD,
//! exception levels 0 to 2, stage 1 translation and the generic timer.
//! Roughly a Cortex-A53 without the crypto extension.

#![no_std]

mod mmu;
mod simd;
mod sys;

/// Physical memory and devices. Accesses outside anything return `None`/false
/// and become external aborts.
pub trait Bus {
    /// `size` is 1, 2, 4 or 8.
    fn read(&mut self, pa: u64, size: u32) -> Option<u64>;
    fn write(&mut self, pa: u64, size: u32, val: u64) -> bool;
    fn fetch(&mut self, pa: u64) -> Option<u32>;
    /// The system counter (CNTPCT).
    fn counter(&mut self) -> u64;
    /// One instruction went by; whether the caller wants to look.
    fn tick(&mut self) -> bool;
}

/// Why an instruction did not complete.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Trap {
    Undefined,
    Svc(u16),
    Hvc(u16),
    Smc(u16),
    Brk(u16),
    /// Data abort: address, ISS without WnR, write.
    Data(u64, u32, bool),
    /// Instruction abort: address, fault status.
    Fetch(u64, u32),
    PcAlign,
}

pub type Res<T = ()> = Result<T, Trap>;

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Timer {
    pub ctl: u32,
    pub cval: u64,
}

impl Timer {
    pub fn pending(&self, count: u64) -> bool {
        self.ctl & 1 != 0 && count >= self.cval
    }
    /// The level of the interrupt line.
    pub fn line(&self, count: u64) -> bool {
        self.pending(count) && self.ctl & 2 == 0
    }
}

pub struct Cpu {
    pub x: [u64; 32],
    pub v: [u128; 32],
    pub pc: u64,
    /// Banked stack pointers, index by EL.
    pub sp: [u64; 4],
    pub n: bool,
    pub z: bool,
    pub c: bool,
    pub vf: bool,
    /// D, A, I, F mask bits as in PSTATE bits 9..6.
    pub daif: u32,
    pub el: u8,
    pub spsel: bool,
    pub fpcr: u32,
    pub fpsr: u32,
    pub cycles: u64,
    /// WFI or WFE without a pending wake-up.
    pub sleeping: bool,
    pub waiting_event: bool,
    pub event: bool,
    /// Set when this core executed SEV; the SoC passes it on.
    pub sev: bool,
    /// A timer register was written: interrupt lines are stale.
    pub timers_changed: bool,
    pub id: u32,
    pub irq: bool,
    pub fiq: bool,
    pub cntp: Timer,
    pub cntv: Timer,
    pub cnthp: Timer,
    pub cntvoff: u64,
    pub fault_pc: u64,
    /// An exception vector itself faulted; there is no way forward.
    pub lockup: bool,
    last_vector: u64,
    /// The first unimplemented instruction met.
    pub bad_insn: u32,
    excl: Option<(u64, u32)>,
    sr: sys::SysRegs,
    tlb: mmu::Tlb,
    /// Page of the last fetch and where it is in memory.
    fetch_page: u64,
    fetch_pa: u64,
    /// A broadcast TLB invalidation for the other cores: one page, or all
    /// ones for everything. The SoC takes it.
    pub shootdown: Option<u64>,
    /// Set by everything that changes state besides `x`, the flags and memory.
    pub effect: bool,
    /// Logical immediates met before: encoding, value.
    masks: [(u32, u64); 64],
    /// Leave `burst` after this instruction.
    pub stop: bool,
}

impl Cpu {
    pub const fn new(id: u32) -> Cpu {
        Cpu {
            x: [0; 32],
            v: [0; 32],
            pc: 0,
            sp: [0; 4],
            n: false,
            z: false,
            c: false,
            vf: false,
            daif: 0x3C0,
            el: 2,
            spsel: true,
            fpcr: 0,
            fpsr: 0,
            cycles: 0,
            sleeping: false,
            waiting_event: false,
            event: false,
            sev: false,
            timers_changed: false,
            id,
            irq: false,
            fiq: false,
            cntp: Timer { ctl: 0, cval: 0 },
            cntv: Timer { ctl: 0, cval: 0 },
            cnthp: Timer { ctl: 0, cval: 0 },
            cntvoff: 0,
            fault_pc: 0,
            lockup: false,
            last_vector: u64::MAX,
            bad_insn: 0,
            excl: None,
            sr: sys::SysRegs::new(),
            tlb: mmu::Tlb::new(),
            fetch_page: u64::MAX,
            fetch_pa: 0,
            shootdown: None,
            effect: true,
            masks: [(u32::MAX, 0); 64],
            stop: false,
        }
    }

    pub fn reset(&mut self, pc: u64, el: u8) {
        let (id, cycles) = (self.id, self.cycles);
        *self = Cpu::new(id);
        self.cycles = cycles;
        self.pc = pc;
        self.el = el;
        self.new_space();
    }

    /// Carry out another core's broadcast invalidation.
    pub fn invalidate(&mut self, page: u64) {
        if page == u64::MAX { self.flush_tlb() } else { self.flush_page(page) }
    }

    // ---- registers ----

    /// Register or zero.
    #[inline(always)]
    pub(crate) fn r(&self, n: u32) -> u64 {
        self.x[n as usize & 31]
    }
    #[inline(always)]
    pub(crate) fn set(&mut self, n: u32, v: u64) {
        // Entry 31 stays zero.
        self.x[n as usize & 31] = v;
        self.x[31] = 0;
    }
    #[inline(always)]
    pub(crate) fn set_w(&mut self, n: u32, v: u64, sf: bool) {
        self.set(n, if sf { v } else { v as u32 as u64 });
    }
    #[inline(always)]
    fn sp_index(&self) -> usize {
        if self.spsel { self.el as usize } else { 0 }
    }
    /// Register or stack pointer.
    #[inline(always)]
    pub fn rsp(&self, n: u32) -> u64 {
        if n == 31 { self.sp[self.sp_index()] } else { self.x[n as usize] }
    }
    #[inline(always)]
    pub(crate) fn set_rsp(&mut self, n: u32, v: u64) {
        if n == 31 {
            self.sp[self.sp_index()] = v;
        } else {
            self.x[n as usize] = v;
        }
    }

    pub fn nzcv(&self) -> u32 {
        (self.n as u32) << 31 | (self.z as u32) << 30 | (self.c as u32) << 29 | (self.vf as u32) << 28
    }
    pub fn set_nzcv(&mut self, v: u32) {
        self.n = v >> 31 & 1 != 0;
        self.z = v >> 30 & 1 != 0;
        self.c = v >> 29 & 1 != 0;
        self.vf = v >> 28 & 1 != 0;
    }
    pub fn spsr(&self) -> u32 {
        self.nzcv() | self.daif | (self.el as u32) << 2 | (self.spsel && self.el > 0) as u32
    }

    // ---- execution ----

    /// Execute one instruction or take one exception.
    #[inline(never)]
    pub fn step<B: Bus>(&mut self, bus: &mut B) {
        self.cycles += 1;
        if (self.irq || self.fiq) && self.take_interrupt() {
            return;
        }
        if self.sleeping {
            if self.irq || self.fiq || (self.waiting_event && self.event) {
                self.sleeping = false;
                self.event = false;
            } else {
                return;
            }
        }
        let pc = self.pc;
        let r = match self.fetch(bus, pc) {
            Ok(i) => {
                self.pc = pc.wrapping_add(4);
                self.exec(bus, i, pc)
            }
            Err(t) => Err(t),
        };
        if let Err(t) = r {
            self.pc = pc;
            self.trap(t);
        }
    }

    /// Run up to `max` instructions with interrupt lines as they are, until a
    /// short backward branch (the result says so) or something to look at.
    #[inline]
    pub fn burst<B: Bus>(&mut self, bus: &mut B, max: u64) -> (u64, bool) {
        self.stop = false;
        let mut k = 0;
        if self.irq || self.fiq || self.sleeping {
            self.step(bus);
            bus.tick();
            return (1, false);
        }
        while k < max {
            let pc = self.pc;
            let r = match self.fetch(bus, pc) {
                Ok(i) => {
                    self.pc = pc.wrapping_add(4);
                    self.exec(bus, i, pc)
                }
                Err(t) => Err(t),
            };
            k += 1;
            if let Err(t) = r {
                self.pc = pc;
                self.trap(t);
            }
            if bus.tick() || self.stop {
                break;
            }
            if self.pc <= pc && pc - self.pc < 256 {
                self.cycles += k;
                return (k, true);
            }
        }
        self.cycles += k;
        (k, false)
    }

    #[cold]
    #[inline(never)]
    fn fetch_new_page<B: Bus>(&mut self, bus: &mut B, pc: u64) -> Res {
        if pc & 3 != 0 {
            return Err(Trap::PcAlign);
        }
        self.fetch_pa = self.translate(bus, pc, mmu::EXEC)? & !0xFFF;
        self.fetch_page = pc >> 12;
        Ok(())
    }

    #[inline(always)]
    fn fetch<B: Bus>(&mut self, bus: &mut B, pc: u64) -> Res<u32> {
        if pc >> 12 != self.fetch_page || pc & 3 != 0 {
            self.fetch_new_page(bus, pc)?;
        }
        bus.fetch(self.fetch_pa | pc & 0xFFF).ok_or(Trap::Fetch(pc, 0x10))
    }

    #[inline(always)]
    pub(crate) fn exec<B: Bus>(&mut self, bus: &mut B, i: u32, pc: u64) -> Res {
        match i >> 25 & 15 {
            8 | 9 => self.dp_imm(i, pc),
            10 | 11 => self.branch_sys(bus, i, pc),
            4 | 6 | 12 | 14 => self.load_store(bus, i, pc),
            5 | 13 => self.dp_reg(i),
            7 | 15 => {
                self.effect = true;
                self.fp_simd(i)
            }
            _ => self.undef(i),
        }
    }

    pub(crate) fn undef(&mut self, i: u32) -> Res {
        if self.bad_insn == 0 {
            self.bad_insn = i;
        }
        Err(Trap::Undefined)
    }

    pub(crate) fn cond(&self, c: u32) -> bool {
        let r = match c >> 1 {
            0 => self.z,
            1 => self.c,
            2 => self.n,
            3 => self.vf,
            4 => self.c && !self.z,
            5 => self.n == self.vf,
            6 => self.n == self.vf && !self.z,
            _ => return true,
        };
        r != (c & 1 != 0)
    }

    #[inline(always)]
    fn add(&mut self, a: u64, b: u64, carry: bool, sf: bool, flags: bool) -> u64 {
        if sf {
            let (s, c1) = a.overflowing_add(b);
            let (s, c2) = s.overflowing_add(carry as u64);
            if flags {
                self.n = s >> 63 != 0;
                self.z = s == 0;
                self.c = c1 || c2;
                self.vf = (a ^ s) & (b ^ s) & 1 << 63 != 0;
            }
            s
        } else {
            let (a, b) = (a as u32, b as u32);
            let wide = a as u64 + b as u64 + carry as u64;
            let s = wide as u32;
            if flags {
                self.n = s >> 31 != 0;
                self.z = s == 0;
                self.c = wide >> 32 != 0;
                self.vf = (a ^ s) & (b ^ s) & 1 << 31 != 0;
            }
            s as u64
        }
    }

    fn logic_flags(&mut self, v: u64, sf: bool) {
        self.n = if sf { v >> 63 != 0 } else { v >> 31 & 1 != 0 };
        self.z = if sf { v == 0 } else { v as u32 == 0 };
        self.c = false;
        self.vf = false;
    }

    #[inline(always)]
    fn dp_imm(&mut self, i: u32, pc: u64) -> Res {
        let sf = i >> 31 != 0;
        let (rd, rn) = (i & 31, i >> 5 & 31);
        match i >> 23 & 7 {
            0 | 1 => {
                let imm = ((i as i32) << 8 >> 13 << 2) as i64 | (i >> 29 & 3) as i64;
                let v = if sf { (pc & !0xFFF).wrapping_add((imm << 12) as u64) } else { pc.wrapping_add(imm as u64) };
                self.set(rd, v);
            }
            2 => {
                let imm = ((i >> 10 & 0xFFF) as u64) << if i >> 22 & 1 != 0 { 12 } else { 0 };
                let a = self.rsp(rn);
                let sub = i >> 30 & 1 != 0;
                let flags = i >> 29 & 1 != 0;
                let v = if sub { self.add(a, !imm, true, sf, flags) } else { self.add(a, imm, false, sf, flags) };
                if flags {
                    self.set(rd, v);
                } else {
                    self.set_rsp(rd, if sf { v } else { v as u32 as u64 });
                }
            }
            4 => {
                let key = i >> 10 & 0x1FFF | (sf as u32) << 13;
                let memo = &mut self.masks[key as usize & 63];
                if memo.0 != key {
                    let Some((imm, _)) = bit_masks(i >> 22 & 1, i >> 10 & 63, i >> 16 & 63, true, sf) else {
                        return self.undef(i);
                    };
                    *memo = (key, imm);
                }
                let imm = memo.1;
                let a = self.r(rn);
                match i >> 29 & 3 {
                    0 => self.set_rsp(rd, trim(a & imm, sf)),
                    1 => self.set_rsp(rd, trim(a | imm, sf)),
                    2 => self.set_rsp(rd, trim(a ^ imm, sf)),
                    _ => {
                        let v = trim(a & imm, sf);
                        self.logic_flags(v, sf);
                        self.set(rd, v);
                    }
                }
            }
            5 => {
                let sh = (i >> 21 & 3) * 16;
                if !sf && sh > 16 {
                    return self.undef(i);
                }
                let imm = ((i >> 5 & 0xFFFF) as u64) << sh;
                match i >> 29 & 3 {
                    0 => self.set_w(rd, !imm, sf),
                    2 => self.set(rd, imm),
                    3 => {
                        let v = self.r(rd) & !(0xFFFF << sh) | imm;
                        self.set_w(rd, v, sf);
                    }
                    _ => return self.undef(i),
                }
            }
            6 => {
                let (immr, imms) = (i >> 16 & 63, i >> 10 & 63);
                if (i >> 22 & 1 != 0) != sf || (!sf && (immr | imms) > 31) {
                    return self.undef(i);
                }
                let src = trim(self.r(rn), sf);
                let bits = if sf { 64 } else { 32 };
                // Shifts, extensions, and fields moved out or in.
                let (up, down, len) = if imms >= immr { (0, immr, imms - immr + 1) } else { (bits - immr, 0, imms + 1) };
                let field = src >> down << (64 - len);
                let v = match i >> 29 & 3 {
                    0 => ((field as i64 >> (64 - len)) as u64) << up,
                    1 => {
                        let mask = u64::MAX >> (64 - len) << up;
                        self.r(rd) & !mask | field >> (64 - len) << up
                    }
                    2 => field >> (64 - len) << up,
                    _ => return self.undef(i),
                };
                self.set_w(rd, v, sf);
            }
            7 => {
                let lsb = i >> 10 & 63;
                if i >> 29 & 3 != 0 || i >> 21 & 1 != 0 || (i >> 22 & 1 != 0) != sf {
                    return self.undef(i);
                }
                let (hi, lo) = (self.r(rn), self.r(i >> 16 & 31));
                let v = if sf {
                    if lsb == 0 { lo } else { lo >> lsb | hi << (64 - lsb) }
                } else {
                    if lsb > 31 {
                        return self.undef(i);
                    }
                    ((hi as u32 as u64) << 32 | lo as u32 as u64) >> lsb
                };
                self.set_w(rd, v, sf);
            }
            _ => return self.undef(i),
        }
        Ok(())
    }

    fn dp_reg(&mut self, i: u32) -> Res {
        let sf = i >> 31 != 0;
        let (rd, rn, rm) = (i & 31, i >> 5 & 31, i >> 16 & 31);
        let op = i >> 29 & 3;
        match (i >> 28 & 1, i >> 21 & 15) {
            (0, 0..=7) => {
                // Logical, shifted register.
                let mut b = match shift_reg(self.r(rm), i >> 22 & 3, i >> 10 & 63, sf) {
                    Some(b) => b,
                    None => return self.undef(i),
                };
                if i >> 21 & 1 != 0 {
                    b = !b;
                }
                let a = self.r(rn);
                let v = match op {
                    0 | 3 => a & b,
                    1 => a | b,
                    _ => a ^ b,
                };
                let v = trim(v, sf);
                if op == 3 {
                    self.logic_flags(v, sf);
                }
                self.set(rd, v);
            }
            (0, o) if o & 1 == 0 => {
                // Add/subtract, shifted register.
                if i >> 22 & 3 == 3 {
                    return self.undef(i);
                }
                let Some(b) = shift_reg(self.r(rm), i >> 22 & 3, i >> 10 & 63, sf) else {
                    return self.undef(i);
                };
                let a = self.r(rn);
                let flags = op & 1 != 0;
                let v = if op & 2 != 0 { self.add(a, !b, true, sf, flags) } else { self.add(a, b, false, sf, flags) };
                self.set_w(rd, v, sf);
            }
            (0, _) => {
                // Add/subtract, extended register.
                let sh = i >> 10 & 7;
                if sh > 4 || i >> 22 & 3 != 0 {
                    return self.undef(i);
                }
                let b = extend(self.r(rm), i >> 13 & 7) << sh;
                let a = self.rsp(rn);
                let flags = op & 1 != 0;
                let v = if op & 2 != 0 { self.add(a, !b, true, sf, flags) } else { self.add(a, b, false, sf, flags) };
                if flags {
                    self.set_w(rd, v, sf);
                } else {
                    self.set_rsp(rd, trim(v, sf));
                }
            }
            (1, 0) => {
                if i >> 10 & 63 != 0 {
                    return self.undef(i);
                }
                let (a, mut b) = (self.r(rn), self.r(rm));
                if op & 2 != 0 {
                    b = !b;
                }
                let v = self.add(a, b, self.c, sf, op & 1 != 0);
                self.set_w(rd, v, sf);
            }
            (1, 2) => {
                if op & 1 == 0 || i & 1 << 10 != 0 || i & 1 << 4 != 0 {
                    return self.undef(i);
                }
                if self.cond(i >> 12 & 15) {
                    let b = if i >> 11 & 1 != 0 { rm as u64 } else { self.r(rm) };
                    let a = self.r(rn);
                    if op & 2 != 0 { self.add(a, !b, true, sf, true) } else { self.add(a, b, false, sf, true) };
                } else {
                    self.set_nzcv(i << 28);
                }
            }
            (1, 4) => {
                if op & 1 != 0 || i >> 11 & 1 != 0 {
                    return self.undef(i);
                }
                let v = if self.cond(i >> 12 & 15) {
                    self.r(rn)
                } else {
                    let b = self.r(rm);
                    match (op >> 1, i >> 10 & 1) {
                        (0, 0) => b,
                        (0, _) => b.wrapping_add(1),
                        (_, 0) => !b,
                        _ => b.wrapping_neg(),
                    }
                };
                self.set_w(rd, v, sf);
            }
            (1, 6) if op & 1 != 0 => return self.undef(i),
            (1, 6) if i >> 30 & 1 == 0 => {
                let (a, b) = (trim(self.r(rn), sf), trim(self.r(rm), sf));
                let v = match i >> 10 & 63 {
                    2 => a.checked_div(b).unwrap_or(0),
                    3 => {
                        if sf {
                            (a as i64).checked_div(b as i64).unwrap_or(if b == 0 { 0 } else { i64::MIN }) as u64
                        } else {
                            (a as i32).checked_div(b as i32).unwrap_or(if b == 0 { 0 } else { i32::MIN }) as u64
                        }
                    }
                    k @ 8..=11 => {
                        let n = b as u32 & if sf { 63 } else { 31 };
                        match (k, sf) {
                            (8, true) => a << n,
                            (8, false) => ((a as u32) << n) as u64,
                            (9, _) => a >> n,
                            (10, true) => ((a as i64) >> n) as u64,
                            (10, false) => ((a as i32) >> n) as u64,
                            (_, true) => a.rotate_right(n),
                            _ => (a as u32).rotate_right(n) as u64,
                        }
                    }
                    k @ 16..=23 => {
                        let bytes = 1 << (k & 3);
                        if (bytes == 8) != sf {
                            return self.undef(i);
                        }
                        let poly = if k & 4 != 0 { 0x82F6_3B78 } else { 0xEDB8_8320u32 };
                        let mut crc = a as u32;
                        let m = self.r(rm);
                        for j in 0..bytes {
                            crc ^= (m >> (j * 8)) as u8 as u32;
                            for _ in 0..8 {
                                crc = crc >> 1 ^ if crc & 1 != 0 { poly } else { 0 };
                            }
                        }
                        self.set(rd, crc as u64);
                        return Ok(());
                    }
                    _ => return self.undef(i),
                };
                self.set_w(rd, v, sf);
            }
            (1, 6) => {
                let a = trim(self.r(rn), sf);
                if rm != 0 {
                    return self.undef(i);
                }
                let v = match i >> 10 & 63 {
                    0 => if sf { a.reverse_bits() } else { (a as u32).reverse_bits() as u64 },
                    1 => {
                        let r = (a & 0xFF00_FF00_FF00_FF00) >> 8 | (a & 0x00FF_00FF_00FF_00FF) << 8;
                        trim(r, sf)
                    }
                    2 => if sf {
                        (a.swap_bytes()).rotate_left(32)
                    } else {
                        (a as u32).swap_bytes() as u64
                    },
                    3 if sf => a.swap_bytes(),
                    4 => if sf { a.leading_zeros() as u64 } else { (a as u32).leading_zeros() as u64 },
                    5 => if sf {
                        ((a ^ ((a as i64) >> 1) as u64) << 1 | 1).leading_zeros() as u64
                    } else {
                        let a = a as u32;
                        ((a ^ ((a as i32) >> 1) as u32) << 1 | 1).leading_zeros() as u64
                    },
                    _ => return self.undef(i),
                };
                self.set(rd, v);
            }
            (1, 8..=15) => {
                if op != 0 {
                    return self.undef(i);
                }
                let ra = self.r(i >> 10 & 31);
                let neg = i >> 15 & 1 != 0;
                let (a, b) = (self.r(rn), self.r(rm));
                let (a32, b32) = (a as u32, b as u32);
                let signed = (a32 as i32 as i64).wrapping_mul(b32 as i32 as i64) as u64;
                let unsigned = a32 as u64 * b32 as u64;
                let acc = |p: u64| if neg { ra.wrapping_sub(p) } else { ra.wrapping_add(p) };
                let v = match i >> 21 & 7 {
                    0 => acc(a.wrapping_mul(b)),
                    1 if sf => acc(signed),
                    2 if sf && !neg => ((a as i64 as i128 * b as i64 as i128) >> 64) as u64,
                    5 if sf => acc(unsigned),
                    6 if sf && !neg => ((a as u128 * b as u128) >> 64) as u64,
                    _ => return self.undef(i),
                };
                self.set_w(rd, v, sf);
            }
            _ => return self.undef(i),
        }
        Ok(())
    }

    fn branch_sys<B: Bus>(&mut self, bus: &mut B, i: u32, pc: u64) -> Res {
        let imm19 = ((i as i32) << 8 >> 13 << 2) as i64 as u64;
        match i >> 29 {
            0 | 4 => {
                if i >> 31 != 0 {
                    self.x[30] = pc.wrapping_add(4);
                }
                self.pc = pc.wrapping_add(((i as i32) << 6 >> 4) as i64 as u64);
            }
            1 | 5 => {
                let sf = i >> 31 != 0;
                let (taken, off) = if i >> 25 & 1 == 0 {
                    ((trim(self.r(i & 31), sf) == 0) != (i >> 24 & 1 != 0), imm19)
                } else {
                    let bit = (i >> 31) << 5 | i >> 19 & 31;
                    ((self.r(i & 31) >> bit & 1 == 0) != (i >> 24 & 1 != 0), ((i as i32) << 13 >> 18 << 2) as i64 as u64)
                };
                if taken {
                    self.pc = pc.wrapping_add(off);
                }
            }
            2 => {
                if i >> 24 & 3 != 0 || i & 16 != 0 {
                    return self.undef(i);
                }
                if self.cond(i & 15) {
                    self.pc = pc.wrapping_add(imm19);
                }
            }
            6 => match i >> 24 & 3 {
                0 => {
                    let imm = (i >> 5) as u16;
                    return Err(match (i >> 21 & 7, i & 31) {
                        (0, 1) if self.el < 3 => Trap::Svc(imm),
                        (0, 2) if self.el > 0 => Trap::Hvc(imm),
                        (0, 3) if self.el > 0 => Trap::Smc(imm),
                        (1, 0) => Trap::Brk(imm),
                        _ => return self.undef(i),
                    });
                }
                1 => return self.system(bus, i),
                2 | 3 => {
                    let rn = i >> 5 & 31;
                    let target = self.r(rn);
                    match i >> 21 & 15 {
                        0 if i >> 10 & 63 == 0 => self.pc = target,
                        1 if i >> 10 & 63 == 0 => {
                            self.x[30] = pc.wrapping_add(4);
                            self.pc = target;
                        }
                        2 if i >> 10 & 63 == 0 => self.pc = target,
                        4 if self.el > 0 => self.eret(),
                        _ => return self.undef(i),
                    }
                }
                _ => return self.undef(i),
            },
            _ => return self.undef(i),
        }
        Ok(())
    }

    // ---- memory ----

    #[inline]
    pub(crate) fn ld<B: Bus>(&mut self, bus: &mut B, va: u64, size: u32) -> Res<u64> {
        if (va & 0xFFF) + size as u64 > 0x1000 {
            let mut v = 0;
            for k in 0..size as u64 {
                let a = va.wrapping_add(k);
                let pa = self.translate(bus, a, mmu::READ)?;
                v |= bus.read(pa, 1).ok_or(Trap::Data(a, 0x10, false))? << (k * 8);
            }
            return Ok(v);
        }
        let pa = self.translate(bus, va, mmu::READ)?;
        bus.read(pa, size).ok_or(Trap::Data(va, 0x10, false))
    }

    #[inline]
    pub(crate) fn st<B: Bus>(&mut self, bus: &mut B, va: u64, size: u32, val: u64) -> Res {
        if (va & 0xFFF) + size as u64 > 0x1000 {
            for k in 0..size as u64 {
                let a = va.wrapping_add(k);
                let pa = self.translate(bus, a, mmu::WRITE)?;
                if !bus.write(pa, 1, val >> (k * 8) & 0xFF) {
                    return Err(Trap::Data(a, 0x10, true));
                }
            }
            return Ok(());
        }
        let pa = self.translate(bus, va, mmu::WRITE)?;
        if bus.write(pa, size, val) { Ok(()) } else { Err(Trap::Data(va, 0x10, true)) }
    }

    pub(crate) fn ld_v<B: Bus>(&mut self, bus: &mut B, va: u64, size: u32) -> Res<u128> {
        if size == 16 {
            let lo = self.ld(bus, va, 8)?;
            return Ok(lo as u128 | (self.ld(bus, va.wrapping_add(8), 8)? as u128) << 64);
        }
        Ok(self.ld(bus, va, size)? as u128)
    }

    pub(crate) fn st_v<B: Bus>(&mut self, bus: &mut B, va: u64, size: u32, v: u128) -> Res {
        if size == 16 {
            self.st(bus, va, 8, v as u64)?;
            return self.st(bus, va.wrapping_add(8), 8, (v >> 64) as u64);
        }
        self.st(bus, va, size, v as u64)
    }

    fn load_store<B: Bus>(&mut self, bus: &mut B, i: u32, pc: u64) -> Res {
        let (rt, rn) = (i & 31, i >> 5 & 31);
        let size = i >> 30;
        let vector = i >> 26 & 1 != 0;
        self.effect |= vector;
        match (i >> 28 & 3, i >> 24 & 3) {
            (0, 0) if !vector => self.exclusive(bus, i),
            (0, 0 | 1) => self.simd_load_store(bus, i),
            (1, 0) => {
                let va = pc.wrapping_add(((i as i32) << 8 >> 13 << 2) as i64 as u64);
                if vector {
                    if size == 3 {
                        return self.undef(i);
                    }
                    self.v[rt as usize] = self.ld_v(bus, va, 4 << size)?;
                } else {
                    match size {
                        0 => {
                            let v = self.ld(bus, va, 4)?;
                            self.set(rt, v);
                        }
                        1 => {
                            let v = self.ld(bus, va, 8)?;
                            self.set(rt, v);
                        }
                        2 => {
                            let v = self.ld(bus, va, 4)? as i32 as i64 as u64;
                            self.set(rt, v);
                        }
                        _ => {}
                    }
                }
                Ok(())
            }
            (2, _) => {
                // Pairs.
                let rt2 = i >> 10 & 31;
                let load = i >> 22 & 1 != 0;
                let mode = i >> 23 & 3;
                let bytes: u32 = match (vector, size) {
                    (true, 0..=2) => 4 << size,
                    (false, 0 | 1) => 4,
                    (false, 2) => 8,
                    _ => return self.undef(i),
                };
                if !vector && size == 1 && (!load || mode == 0) {
                    return self.undef(i);
                }
                let off = (((i as i32) << 10 >> 25) as i64 * bytes as i64) as u64;
                let base = self.rsp(rn);
                let va = if mode == 1 { base } else { base.wrapping_add(off) };
                let va2 = va.wrapping_add(bytes as u64);
                if vector {
                    if load {
                        let a = self.ld_v(bus, va, bytes)?;
                        let b = self.ld_v(bus, va2, bytes)?;
                        self.v[rt as usize] = a;
                        self.v[rt2 as usize] = b;
                    } else {
                        self.st_v(bus, va, bytes, self.v[rt as usize])?;
                        self.st_v(bus, va2, bytes, self.v[rt2 as usize])?;
                    }
                } else if load {
                    let mut a = self.ld(bus, va, bytes)?;
                    let mut b = self.ld(bus, va2, bytes)?;
                    if size == 1 {
                        a = a as i32 as i64 as u64;
                        b = b as i32 as i64 as u64;
                    }
                    self.set(rt, a);
                    self.set(rt2, b);
                } else {
                    self.st(bus, va, bytes, self.r(rt))?;
                    self.st(bus, va2, bytes, self.r(rt2))?;
                }
                if mode & 1 != 0 {
                    self.set_rsp(rn, base.wrapping_add(off));
                }
                Ok(())
            }
            (3, 0) if i >> 21 & 1 != 0 => {
                if i >> 10 & 3 != 2 || i >> 14 & 1 == 0 {
                    return self.undef(i);
                }
                let opc = i >> 22 & 3;
                let scale = if vector && opc & 2 != 0 { 4 } else { size };
                let off = extend(self.r(i >> 16 & 31), i >> 13 & 7) << if i >> 12 & 1 != 0 { scale } else { 0 };
                let va = self.rsp(rn).wrapping_add(off);
                self.transfer(bus, i, va)
            }
            (3, 0) => {
                let off = ((i as i32) << 11 >> 23) as i64 as u64;
                let base = self.rsp(rn);
                let mode = i >> 10 & 3;
                let va = if mode == 1 { base } else { base.wrapping_add(off) };
                if mode == 2 && vector {
                    return self.undef(i);
                }
                self.transfer(bus, i, va)?;
                if mode & 1 != 0 {
                    self.set_rsp(rn, base.wrapping_add(off));
                }
                Ok(())
            }
            (3, 1) => {
                let opc = i >> 22 & 3;
                let scale = if vector && opc & 2 != 0 { 4 } else { size };
                let va = self.rsp(rn).wrapping_add(((i >> 10 & 0xFFF) as u64) << scale);
                self.transfer(bus, i, va)
            }
            _ => self.undef(i),
        }
    }

    #[inline]
    fn transfer<B: Bus>(&mut self, bus: &mut B, i: u32, va: u64) -> Res {
        let rt = i & 31;
        let size = i >> 30;
        let opc = i >> 22 & 3;
        if i >> 26 & 1 != 0 {
            let bytes = if opc & 2 != 0 {
                if size != 0 {
                    return self.undef(i);
                }
                16
            } else {
                1 << size
            };
            if opc & 1 != 0 {
                self.v[rt as usize] = self.ld_v(bus, va, bytes)?;
            } else {
                self.st_v(bus, va, bytes, self.v[rt as usize])?;
            }
            return Ok(());
        }
        let bytes = 1 << size;
        match opc {
            0 => self.st(bus, va, bytes, self.r(rt)),
            1 => {
                let v = self.ld(bus, va, bytes)?;
                self.set(rt, v);
                Ok(())
            }
            _ if size == 3 => if opc == 2 { Ok(()) } else { self.undef(i) },
            _ => {
                if opc == 3 && size == 2 {
                    return self.undef(i);
                }
                let v = self.ld(bus, va, bytes)?;
                let v = match size {
                    0 => v as i8 as i64 as u64,
                    1 => v as i16 as i64 as u64,
                    _ => v as i32 as i64 as u64,
                };
                self.set_w(rt, v, opc == 2);
                Ok(())
            }
        }
    }

    fn exclusive<B: Bus>(&mut self, bus: &mut B, i: u32) -> Res {
        let (rt, rn, rt2, rs) = (i & 31, i >> 5 & 31, i >> 10 & 31, i >> 16 & 31);
        let bytes = 1u32 << (i >> 30);
        let va = self.rsp(rn);
        let load = i >> 22 & 1 != 0;
        let pair = i >> 21 & 1 != 0;
        if va & (bytes as u64 * if pair { 2 } else { 1 } - 1) != 0 {
            return Err(Trap::Data(va, 0x21, !load));
        }
        if i >> 23 & 1 != 0 {
            if pair {
                return self.undef(i);
            }
            return if load {
                let v = self.ld(bus, va, bytes)?;
                self.set(rt, v);
                Ok(())
            } else {
                self.st(bus, va, bytes, self.r(rt))
            };
        }
        if pair && bytes < 4 {
            return self.undef(i);
        }
        if load {
            let pa = self.translate(bus, va, mmu::READ)?;
            let v = self.ld(bus, va, bytes)?;
            if pair {
                let w = self.ld(bus, va + bytes as u64, bytes)?;
                self.set(rt2, w);
            }
            self.set(rt, v);
            self.excl = Some((pa, bytes << pair as u32));
        } else {
            let pa = self.translate(bus, va, mmu::WRITE)?;
            let ok = self.excl.take() == Some((pa, bytes << pair as u32));
            if ok {
                self.st(bus, va, bytes, self.r(rt))?;
                if pair {
                    self.st(bus, va + bytes as u64, bytes, self.r(rt2))?;
                }
            }
            self.set(rs, !ok as u64);
        }
        Ok(())
    }

    /// Another core wrote; its SoC calls this to break our reservation.
    /// Someone else wrote to the reserved location, which also is an event.
    pub fn clear_exclusive(&mut self) {
        if self.excl.take().is_some() {
            self.event = true;
        }
    }

    /// Where the open reservation is, if any.
    pub fn reservation(&self) -> Option<u64> {
        self.excl.map(|e| e.0)
    }
}

#[inline(always)]
pub(crate) fn trim(v: u64, sf: bool) -> u64 {
    if sf { v } else { v as u32 as u64 }
}

#[inline]
fn shift_reg(v: u64, kind: u32, n: u32, sf: bool) -> Option<u64> {
    if sf {
        return Some(match kind {
            0 => v << n,
            1 => v >> n,
            2 => ((v as i64) >> n) as u64,
            _ => v.rotate_right(n),
        });
    }
    if n > 31 {
        return None;
    }
    let v = v as u32;
    Some(match kind {
        0 => v << n,
        1 => v >> n,
        2 => ((v as i32) >> n) as u32,
        _ => v.rotate_right(n),
    } as u64)
}

#[inline]
fn extend(v: u64, kind: u32) -> u64 {
    match kind {
        0 => v as u8 as u64,
        1 => v as u16 as u64,
        2 => v as u32 as u64,
        4 => v as i8 as i64 as u64,
        5 => v as i16 as i64 as u64,
        6 => v as i32 as i64 as u64,
        _ => v,
    }
}

/// DecodeBitMasks of the architecture manual: (wmask, tmask).
fn bit_masks(n: u32, imms: u32, immr: u32, immediate: bool, sf: bool) -> Option<(u64, u64)> {
    if !sf && n != 0 {
        return None;
    }
    let key = n << 6 | !imms & 63;
    if key < 2 {
        return None;
    }
    let len = 31 - key.leading_zeros();
    let levels = (1 << len) - 1;
    if immediate && imms & levels == levels {
        return None;
    }
    let s = imms & levels;
    let r = immr & levels;
    let d = s.wrapping_sub(r) & levels;
    let esize = 1u32 << len;
    let ones = |k: u32| if k >= 64 { u64::MAX } else { (1 << k) - 1 };
    let welem = ones(s + 1);
    let telem = ones(d + 1);
    let emask = ones(esize);
    let rot = if r == 0 { welem } else { (welem >> r | welem << (esize - r)) & emask };
    let rep = |mut e: u64| {
        let mut w = esize;
        while w < 64 {
            e |= e << w;
            w *= 2;
        }
        e
    };
    Some((trim(rep(rot), sf), trim(rep(telem), sf)))
}

#[cfg(test)]
mod tests;
