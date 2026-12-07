//! Single-precision FPU (`FPv5-SP` / `VFPv4-SP`) for Cortex-M33 (`ARMv8-M`).
//!
//! Decodes and executes CP10/CP11 Thumb-2 floating-point load/store, register
//! transfer, arithmetic, fused multiply-add, compare, convert, select, and
//! rounding instructions (`VLDR`, `VSTR`, `VPUSH`, `VPOP`, `VLDM`, `VSTM`,
//! `VMOV`, `VMRS`, `VMSR`, `VADD`, `VSUB`, `VMUL`, `VNMUL`, `VDIV`, `VMLA`,
//! `VMLS`, `VFMA`, `VFMS`, `VABS`, `VNEG`, `VSQRT`, `VCMP`, `VCVT`, `VSEL`,
//! `VMAXNM`, `VMINNM`, `VRINT*`).

use crate::{Bus, Cpu, Res, Stop, SP};

/// `no_std` IEEE-754 exact single-precision square root using f64 Newton-Raphson.
fn sqrt_f32(x: f32) -> f32 {
    if x.is_nan() || x < 0.0 {
        return f32::NAN;
    }
    if x == 0.0 || x.is_infinite() {
        return x;
    }
    // Initial approximation from IEEE-754 exponent halving, refined in f64 for exact f32 rounding.
    let xd = x as f64;
    let mut y = f64::from_bits((xd.to_bits() >> 1) + (0x3FF0_0000_0000_0000 >> 1));
    for _ in 0..6 {
        y = 0.5 * (y + xd / y);
    }
    y as f32
}

fn round_f32(x: f32, mode: u32) -> f32 {
    if !x.is_finite() {
        return x;
    }
    let t = (x as i64) as f32;
    if x.abs() >= 8_388_608.0 {
        return x; // already an integer in f32
    }
    match mode & 3 {
        0 => {
            // Round to nearest, ties to even (RN)
            let diff = x - t;
            if diff > 0.5 {
                t + 1.0
            } else if diff < -0.5 {
                t - 1.0
            } else if diff == 0.5 {
                if (t as i64) & 1 != 0 { t + 1.0 } else { t }
            } else if diff == -0.5 {
                if (t as i64) & 1 != 0 { t - 1.0 } else { t }
            } else {
                t
            }
        }
        1 => {
            // Toward +inf (RP)
            if x > t { t + 1.0 } else { t }
        }
        2 => {
            // Toward -inf (RM)
            if x < t { t - 1.0 } else { t }
        }
        _ => t, // Toward zero (RZ)
    }
}

fn round_away_f32(x: f32) -> f32 {
    if !x.is_finite() || x.abs() >= 8_388_608.0 {
        return x;
    }
    let t = (x as i64) as f32;
    let diff = x - t;
    if diff >= 0.5 {
        t + 1.0
    } else if diff <= -0.5 {
        t - 1.0
    } else {
        t
    }
}

/// Expand the 8-bit VFP modified immediate constant (`VMOV.F32 Sd, #imm`).
fn vfp_expand_imm32(imm8: u32) -> f32 {
    let sign = (imm8 >> 7) & 1;
    let b = (imm8 >> 6) & 1;
    let not_b = b ^ 1;
    let exp = (not_b << 7) | ((if b != 0 { 0x1F } else { 0 }) << 2) | ((imm8 >> 4) & 3);
    let frac = (imm8 & 0xF) << 19;
    f32::from_bits((sign << 31) | (exp << 23) | frac)
}

impl Cpu {
    #[inline]
    fn fpu_enabled(&self) -> bool {
        self.m33 && (self.cpacr >> 20 & 0xF) != 0
    }

    #[inline]
    fn s_reg(&self, n: usize) -> f32 {
        self.s[n & 31]
    }

    #[inline]
    fn set_s(&mut self, n: usize, v: f32) {
        self.s[n & 31] = v;
        self.control |= 4; // FPCA: floating-point context active
    }

    /// Execute a 32-bit Thumb-2 coprocessor / VFP instruction (`h >> 11` = 1 or 3, `op2` = 0x30..0x7F).
    pub(crate) fn fpu<B: Bus>(&mut self, bus: &mut B, h: u32, l: u32, pc: u32) -> Res {
        let cp = l >> 8 & 15;
        if !matches!(cp, 10 | 11) {
            return Err(Stop::NoCoprocessor);
        }
        if !self.fpu_enabled() {
            return Err(Stop::NoCoprocessor);
        }
        self.control |= 4;
        let dbl = cp == 11;

        // 1. VFP data processing (0xEE00..=0xEEFF, l[4] == 0)
        if (h & 0xFF00) == 0xEE00 && (l & 0x10) == 0 {
            return self.fpu_dp(h, l, dbl);
        }

        // 2. VFP 32-bit register transfer: VMOV Sn <-> Rt, VMRS, VMSR (0xEE00..=0xEEFF, l[4] == 1)
        if (h & 0xFF00) == 0xEE00 && (l & 0x10) != 0 {
            return self.fpu_transfer(h, l);
        }

        // 3. FPv5-SP VSEL<c>.F32 Sd, Sn, Sm (0xFE00..=0xFE7F, l[4] == 0)
        if (h & 0xFF80) == 0xFE00 && (l & 0x10) == 0 {
            let cc = h >> 4 & 3;
            let vd = (((l >> 12 & 15) << 1) | (h >> 6 & 1)) as usize;
            let vn = (((h & 15) << 1) | (l >> 7 & 1)) as usize;
            let vm = (((l & 15) << 1) | (l >> 5 & 1)) as usize;
            let take_n = match cc {
                0 => self.z,                  // EQ
                1 => self.v,                  // VS
                2 => self.n == self.v,        // GE
                _ => !self.z && self.n == self.v, // GT
            };
            let v = if take_n { self.s_reg(vn) } else { self.s_reg(vm) };
            self.set_s(vd, v);
            return Ok(());
        }

        // 4. FPv5-SP VMAXNM / VMINNM / VRINT{A,N,P,M} / VCVT{A,N,P,M} (0xFE80..=0xFEFF, l[4] == 0)
        if (h & 0xFF80) == 0xFE80 && (l & 0x10) == 0 {
            return self.fpu_v8(h, l);
        }

        // 5. Two-register transfer: VMOV Sm, Sm+1 <-> Rt, Rt2 (0xEC40..=0xEC5F)
        if (h & 0xFFE0) == 0xEC40 {
            let to_arm = h >> 4 & 1 != 0;
            let rn = (h & 15) as usize;
            let rt = (l >> 12 & 15) as usize;
            let m = (((l & 15) << 1) | (l >> 5 & 1)) as usize;
            if to_arm {
                self.r[rt] = self.s_reg(m).to_bits();
                self.r[rn] = self.s_reg(m + 1).to_bits();
            } else {
                self.set_s(m, f32::from_bits(self.r[rt]));
                self.set_s(m + 1, f32::from_bits(self.r[rn]));
            }
            return Ok(());
        }

        // 6. Load/store: VLDR, VSTR, VPUSH, VPOP, VLDM, VSTM (0xEC00..=0xEDFF)
        if (h & 0xFE00) == 0xEC00 {
            return self.fpu_mem(bus, h, l, pc, dbl);
        }

        Err(Stop::Undef)
    }

    fn fpu_mem<B: Bus>(&mut self, bus: &mut B, h: u32, l: u32, pc: u32, dbl: bool) -> Res {
        let p = h >> 8 & 1 != 0;
        let u = h >> 7 & 1 != 0;
        let d = h >> 6 & 1;
        let w = h >> 5 & 1 != 0;
        let load = h >> 4 & 1 != 0;
        let rn = (h & 15) as usize;
        let vd = if dbl {
            ((d << 4) | (l >> 12 & 15)) as usize * 2
        } else {
            (((l >> 12 & 15) << 1) | d) as usize
        };
        let imm8 = l & 0xFF;

        // VLDR / VSTR: P=1, W=0
        if p && !w {
            let base = if rn == 15 { (pc.wrapping_add(4)) & !3 } else { self.r[rn] };
            let off = imm8 << 2;
            let addr = if u { base.wrapping_add(off) } else { base.wrapping_sub(off) };
            if dbl {
                if load {
                    let lo = self.rd32(bus, addr);
                    let hi = self.rd32(bus, addr.wrapping_add(4));
                    self.set_s(vd, f32::from_bits(lo));
                    self.set_s(vd + 1, f32::from_bits(hi));
                } else {
                    self.wr32(bus, addr, self.s_reg(vd).to_bits());
                    self.wr32(bus, addr.wrapping_add(4), self.s_reg(vd + 1).to_bits());
                }
            } else if load {
                let v = self.rd32(bus, addr);
                self.set_s(vd, f32::from_bits(v));
            } else {
                self.wr32(bus, addr, self.s_reg(vd).to_bits());
            }
            self.cycles += 1;
            return Ok(());
        }

        // VLDM / VSTM / VPUSH / VPOP
        let count = imm8 as usize;
        let bytes = (count as u32) * 4;
        let base = self.r[rn];
        let mut addr = if u { base } else { base.wrapping_sub(bytes) };
        if w {
            let next = if u { base.wrapping_add(bytes) } else { base.wrapping_sub(bytes) };
            self.r[rn] = if rn == SP { next & !3 } else { next };
        }
        for i in 0..count {
            if load {
                let v = self.rd32(bus, addr);
                self.set_s(vd + i, f32::from_bits(v));
            } else {
                self.wr32(bus, addr, self.s_reg(vd + i).to_bits());
            }
            addr = addr.wrapping_add(4);
        }
        self.cycles += count as u64;
        Ok(())
    }

    fn fpu_transfer(&mut self, h: u32, l: u32) -> Res {
        let opc1 = h >> 5 & 7;
        let lbit = h >> 4 & 1 != 0;
        let vn_hi = h & 15;
        let rt = (l >> 12 & 15) as usize;
        let n_lo = l >> 7 & 1;

        match (opc1, lbit) {
            // VMOV Sn, Rt (l=0) / VMOV Rt, Sn (l=1)
            (0, false) => {
                let sn = ((vn_hi << 1) | n_lo) as usize;
                self.set_s(sn, f32::from_bits(self.r[rt]));
                Ok(())
            }
            (0, true) => {
                let sn = ((vn_hi << 1) | n_lo) as usize;
                self.r[rt] = self.s_reg(sn).to_bits();
                Ok(())
            }
            // VMSR FPSCR, Rt (opc1=7, l=0, vn_hi=1)
            (7, false) if vn_hi == 1 => {
                self.fpscr = self.r[rt] & 0xF7C0_009F;
                Ok(())
            }
            // VMRS Rt / APSR_nzcv, FPSCR (opc1=7, l=1, vn_hi=1)
            (7, true) if vn_hi == 1 => {
                if rt == 15 {
                    self.n = self.fpscr >> 31 & 1 != 0;
                    self.z = self.fpscr >> 30 & 1 != 0;
                    self.c = self.fpscr >> 29 & 1 != 0;
                    self.v = self.fpscr >> 28 & 1 != 0;
                } else {
                    self.r[rt] = self.fpscr;
                }
                Ok(())
            }
            _ => Err(Stop::Undef),
        }
    }

    fn fpu_dp(&mut self, h: u32, l: u32, dbl: bool) -> Res {
        if dbl {
            return Err(Stop::Undef); // FPv5-SP is single-precision only
        }
        let opc1 = ((h >> 7 & 1) << 3) | (h >> 4 & 3); // T|opc1[1:0] -> wait: h[7]=T, h[6]=D, h[5:4]=opc1[1:0]
        let _ = opc1;
        let d = h >> 6 & 1;
        let opc2 = h >> 4 & 3;
        let t = h >> 7 & 1;
        let opc3 = l >> 6 & 1;
        let vn = (((h & 15) << 1) | (l >> 7 & 1)) as usize;
        let vd = (((l >> 12 & 15) << 1) | d) as usize;
        let vm = (((l & 15) << 1) | (l >> 5 & 1)) as usize;
        let a = self.s_reg(vn);
        let b = self.s_reg(vm);
        let acc = self.s_reg(vd);

        match (t, opc2, opc3) {
            // VMLA / VMLS
            (0, 0, 0) => self.set_s(vd, acc + a * b),
            (0, 0, 1) => self.set_s(vd, acc - a * b),
            // VNMLS / VNMLA
            (0, 1, 0) => self.set_s(vd, -(acc) + a * b),
            (0, 1, 1) => self.set_s(vd, -(acc) - a * b),
            // VMUL / VNMUL
            (0, 2, 0) => self.set_s(vd, a * b),
            (0, 2, 1) => self.set_s(vd, -(a * b)),
            // VADD / VSUB
            (0, 3, 0) => self.set_s(vd, a + b),
            (0, 3, 1) => self.set_s(vd, a - b),
            // VDIV
            (1, 0, 0) => {
                self.set_s(vd, a / b);
                self.cycles += 13;
            }
            // VFNMA / VFNMS (fused negate)
            (1, 1, 0) => self.set_s(vd, -(acc) + a * b),
            (1, 1, 1) => self.set_s(vd, -(acc) - a * b),
            // VFMA / VFMS (fused multiply-add/sub)
            (1, 2, 0) => self.set_s(vd, acc + a * b),
            (1, 2, 1) => self.set_s(vd, acc - a * b),
            // VMOV.F32 #imm (t=1, opc2=3, opc3=0)
            (1, 3, 0) => {
                let imm8 = ((h & 15) << 4) | (l & 15);
                self.set_s(vd, vfp_expand_imm32(imm8));
            }
            // Unary / Compare / Convert (t=1, opc2=3, opc3=1)
            (1, 3, 1) => {
                let opc_u = h & 15;
                let op_bit = l >> 7 & 1;
                match (opc_u, op_bit) {
                    (0, 0) => self.set_s(vd, b),         // VMOV Sd, Sm
                    (0, 1) => self.set_s(vd, b.abs()),   // VABS
                    (1, 0) => self.set_s(vd, -b),        // VNEG
                    (1, 1) => {
                        self.set_s(vd, sqrt_f32(b));     // VSQRT
                        self.cycles += 13;
                    }
                    (4, _) => self.fpu_cmp(acc, b),      // VCMP / VCMPE Sd, Sm
                    (5, _) => self.fpu_cmp(acc, 0.0),    // VCMP / VCMPE Sd, #0.0
                    (6, 0) => self.set_s(vd, round_f32(b, 3)), // VRINTZ
                    (6, 1) => self.set_s(vd, round_f32(b, self.fpscr >> 22 & 3)), // VRINTR
                    (7, 0) => self.set_s(vd, round_f32(b, self.fpscr >> 22 & 3)), // VRINTX
                    // VCVT.F32.U32 (op=0) / VCVT.F32.S32 (op=1)
                    (8, 0) => self.set_s(vd, b.to_bits() as f32),
                    (8, 1) => self.set_s(vd, (b.to_bits() as i32) as f32),
                    // Fixed-point VCVT (10/11 = to F32, 14/15 = from F32; op_bit=0 => 16-bit, op_bit=1 => 32-bit)
                    (10 | 11, _) => {
                        let size = if op_bit == 0 { 16u32 } else { 32u32 };
                        let fbits = (size.saturating_sub(((l & 15) << 1) | (l >> 5 & 1))) as i32;
                        let scale = f32::from_bits(((127 - fbits).clamp(1, 254) as u32) << 23);
                        let raw = self.s_reg(vd).to_bits();
                        let val = match (opc_u, op_bit == 0) {
                            (10, true) => (raw as i16) as f32,
                            (10, false) => (raw as i32) as f32,
                            (_, true) => (raw as u16) as f32,
                            (_, false) => raw as f32,
                        };
                        self.set_s(vd, val * scale);
                    }
                    (14 | 15, _) => {
                        let size = if op_bit == 0 { 16u32 } else { 32u32 };
                        let fbits = (size.saturating_sub(((l & 15) << 1) | (l >> 5 & 1))) as i32;
                        let scale = f32::from_bits(((127 + fbits).clamp(1, 254) as u32) << 23);
                        let x = self.s_reg(vd) * scale;
                        let bits = match (opc_u, op_bit == 0) {
                            (14, true) => f32_to_i32(x, 3).clamp(i16::MIN as i32, i16::MAX as i32) as i16 as u16 as u32,
                            (14, false) => f32_to_i32(x, 3) as u32,
                            (_, true) => f32_to_u32(x, 3).min(u16::MAX as u32),
                            (_, false) => f32_to_u32(x, 3),
                        };
                        self.set_s(vd, f32::from_bits(bits));
                    }
                    // VCVT.U32.F32 (12) / VCVT.S32.F32 (13), op_bit=1 => round toward zero
                    (12, _) => {
                        let mode = if op_bit != 0 { 3 } else { self.fpscr >> 22 & 3 };
                        self.set_s(vd, f32::from_bits(f32_to_u32(b, mode)));
                    }
                    (13, _) => {
                        let mode = if op_bit != 0 { 3 } else { self.fpscr >> 22 & 3 };
                        self.set_s(vd, f32::from_bits(f32_to_i32(b, mode) as u32));
                    }
                    _ => return Err(Stop::Undef),
                }
            }
            _ => return Err(Stop::Undef),
        }
        Ok(())
    }

    fn fpu_v8(&mut self, h: u32, l: u32) -> Res {
        let d = h >> 6 & 1;
        let vd = (((l >> 12 & 15) << 1) | d) as usize;
        let vn = (((h & 15) << 1) | (l >> 7 & 1)) as usize;
        let vm = (((l & 15) << 1) | (l >> 5 & 1)) as usize;
        let op = h >> 4 & 3;
        let sub = l >> 6 & 1;
        let b = self.s_reg(vm);
        match (op, sub) {
            // VMAXNM / VMINNM (op == 0)
            (0, 0) => {
                let a = self.s_reg(vn);
                self.set_s(vd, if a.is_nan() { b } else if b.is_nan() { a } else { a.max(b) });
            }
            (0, 1) => {
                let a = self.s_reg(vn);
                self.set_s(vd, if a.is_nan() { b } else if b.is_nan() { a } else { a.min(b) });
            }
            // VRINT{A,N,P,M} (op == 3, h[3:2] == 2) & VCVT{A,N,P,M} (op == 3, h[3:2] == 3)
            (3, 1) => {
                let rm = h & 3;
                let cvt = h >> 2 & 3 == 3;
                let rounded = if rm == 0 { round_away_f32(b) } else { round_f32(b, match rm { 1 => 0, 2 => 1, _ => 2 }) };
                if cvt {
                    let signed = l >> 7 & 1 != 0;
                    let bits = if signed { f32_to_i32(rounded, 3) as u32 } else { f32_to_u32(rounded, 3) };
                    self.set_s(vd, f32::from_bits(bits));
                } else {
                    self.set_s(vd, rounded);
                }
            }
            _ => return Err(Stop::Undef),
        }
        Ok(())
    }

    fn fpu_cmp(&mut self, a: f32, b: f32) {
        let (n, z, c, v) = if a.is_nan() || b.is_nan() {
            (false, false, true, true)
        } else if a == b {
            (false, true, true, false)
        } else if a < b {
            (true, false, false, false)
        } else {
            (false, false, true, false)
        };
        self.fpscr = (self.fpscr & 0x0FFF_FFFF)
            | ((n as u32) << 31)
            | ((z as u32) << 30)
            | ((c as u32) << 29)
            | ((v as u32) << 28);
    }
}

fn f32_to_i32(x: f32, mode: u32) -> i32 {
    if x.is_nan() {
        return 0;
    }
    let r = round_f32(x, mode);
    if r >= 2147483648.0 {
        i32::MAX
    } else if r <= -2147483648.0 {
        i32::MIN
    } else {
        r as i32
    }
}

fn f32_to_u32(x: f32, mode: u32) -> u32 {
    if x.is_nan() || x <= 0.0 {
        return 0;
    }
    let r = round_f32(x, mode);
    if r >= 4294967296.0 {
        u32::MAX
    } else {
        r as u32
    }
}
