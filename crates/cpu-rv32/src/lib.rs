//! RV32IMAC interpreter with machine and user mode, as found in the ESP32-C
//! series. Interrupt routing is the SoC's business: it hands the core at most
//! one interrupt at a time through `Cpu::irq`.
//!
//! Cycle counts are approximate: 1 per instruction, plus a little for memory
//! access, taken branches and division.
#![cfg_attr(not(test), no_std)]

use lio_core::gear::Gear;
use lio_core::Bus;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Step {
    Ok,
    /// In WFI with no interrupt to wake it. No cycles consumed.
    Sleeping,
    /// EBREAK or a fault with no handler installed (`mtvec` is zero).
    Bkpt,
}

pub const CAUSE_ILLEGAL: u32 = 2;
pub const CAUSE_BREAK: u32 = 3;
pub const CAUSE_ECALL_U: u32 = 8;
pub const CAUSE_ECALL_M: u32 = 11;

const MSTATUS_MIE: u32 = 1 << 3;
const MSTATUS_MPIE: u32 = 1 << 7;
const MSTATUS_MPP: u32 = 3 << 11;

pub struct Cpu {
    pub x: [u32; 32],
    pub pc: u32,
    pub cycles: u64,
    pub sleeping: bool,
    pub machine: bool,
    pub mstatus: u32,
    pub mtvec: u32,
    pub mscratch: u32,
    pub mepc: u32,
    pub mcause: u32,
    pub mtval: u32,
    pub mie: u32,
    mcounteren: u32,
    pub hartid: u32,
    pub gear: Gear,
    /// Interrupt number the SoC wants taken.
    pub irq: Option<u32>,
    /// Address of the last synchronous trap, and how many there were.
    pub fault_pc: u32,
    pub trap_count: u32,
    reservation: Option<u32>,
    /// CSRs without behaviour (PMP, triggers, vendor registers).
    misc: [u32; 64],
    misc_id: [u16; 64],
    misc_n: usize,
    /// GPIO CSRs of the ESP32-C series: output enable and output value.
    pub gpio_csr: [u32; 2],
    /// Enable RV32F single-precision hardware floating-point extension (ESP32-P4).
    pub has_f: bool,
    pub f: [f32; 32],
    pub fcsr: u32,
}

impl Cpu {
    pub const fn new() -> Self {
        Cpu {
            x: [0; 32],
            pc: 0,
            cycles: 0,
            sleeping: false,
            machine: true,
            mstatus: MSTATUS_MPP,
            mtvec: 0,
            mscratch: 0,
            mepc: 0,
            mcause: 0,
            mtval: 0,
            mie: 0,
            mcounteren: 0,
            hartid: 0,
            gear: Gear::new(),
            irq: None,
            fault_pc: 0,
            trap_count: 0,
            reservation: None,
            misc: [0; 64],
            misc_id: [0; 64],
            misc_n: 0,
            gpio_csr: [0; 2],
            has_f: false,
            f: [0.0; 32],
            fcsr: 0,
        }
    }

    pub fn reset(&mut self, pc: u32) {
        build_table();
        let (cycles, hartid, gear, has_f) = (self.cycles, self.hartid, self.gear, self.has_f);
        *self = Cpu::new();
        self.cycles = cycles;
        self.hartid = hartid;
        self.gear = gear;
        self.has_f = has_f;
        if has_f {
            // Set mstatus.FS = Initial (01) when RV32F is present
            self.mstatus |= 1 << 13;
        }
        self.pc = pc;
    }

    #[inline]
    fn fp_enabled(&self) -> bool {
        self.has_f && ((self.mstatus >> 13) & 3) != 0
    }

    #[inline]
    fn resolve_rm(&self, f3: u32) -> Option<u32> {
        let rm = if f3 == 7 { (self.fcsr >> 5) & 7 } else { f3 };
        if rm < 5 { Some(rm) } else { None }
    }

    fn csr_read(&mut self, n: u32) -> Option<u32> {
        Some(match n {
            0x001 | 0x002 | 0x003 => {
                if !self.fp_enabled() {
                    return None;
                }
                match n {
                    0x001 => self.fcsr & 0x1F,
                    0x002 => (self.fcsr >> 5) & 7,
                    _ => self.fcsr & 0xFF,
                }
            }
            0x300 => {
                let sd = if self.has_f && ((self.mstatus >> 13) & 3) == 3 { 0x8000_0000 } else { 0 };
                self.mstatus | sd
            }
            0x301 => if self.has_f { 0x4010_1125 } else { 0x4010_1105 }, // RV32IMA(F)C + U
            0x304 => self.mie,
            0x305 => self.mtvec,
            0x306 => self.mcounteren,
            0x340 => self.mscratch,
            0x341 => self.mepc,
            0x342 => self.mcause,
            0x343 => self.mtval,
            0x344 => self.irq.and_then(|n| 1u32.checked_shl(n)).unwrap_or(0),
            0xB00 | 0xB02 | 0xC00 | 0xC02 | 0x7E2 | 0x802 => self.gear.core_at(self.cycles) as u32,
            0xB80 | 0xB82 | 0xC80 | 0xC82 => (self.gear.core_at(self.cycles) >> 32) as u32,
            0xF11 => 0x612,
            0xF12 => 0x8000_0001,
            0xF13 => 1,
            0xF14 => self.hartid,
            0x803 => self.gpio_csr[0],
            0x805 => self.gpio_csr[1],
            _ => match self.misc_slot(n) {
                Some(i) => self.misc[i],
                None => 0,
            },
        })
    }

    fn misc_slot(&mut self, n: u32) -> Option<usize> {
        if let Some(i) = self.misc_id[..self.misc_n].iter().position(|&id| id as u32 == n) {
            return Some(i);
        }
        if self.misc_n == self.misc.len() {
            return None;
        }
        self.misc_id[self.misc_n] = n as u16;
        self.misc_n += 1;
        Some(self.misc_n - 1)
    }

    /// False if the CSR is read-only or unavailable.
    fn csr_write(&mut self, n: u32, v: u32) -> bool {
        match n {
            0x001 | 0x002 | 0x003 => {
                if !self.fp_enabled() {
                    return false;
                }
                match n {
                    0x001 => self.fcsr = (self.fcsr & !0x1F) | (v & 0x1F),
                    0x002 => self.fcsr = (self.fcsr & !0xE0) | ((v & 7) << 5),
                    _ => self.fcsr = v & 0xFF,
                }
                self.mstatus |= 3 << 13;
            }
            0x300 => self.mstatus = v & if self.has_f { 0x0020_7888 } else { 0x0020_1888 },
            0x304 => self.mie = v,
            0x305 => self.mtvec = v,
            0x306 => self.mcounteren = v,
            0x340 => self.mscratch = v,
            0x341 => self.mepc = v & !1,
            0x342 => self.mcause = v,
            0x343 => self.mtval = v,
            0x803 => self.gpio_csr[0] = v,
            0x805 => self.gpio_csr[1] = v,
            0xC00..=0xFFF => return false,
            0x7E2 | 0xB00 | 0xB02 => {}
            _ => {
                if let Some(i) = self.misc_slot(n) {
                    self.misc[i] = v;
                }
            }
        }
        true
    }

    /// Enter a trap handler. `pc` is what `mepc` receives.
    fn trap(&mut self, cause: u32, pc: u32, tval: u32) {
        self.mepc = pc;
        self.mcause = cause;
        self.mtval = tval;
        let mie = self.mstatus & MSTATUS_MIE != 0;
        self.mstatus &= !(MSTATUS_MIE | MSTATUS_MPIE | MSTATUS_MPP);
        if mie {
            self.mstatus |= MSTATUS_MPIE;
        }
        if self.machine {
            self.mstatus |= MSTATUS_MPP;
        }
        self.machine = true;
        self.sleeping = false;
        let mode = self.mtvec & 3;
        let base = if mode == 3 { self.mtvec & !0x3F } else { self.mtvec & !3 };
        self.pc = if cause >> 31 != 0 && mode == 1 { base + 4 * (cause & 31) } else { base };
        self.cycles += 4;
    }

    /// Raise a synchronous exception at the current PC.
    pub fn exception(&mut self, cause: u32, tval: u32) -> Step {
        self.fault_pc = self.pc;
        self.trap_count = self.trap_count.wrapping_add(1);
        if self.mtvec & !3 == 0 {
            return Step::Bkpt;
        }
        let pc = self.pc;
        self.trap(cause, pc, tval);
        Step::Ok
    }

    #[inline]
    pub fn irq_enabled(&self) -> bool {
        self.mstatus & MSTATUS_MIE != 0 || !self.machine
    }

    /// Execute one instruction, or take a pending interrupt.
    pub fn step<B: Bus>(&mut self, bus: &mut B) -> Step {
        if let Some(n) = self.irq {
            self.sleeping = false;
            if self.irq_enabled() {
                let pc = self.pc;
                self.trap(0x8000_0000 | n, pc, 0);
                return Step::Ok;
            }
        }
        if self.sleeping {
            return Step::Sleeping;
        }
        let pc = self.pc;
        let raw = bus.fetch32(pc);
        let (op, len) = if raw & 3 == 3 { (raw, 4) } else { (expanded(raw & 0xFFFF), 2) };
        let bad_val = if len == 2 && op == ILLEGAL { raw & 0xFFFF } else { op };
        let mut next = pc.wrapping_add(len);
        let mut cyc = 1;
        let rd = ((op >> 7) & 31) as usize;
        let rs1 = self.x[((op >> 15) & 31) as usize];
        let rs2 = self.x[((op >> 20) & 31) as usize];
        let f3 = (op >> 12) & 7;
        let imm_i = (op as i32 >> 20) as u32;
        let mut wb: Option<u32> = None;

        match op & 0x7F {
            0x37 => wb = Some(op & 0xFFFF_F000),
            0x17 => wb = Some(pc.wrapping_add(op & 0xFFFF_F000)),
            0x6F => {
                let imm =
                    ((op as i32 >> 31) as u32) << 20 | op & 0xF_F000 | (op >> 9) & 0x800 | (op >> 20) & 0x7FE;
                wb = Some(next);
                next = pc.wrapping_add(imm);
                cyc = 2;
            }
            0x67 if f3 == 0 => {
                let t = rs1.wrapping_add(imm_i) & !1;
                wb = Some(next);
                next = t;
                cyc = 2;
            }
            0x63 => {
                let take = match f3 {
                    0 => rs1 == rs2,
                    1 => rs1 != rs2,
                    4 => (rs1 as i32) < rs2 as i32,
                    5 => rs1 as i32 >= rs2 as i32,
                    6 => rs1 < rs2,
                    7 => rs1 >= rs2,
                    _ => return self.exception(CAUSE_ILLEGAL, op),
                };
                if take {
                    let imm = ((op as i32 >> 31) as u32) << 12
                        | (op << 4) & 0x800
                        | (op >> 20) & 0x7E0
                        | (op >> 7) & 0x1E;
                    next = pc.wrapping_add(imm);
                    cyc = 2;
                }
            }
            0x03 => {
                let a = rs1.wrapping_add(imm_i);
                wb = Some(match f3 {
                    0 => bus.read8(a) as i8 as u32,
                    1 => load16(bus, a) as i16 as u32,
                    2 => load32(bus, a),
                    4 => bus.read8(a) as u32,
                    5 => load16(bus, a) as u32,
                    _ => return self.exception(CAUSE_ILLEGAL, op),
                });
                cyc = 2;
            }
            0x23 => {
                let imm = (imm_i & !31) | ((op >> 7) & 31);
                let a = rs1.wrapping_add(imm);
                match f3 {
                    0 => bus.write8(a, rs2 as u8),
                    1 if a & 1 == 0 => bus.write16(a, rs2 as u16),
                    1 => {
                        bus.write8(a, rs2 as u8);
                        bus.write8(a.wrapping_add(1), (rs2 >> 8) as u8);
                    }
                    2 if a & 3 == 0 => bus.write32(a, rs2),
                    2 => {
                        for i in 0..4 {
                            bus.write8(a.wrapping_add(i), (rs2 >> (8 * i)) as u8);
                        }
                    }
                    _ => return self.exception(CAUSE_ILLEGAL, op),
                }
            }
            0x13 => {
                let sh = (op >> 20) & 31;
                let f7 = op >> 25;
                wb = Some(match f3 {
                    0 => rs1.wrapping_add(imm_i),
                    1 => match f7 {
                        0x00 => rs1 << sh,
                        0x14 => rs1 | (1u32 << sh),  // BSETI (Zbs)
                        0x24 => rs1 & !(1u32 << sh), // BCLRI (Zbs)
                        0x34 => rs1 ^ (1u32 << sh),  // BINVI (Zbs)
                        0x30 => match sh {
                            0 => rs1.leading_zeros(),        // CLZ (Zbb)
                            1 => rs1.trailing_zeros(),       // CTZ (Zbb)
                            2 => rs1.count_ones(),           // CPOP (Zbb)
                            4 => rs1 as i8 as i32 as u32,    // SEXT.B (Zbb)
                            5 => rs1 as i16 as i32 as u32,   // SEXT.H (Zbb)
                            _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                        },
                        _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                    },
                    2 => ((rs1 as i32) < imm_i as i32) as u32,
                    3 => (rs1 < imm_i) as u32,
                    4 => rs1 ^ imm_i,
                    5 => match f7 {
                        0x00 => rs1 >> sh,
                        0x20 => (rs1 as i32 >> sh) as u32,
                        0x30 => rs1.rotate_right(sh), // RORI (Zbb)
                        0x24 => (rs1 >> sh) & 1,      // BEXTI (Zbs)
                        0x14 if sh == 7 => {
                            // ORC.B (Zbb)
                            let mut out = 0u32;
                            for b in 0..4 {
                                if (rs1 >> (b * 8)) & 0xFF != 0 {
                                    out |= 0xFF << (b * 8);
                                }
                            }
                            out
                        }
                        0x34 if sh == 24 => rs1.swap_bytes(), // REV8 (Zbb)
                        _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                    },
                    6 => rs1 | imm_i,
                    _ => rs1 & imm_i,
                });
            }
            0x33 => {
                wb = Some(match (op >> 25, f3) {
                    (0, 0) => rs1.wrapping_add(rs2),
                    (0x20, 0) => rs1.wrapping_sub(rs2),
                    (0, 1) => rs1 << (rs2 & 31),
                    (0, 2) => ((rs1 as i32) < rs2 as i32) as u32,
                    (0, 3) => (rs1 < rs2) as u32,
                    (0, 4) => rs1 ^ rs2,
                    (0, 5) => rs1 >> (rs2 & 31),
                    (0x20, 5) => (rs1 as i32 >> (rs2 & 31)) as u32,
                    (0, 6) => rs1 | rs2,
                    (0, 7) => rs1 & rs2,
                    // M extension
                    (1, 0) => rs1.wrapping_mul(rs2),
                    (1, 1) => ((rs1 as i32 as i64 * rs2 as i32 as i64) >> 32) as u32,
                    (1, 2) => ((rs1 as i32 as i64).wrapping_mul(rs2 as i64) >> 32) as u32,
                    (1, 3) => ((rs1 as u64 * rs2 as u64) >> 32) as u32,
                    (1, f) => {
                        cyc = 12;
                        match f {
                            4 if rs2 == 0 => u32::MAX,
                            4 => (rs1 as i32).wrapping_div(rs2 as i32) as u32,
                            5 if rs2 == 0 => u32::MAX,
                            5 => rs1 / rs2,
                            6 if rs2 == 0 => rs1,
                            6 => (rs1 as i32).wrapping_rem(rs2 as i32) as u32,
                            _ if rs2 == 0 => rs1,
                            _ => rs1 % rs2,
                        }
                    }
                    // Zba: address generation
                    (0x10, 2) => (rs1 << 1).wrapping_add(rs2), // SH1ADD
                    (0x10, 4) => (rs1 << 2).wrapping_add(rs2), // SH2ADD
                    (0x10, 6) => (rs1 << 3).wrapping_add(rs2), // SH3ADD
                    // Zbb: basic bit-manipulation
                    (0x20, 7) => rs1 & !rs2,                   // ANDN
                    (0x20, 6) => rs1 | !rs2,                   // ORN
                    (0x20, 4) => !(rs1 ^ rs2),                 // XNOR
                    (0x05, 4) => (rs1 as i32).min(rs2 as i32) as u32, // MIN
                    (0x05, 5) => rs1.min(rs2),                 // MINU
                    (0x05, 6) => (rs1 as i32).max(rs2 as i32) as u32, // MAX
                    (0x05, 7) => rs1.max(rs2),                 // MAXU
                    (0x30, 1) => rs1.rotate_left(rs2 & 31),    // ROL
                    (0x30, 5) => rs1.rotate_right(rs2 & 31),   // ROR
                    (0x04, 4) if (op >> 20 & 31) == 0 => rs1 & 0xFFFF, // ZEXT.H
                    // Zbs: single-bit instructions
                    (0x14, 1) => rs1 | (1u32 << (rs2 & 31)),   // BSET
                    (0x24, 1) => rs1 & !(1u32 << (rs2 & 31)),  // BCLR
                    (0x34, 1) => rs1 ^ (1u32 << (rs2 & 31)),   // BINV
                    (0x24, 5) => (rs1 >> (rs2 & 31)) & 1,      // BEXT
                    // Zicond: conditional zero
                    (0x07, 5) => if rs2 == 0 { 0 } else { rs1 }, // CZERO.EQZ
                    (0x07, 7) => if rs2 != 0 { 0 } else { rs1 }, // CZERO.NEZ
                    _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                });
            }
            0x0F => {}
            // Atomics
            0x2F if f3 == 2 => {
                cyc = 3;
                match op >> 27 {
                    2 => {
                        if (op >> 20) & 31 != 0 {
                            return self.exception(CAUSE_ILLEGAL, bad_val);
                        }
                        wb = Some(bus.read32(rs1));
                        self.reservation = Some(rs1);
                    }
                    3 => {
                        let ok = self.reservation.take() == Some(rs1);
                        if ok {
                            bus.write32(rs1, rs2);
                        }
                        wb = Some(!ok as u32);
                    }
                    f => {
                        let old = bus.read32(rs1);
                        let new = match f {
                            0 => old.wrapping_add(rs2),
                            1 => rs2,
                            4 => old ^ rs2,
                            8 => old | rs2,
                            12 => old & rs2,
                            16 => (old as i32).min(rs2 as i32) as u32,
                            20 => (old as i32).max(rs2 as i32) as u32,
                            24 => old.min(rs2),
                            28 => old.max(rs2),
                            _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                        };
                        bus.write32(rs1, new);
                        wb = Some(old);
                    }
                }
            }
            // RV32F single-precision floating-point loads, stores, FMA, and ALU
            0x07 if self.fp_enabled() && f3 == 2 => {
                let a = rs1.wrapping_add(imm_i);
                self.f[rd] = f32::from_bits(load32(bus, a));
                self.mstatus |= 3 << 13;
                cyc = 2;
            }
            0x27 if self.fp_enabled() && f3 == 2 => {
                let imm = (imm_i & !31) | ((op >> 7) & 31);
                let a = rs1.wrapping_add(imm);
                let bits = self.f[((op >> 20) & 31) as usize].to_bits();
                if a & 3 == 0 {
                    bus.write32(a, bits);
                } else {
                    for i in 0..4 {
                        bus.write8(a.wrapping_add(i), (bits >> (8 * i)) as u8);
                    }
                }
                cyc = 2;
            }
            opc @ (0x43 | 0x47 | 0x4B | 0x4F) if self.fp_enabled() && ((op >> 25) & 3) == 0 => {
                if self.resolve_rm(f3).is_none() {
                    return self.exception(CAUSE_ILLEGAL, bad_val);
                }
                let a = self.f[((op >> 15) & 31) as usize];
                let b = self.f[((op >> 20) & 31) as usize];
                let c = self.f[((op >> 27) & 31) as usize];
                let res = match opc {
                    0x43 => rv_fma(a, b, c),
                    0x47 => rv_fma(a, b, -c),
                    0x4B => rv_fma(-a, b, c),
                    _ => rv_fma(-a, b, -c),
                };
                self.f[rd] = canonical_nan(res);
                self.mstatus |= 3 << 13;
                cyc = 3;
            }
            0x53 if self.fp_enabled() => {
                let rs1i = ((op >> 15) & 31) as usize;
                let rs2i = ((op >> 20) & 31) as usize;
                let fa = self.f[rs1i];
                let fb = self.f[rs2i];
                match op >> 25 {
                    0x00 => {
                        if self.resolve_rm(f3).is_none() { return self.exception(CAUSE_ILLEGAL, bad_val); }
                        self.f[rd] = canonical_nan(fa + fb);
                        self.mstatus |= 3 << 13;
                        cyc = 2;
                    }
                    0x04 => {
                        if self.resolve_rm(f3).is_none() { return self.exception(CAUSE_ILLEGAL, bad_val); }
                        self.f[rd] = canonical_nan(fa - fb);
                        self.mstatus |= 3 << 13;
                        cyc = 2;
                    }
                    0x08 => {
                        if self.resolve_rm(f3).is_none() { return self.exception(CAUSE_ILLEGAL, bad_val); }
                        self.f[rd] = canonical_nan(fa * fb);
                        self.mstatus |= 3 << 13;
                        cyc = 2;
                    }
                    0x0C => {
                        if self.resolve_rm(f3).is_none() { return self.exception(CAUSE_ILLEGAL, bad_val); }
                        self.f[rd] = canonical_nan(fa / fb);
                        self.mstatus |= 3 << 13;
                        cyc = 10;
                    }
                    0x2C if rs2i == 0 => {
                        if self.resolve_rm(f3).is_none() { return self.exception(CAUSE_ILLEGAL, bad_val); }
                        self.f[rd] = canonical_nan(rv_sqrt_f32(fa));
                        self.mstatus |= 3 << 13;
                        cyc = 10;
                    }
                    0x10 => {
                        let ab = fa.to_bits();
                        let bb = fb.to_bits();
                        let res = match f3 {
                            0 => (ab & 0x7FFF_FFFF) | (bb & 0x8000_0000),
                            1 => (ab & 0x7FFF_FFFF) | ((!bb) & 0x8000_0000),
                            2 => ab ^ (bb & 0x8000_0000),
                            _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                        };
                        self.f[rd] = f32::from_bits(res);
                        self.mstatus |= 3 << 13;
                    }
                    0x14 => {
                        let res = match f3 {
                            0 => rv_fmin(fa, fb),
                            1 => rv_fmax(fa, fb),
                            _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                        };
                        self.f[rd] = res;
                        self.mstatus |= 3 << 13;
                    }
                    0x60 => {
                        let Some(rm) = self.resolve_rm(f3) else {
                            return self.exception(CAUSE_ILLEGAL, bad_val);
                        };
                        wb = Some(match rs2i {
                            0 => rv_fcvt_w_s(fa, rm) as u32,
                            1 => rv_fcvt_wu_s(fa, rm),
                            _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                        });
                        cyc = 2;
                    }
                    0x70 if rs2i == 0 => {
                        wb = Some(match f3 {
                            0 => fa.to_bits(),
                            1 => rv_fclass_s(fa),
                            _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                        });
                    }
                    0x50 => {
                        let cmp = match f3 {
                            0 => fa <= fb,
                            1 => fa < fb,
                            2 => fa == fb,
                            _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                        };
                        wb = Some(cmp as u32);
                    }
                    0x68 => {
                        if self.resolve_rm(f3).is_none() { return self.exception(CAUSE_ILLEGAL, bad_val); }
                        self.f[rd] = match rs2i {
                            0 => (rs1 as i32) as f32,
                            1 => rs1 as f32,
                            _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                        };
                        self.mstatus |= 3 << 13;
                        cyc = 2;
                    }
                    0x78 if rs2i == 0 && f3 == 0 => {
                        self.f[rd] = f32::from_bits(rs1);
                        self.mstatus |= 3 << 13;
                    }
                    _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                }
            }
            0x73 => match f3 {
                0 => match op >> 20 {
                    0x000 => {
                        let c = if self.machine { CAUSE_ECALL_M } else { CAUSE_ECALL_U };
                        return self.exception(c, 0);
                    }
                    0x001 => return self.exception(CAUSE_BREAK, pc),
                    // MRET
                    0x302 => {
                        self.machine = self.mstatus & MSTATUS_MPP != 0;
                        let mpie = self.mstatus & MSTATUS_MPIE != 0;
                        self.mstatus &= !(MSTATUS_MIE | MSTATUS_MPP);
                        self.mstatus |= MSTATUS_MPIE;
                        if mpie {
                            self.mstatus |= MSTATUS_MIE;
                        }
                        self.reservation = None;
                        next = self.mepc;
                        cyc = 3;
                    }
                    // WFI
                    0x105 => self.sleeping = true,
                    _ => return self.exception(CAUSE_ILLEGAL, bad_val),
                },
                4 => return self.exception(CAUSE_ILLEGAL, bad_val),
                _ => {
                    let n = op >> 20;
                    let field = (op >> 15) & 31;
                    let src = if f3 & 4 != 0 { field } else { rs1 };
                    let Some(old) = self.csr_read(n) else {
                        return self.exception(CAUSE_ILLEGAL, bad_val);
                    };
                    let new = match f3 & 3 {
                        1 => Some(src),
                        2 if field != 0 => Some(old | src),
                        3 if field != 0 => Some(old & !src),
                        _ => None,
                    };
                    if let Some(v) = new {
                        if !self.csr_write(n, v) {
                            return self.exception(CAUSE_ILLEGAL, bad_val);
                        }
                    }
                    wb = Some(old);
                }
            },
            _ => return self.exception(CAUSE_ILLEGAL, bad_val),
        }
        if let Some(v) = wb {
            if rd != 0 {
                self.x[rd] = v;
            }
        }
        self.pc = next;
        self.cycles += cyc;
        Step::Ok
    }
}

impl Default for Cpu {
    fn default() -> Self {
        Self::new()
    }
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

const ILLEGAL: u32 = 0;

/// Expansion of every 16-bit encoding, filled in safely on first use.
static mut TABLE: [u32; 65536] = [0; 65536];
static TABLE_STATE: core::sync::atomic::AtomicU8 = core::sync::atomic::AtomicU8::new(0);

#[inline]
fn expanded(c: u32) -> u32 {
    if TABLE_STATE.load(core::sync::atomic::Ordering::Acquire) != 2 {
        build_table();
    }
    unsafe { core::ptr::addr_of!(TABLE).cast::<u32>().add(c as usize & 0xFFFF).read() }
}

fn build_table() {
    use core::sync::atomic::Ordering;
    if TABLE_STATE.load(Ordering::Acquire) == 2 {
        return;
    }
    if TABLE_STATE.compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire).is_ok() {
        unsafe {
            for c in 0..65536u32 {
                let v = if c & 3 == 3 { ILLEGAL } else { expand(c) };
                core::ptr::addr_of_mut!(TABLE).cast::<u32>().add(c as usize).write(v);
            }
        }
        TABLE_STATE.store(2, Ordering::Release);
    } else {
        while TABLE_STATE.load(Ordering::Acquire) != 2 {
            core::hint::spin_loop();
        }
    }
}

/// Expand a compressed instruction to its 32-bit equivalent.
fn expand(c: u32) -> u32 {
    let rd = (c >> 7) & 31;
    let rs2 = (c >> 2) & 31;
    let rdp = ((c >> 2) & 7) + 8;
    let rs1p = ((c >> 7) & 7) + 8;
    let i = |imm: u32, rs1: u32, f3: u32, rd: u32, op: u32| imm << 20 | rs1 << 15 | f3 << 12 | rd << 7 | op;
    let s = |imm: u32, rs2: u32, rs1: u32, f3: u32| {
        (imm >> 5) << 25 | rs2 << 20 | rs1 << 15 | f3 << 12 | (imm & 31) << 7 | 0x23
    };
    let r = |f7: u32, rs2: u32, rs1: u32, f3: u32, rd: u32| {
        f7 << 25 | rs2 << 20 | rs1 << 15 | f3 << 12 | rd << 7 | 0x33
    };
    let imm6 = (((c >> 7) & 32 | (c >> 2) & 31) << 26) as i32 >> 26;
    let jal = |rd: u32| {
        let v = (c >> 1) & 0x800
            | (c << 2) & 0x400
            | (c >> 1) & 0x300
            | (c << 1) & 0x80
            | (c >> 1) & 0x40
            | (c << 3) & 0x20
            | (c >> 7) & 0x10
            | (c >> 2) & 0xE;
        let v = ((v << 20) as i32 >> 20) as u32;
        (v & 0x10_0000) << 11 | (v & 0x7FE) << 20 | (v & 0x800) << 9 | v & 0xF_F000 | rd << 7 | 0x6F
    };
    let branch = |f3: u32| {
        let v = (c >> 4) & 0x100 | (c >> 7) & 0x18 | (c << 1) & 0xC0 | (c >> 2) & 0x6 | (c << 3) & 0x20;
        let v = ((v << 23) as i32 >> 23) as u32;
        (v & 0x1000) << 19
            | (v & 0x7E0) << 20
            | rs1p << 15
            | f3 << 12
            | (v & 0x1E) << 7
            | (v & 0x800) >> 4
            | 0x63
    };
    match (c & 3, c >> 13) {
        (0, 0) => {
            let imm = (c >> 7) & 0x30 | (c >> 1) & 0x3C0 | (c >> 4) & 4 | (c >> 2) & 8;
            if imm == 0 {
                return ILLEGAL;
            }
            i(imm, 2, 0, rdp, 0x13)
        }
        (0, 2) => i((c >> 7) & 0x38 | (c >> 4) & 4 | (c << 1) & 0x40, rs1p, 2, rdp, 0x03),
        (0, 3) => i((c >> 7) & 0x38 | (c >> 4) & 4 | (c << 1) & 0x40, rs1p, 2, rdp, 0x07), // C.FLW
        // Zcb byte/halfword loads & stores
        (0, 4) => {
            let uimm_b = ((c >> 6) & 1) | ((c >> 4) & 2);
            let uimm_h = (c >> 4) & 2;
            match (c >> 10) & 7 {
                0 => i(uimm_b, rs1p, 4, rdp, 0x03),                         // C.LBU
                1 if (c >> 6) & 1 == 0 => i(uimm_h, rs1p, 5, rdp, 0x03),    // C.LHU
                1 => i(uimm_h, rs1p, 1, rdp, 0x03),                         // C.LH
                2 => s(uimm_b, rdp, rs1p, 0),                               // C.SB
                3 if (c >> 6) & 1 == 0 => s(uimm_h, rdp, rs1p, 1),          // C.SH
                _ => ILLEGAL,
            }
        }
        (0, 6) => s((c >> 7) & 0x38 | (c >> 4) & 4 | (c << 1) & 0x40, rdp, rs1p, 2),
        (0, 7) => {
            let imm = (c >> 7) & 0x38 | (c >> 4) & 4 | (c << 1) & 0x40;
            (imm >> 5) << 25 | rdp << 20 | rs1p << 15 | 2 << 12 | (imm & 31) << 7 | 0x27 // C.FSW
        }
        (1, 0) => i(imm6 as u32 & 0xFFF, rd, 0, rd, 0x13),
        (1, 1) => jal(1),
        (1, 2) => i(imm6 as u32 & 0xFFF, 0, 0, rd, 0x13),
        (1, 3) if rd == 2 => {
            let v = (c >> 3) & 0x200 | (c >> 2) & 0x10 | (c << 1) & 0x40 | (c << 4) & 0x180 | (c << 3) & 0x20;
            let v = ((v << 22) as i32 >> 22) as u32;
            i(v & 0xFFF, 2, 0, 2, 0x13)
        }
        (1, 3) => (imm6 as u32) << 12 | rd << 7 | 0x37,
        (1, 4) => match (c >> 10) & 3 {
            0 => i(rs2, rs1p, 5, rs1p, 0x13),
            1 => i(rs2 | 0x400, rs1p, 5, rs1p, 0x13),
            2 => i(imm6 as u32 & 0xFFF, rs1p, 7, rs1p, 0x13),
            _ => match (c >> 12 & 1, (c >> 5) & 3) {
                (0, 0) => r(0x20, rdp, rs1p, 0, rs1p),
                (0, 1) => r(0, rdp, rs1p, 4, rs1p),
                (0, 2) => r(0, rdp, rs1p, 6, rs1p),
                (0, _) => r(0, rdp, rs1p, 7, rs1p),
                // Zcb compressed unary & multiply ops
                (1, 2) => r(1, rdp, rs1p, 0, rs1p), // C.MUL
                (1, 3) => match (c >> 2) & 7 {
                    0 => i(0xFF, rs1p, 7, rs1p, 0x13),   // C.ZEXT.B
                    1 => i(0x604, rs1p, 1, rs1p, 0x13),  // C.SEXT.B
                    2 => r(0x04, 0, rs1p, 4, rs1p),      // C.ZEXT.H
                    3 => i(0x605, rs1p, 1, rs1p, 0x13),  // C.SEXT.H
                    5 => i(0xFFF, rs1p, 4, rs1p, 0x13),  // C.NOT
                    _ => ILLEGAL,
                },
                _ => ILLEGAL,
            },
        },
        (1, 5) => jal(0),
        (1, 6) => branch(0),
        (1, 7) => branch(1),
        (2, 0) => i(rs2, rd, 1, rd, 0x13),
        (2, 2) => i((c >> 7) & 0x20 | (c >> 2) & 0x1C | (c << 4) & 0xC0, 2, 2, rd, 0x03),
        (2, 3) => i((c >> 7) & 0x20 | (c >> 2) & 0x1C | (c << 4) & 0xC0, 2, 2, rd, 0x07), // C.FLWSP
        (2, 4) => match (c >> 12 & 1, rd, rs2) {
            (0, 0, _) => ILLEGAL,
            (0, _, 0) => i(0, rd, 0, 0, 0x67),
            (0, _, _) => r(0, rs2, 0, 0, rd),
            (_, 0, 0) => 0x0010_0073,
            (_, _, 0) => i(0, rd, 0, 1, 0x67),
            _ => r(0, rs2, rd, 0, rd),
        },
        (2, 6) => s((c >> 7) & 0x3C | (c >> 1) & 0xC0, rs2, 2, 2),
        (2, 7) => {
            let imm = (c >> 7) & 0x3C | (c >> 1) & 0xC0;
            (imm >> 5) << 25 | rs2 << 20 | 2 << 15 | 2 << 12 | (imm & 31) << 7 | 0x27 // C.FSWSP
        }
        _ => ILLEGAL,
    }
}

#[inline]
fn canonical_nan(v: f32) -> f32 {
    if v.is_nan() { f32::from_bits(0x7FC0_0000) } else { v }
}

fn rv_sqrt_f32(x: f32) -> f32 {
    if x.is_nan() || x < 0.0 {
        return f32::from_bits(0x7FC0_0000);
    }
    if x == 0.0 || x.is_infinite() {
        return x;
    }
    let xd = x as f64;
    let mut y = f64::from_bits((xd.to_bits() >> 1) + (0x3FF0_0000_0000_0000 >> 1));
    for _ in 0..6 {
        y = 0.5 * (y + xd / y);
    }
    y as f32
}

fn rv_fmin(a: f32, b: f32) -> f32 {
    if a.is_nan() && b.is_nan() {
        return f32::from_bits(0x7FC0_0000);
    }
    if a.is_nan() { return b; }
    if b.is_nan() { return a; }
    if a == 0.0 && b == 0.0 {
        if a.to_bits() >> 31 != 0 { a } else { b }
    } else if a < b { a } else { b }
}

fn rv_fmax(a: f32, b: f32) -> f32 {
    if a.is_nan() && b.is_nan() {
        return f32::from_bits(0x7FC0_0000);
    }
    if a.is_nan() { return b; }
    if b.is_nan() { return a; }
    if a == 0.0 && b == 0.0 {
        if a.to_bits() >> 31 == 0 { a } else { b }
    } else if a > b { a } else { b }
}

/// Single-rounded `a * b + c` using round-to-odd in f64.
fn rv_fma(a: f32, b: f32, c: f32) -> f32 {
    let (p, c) = (a as f64 * b as f64, c as f64);
    let s = p + c;
    if !s.is_finite() {
        return s as f32;
    }
    let (hi, lo) = if p.abs() >= c.abs() { (p, c) } else { (c, p) };
    let e = (hi - s) + lo;
    let bits = s.to_bits();
    let odd = if e == 0.0 || (bits & 1) != 0 {
        s
    } else if (e > 0.0) == (s > 0.0) || s == 0.0 {
        f64::from_bits(bits + 1)
    } else {
        f64::from_bits(bits - 1)
    };
    odd as f32
}

fn rv_round_f32(v: f32, rm: u32) -> f64 {
    let d = v as f64;
    let t = (d as i64) as f64; // trunc toward 0 (safe for |d| < 2^52; caller handles overflow)
    let frac = d - t;
    match rm {
        // RNE: round to nearest, ties to even
        0 => {
            let af = if frac < 0.0 { -frac } else { frac };
            if af > 0.5 {
                if d >= 0.0 { t + 1.0 } else { t - 1.0 }
            } else if af == 0.5 {
                let ti = t as i64;
                if ti & 1 != 0 {
                    if d >= 0.0 { t + 1.0 } else { t - 1.0 }
                } else {
                    t
                }
            } else {
                t
            }
        }
        // RTZ: toward zero
        1 => t,
        // RDN: toward -infinity (floor)
        2 => if frac < 0.0 { t - 1.0 } else { t },
        // RUP: toward +infinity (ceil)
        3 => if frac > 0.0 { t + 1.0 } else { t },
        // RMM: nearest, ties to max magnitude
        _ => {
            let af = if frac < 0.0 { -frac } else { frac };
            if af >= 0.5 {
                if d >= 0.0 { t + 1.0 } else { t - 1.0 }
            } else {
                t
            }
        }
    }
}

fn rv_fcvt_w_s(v: f32, rm: u32) -> i32 {
    if v.is_nan() { return i32::MAX; }
    if v >= 2_147_483_648.0 { return i32::MAX; }
    if v <= -2_147_483_648.0 { return i32::MIN; }
    let r = rv_round_f32(v, rm);
    if r >= 2_147_483_648.0 { return i32::MAX; }
    if r <= -2_147_483_648.0 { return i32::MIN; }
    r as i32
}

fn rv_fcvt_wu_s(v: f32, rm: u32) -> u32 {
    if v.is_nan() { return u32::MAX; }
    if v >= 4_294_967_296.0 { return u32::MAX; }
    if v <= -1.0 { return 0; }
    let r = rv_round_f32(v, rm);
    if r <= 0.0 { return 0; }
    if r >= 4_294_967_296.0 { return u32::MAX; }
    r as u32
}

fn rv_fclass_s(v: f32) -> u32 {
    let bits = v.to_bits();
    let sign = bits >> 31 != 0;
    let exp = (bits >> 23) & 0xFF;
    let frac = bits & 0x7F_FFFF;
    if exp == 0xFF {
        if frac == 0 {
            if sign { 1 << 0 } else { 1 << 7 }
        } else if frac & 0x40_0000 == 0 {
            1 << 8 // sNaN
        } else {
            1 << 9 // qNaN
        }
    } else if exp == 0 {
        if frac == 0 {
            if sign { 1 << 3 } else { 1 << 4 }
        } else if sign {
            1 << 2 // -subnormal
        } else {
            1 << 5 // +subnormal
        }
    } else if sign {
        1 << 1 // -normal
    } else {
        1 << 6 // +normal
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

    fn run(code: &[u32], steps: usize) -> Cpu {
        let mut ram = Ram(vec![0; 0x4000]);
        for (i, w) in code.iter().enumerate() {
            ram.write32(0x100 + i as u32 * 4, *w);
        }
        let mut cpu = Cpu::new();
        cpu.reset(0x100);
        for _ in 0..steps {
            cpu.step(&mut ram);
        }
        cpu
    }

    #[test]
    fn arithmetic() {
        // li a0,-5 ; li a1,3 ; mul a2,a0,a1 ; div a3,a0,a1 ; rem a4,a0,a1 ; sltu a5,a0,a1
        let c = run(&[0xFFB0_0513, 0x0030_0593, 0x02B5_0633, 0x02B5_46B3, 0x02B5_6733, 0x00B5_37B3], 6);
        assert_eq!(c.x[12] as i32, -15);
        assert_eq!(c.x[13] as i32, -1);
        assert_eq!(c.x[14] as i32, -2);
        assert_eq!(c.x[15], 0);
    }

    #[test]
    fn compressed() {
        // c.li a0,-1 ; c.addi a0,5 ; c.lui a1,1 ; c.mv a2,a0 ; c.slli a2,4 ; c.sub a0,a2
        let hw = [0x557Du16, 0x0515, 0x6585, 0x862A, 0x0612, 0x8D11];
        let words: Vec<u32> = hw.chunks(2).map(|p| p[0] as u32 | (p[1] as u32) << 16).collect();
        let c = run(&words, 6);
        assert_eq!(c.x[11], 0x1000);
        assert_eq!(c.x[12], 64);
        assert_eq!(c.x[10], 4u32.wrapping_sub(64));
    }

    #[test]
    fn ecall_traps_and_mret_returns() {
        // Handler at 0x200: mret ; main: csrw mtvec,t0 ; ecall ; nop
        let mut ram = Ram(vec![0; 0x4000]);
        ram.write32(0x200, 0x3020_0073);
        ram.write32(0x100, 0x3052_9073);
        ram.write32(0x104, 0x0000_0073);
        let mut cpu = Cpu::new();
        cpu.reset(0x100);
        cpu.x[5] = 0x200;
        cpu.step(&mut ram);
        cpu.step(&mut ram);
        assert_eq!((cpu.pc, cpu.mcause, cpu.mepc), (0x200, 11, 0x104));
        cpu.step(&mut ram);
        assert_eq!(cpu.pc, 0x104);
    }

    #[test]
    fn rv32f_single_precision_fpu() {
        // Compute sqrt(3.0^2 + 4.0^2) = 5.0 using RV32F instructions:
        // fmv.w.x f1, x10 (3.0f)
        // fmv.w.x f2, x11 (4.0f)
        // fmul.s  f3, f1, f1  (9.0f)
        // fmadd.s f4, f2, f2, f3 (25.0f)
        // fsqrt.s f5, f4 (5.0f)
        // fmv.x.w x12, f5
        // fcvt.w.s x13, f5
        let code = [
            (0x78 << 25) | (10 << 15) | (1 << 7) | 0x53,                   // fmv.w.x f1, x10
            (0x78 << 25) | (11 << 15) | (2 << 7) | 0x53,                   // fmv.w.x f2, x11
            (0x08 << 25) | (1 << 20) | (1 << 15) | (3 << 7) | 0x53,        // fmul.s f3, f1, f1
            (3 << 27) | (2 << 20) | (2 << 15) | (4 << 7) | 0x43,           // fmadd.s f4, f2, f2, f3
            (0x2C << 25) | (4 << 15) | (5 << 7) | 0x53,                    // fsqrt.s f5, f4
            (0x70 << 25) | (5 << 15) | (12 << 7) | 0x53,                   // fmv.x.w x12, f5
            (0x60 << 25) | (5 << 15) | (13 << 7) | 0x53,                   // fcvt.w.s x13, f5
        ];
        let mut ram = Ram(vec![0; 0x4000]);
        for (i, w) in code.iter().enumerate() {
            ram.write32(0x100 + i as u32 * 4, *w);
        }
        let mut cpu = Cpu::new();
        cpu.has_f = true;
        cpu.reset(0x100);
        cpu.x[10] = 3.0f32.to_bits();
        cpu.x[11] = 4.0f32.to_bits();
        for _ in 0..code.len() {
            assert_eq!(cpu.step(&mut ram), Step::Ok);
        }
        assert_eq!(f32::from_bits(cpu.x[12]), 5.0f32);
        assert_eq!(cpu.x[13], 5);

        // Without has_f, RV32F instruction traps as illegal instruction (Bkpt when mtvec == 0).
        let mut nof = Cpu::new();
        nof.reset(0x100);
        assert_eq!(nof.step(&mut ram), Step::Bkpt);

        // With has_f=true but mstatus.FS == 0 (Off), FP instruction traps for lazy context switch.
        let mut fsoff = Cpu::new();
        fsoff.has_f = true;
        fsoff.reset(0x100);
        fsoff.mstatus &= !(3 << 13);
        assert_eq!(fsoff.step(&mut ram), Step::Bkpt);
    }

    #[test]
    fn bitmanip_zcb_and_fcvt_rounding() {
        let mut ram = Ram(vec![0; 0x4000]);
        let prog: &[u32] = &[
            (0x30 << 25) | (0 << 20) | (10 << 15) | (1 << 12) | (11 << 7) | 0x13, // clz x11, x10
            (0x30 << 25) | (2 << 20) | (10 << 15) | (1 << 12) | (12 << 7) | 0x13, // cpop x12, x10
            (0x10 << 25) | (12 << 20) | (11 << 15) | (2 << 12) | (13 << 7) | 0x33, // sh1add x13, x11, x12
            (0x07 << 25) | (13 << 20) | (10 << 15) | (5 << 12) | (14 << 7) | 0x33, // czero.eqz x14, x10, x13
            (0x60 << 25) | (0 << 20) | (1 << 15) | (0 << 12) | (15 << 7) | 0x53,   // fcvt.w.s x15, f1, rne
            (0x60 << 25) | (0 << 20) | (2 << 15) | (2 << 12) | (16 << 7) | 0x53,   // fcvt.w.s x16, f2, rdn (floor)
            (0x60 << 25) | (0 << 20) | (2 << 15) | (3 << 12) | (17 << 7) | 0x53,   // fcvt.w.s x17, f2, rup (ceil)
        ];
        for (i, w) in prog.iter().enumerate() {
            ram.write32(0x100 + i as u32 * 4, *w);
        }
        let mut cpu = Cpu::new();
        cpu.has_f = true;
        cpu.reset(0x100);
        cpu.x[10] = 0x000F_0001; // 12 leading zeros, 5 ones
        cpu.f[1] = 2.5f32;       // rne -> 2
        cpu.f[2] = -1.2f32;      // floor -> -2, ceil -> -1
        for _ in 0..prog.len() {
            assert_eq!(cpu.step(&mut ram), Step::Ok);
        }
        assert_eq!(cpu.x[11], 12);
        assert_eq!(cpu.x[12], 5);
        assert_eq!(cpu.x[13], 29);
        assert_eq!(cpu.x[14], 0x000F_0001);
        assert_eq!(cpu.x[15] as i32, 2);
        assert_eq!(cpu.x[16] as i32, -2);
        assert_eq!(cpu.x[17] as i32, -1);
    }
}
