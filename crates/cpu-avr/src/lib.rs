//! AVR (megaAVR / tinyAVR classic) interpreter: the full AVRe+ instruction set
//! with datasheet cycle counts.
//!
//! The register file, SREG, SP, RAMPZ and EIND live in the core. Everything
//! else in data space goes through `AvrBus`.
#![cfg_attr(not(test), no_std)]

pub trait AvrBus {
    /// Program memory, word addressed. Must accept any address.
    fn fetch(&mut self, word: u32) -> u16;
    /// Data space above the register file (0x20..).
    fn read(&mut self, addr: u16) -> u8;
    fn write(&mut self, addr: u16, val: u8);
    /// WDR executed.
    fn wdr(&mut self) {}
    /// SPM executed, with Z and r1:r0.
    fn spm(&mut self, _z: u32, _word: u16) {}
}

pub const C: u8 = 1 << 0;
pub const Z: u8 = 1 << 1;
pub const N: u8 = 1 << 2;
pub const V: u8 = 1 << 3;
pub const S: u8 = 1 << 4;
pub const H: u8 = 1 << 5;
pub const T: u8 = 1 << 6;
pub const I: u8 = 1 << 7;

const ADDR_RAMPZ: u16 = 0x5B;
const ADDR_EIND: u16 = 0x5C;
const ADDR_SPL: u16 = 0x5D;
const ADDR_SPH: u16 = 0x5E;
const ADDR_SREG: u16 = 0x5F;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Step {
    Ok,
    /// Asleep (SLEEP executed). No cycles consumed.
    Sleeping,
    /// BREAK instruction at PC. PC is left pointing at it.
    Break,
    /// Opcode that is not an instruction. PC is left pointing at it.
    Illegal,
}

pub struct Cpu {
    pub r: [u8; 32],
    /// Word address.
    pub pc: u32,
    pub sp: u16,
    pub sreg: u8,
    pub rampz: u8,
    pub eind: u8,
    pub cycles: u64,
    pub sleeping: bool,
    /// Chips with more than 128 KB of flash push 3-byte return addresses.
    pub wide_pc: bool,
    pub pc_mask: u32,
    /// One instruction runs after SEI/RETI before an interrupt is taken.
    pub int_delay: bool,
}

impl Cpu {
    pub const fn new() -> Self {
        Cpu {
            r: [0; 32],
            pc: 0,
            sp: 0,
            sreg: 0,
            rampz: 0,
            eind: 0,
            cycles: 0,
            sleeping: false,
            wide_pc: false,
            pc_mask: 0x3FFF,
            int_delay: false,
        }
    }

    pub fn reset(&mut self, sp: u16) {
        self.r = [0; 32];
        self.pc = 0;
        self.sp = sp;
        self.sreg = 0;
        self.rampz = 0;
        self.eind = 0;
        self.sleeping = false;
        self.int_delay = false;
    }

    #[inline]
    fn pair(&self, i: usize) -> u16 {
        u16::from_le_bytes([self.r[i], self.r[i + 1]])
    }
    #[inline]
    fn set_pair(&mut self, i: usize, v: u16) {
        [self.r[i], self.r[i + 1]] = v.to_le_bytes();
    }

    #[inline]
    pub fn load<B: AvrBus>(&mut self, bus: &mut B, a: u16) -> u8 {
        match a {
            0..=0x1F => self.r[a as usize],
            ADDR_SREG => self.sreg,
            ADDR_SPL => self.sp as u8,
            ADDR_SPH => (self.sp >> 8) as u8,
            ADDR_RAMPZ => self.rampz,
            ADDR_EIND => self.eind,
            _ => bus.read(a),
        }
    }

    #[inline]
    pub fn store<B: AvrBus>(&mut self, bus: &mut B, a: u16, v: u8) {
        match a {
            0..=0x1F => self.r[a as usize] = v,
            ADDR_SREG => {
                if v & !self.sreg & I != 0 {
                    self.int_delay = true;
                }
                self.sreg = v
            }
            ADDR_SPL => self.sp = (self.sp & 0xFF00) | v as u16,
            ADDR_SPH => self.sp = (self.sp & 0xFF) | (v as u16) << 8,
            ADDR_RAMPZ => self.rampz = v,
            ADDR_EIND => self.eind = v,
            _ => bus.write(a, v),
        }
    }

    #[inline]
    fn push<B: AvrBus>(&mut self, bus: &mut B, v: u8) {
        self.store(bus, self.sp, v);
        self.sp = self.sp.wrapping_sub(1);
    }
    #[inline]
    fn pop<B: AvrBus>(&mut self, bus: &mut B) -> u8 {
        self.sp = self.sp.wrapping_add(1);
        self.load(bus, self.sp)
    }

    fn push_pc<B: AvrBus>(&mut self, bus: &mut B, pc: u32) {
        self.push(bus, pc as u8);
        self.push(bus, (pc >> 8) as u8);
        if self.wide_pc {
            self.push(bus, (pc >> 16) as u8);
        }
    }

    fn pop_pc<B: AvrBus>(&mut self, bus: &mut B) -> u32 {
        let mut pc = 0;
        if self.wide_pc {
            pc = (self.pop(bus) as u32) << 16;
        }
        pc |= (self.pop(bus) as u32) << 8;
        pc |= self.pop(bus) as u32;
        pc & self.pc_mask
    }

    /// Enter the interrupt at word address `vector`.
    pub fn interrupt<B: AvrBus>(&mut self, bus: &mut B, vector: u32) {
        if core::mem::take(&mut self.sleeping) {
            self.cycles += 4;
        }
        self.push_pc(bus, self.pc);
        self.sreg &= !I;
        self.pc = vector;
        self.cycles += if self.wide_pc { 5 } else { 4 };
    }

    #[inline]
    fn flags(&mut self, mask: u8, val: u8) {
        self.sreg = (self.sreg & !mask) | (val & mask);
    }

    #[inline]
    fn nzvs(res: u8, v: bool) -> u8 {
        let n = res & 0x80 != 0;
        ((res == 0) as u8) << 1 | (n as u8) << 2 | (v as u8) << 3 | ((n ^ v) as u8) << 4
    }

    #[inline]
    fn add(&mut self, a: u8, b: u8, carry: bool) -> u8 {
        let wide = a as u16 + b as u16 + carry as u16;
        let res = wide as u8;
        let v = (a ^ res) & (b ^ res) & 0x80 != 0;
        let h = (a ^ b ^ res) & 0x10 != 0;
        let f = Self::nzvs(res, v) | (wide > 0xFF) as u8 | (h as u8) << 5;
        self.flags(C | Z | N | V | S | H, f);
        res
    }

    #[inline]
    fn sub(&mut self, a: u8, b: u8, carry: bool, keep_z: bool) -> u8 {
        let res = a.wrapping_sub(b).wrapping_sub(carry as u8);
        let c = (a as u16) < b as u16 + carry as u16;
        let v = (a ^ b) & (a ^ res) & 0x80 != 0;
        let h = (a ^ b ^ res) & 0x10 != 0;
        let mut f = Self::nzvs(res, v) | c as u8 | (h as u8) << 5;
        if keep_z && self.sreg & Z == 0 {
            f &= !Z;
        }
        self.flags(C | Z | N | V | S | H, f);
        res
    }

    #[inline]
    fn logic(&mut self, res: u8) -> u8 {
        self.flags(Z | N | V | S, Self::nzvs(res, false));
        res
    }

    #[inline]
    fn shift_right(&mut self, a: u8, res: u8) -> u8 {
        let c = a & 1 != 0;
        let n = res & 0x80 != 0;
        self.flags(C | Z | N | V | S, Self::nzvs(res, n ^ c) | c as u8);
        res
    }

    fn mul_result(&mut self, v: u16, frac: bool) {
        let c = (v >> 15) as u8 & 1;
        let v = if frac { v << 1 } else { v };
        self.set_pair(0, v);
        self.flags(C | Z, c | ((v == 0) as u8) << 1);
    }

    #[inline]
    fn is_two_word(op: u16) -> bool {
        // LDS/STS and JMP/CALL
        op & 0xFC0F == 0x9000 || op & 0xFE0C == 0x940C
    }

    fn skip<B: AvrBus>(&mut self, bus: &mut B, next: u32) -> (u32, u64) {
        if Self::is_two_word(bus.fetch(next & self.pc_mask)) { (next + 2, 3) } else { (next + 1, 2) }
    }

    /// Execute one instruction.
    pub fn step<B: AvrBus>(&mut self, bus: &mut B) -> Step {
        if self.sleeping {
            return Step::Sleeping;
        }
        self.int_delay = false;
        let op = bus.fetch(self.pc);
        let mut next = self.pc + 1;
        let mut cyc: u64 = 1;
        let d = ((op >> 4) & 0x1F) as usize;
        let r = ((op & 0xF) | ((op >> 5) & 0x10)) as usize;
        let dh = d | 16; // upper-half registers for immediate forms
        let k = ((op & 0xF) | ((op >> 4) & 0xF0)) as u8;

        match op >> 12 {
            0x0 => match (op >> 10) & 3 {
                0 => match (op >> 8) & 3 {
                    0 if op == 0 => {}
                    1 => {
                        let v = self.pair(((op & 0xF) * 2) as usize);
                        self.set_pair((((op >> 4) & 0xF) * 2) as usize, v);
                    }
                    2 => {
                        let a = self.r[(((op >> 4) & 0xF) | 16) as usize] as i8 as i16;
                        let b = self.r[((op & 0xF) | 16) as usize] as i8 as i16;
                        self.mul_result(a.wrapping_mul(b) as u16, false);
                        cyc = 2;
                    }
                    3 => {
                        let a = self.r[(((op >> 4) & 7) | 16) as usize];
                        let b = self.r[((op & 7) | 16) as usize];
                        let su = (a as i8 as i16).wrapping_mul(b as i16) as u16;
                        match (op >> 3) & 0x11 {
                            0x00 => self.mul_result(su, false),
                            0x01 => self.mul_result(a as u16 * b as u16, true),
                            0x10 => {
                                self.mul_result((a as i8 as i16).wrapping_mul(b as i8 as i16) as u16, true)
                            }
                            _ => self.mul_result(su, true),
                        }
                        cyc = 2;
                    }
                    _ => return Step::Illegal,
                },
                1 => {
                    self.sub(self.r[d], self.r[r], self.sreg & C != 0, true);
                }
                2 => self.r[d] = self.sub(self.r[d], self.r[r], self.sreg & C != 0, true),
                _ => self.r[d] = self.add(self.r[d], self.r[r], false),
            },
            0x1 => match (op >> 10) & 3 {
                0 => {
                    if self.r[d] == self.r[r] {
                        (next, cyc) = self.skip(bus, next);
                    }
                }
                1 => {
                    self.sub(self.r[d], self.r[r], false, false);
                }
                2 => self.r[d] = self.sub(self.r[d], self.r[r], false, false),
                _ => self.r[d] = self.add(self.r[d], self.r[r], self.sreg & C != 0),
            },
            0x2 => match (op >> 10) & 3 {
                0 => self.r[d] = self.logic(self.r[d] & self.r[r]),
                1 => self.r[d] = self.logic(self.r[d] ^ self.r[r]),
                2 => self.r[d] = self.logic(self.r[d] | self.r[r]),
                _ => self.r[d] = self.r[r],
            },
            0x3 => {
                self.sub(self.r[dh], k, false, false);
            }
            0x4 => self.r[dh] = self.sub(self.r[dh], k, self.sreg & C != 0, true),
            0x5 => self.r[dh] = self.sub(self.r[dh], k, false, false),
            0x6 => self.r[dh] = self.logic(self.r[dh] | k),
            0x7 => self.r[dh] = self.logic(self.r[dh] & k),
            // LDD / STD with displacement
            0x8 | 0xA => {
                let q = (op & 7) | ((op >> 7) & 0x18) | ((op >> 8) & 0x20);
                let base = if op & 8 != 0 { self.pair(28) } else { self.pair(30) };
                let a = base.wrapping_add(q);
                if op & 0x200 != 0 {
                    self.store(bus, a, self.r[d]);
                } else {
                    self.r[d] = self.load(bus, a);
                }
                cyc = 2;
            }
            0x9 => match (op >> 8) & 0xF {
                // Loads
                0 | 1 => {
                    cyc = 2;
                    match op & 0xF {
                        0x0 => {
                            let a = bus.fetch(next & self.pc_mask);
                            next += 1;
                            self.r[d] = self.load(bus, a);
                        }
                        0x1 => {
                            let p = self.pair(30);
                            self.r[d] = self.load(bus, p);
                            self.set_pair(30, p.wrapping_add(1));
                        }
                        0x2 => {
                            let p = self.pair(30).wrapping_sub(1);
                            self.set_pair(30, p);
                            self.r[d] = self.load(bus, p);
                        }
                        // LPM / ELPM
                        m @ (0x4..=0x7) => {
                            let z = self.pair(30) as u32;
                            let full = if m >= 6 { (self.rampz as u32) << 16 | z } else { z };
                            self.r[d] = lpm(bus, full, self.pc_mask);
                            if m & 1 != 0 {
                                let n = full.wrapping_add(1);
                                self.set_pair(30, n as u16);
                                if m == 7 {
                                    self.rampz = (n >> 16) as u8;
                                }
                            }
                            cyc = 3;
                        }
                        0x9 => {
                            let p = self.pair(28);
                            self.r[d] = self.load(bus, p);
                            self.set_pair(28, p.wrapping_add(1));
                        }
                        0xA => {
                            let p = self.pair(28).wrapping_sub(1);
                            self.set_pair(28, p);
                            self.r[d] = self.load(bus, p);
                        }
                        0xC => {
                            let p = self.pair(26);
                            self.r[d] = self.load(bus, p);
                        }
                        0xD => {
                            let p = self.pair(26);
                            self.r[d] = self.load(bus, p);
                            self.set_pair(26, p.wrapping_add(1));
                        }
                        0xE => {
                            let p = self.pair(26).wrapping_sub(1);
                            self.set_pair(26, p);
                            self.r[d] = self.load(bus, p);
                        }
                        0xF => self.r[d] = self.pop(bus),
                        _ => return Step::Illegal,
                    }
                }
                // Stores
                2 | 3 => {
                    cyc = 2;
                    let v = self.r[d];
                    match op & 0xF {
                        0x0 => {
                            let a = bus.fetch(next & self.pc_mask);
                            next += 1;
                            self.store(bus, a, v);
                        }
                        0x1 => {
                            let p = self.pair(30);
                            self.store(bus, p, v);
                            self.set_pair(30, p.wrapping_add(1));
                        }
                        0x2 => {
                            let p = self.pair(30).wrapping_sub(1);
                            self.set_pair(30, p);
                            self.store(bus, p, v);
                        }
                        // XCH, LAS, LAC, LAT
                        m @ (0x4..=0x7) => {
                            let p = self.pair(30);
                            let old = self.load(bus, p);
                            let new = match m {
                                4 => v,
                                5 => old | v,
                                6 => old & !v,
                                _ => old ^ v,
                            };
                            self.store(bus, p, new);
                            self.r[d] = old;
                        }
                        0x9 => {
                            let p = self.pair(28);
                            self.store(bus, p, v);
                            self.set_pair(28, p.wrapping_add(1));
                        }
                        0xA => {
                            let p = self.pair(28).wrapping_sub(1);
                            self.set_pair(28, p);
                            self.store(bus, p, v);
                        }
                        0xC => {
                            let p = self.pair(26);
                            self.store(bus, p, v);
                        }
                        0xD => {
                            let p = self.pair(26);
                            self.store(bus, p, v);
                            self.set_pair(26, p.wrapping_add(1));
                        }
                        0xE => {
                            let p = self.pair(26).wrapping_sub(1);
                            self.set_pair(26, p);
                            self.store(bus, p, v);
                        }
                        0xF => self.push(bus, v),
                        _ => return Step::Illegal,
                    }
                }
                4 | 5 => match op & 0xF {
                    0x0 => {
                        let res = !self.r[d];
                        self.r[d] = res;
                        self.flags(C | Z | N | V | S, Self::nzvs(res, false) | C);
                    }
                    0x1 => {
                        let a = self.r[d];
                        let res = 0u8.wrapping_sub(a);
                        self.r[d] = res;
                        let h = (res | a) & 8 != 0;
                        let f = Self::nzvs(res, res == 0x80) | (res != 0) as u8 | (h as u8) << 5;
                        self.flags(C | Z | N | V | S | H, f);
                    }
                    0x2 => self.r[d] = self.r[d].rotate_left(4),
                    0x3 => {
                        let a = self.r[d];
                        let res = a.wrapping_add(1);
                        self.r[d] = res;
                        self.flags(Z | N | V | S, Self::nzvs(res, a == 0x7F));
                    }
                    0x5 => {
                        let a = self.r[d];
                        self.r[d] = self.shift_right(a, (a >> 1) | (a & 0x80));
                    }
                    0x6 => {
                        let a = self.r[d];
                        self.r[d] = self.shift_right(a, a >> 1);
                    }
                    0x7 => {
                        let a = self.r[d];
                        let res = (a >> 1) | (self.sreg & C) << 7;
                        self.r[d] = self.shift_right(a, res);
                    }
                    0x8 => match op {
                        0x9508 => {
                            next = self.pop_pc(bus);
                            cyc = if self.wide_pc { 5 } else { 4 };
                        }
                        0x9518 => {
                            next = self.pop_pc(bus);
                            self.sreg |= I;
                            self.int_delay = true;
                            cyc = if self.wide_pc { 5 } else { 4 };
                        }
                        0x9588 => self.sleeping = true,
                        0x9598 => return Step::Break,
                        0x95A8 => bus.wdr(),
                        0x95C8 => {
                            self.r[0] = lpm(bus, self.pair(30) as u32, self.pc_mask);
                            cyc = 3;
                        }
                        0x95D8 => {
                            let a = (self.rampz as u32) << 16 | self.pair(30) as u32;
                            self.r[0] = lpm(bus, a, self.pc_mask);
                            cyc = 3;
                        }
                        0x95E8 | 0x95F8 => {
                            let z = (self.rampz as u32) << 16 | self.pair(30) as u32;
                            bus.spm(z, self.r[0] as u16 | (self.r[1] as u16) << 8);
                            if op == 0x95F8 {
                                let z2 = z.wrapping_add(2);
                                self.r[30] = z2 as u8;
                                self.r[31] = (z2 >> 8) as u8;
                                self.rampz = (z2 >> 16) as u8;
                            }
                        }
                        _ if op & 0xFF0F == 0x9408 => {
                            let bit = 1u8 << ((op >> 4) & 7);
                            if op & 0x80 == 0 {
                                if bit == I && self.sreg & I == 0 {
                                    self.int_delay = true;
                                }
                                self.sreg |= bit;
                            } else {
                                self.sreg &= !bit;
                            }
                        }
                        _ => return Step::Illegal,
                    },
                    0x9 => {
                        // IJMP, EIJMP, ICALL, EICALL
                        if op & 0x00E0 != 0 {
                            return Step::Illegal;
                        }
                        let mut target = self.pair(30) as u32;
                        if op & 0x10 != 0 {
                            target |= (self.eind as u32) << 16;
                        }
                        cyc = 2;
                        if op & 0x100 != 0 {
                            self.push_pc(bus, next & self.pc_mask);
                            cyc = if self.wide_pc { 4 } else { 3 };
                        }
                        next = target;
                    }
                    0xA => {
                        let a = self.r[d];
                        let res = a.wrapping_sub(1);
                        self.r[d] = res;
                        self.flags(Z | N | V | S, Self::nzvs(res, a == 0x80));
                    }
                    // DES is XMEGA only.
                    0xB => return Step::Illegal,
                    // JMP / CALL
                    0xC..=0xF => {
                        let hi = ((op >> 3) & 0x3E | op & 1) as u32;
                        let target = hi << 16 | bus.fetch(next & self.pc_mask) as u32;
                        next += 1;
                        cyc = 3;
                        if op & 2 != 0 {
                            self.push_pc(bus, next);
                            cyc = if self.wide_pc { 5 } else { 4 };
                        }
                        next = target;
                    }
                    _ => return Step::Illegal,
                },
                // ADIW / SBIW
                6 | 7 => {
                    let i = 24 + ((op >> 4) & 3) as usize * 2;
                    let imm = (op & 0xF) | ((op >> 2) & 0x30);
                    let a = self.pair(i);
                    let res;
                    let (v, c);
                    if op & 0x100 == 0 {
                        res = a.wrapping_add(imm);
                        v = !a & res & 0x8000 != 0;
                        c = !res & a & 0x8000 != 0;
                    } else {
                        res = a.wrapping_sub(imm);
                        v = a & !res & 0x8000 != 0;
                        c = res & !a & 0x8000 != 0;
                    }
                    self.set_pair(i, res);
                    let n = res & 0x8000 != 0;
                    let f = c as u8
                        | ((res == 0) as u8) << 1
                        | (n as u8) << 2
                        | (v as u8) << 3
                        | ((n ^ v) as u8) << 4;
                    self.flags(C | Z | N | V | S, f);
                    cyc = 2;
                }
                // CBI, SBIC, SBI, SBIS
                m @ (8..=0xB) => {
                    let a = 0x20 + ((op >> 3) & 0x1F);
                    let bit = 1u8 << (op & 7);
                    match m {
                        // CBI/SBI on a flag or PIN register acts on that bit alone.
                        8 => {
                            let v = self.load(bus, a);
                            self.store_bit(bus, a, v & !bit, bit, false);
                            cyc = 2;
                        }
                        0xA => {
                            let v = self.load(bus, a);
                            self.store_bit(bus, a, v | bit, bit, true);
                            cyc = 2;
                        }
                        _ => {
                            let set = self.load(bus, a) & bit != 0;
                            if set == (m == 0xB) {
                                (next, cyc) = self.skip(bus, next);
                            }
                        }
                    }
                }
                _ => {
                    self.mul_result(self.r[d] as u16 * self.r[r] as u16, false);
                    cyc = 2;
                }
            },
            0xB => {
                let a = 0x20 + ((op & 0xF) | ((op >> 5) & 0x30));
                if op & 0x800 == 0 {
                    self.r[d] = self.load(bus, a);
                } else {
                    self.store(bus, a, self.r[d]);
                }
            }
            0xC => {
                next = rel12(next, op);
                cyc = 2;
            }
            0xD => {
                self.push_pc(bus, next);
                next = rel12(next, op);
                cyc = if self.wide_pc { 4 } else { 3 };
            }
            0xE => self.r[dh] = k,
            _ => {
                let bit = 1u8 << (op & 7);
                match (op >> 10) & 3 {
                    m @ (0 | 1) => {
                        if (self.sreg & bit != 0) == (m == 0) {
                            let off = ((op << 6) as i16 >> 9) as i32;
                            next = next.wrapping_add(off as u32);
                            cyc = 2;
                        }
                    }
                    2 => {
                        if op & 0x200 == 0 {
                            // BLD
                            if self.sreg & T != 0 {
                                self.r[d] |= bit;
                            } else {
                                self.r[d] &= !bit;
                            }
                        } else {
                            // BST
                            let t = if self.r[d] & bit != 0 { T } else { 0 };
                            self.flags(T, t);
                        }
                    }
                    _ => {
                        // SBRC / SBRS
                        let set = self.r[d] & bit != 0;
                        if set == (op & 0x200 != 0) {
                            (next, cyc) = self.skip(bus, next);
                        }
                    }
                }
            }
        }
        self.pc = next & self.pc_mask;
        self.cycles += cyc;
        Step::Ok
    }

    #[inline]
    fn store_bit<B: AvrBus>(&mut self, bus: &mut B, a: u16, v: u8, bit: u8, set: bool) {
        // SBI writes only the addressed bit, which matters for write-one
        // registers (PINx toggles, xIFR flags): other set bits must not be
        // written back. The bus cannot tell, so those addresses get the bit only.
        if set && bus_write_one(a) {
            self.store(bus, a, bit);
        } else if !set && bus_write_one(a) {
            // Clearing a write-one bit does nothing.
        } else {
            self.store(bus, a, v);
        }
    }
}

impl Default for Cpu {
    fn default() -> Self {
        Self::new()
    }
}

/// PINx (every third address from 0x20 to 0x34) and the interrupt flag
/// registers TIFRn, PCIFR, EIFR (0x35..=0x3C).
#[inline]
fn bus_write_one(a: u16) -> bool {
    (0x35..=0x3C).contains(&a) || ((0x20..0x35).contains(&a) && (a - 0x20) % 3 == 0)
}

#[inline]
fn rel12(next: u32, op: u16) -> u32 {
    next.wrapping_add(((op << 4) as i16 >> 4) as i32 as u32)
}

#[inline]
fn lpm<B: AvrBus>(bus: &mut B, addr: u32, pc_mask: u32) -> u8 {
    let w = bus.fetch((addr >> 1) & pc_mask);
    if addr & 1 != 0 { (w >> 8) as u8 } else { w as u8 }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Mem {
        flash: Vec<u16>,
        ram: Vec<u8>,
    }
    impl AvrBus for Mem {
        fn fetch(&mut self, w: u32) -> u16 {
            self.flash.get(w as usize).copied().unwrap_or(0xFFFF)
        }
        fn read(&mut self, a: u16) -> u8 {
            self.ram[a as usize]
        }
        fn write(&mut self, a: u16, v: u8) {
            self.ram[a as usize] = v
        }
    }

    fn machine(code: &[u16]) -> (Cpu, Mem) {
        let mut cpu = Cpu::new();
        cpu.reset(0x8FF);
        (cpu, Mem { flash: code.to_vec(), ram: vec![0; 0x10000] })
    }

    #[test]
    fn add_sub_flags() {
        // ldi r16,0x7f ; ldi r17,1 ; add r16,r17 ; subi r16,0x80
        let (mut c, mut m) = machine(&[0xE70F, 0xE011, 0x0F01, 0x5800]);
        for _ in 0..3 {
            c.step(&mut m);
        }
        assert_eq!(c.r[16], 0x80);
        assert_eq!(c.sreg & (N | V | S | Z | C | H), N | V | H);
        c.step(&mut m);
        assert_eq!(c.r[16], 0);
        assert_eq!(c.sreg & (Z | C), Z);
    }

    #[test]
    fn sixteen_bit_compare_keeps_z_chain() {
        // ldi r24,0 ; ldi r25,1 ; cpi r24,0 ; cpc r25,r1
        let (mut c, mut m) = machine(&[0xE080, 0xE091, 0x3080, 0x0591]);
        for _ in 0..4 {
            c.step(&mut m);
        }
        assert_eq!(c.sreg & Z, 0);
    }

    #[test]
    fn call_ret_and_stack() {
        // rcall +1 ; rjmp -1 ; ret
        let (mut c, mut m) = machine(&[0xD001, 0xCFFF, 0x9508]);
        c.step(&mut m);
        assert_eq!((c.pc, c.sp, c.cycles), (2, 0x8FD, 3));
        c.step(&mut m);
        assert_eq!((c.pc, c.sp, c.cycles), (1, 0x8FF, 7));
    }

    #[test]
    fn skip_over_two_word_instruction() {
        // sbrs r0,0 (r0=1) ; jmp 0x1234 ; nop
        let (mut c, mut m) = machine(&[0xFE00, 0x940C, 0x1234, 0x0000]);
        c.r[0] = 1;
        c.step(&mut m);
        assert_eq!((c.pc, c.cycles), (3, 3));
    }

    #[test]
    fn signed_multiply() {
        // muls r16,r17 with -2 * 3
        let (mut c, mut m) = machine(&[0x0201]);
        c.r[16] = 0xFE;
        c.r[17] = 3;
        c.step(&mut m);
        assert_eq!(c.pair(0), (-6i16) as u16);
        assert_eq!(c.sreg & (C | Z), C);
    }

    #[test]
    fn std_ldd_displacement() {
        // std Y+10,r5 ; ldd r6,Y+10 ; std Z+63,r5
        let (mut c, mut m) = machine(&[0x865A, 0x846A, 0xAE57]);
        c.r[5] = 0xAB;
        c.set_pair(28, 0x100);
        c.set_pair(30, 0x100);
        for _ in 0..3 {
            assert_eq!(c.step(&mut m), Step::Ok);
        }
        assert_eq!(m.ram[0x10A], 0xAB);
        assert_eq!(c.r[6], 0xAB);
        assert_eq!(m.ram[0x13F], 0xAB);
    }

    /// Cycle counts from the instruction set summary of the ATmega328P and,
    /// where the 22-bit program counter adds one, the ATmega2560 datasheet.
    #[test]
    fn cycles_match_the_datasheet() {
        let cases: &[(u16, u64, u64)] = &[
            (0x0C01, 1, 1), (0x1C01, 1, 1), (0x9601, 2, 2), (0x1801, 1, 1), (0x5001, 1, 1), (0x0801, 1, 1), (0x4001, 1, 1),
            (0x9701, 2, 2), (0x2001, 1, 1), (0x7001, 1, 1), (0x2801, 1, 1), (0x6001, 1, 1), (0x2401, 1, 1), (0x9400, 1, 1),
            (0x9401, 1, 1), (0x9403, 1, 1), (0x940A, 1, 1), (0x9C01, 2, 2), (0x0201, 2, 2), (0x0301, 2, 2), (0x0309, 2, 2),
            (0x0381, 2, 2), (0x0389, 2, 2), (0xC000, 2, 2), (0x9409, 2, 2), (0x940C, 3, 3), (0xD000, 3, 4), (0x9509, 3, 4),
            (0x940E, 4, 5), (0x9508, 4, 5), (0x9518, 4, 5), (0x1001, 2, 2), (0x1401, 1, 1), (0x0401, 1, 1), (0x3001, 1, 1),
            (0xFC00, 2, 2), (0xFE00, 1, 1), (0x9900, 2, 2), (0x9B00, 1, 1), (0xF001, 1, 1), (0xF401, 2, 2),
            (0x9A00, 2, 2), (0x9800, 2, 2), (0x9406, 1, 1), (0x9407, 1, 1), (0x9405, 1, 1), (0x9402, 1, 1), (0x9408, 1, 1),
            (0xFA00, 1, 1), (0xF800, 1, 1), (0x2C01, 1, 1), (0x0100, 1, 1), (0xE001, 1, 1), (0x900C, 2, 2), (0x900D, 2, 2),
            (0x900E, 2, 2), (0x8008, 2, 2), (0x9009, 2, 2), (0x900A, 2, 2), (0x8809, 2, 2), (0x8000, 2, 2), (0x9001, 2, 2),
            (0x9002, 2, 2), (0x8801, 2, 2), (0x9000, 2, 2), (0x920C, 2, 2), (0x920D, 2, 2), (0x920E, 2, 2), (0x8208, 2, 2),
            (0x8200, 2, 2), (0x9200, 2, 2), (0x95C8, 3, 3), (0x9004, 3, 3), (0x9005, 3, 3), (0xB000, 1, 1), (0xB800, 1, 1),
            (0x920F, 2, 2), (0x900F, 2, 2), (0x0000, 1, 1), (0x9588, 1, 1), (0x95A8, 1, 1),
        ];
        for wide in [false, true] {
            for &(op, narrow, long) in cases {
                let (mut c, mut m) = machine(&[op, 0x0100, 0, 0]);
                c.wide_pc = wide;
                c.sp = 0x400;
                c.set_pair(26, 0x200);
                c.set_pair(28, 0x200);
                c.set_pair(30, 0x200);
                c.step(&mut m);
                assert_eq!(c.cycles, if wide { long } else { narrow }, "opcode {op:#06x}, wide {wide}");
            }
            // Interrupt entry, and four more out of sleep.
            for asleep in [false, true] {
                let (mut c, mut m) = machine(&[0]);
                c.wide_pc = wide;
                c.sleeping = asleep;
                c.interrupt(&mut m, 2);
                assert_eq!(c.cycles, 4 + wide as u64 + 4 * asleep as u64);
            }
        }
    }
}
