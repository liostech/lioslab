//! 32-bit instructions; `h` and `l` are the two halfwords.

use crate::thumb::imm_shift;
use crate::{add_with_carry, Bus, Cpu, Res, Stop, LR, PC, SP};

fn expand_imm(imm12: u32, carry: bool) -> (u32, bool) {
    let b = imm12 & 0xFF;
    if imm12 >> 10 == 0 {
        let v = match imm12 >> 8 & 3 {
            0 => b,
            1 => b * 0x0001_0001,
            2 => b * 0x0100_0100,
            _ => b * 0x0101_0101,
        };
        return (v, carry);
    }
    let v = (b & 0x7F | 0x80).rotate_right(imm12 >> 7);
    (v, v >> 31 != 0)
}

impl Cpu {
    pub(crate) fn thumb2<B: Bus>(&mut self, bus: &mut B, h: u32, l: u32, pc: u32, _in_it: bool) -> Res {
        let op2 = h >> 4 & 0x7F;
        match h >> 11 & 3 {
            1 => match op2 {
                _ if op2 & 0x64 == 0x00 => self.multiple(bus, h, l),
                _ if op2 & 0x64 == 0x04 => self.dual(bus, h, l, pc),
                _ if op2 & 0x60 == 0x20 => {
                    let n = l >> 12 & 7;
                    let (v, c) = imm_shift(l >> 4 & 3, self.r[(l & 15) as usize], n << 2 | l >> 6 & 3, self.c);
                    self.data(h >> 5 & 15, h, l, v, c)
                }
                _ => self.fpu(bus, h, l, pc),
            },
            2 if l >> 15 == 0 => {
                let imm12 = (h >> 10 & 1) << 11 | (l >> 12 & 7) << 8 | l & 0xFF;
                if h >> 9 & 1 == 0 {
                    let (v, c) = expand_imm(imm12, self.c);
                    self.data(h >> 5 & 15, h, l, v, c)
                } else {
                    self.plain_imm(h, l, imm12, pc)
                }
            }
            2 => self.control(bus, h, l, pc),
            _ => match op2 {
                _ if op2 & 0x71 == 0x00 => self.store(bus, h, l),
                _ if op2 & 0x61 == 0x01 => self.load(bus, h, l, pc),
                _ if op2 & 0x70 == 0x20 => self.dp_reg(h, l),
                _ if op2 & 0x78 == 0x30 => self.multiply(h, l),
                _ if op2 & 0x78 == 0x38 => self.long_multiply(h, l),
                _ => self.fpu(bus, h, l, pc),
            },
        }
    }

    fn data(&mut self, op: u32, h: u32, l: u32, b: u32, carry: bool) -> Res {
        let (rn, rd) = (h & 15, (l >> 8 & 15) as usize);
        let s = h >> 4 & 1 != 0;
        let test = rd == 15;
        if test && !s {
            return Err(Stop::Undef);
        }
        let a = self.r[rn as usize];
        let (r, arith) = match op {
            0 => (a & b, None),
            1 => (a & !b, None),
            2 => (if rn == 15 { b } else { a | b }, None),
            3 => (if rn == 15 { !b } else { a | !b }, None),
            4 => (a ^ b, None),
            // PKHBT / PKHTB (Cortex-M33 / DSP, op == 6, S == 0)
            6 if self.m33 && !s => {
                let tb = l >> 5 & 1 != 0;
                let res = if !tb {
                    (a & 0xFFFF) | (b & 0xFFFF_0000)
                } else {
                    (a & 0xFFFF_0000) | (b & 0xFFFF)
                };
                (res, None)
            }
            8 | 10 | 11 | 13 | 14 => {
                let (x, y, k) = match op {
                    8 => (a, b, false),
                    10 => (a, b, self.c),
                    11 => (a, !b, self.c),
                    13 => (a, !b, true),
                    _ => (!a, b, true),
                };
                let (r, c, v) = add_with_carry(x, y, k);
                (r, Some((c, v)))
            }
            _ => return Err(Stop::Undef),
        };
        if test && !matches!(op, 0 | 4 | 8 | 13) {
            return Err(Stop::Undef);
        }
        if s {
            self.set_nz(r);
            match arith {
                Some((c, v)) => (self.c, self.v) = (c, v),
                None => self.c = carry,
            }
        }
        if !test {
            self.r[rd] = if rd == SP { r & !3 } else { r };
        }
        Ok(())
    }

    fn plain_imm(&mut self, h: u32, l: u32, imm12: u32, pc: u32) -> Res {
        let (rn, rd) = ((h & 15) as usize, (l >> 8 & 15) as usize);
        let a = self.reg(rn as u32, pc);
        let a = if rn == 15 { a & !3 } else { a };
        let lsb = (l >> 12 & 7) << 2 | l >> 6 & 3;
        let w = l & 31;
        let r = match h >> 4 & 31 {
            0 => a.wrapping_add(imm12),
            10 => a.wrapping_sub(imm12),
            4 => (h & 15) << 12 | imm12,
            12 => self.r[rd] & 0xFFFF | ((h & 15) << 12 | imm12) << 16,
            k @ (16 | 18 | 24 | 26) => {
                // SSAT, USAT; the 16-bit pair forms belong to the DSP extension.
                let kind = h >> 5 & 1;
                if kind == 1 && lsb == 0 {
                    return Err(Stop::Undef);
                }
                let v = imm_shift(kind * 2, a, lsb, false).0 as i32 as i64;
                let (lo, hi) = if k < 24 { (-(1i64 << w), (1i64 << w) - 1) } else { (0, (1i64 << w) - 1) };
                let c = v.clamp(lo, hi);
                self.q |= c != v;
                c as u32
            }
            20 | 28 => {
                if lsb + w > 31 {
                    return Err(Stop::Undef);
                }
                let up = a << (31 - lsb - w);
                if h >> 7 & 1 == 0 { (up as i32 >> (31 - w)) as u32 } else { up >> (31 - w) }
            }
            22 => {
                if w < lsb {
                    return Err(Stop::Undef);
                }
                let mask = (u32::MAX >> (31 - (w - lsb))) << lsb;
                let src = if rn == 15 { 0 } else { self.r[rn] << lsb };
                self.r[rd] & !mask | src & mask
            }
            _ => return Err(Stop::Undef),
        };
        self.r[rd] = if rd == SP { r & !3 } else { r };
        Ok(())
    }

    fn control<B: Bus>(&mut self, _bus: &mut B, h: u32, l: u32, pc: u32) -> Res {
        let s = h >> 10 & 1;
        let (j1, j2) = (l >> 13 & 1, l >> 11 & 1);
        let long = {
            let i1 = !(j1 ^ s) & 1;
            let i2 = !(j2 ^ s) & 1;
            let v = s << 24 | i1 << 23 | i2 << 22 | (h & 0x3FF) << 12 | (l & 0x7FF) << 1;
            (v << 7) as i32 >> 7
        };
        match (l >> 14 & 1, l >> 12 & 1) {
            (0, 0) if h >> 7 & 7 != 7 => {
                if self.cond(h >> 6 & 15) {
                    let v = s << 20 | j2 << 19 | j1 << 18 | (h & 0x3F) << 12 | (l & 0x7FF) << 1;
                    self.branch(pc.wrapping_add(4).wrapping_add(((v << 11) as i32 >> 11) as u32));
                }
            }
            (0, 0) => match h >> 4 & 0x7F {
                0x38 | 0x39 => self.msr(l & 0xFF, l >> 10 & 3, self.r[(h & 15) as usize])?,
                0x3A => self.hint(l & 0xFF),
                0x3B => match l >> 4 & 15 {
                    2 => self.exclusive = None,
                    4..=6 => {}
                    _ => return Err(Stop::Undef),
                },
                0x3E | 0x3F => {
                    let v = self.mrs(l & 0xFF);
                    self.r[(l >> 8 & 15) as usize] = v;
                }
                _ => return Err(Stop::Undef),
            },
            (0, _) => self.branch(pc.wrapping_add(4).wrapping_add(long as u32)),
            (_, 1) => {
                self.r[LR] = pc.wrapping_add(4) | 1;
                self.branch(pc.wrapping_add(4).wrapping_add(long as u32));
            }
            _ => return Err(Stop::Undef),
        }
        Ok(())
    }

    fn mrs(&self, sys: u32) -> u32 {
        let x = self.xpsr();
        match sys {
            0..=3 => x & (if sys & 1 != 0 { 0x1FF } else { 0 } | if sys & 4 == 0 { 0xF800_0000 } else { 0 }),
            5..=7 => x & if sys & 1 != 0 { 0x1FF } else { 0 },
            8 => self.msp(),
            9 => self.psp(),
            10 if self.m33 => self.msplim,
            11 if self.m33 => self.psplim,
            16 => self.primask as u32,
            17 | 18 => self.basepri as u32,
            19 => self.faultmask as u32,
            20 => self.control,
            _ => 0,
        }
    }

    fn msr(&mut self, sys: u32, mask: u32, v: u32) -> Res {
        match sys {
            0..=3 => {
                if mask & 2 != 0 {
                    self.set_flags(v);
                }
            }
            8 => self.set_msp(v & !3),
            9 => self.set_psp(v & !3),
            10 if self.m33 => self.msplim = v & !7,
            11 if self.m33 => self.psplim = v & !7,
            16 => self.primask = v & 1 != 0,
            17 => self.basepri = v as u8 & 0xF0,
            18 => {
                let p = v as u8 & 0xF0;
                if p != 0 && (self.basepri == 0 || p < self.basepri) {
                    self.basepri = p;
                }
            }
            19 => self.faultmask = v & 1 != 0,
            20 => {
                if self.ipsr == 0 && (v ^ self.control) & 2 != 0 {
                    core::mem::swap(&mut self.r[SP], &mut self.sp_other);
                    self.control ^= 2;
                }
                let mask = if self.m33 { 5 } else { 1 };
                self.control = self.control & 2 | v & mask;
            }
            _ => {}
        }
        Ok(())
    }

    fn multiple<B: Bus>(&mut self, bus: &mut B, h: u32, l: u32) -> Res {
        let rn = (h & 15) as usize;
        let (load, wb) = (h >> 4 & 1 != 0, h >> 5 & 1 != 0);
        let n = l.count_ones();
        let up = match h >> 7 & 3 {
            1 => true,
            2 => false,
            _ => return Err(Stop::Undef),
        };
        if n < 2 || rn == 15 {
            return Err(Stop::Undef);
        }
        let base = self.r[rn];
        let end = if up { base.wrapping_add(n * 4) } else { base.wrapping_sub(n * 4) };
        let mut a = if up { base } else { end };
        if a & 3 != 0 {
            return Err(Stop::Unaligned);
        }
        self.cycles += n as u64;
        if !load {
            for i in 0..15 {
                if l >> i & 1 != 0 {
                    self.wr32(bus, a, self.r[i]);
                    a = a.wrapping_add(4);
                }
            }
            if wb {
                self.r[rn] = end;
            }
            return Ok(());
        }
        if wb && l >> rn & 1 == 0 {
            self.r[rn] = end;
        }
        for i in 0..15 {
            if l >> i & 1 != 0 {
                let v = self.rd32(bus, a);
                self.r[i] = if i == SP { v & !3 } else { v };
                a = a.wrapping_add(4);
            }
        }
        if l >> 15 != 0 {
            let to = self.rd32(bus, a);
            return self.bx(bus, to);
        }
        Ok(())
    }

    fn dual<B: Bus>(&mut self, bus: &mut B, h: u32, l: u32, pc: u32) -> Res {
        let rn = h & 15;
        let (rt, rt2) = ((l >> 12 & 15) as usize, (l >> 8 & 15) as usize);
        let (p, u, w, load) = (h >> 8 & 1, h >> 7 & 1, h >> 5 & 1, h >> 4 & 1 != 0);
        if p == 0 && w == 0 {
            if u == 0 {
                // ARMv8-M TT / TTT / TTA / TTAT (0xE84n 0xFd00/40/80/C0) shares h=0xE84n with STREX, distinguished by rt==15.
                if !load && rt == 15 && self.m33 {
                    // Non-Secure / default flat-memory TT response: valid region, RW accessible.
                    self.r[rt2] = 0x000C_0000;
                    return Ok(());
                }
                // LDREX, STREX
                let a = self.r[rn as usize].wrapping_add((l & 0xFF) * 4);
                if a & 3 != 0 {
                    return Err(Stop::Unaligned);
                }
                return self.exclusive(bus, a, 4, load, rt, rt2);
            }
            let k = l >> 4 & 15;
            match k {
                0 | 1 if load => {
                    // TBB, TBH
                    let m = self.r[(l & 15) as usize];
                    let base = self.reg(rn, pc);
                    let off = if k == 0 { self.rd8(bus, base.wrapping_add(m)) } else { self.rd16u(bus, base.wrapping_add(m << 1)) };
                    self.branch(pc.wrapping_add(4).wrapping_add(off * 2));
                    return Ok(());
                }
                4 | 5 => {
                    let a = self.r[rn as usize];
                    return self.exclusive(bus, a, k - 3, load, rt, (l & 15) as usize);
                }
                // ARMv8-M Mainline Load-Acquire / Store-Release (LDA, STL, LDAEX, STLEX)
                8..=15 if self.m33 => {
                    let a = self.r[rn as usize];
                    let sz = match k & 3 { 0 => 1, 1 => 2, _ => 4 };
                    let excl = k & 4 != 0;
                    if excl {
                        return self.exclusive(bus, a, sz, load, rt, (l & 15) as usize);
                    }
                    if load {
                        self.r[rt] = match sz { 1 => self.rd8(bus, a), 2 => self.rd16u(bus, a), _ => self.rd32(bus, a) };
                    } else {
                        match sz {
                            1 => self.wr8(bus, a, self.r[rt] & 0xFF),
                            2 => self.wr16(bus, a, self.r[rt] & 0xFFFF),
                            _ => self.wr32(bus, a, self.r[rt]),
                        }
                    }
                    return Ok(());
                }
                _ => return Err(Stop::Undef),
            }
        }
        if h == 0xE97F && l == 0xE97F && self.m33 {
            // ARMv8-M SG (Secure Gateway): NOP in non-TrustZone mode.
            return Ok(());
        }
        let base = self.reg(rn, pc);
        let base = if rn == 15 { base & !3 } else { base };
        let off = (l & 0xFF) * 4;
        let moved = if u == 1 { base.wrapping_add(off) } else { base.wrapping_sub(off) };
        let a = if p == 1 { moved } else { base };
        if a & 3 != 0 {
            return Err(Stop::Unaligned);
        }
        self.cycles += 2;
        if load {
            let x = self.rd32(bus, a);
            let y = self.rd32(bus, a.wrapping_add(4));
            if w == 1 {
                self.r[rn as usize] = moved;
            }
            self.r[rt] = x;
            self.r[rt2] = y;
        } else {
            self.wr32(bus, a, self.r[rt]);
            self.wr32(bus, a.wrapping_add(4), self.r[rt2]);
            if w == 1 {
                self.r[rn as usize] = moved;
            }
        }
        Ok(())
    }

    fn exclusive<B: Bus>(&mut self, bus: &mut B, a: u32, size: u32, load: bool, rt: usize, rd: usize) -> Res {
        self.cycles += 1;
        if load {
            self.r[rt] = match size {
                1 => self.rd8(bus, a),
                2 => self.rd16(bus, a),
                _ => self.rd32(bus, a),
            };
            self.exclusive = Some(a);
            return Ok(());
        }
        let ok = self.exclusive.take() == Some(a);
        if ok {
            match size {
                1 => self.wr8(bus, a, self.r[rt] & 0xFF),
                2 => self.wr16(bus, a, self.r[rt] & 0xFFFF),
                _ => self.wr32(bus, a, self.r[rt]),
            }
        }
        self.r[rd] = !ok as u32;
        Ok(())
    }

    /// Address of a single load or store, with write-back applied by the
    /// caller. Returns (address, new base).
    fn address(&self, h: u32, l: u32, pc: u32) -> Result<(u32, Option<u32>), Stop> {
        let rn = h & 15;
        if rn == 15 {
            let base = pc.wrapping_add(4) & !3;
            let off = l & 0xFFF;
            return Ok((if h >> 7 & 1 != 0 { base.wrapping_add(off) } else { base.wrapping_sub(off) }, None));
        }
        let base = self.r[rn as usize];
        if h >> 7 & 1 != 0 {
            return Ok((base.wrapping_add(l & 0xFFF), None));
        }
        if l >> 11 & 1 != 0 {
            let off = l & 0xFF;
            let moved = if l >> 9 & 1 != 0 { base.wrapping_add(off) } else { base.wrapping_sub(off) };
            return match (l >> 10 & 1, l >> 8 & 1) {
                (1, 0) => Ok((moved, None)),
                (1, _) => Ok((moved, Some(moved))),
                (_, 1) => Ok((base, Some(moved))),
                _ => Err(Stop::Undef),
            };
        }
        if l >> 6 & 31 != 0 {
            return Err(Stop::Undef);
        }
        Ok((base.wrapping_add(self.r[(l & 15) as usize] << (l >> 4 & 3)), None))
    }

    fn store<B: Bus>(&mut self, bus: &mut B, h: u32, l: u32) -> Res {
        if h & 15 == 15 {
            return Err(Stop::Undef);
        }
        let (a, wb) = self.address(h, l, 0)?;
        let v = self.r[(l >> 12 & 15) as usize];
        self.cycles += 1;
        match h >> 5 & 3 {
            0 => self.wr8(bus, a, v & 0xFF),
            1 => self.wr16u(bus, a, v),
            2 => self.wr32u(bus, a, v),
            _ => return Err(Stop::Undef),
        }
        if let Some(n) = wb {
            self.r[(h & 15) as usize] = n;
        }
        Ok(())
    }

    fn load<B: Bus>(&mut self, bus: &mut B, h: u32, l: u32, pc: u32) -> Res {
        let (a, wb) = self.address(h, l, pc)?;
        let rt = (l >> 12 & 15) as usize;
        let signed = h >> 8 & 1 != 0;
        let size = h >> 5 & 3;
        if size == 3 || (signed && size == 2) {
            return Err(Stop::Undef);
        }
        // Byte and halfword loads to PC are preload hints.
        if rt == 15 && size < 2 {
            return Ok(());
        }
        self.cycles += 1;
        let v = match (size, signed) {
            (0, false) => self.rd8(bus, a),
            (0, _) => self.rd8(bus, a) as i8 as u32,
            (1, false) => self.rd16u(bus, a),
            (1, _) => self.rd16u(bus, a) as i16 as u32,
            _ => self.rd32u(bus, a),
        };
        if let Some(n) = wb {
            self.r[(h & 15) as usize] = n;
        }
        match rt {
            PC => return self.bx(bus, v),
            SP => self.r[SP] = v & !3,
            _ => self.r[rt] = v,
        }
        Ok(())
    }

    fn dp_reg(&mut self, h: u32, l: u32) -> Res {
        let (rn, rd, rm) = ((h & 15) as usize, (l >> 8 & 15) as usize, (l & 15) as usize);
        if l >> 12 != 15 {
            return Err(Stop::Undef);
        }
        let k = h >> 4 & 15;
        let m = self.r[rm];
        if k < 8 && l >> 4 & 15 == 0 {
            let (r, c) = crate::thumb::shift(k >> 1, self.r[rn], m & 0xFF, self.c);
            self.r[rd] = r;
            if k & 1 != 0 {
                self.set_nz(r);
                self.c = c;
            }
            return Ok(());
        }
        if k < 8 && l >> 7 & 1 != 0 {
            // Extends (rn == 15) and Cortex-M33 DSP Extend-and-Add (rn != 15) / *B16 variants.
            if rn != 15 && !self.m33 {
                return Err(Stop::Undef);
            }
            let v = m.rotate_right((l >> 4 & 3) * 8);
            let base = if rn == 15 { 0 } else { self.r[rn] };
            self.r[rd] = match k {
                0 => base.wrapping_add(v as i16 as u32),                       // SXTH / SXTAH
                1 => base.wrapping_add(v & 0xFFFF),                            // UXTH / UXTAH
                2 if self.m33 => {
                    // SXTB16 / SXTAB16
                    let lo = ((base & 0xFFFF).wrapping_add((v as i8 as i16) as u16 as u32)) & 0xFFFF;
                    let hi = (((base >> 16) & 0xFFFF).wrapping_add((((v >> 16) as i8 as i16) as u16) as u32)) & 0xFFFF;
                    lo | (hi << 16)
                }
                3 if self.m33 => {
                    // UXTB16 / UXTAB16
                    let lo = ((base & 0xFFFF).wrapping_add(v & 0xFF)) & 0xFFFF;
                    let hi = (((base >> 16) & 0xFFFF).wrapping_add((v >> 16) & 0xFF)) & 0xFFFF;
                    lo | (hi << 16)
                }
                4 => base.wrapping_add(v as i8 as u32),                        // SXTB / SXTAB
                5 => base.wrapping_add(v & 0xFF),                              // UXTB / UXTAB
                _ => return Err(Stop::Undef),
            };
            return Ok(());
        }
        if l >> 6 & 3 != 2 {
            return Err(Stop::Undef);
        }
        self.r[rd] = match (k, l >> 4 & 3) {
            (9, 0) => m.swap_bytes(),
            (9, 1) => m.swap_bytes().rotate_left(16),
            (9, 2) => m.reverse_bits(),
            (9, _) => (m as u16).swap_bytes() as i16 as u32,
            (11, 0) => m.leading_zeros(),
            _ => return Err(Stop::Undef),
        };
        Ok(())
    }

    fn multiply(&mut self, h: u32, l: u32) -> Res {
        let op1 = h >> 4 & 7;
        let op2 = l >> 4 & 3;
        if l >> 6 & 3 != 0 {
            return Err(Stop::Undef);
        }
        let n = self.r[(h & 15) as usize];
        let m = self.r[(l & 15) as usize];
        let ra = l >> 12 & 15;
        let rd = (l >> 8 & 15) as usize;
        let acc = if ra == 15 { 0 } else { self.r[ra as usize] };

        if op1 == 0 {
            if op2 >= 2 || (op2 == 1 && ra == 15) {
                return Err(Stop::Undef);
            }
            let p = n.wrapping_mul(m);
            self.cycles += (ra != 15) as u64;
            self.r[rd] = if op2 == 1 { acc.wrapping_sub(p) } else { acc.wrapping_add(p) };
            return Ok(());
        }
        if !self.m33 {
            return Err(Stop::Undef);
        }

        // Cortex-M33 DSP 32-bit multiply family
        self.cycles += 1;
        let res = match op1 {
            // SMULBB/BT/TB/TT (ra == 15) and SMLABB/BT/TB/TT (ra != 15)
            1 => {
                let x = if op2 & 2 != 0 { (n >> 16) as i16 } else { n as i16 } as i32;
                let y = if op2 & 1 != 0 { (m >> 16) as i16 } else { m as i16 } as i32;
                (acc as i32).wrapping_add(x.wrapping_mul(y)) as u32
            }
            // SMUAD/SMUADX/SMLAD/SMLADX (op2 & 2 == 0)
            2 if op2 < 2 => {
                let m2 = if op2 & 1 != 0 { m.rotate_right(16) } else { m };
                let p1 = (n as i16 as i32) * (m2 as i16 as i32);
                let p2 = ((n >> 16) as i16 as i32) * ((m2 >> 16) as i16 as i32);
                (acc as i32).wrapping_add(p1.wrapping_add(p2)) as u32
            }
            // SMULWB/SMULWT (ra == 15) and SMLAWB/SMLAWT (ra != 15)
            3 if op2 < 2 => {
                let y = if op2 & 1 != 0 { (m >> 16) as i16 } else { m as i16 } as i64;
                let prod = ((n as i32 as i64 * y) >> 16) as i32;
                (acc as i32).wrapping_add(prod) as u32
            }
            // SMUSD/SMUSDX/SMLSD/SMLSDX (op2 < 2)
            4 if op2 < 2 => {
                let m2 = if op2 & 1 != 0 { m.rotate_right(16) } else { m };
                let p1 = (n as i16 as i32) * (m2 as i16 as i32);
                let p2 = ((n >> 16) as i16 as i32) * ((m2 >> 16) as i16 as i32);
                (acc as i32).wrapping_add(p1.wrapping_sub(p2)) as u32
            }
            // SMMUL/SMMULR (ra == 15) and SMMLA/SMMLAR (ra != 15) — emitted by GCC for signed div-by-const
            5 if op2 < 2 => {
                let mut prod = (n as i32 as i64) * (m as i32 as i64);
                if ra != 15 {
                    prod = prod.wrapping_add((acc as i64) << 32);
                }
                if op2 == 1 {
                    prod = prod.wrapping_add(0x8000_0000);
                }
                (prod >> 32) as u32
            }
            // SMMLS/SMMLSR (ra != 15)
            6 if op2 < 2 && ra != 15 => {
                let mut prod = ((acc as i64) << 32).wrapping_sub((n as i32 as i64) * (m as i32 as i64));
                if op2 == 1 {
                    prod = prod.wrapping_add(0x8000_0000);
                }
                (prod >> 32) as u32
            }
            // USAD8 (ra == 15) / USADA8 (ra != 15)
            7 if op2 == 0 => {
                let mut sum = acc;
                for i in 0..4 {
                    let a = ((n >> (i * 8)) & 0xFF) as i32;
                    let b = ((m >> (i * 8)) & 0xFF) as i32;
                    sum = sum.wrapping_add((a - b).unsigned_abs());
                }
                sum
            }
            _ => return Err(Stop::Undef),
        };
        self.r[rd] = res;
        Ok(())
    }

    fn long_multiply(&mut self, h: u32, l: u32) -> Res {
        let (n, m) = (self.r[(h & 15) as usize], self.r[(l & 15) as usize]);
        let (lo, hi) = ((l >> 12 & 15) as usize, (l >> 8 & 15) as usize);
        let acc = self.r[lo] as u64 | (self.r[hi] as u64) << 32;
        let signed = (n as i32 as i64).wrapping_mul(m as i32 as i64) as u64;
        let unsigned = n as u64 * m as u64;
        let v = match (h >> 4 & 7, l >> 4 & 15) {
            (0, 0) => signed,
            (2, 0) => unsigned,
            (4, 0) => acc.wrapping_add(signed),
            (6, 0) => acc.wrapping_add(unsigned),
            // UMAAL (Cortex-M33 / DSP)
            (6, 6) if self.m33 => unsigned.wrapping_add(self.r[lo] as u64).wrapping_add(self.r[hi] as u64),
            // SMLALBB/BT/TB/TT (Cortex-M33 / DSP)
            (4, op2 @ 8..=11) if self.m33 => {
                let x = if op2 & 2 != 0 { (n >> 16) as i16 } else { n as i16 } as i64;
                let y = if op2 & 1 != 0 { (m >> 16) as i16 } else { m as i16 } as i64;
                acc.wrapping_add((x * y) as u64)
            }
            (k @ (1 | 3), 15) => {
                if m == 0 && self.ccr & 16 != 0 {
                    return Err(Stop::DivZero);
                }
                self.cycles += 5;
                self.r[hi] = if m == 0 {
                    0
                } else if k == 1 {
                    (n as i32).wrapping_div(m as i32) as u32
                } else {
                    n / m
                };
                return Ok(());
            }
            _ => return Err(Stop::Undef),
        };
        self.cycles += 3;
        self.r[lo] = v as u32;
        self.r[hi] = (v >> 32) as u32;
        Ok(())
    }
}
