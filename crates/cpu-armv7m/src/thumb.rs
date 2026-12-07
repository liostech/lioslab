//! 16-bit instructions.

use crate::{add_with_carry, Bus, Cpu, Res, Stop, LR, SP};

/// Shift as the register-shift instructions do: result and carry.
pub(crate) fn shift(kind: u32, v: u32, n: u32, c: bool) -> (u32, bool) {
    if n == 0 {
        return (v, c);
    }
    match kind {
        0 => match n {
            1..=31 => (v << n, v >> (32 - n) & 1 != 0),
            32 => (0, v & 1 != 0),
            _ => (0, false),
        },
        1 => match n {
            1..=31 => (v >> n, v >> (n - 1) & 1 != 0),
            32 => (0, v >> 31 != 0),
            _ => (0, false),
        },
        2 => {
            let n = n.min(32);
            let r = ((v as i32 as i64) >> n) as u32;
            (r, ((v as i32 as i64) >> (n - 1)) & 1 != 0)
        }
        _ => {
            let r = v.rotate_right(n & 31);
            (r, r >> 31 != 0)
        }
    }
}

/// Immediate shift: 0 means 32 for right shifts and RRX for rotates.
pub(crate) fn imm_shift(kind: u32, v: u32, n: u32, c: bool) -> (u32, bool) {
    match (kind, n) {
        (1 | 2, 0) => shift(kind, v, 32, c),
        (3, 0) => (v >> 1 | (c as u32) << 31, v & 1 != 0),
        _ => shift(kind, v, n, c),
    }
}

impl Cpu {
    fn adds(&mut self, rd: usize, a: u32, b: u32, carry: bool, flags: bool) {
        let (r, c, v) = add_with_carry(a, b, carry);
        self.r[rd] = r;
        if flags {
            self.set_nz(r);
            self.c = c;
            self.v = v;
        }
    }

    pub(crate) fn compare(&mut self, a: u32, b: u32, carry: bool) {
        let (r, c, v) = add_with_carry(a, b, carry);
        self.set_nz(r);
        self.c = c;
        self.v = v;
    }

    pub(crate) fn thumb<B: Bus>(&mut self, bus: &mut B, op: u32, pc: u32, in_it: bool) -> Res {
        let flags = !in_it;
        let lo = |s: u32| (op >> s & 7) as usize;
        match op >> 11 {
            0..=2 => {
                let (r, c) = imm_shift(op >> 11, self.r[lo(3)], op >> 6 & 31, self.c);
                self.r[lo(0)] = r;
                if flags {
                    self.set_nz(r);
                    self.c = c;
                }
            }
            3 => {
                let b = if op >> 10 & 1 != 0 { op >> 6 & 7 } else { self.r[lo(6)] };
                let a = self.r[lo(3)];
                if op >> 9 & 1 != 0 {
                    self.adds(lo(0), a, !b, true, flags);
                } else {
                    self.adds(lo(0), a, b, false, flags);
                }
            }
            4 => {
                self.r[lo(8)] = op & 0xFF;
                if flags {
                    self.set_nz(op & 0xFF);
                }
            }
            5 => self.compare(self.r[lo(8)], !(op & 0xFF), true),
            6 => self.adds(lo(8), self.r[lo(8)], op & 0xFF, false, flags),
            7 => self.adds(lo(8), self.r[lo(8)], !(op & 0xFF), true, flags),
            8 if op >> 10 & 1 == 0 => return self.alu16(op, flags),
            8 => {
                let rm = op >> 3 & 15;
                let rd = op & 7 | op >> 4 & 8;
                match op >> 8 & 3 {
                    0 => {
                        let r = self.reg(rd, pc).wrapping_add(self.reg(rm, pc));
                        return self.write_reg(rd, r);
                    }
                    1 => self.compare(self.reg(rd, pc), !self.reg(rm, pc), true),
                    2 => {
                        let r = self.reg(rm, pc);
                        return self.write_reg(rd, r);
                    }
                    _ => {
                        let to = self.reg(rm, pc);
                        if op >> 7 & 1 != 0 {
                            self.r[LR] = pc.wrapping_add(2) | 1;
                            self.branch(to);
                            return if to & 1 == 0 { Err(Stop::BadState) } else { Ok(()) };
                        }
                        return self.bx(bus, to);
                    }
                }
            }
            9 => {
                let a = (pc.wrapping_add(4) & !3).wrapping_add((op & 0xFF) * 4);
                self.r[lo(8)] = self.rd32(bus, a);
                self.cycles += 1;
            }
            10 | 11 => {
                let a = self.r[lo(3)].wrapping_add(self.r[lo(6)]);
                let t = lo(0);
                self.cycles += 1;
                match op >> 9 & 7 {
                    0 => self.wr32u(bus, a, self.r[t]),
                    1 => self.wr16u(bus, a, self.r[t]),
                    2 => self.wr8(bus, a, self.r[t] & 0xFF),
                    3 => self.r[t] = self.rd8(bus, a) as i8 as u32,
                    4 => self.r[t] = self.rd32u(bus, a),
                    5 => self.r[t] = self.rd16u(bus, a),
                    6 => self.r[t] = self.rd8(bus, a),
                    _ => self.r[t] = self.rd16u(bus, a) as i16 as u32,
                }
            }
            12..=17 => {
                let (k, n, t) = (op >> 6 & 31, self.r[lo(3)], lo(0));
                self.cycles += 1;
                match op >> 11 {
                    12 => self.wr32u(bus, n.wrapping_add(k * 4), self.r[t]),
                    13 => self.r[t] = self.rd32u(bus, n.wrapping_add(k * 4)),
                    14 => self.wr8(bus, n.wrapping_add(k), self.r[t] & 0xFF),
                    15 => self.r[t] = self.rd8(bus, n.wrapping_add(k)),
                    16 => self.wr16u(bus, n.wrapping_add(k * 2), self.r[t]),
                    _ => self.r[t] = self.rd16u(bus, n.wrapping_add(k * 2)),
                }
            }
            18 | 19 => {
                let a = self.r[SP].wrapping_add((op & 0xFF) * 4);
                self.cycles += 1;
                if op >> 11 & 1 != 0 {
                    self.r[lo(8)] = self.rd32u(bus, a);
                } else {
                    self.wr32u(bus, a, self.r[lo(8)]);
                }
            }
            20 => self.r[lo(8)] = (pc.wrapping_add(4) & !3).wrapping_add((op & 0xFF) * 4),
            21 => self.r[lo(8)] = self.r[SP].wrapping_add((op & 0xFF) * 4),
            22 | 23 => return self.misc16(bus, op, pc, in_it),
            24 | 25 => {
                let n = lo(8);
                let mut a = self.r[n];
                let load = op >> 11 & 1 != 0;
                for i in 0..8 {
                    if op >> i & 1 != 0 {
                        if load {
                            self.r[i] = self.rd32(bus, a & !3);
                        } else {
                            self.wr32(bus, a & !3, self.r[i]);
                        }
                        a = a.wrapping_add(4);
                        self.cycles += 1;
                    }
                }
                if !load || op >> n & 1 == 0 {
                    self.r[n] = a;
                }
            }
            26 | 27 => match op >> 8 & 15 {
                14 => return Err(Stop::Undef),
                15 => self.svc(),
                c => {
                    if self.cond(c) {
                        self.branch(pc.wrapping_add(4).wrapping_add((op as i8 as i32 * 2) as u32));
                    }
                }
            },
            28 => self.branch(pc.wrapping_add(4).wrapping_add(((op << 21) as i32 >> 20) as u32)),
            _ => return Err(Stop::Undef),
        }
        Ok(())
    }

    /// ADD and MOV to any register; PC is a branch.
    fn write_reg(&mut self, rd: u32, v: u32) -> Res {
        match rd {
            15 => self.branch(v),
            13 => self.r[SP] = v & !3,
            _ => self.r[rd as usize] = v,
        }
        Ok(())
    }

    fn alu16(&mut self, op: u32, flags: bool) -> Res {
        let (d, m) = ((op & 7) as usize, (op >> 3 & 7) as usize);
        let (a, b) = (self.r[d], self.r[m]);
        let k = op >> 6 & 15;
        let res = match k {
            0 | 8 => a & b,
            1 => a ^ b,
            2 | 3 | 4 | 7 => {
                let kind = [0, 0, 0, 1, 2, 0, 0, 3][k as usize];
                let (r, c) = shift(kind, a, b & 0xFF, self.c);
                if flags {
                    self.c = c;
                }
                r
            }
            5 => {
                self.adds(d, a, b, self.c, flags);
                return Ok(());
            }
            6 => {
                self.adds(d, a, !b, self.c, flags);
                return Ok(());
            }
            9 => {
                self.adds(d, !b, 0, true, flags);
                return Ok(());
            }
            10 => {
                self.compare(a, !b, true);
                return Ok(());
            }
            11 => {
                self.compare(a, b, false);
                return Ok(());
            }
            12 => a | b,
            13 => a.wrapping_mul(b),
            14 => a & !b,
            _ => !b,
        };
        if k == 8 {
            self.set_nz(res);
            return Ok(());
        }
        self.r[d] = res;
        if flags {
            self.set_nz(res);
        }
        Ok(())
    }

    fn misc16<B: Bus>(&mut self, bus: &mut B, op: u32, pc: u32, in_it: bool) -> Res {
        let (d, m) = ((op & 7) as usize, (op >> 3 & 7) as usize);
        match op >> 8 & 15 {
            0 => {
                let k = (op & 0x7F) * 4;
                self.r[SP] = if op >> 7 & 1 != 0 { self.r[SP].wrapping_sub(k) } else { self.r[SP].wrapping_add(k) };
            }
            1 | 3 | 9 | 11 => {
                // CBZ, CBNZ
                if (self.r[d] == 0) != (op >> 11 & 1 != 0) {
                    self.branch(pc.wrapping_add(4).wrapping_add((op >> 9 & 1) << 6 | (op >> 3 & 31) << 1));
                }
            }
            2 => {
                let v = self.r[m];
                self.r[d] = match op >> 6 & 3 {
                    0 => v as i16 as u32,
                    1 => v as i8 as u32,
                    2 => v & 0xFFFF,
                    _ => v & 0xFF,
                };
            }
            4 | 5 => {
                let mut a = self.r[SP].wrapping_sub((op & 0x1FF).count_ones() * 4);
                self.r[SP] = a;
                for i in 0..9 {
                    if op >> i & 1 != 0 {
                        let v = self.r[if i == 8 { LR } else { i }];
                        self.wr32(bus, a & !3, v);
                        a = a.wrapping_add(4);
                        self.cycles += 1;
                    }
                }
            }
            6 => match op & 0xFF {
                0x62 => self.primask = false,
                0x72 => self.primask = true,
                0x61 => self.faultmask = false,
                0x71 => self.faultmask = true,
                0x63 => (self.primask, self.faultmask) = (false, false),
                0x73 => (self.primask, self.faultmask) = (true, true),
                _ => return Err(Stop::Undef),
            },
            10 => {
                let v = self.r[m];
                self.r[d] = match op >> 6 & 3 {
                    0 => v.swap_bytes(),
                    1 => v.swap_bytes().rotate_left(16),
                    3 => (v as u16).swap_bytes() as i16 as u32,
                    _ => return Err(Stop::Undef),
                };
            }
            12 | 13 => {
                let mut a = self.r[SP];
                for i in 0..8 {
                    if op >> i & 1 != 0 {
                        self.r[i] = self.rd32(bus, a & !3);
                        a = a.wrapping_add(4);
                        self.cycles += 1;
                    }
                }
                if op >> 8 & 1 != 0 {
                    let to = self.rd32(bus, a & !3);
                    self.r[SP] = a.wrapping_add(4);
                    return self.bx(bus, to);
                }
                self.r[SP] = a;
            }
            14 => return Err(Stop::Bkpt),
            15 => {
                if op & 15 != 0 {
                    if in_it {
                        return Err(Stop::Undef);
                    }
                    self.it = op as u8;
                } else {
                    self.hint(op >> 4 & 15);
                }
            }
            _ => return Err(Stop::Undef),
        }
        Ok(())
    }

    pub(crate) fn hint(&mut self, k: u32) {
        match k {
            2 => {
                if self.event {
                    self.event = false;
                } else {
                    self.sleeping = true;
                    self.waiting_event = true;
                }
            }
            3 => {
                self.sleeping = true;
                self.waiting_event = false;
            }
            4 => {
                self.event = true;
                self.sev = true;
            }
            _ => {}
        }
    }
}
