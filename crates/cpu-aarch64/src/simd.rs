//! Scalar floating point and Advanced SIMD.

use crate::{Bus, Cpu, Res};
use lio_core::fp::{self, Round};

#[inline(always)]
fn get(v: u128, es: u32, i: u32) -> u64 {
    let bits = 8 << es;
    let x = (v >> (i * bits)) as u64;
    if bits == 64 { x } else { x & ((1 << bits) - 1) }
}

#[inline(always)]
fn put(v: &mut u128, es: u32, i: u32, x: u64) {
    let bits = 8 << es;
    let mask = (if bits == 64 { u64::MAX } else { (1 << bits) - 1 }) as u128;
    *v = *v & !(mask << (i * bits)) | (x as u128 & mask) << (i * bits);
}

#[inline(always)]
fn sx(v: u64, es: u32) -> i64 {
    let s = 64 - (8 << es);
    (v << s) as i64 >> s
}

#[inline(always)]
fn zx(v: u64, es: u32) -> u64 {
    let s = 64 - (8 << es);
    v << s >> s
}

fn map1(q: bool, es: u32, a: u128, f: impl Fn(u64) -> u64) -> u128 {
    let mut r = 0;
    for i in 0..(if q { 16 } else { 8 }) >> es {
        put(&mut r, es, i, f(get(a, es, i)));
    }
    r
}

fn map2(q: bool, es: u32, a: u128, b: u128, f: impl Fn(u64, u64) -> u64) -> u128 {
    let mut r = 0;
    for i in 0..(if q { 16 } else { 8 }) >> es {
        put(&mut r, es, i, f(get(a, es, i), get(b, es, i)));
    }
    r
}

fn map3(q: bool, es: u32, d: u128, a: u128, b: u128, f: impl Fn(u64, u64, u64) -> u64) -> u128 {
    let mut r = 0;
    for i in 0..(if q { 16 } else { 8 }) >> es {
        put(&mut r, es, i, f(get(d, es, i), get(a, es, i), get(b, es, i)));
    }
    r
}

/// Signed saturation of a wide value.
fn ssat(v: i128, es: u32) -> u64 {
    let bits = 8 << es;
    let max = (1i128 << (bits - 1)) - 1;
    v.clamp(-max - 1, max) as u64
}

fn usat(v: i128, es: u32) -> u64 {
    v.clamp(0, (1i128 << (8 << es)) - 1) as u64
}

fn all(es: u32) -> u64 {
    zx(u64::MAX, es)
}

fn cmp(b: bool, es: u32) -> u64 {
    if b { all(es) } else { 0 }
}

/// SSHL/USHL/SRSHL/...: shift by a signed register amount.
fn var_shift(a: u64, b: u64, es: u32, signed: bool, rounding: bool, saturating: bool) -> u64 {
    let n = b as i8 as i32;
    let v: i128 = if signed { sx(a, es) as i128 } else { zx(a, es) as i128 };
    let bits = 8 << es;
    if n >= 0 {
        if saturating {
            if v == 0 {
                return 0;
            }
            let w = if n >= bits { if v < 0 { i128::MIN / 2 } else { i128::MAX / 2 } } else { v << n };
            return if signed { ssat(w, es) } else { usat(w, es) };
        }
        return if n >= bits { 0 } else { zx((v << n) as u64, es) };
    }
    let s = (-n) as u32;
    if s > 64 {
        return if signed && !rounding && v < 0 { all(es) } else { 0 };
    }
    let v = if rounding { v + (1 << (s - 1)) } else { v };
    zx((v >> s) as u64, es)
}

// ---- floating point on raw bits; `es` is 2 for single, 3 for double ----

fn f32_(v: u64) -> f32 {
    f32::from_bits(v as u32)
}
fn f64_(v: u64) -> f64 {
    f64::from_bits(v)
}

fn is_nan(v: u64, es: u32) -> bool {
    if es == 2 { f32_(v).is_nan() } else { f64_(v).is_nan() }
}
fn is_snan(v: u64, es: u32) -> bool {
    is_nan(v, es) && v >> if es == 2 { 22 } else { 51 } & 1 == 0
}
fn quiet(v: u64, es: u32) -> u64 {
    v | 1 << if es == 2 { 22 } else { 51 }
}
fn default_nan(es: u32) -> u64 {
    if es == 2 { 0x7FC0_0000 } else { 0x7FF8 << 48 }
}
fn sign_bit(es: u32) -> u64 {
    if es == 2 { 1 << 31 } else { 1 << 63 }
}

/// NaN result by the architecture's priority, if any operand is NaN.
fn nan2(a: u64, b: u64, es: u32) -> Option<u64> {
    for x in [a, b] {
        if is_snan(x, es) {
            return Some(quiet(x, es));
        }
    }
    [a, b].into_iter().find(|x| is_nan(*x, es))
}

fn fix(r: u64, es: u32) -> u64 {
    if is_nan(r, es) { default_nan(es) } else { r }
}

fn fbin(op: u32, a: u64, b: u64, es: u32) -> u64 {
    if let Some(n) = nan2(a, b, es) {
        // FMAXNM/FMINNM ignore a single quiet NaN.
        if (op == 6 || op == 7) && !is_snan(a, es) && !is_snan(b, es) {
            if !is_nan(a, es) {
                return a;
            }
            if !is_nan(b, es) {
                return b;
            }
        }
        // FNMUL negates the product, NaN or not.
        return if op == 8 { n ^ sign_bit(es) } else { n };
    }
    let r = if es == 2 {
        let (x, y) = (f32_(a), f32_(b));
        match op {
            0 | 8 => x * y,
            1 => x / y,
            2 => x + y,
            3 => x - y,
            4 | 6 => return if x == y { a & b } else if x > y { a } else { b },
            _ => return if x == y { a | b } else if x < y { a } else { b },
        }
        .to_bits() as u64
    } else {
        let (x, y) = (f64_(a), f64_(b));
        match op {
            0 | 8 => x * y,
            1 => x / y,
            2 => x + y,
            3 => x - y,
            4 | 6 => return if x == y { a & b } else if x > y { a } else { b },
            _ => return if x == y { a | b } else if x < y { a } else { b },
        }
        .to_bits()
    };
    let r = fix(r, es);
    if op == 8 { r ^ sign_bit(es) } else { r }
}

/// FMULX: like multiply, but 0 × ∞ is ±2.
fn fmulx(a: u64, b: u64, es: u32) -> u64 {
    let inf = |v: u64| if es == 2 { f32_(v).is_infinite() } else { f64_(v).is_infinite() };
    let zero = |v: u64| v & !sign_bit(es) == 0;
    if (inf(a) && zero(b)) || (zero(a) && inf(b)) {
        return (a ^ b) & sign_bit(es) | if es == 2 { 0x4000_0000 } else { 0x4000 << 48 };
    }
    fbin(0, a, b, es)
}

/// `acc + a·b`
fn fma(acc: u64, a: u64, b: u64, es: u32) -> u64 {
    let inf = |v: u64| if es == 2 { f32_(v).is_infinite() } else { f64_(v).is_infinite() };
    let zero = |v: u64| v & !sign_bit(es) == 0;
    for x in [acc, a, b] {
        if is_snan(x, es) {
            return quiet(x, es);
        }
    }
    if (inf(a) && zero(b)) || (zero(a) && inf(b)) {
        return default_nan(es);
    }
    for x in [acc, a, b] {
        if is_nan(x, es) {
            return x;
        }
    }
    fix(
        if es == 2 {
            fp::fma32(f32_(a), f32_(b), f32_(acc)).to_bits() as u64
        } else {
            fp::fma64(f64_(a), f64_(b), f64_(acc)).to_bits()
        },
        es,
    )
}

fn fsqrt(a: u64, es: u32) -> u64 {
    if is_nan(a, es) {
        return quiet(a, es);
    }
    fix(if es == 2 { fp::sqrt32(f32_(a)).to_bits() as u64 } else { fp::sqrt64(f64_(a)).to_bits() }, es)
}

fn frint(a: u64, es: u32, m: Round) -> u64 {
    if is_nan(a, es) {
        return quiet(a, es);
    }
    if es == 2 { fp::rint32(f32_(a), m).to_bits() as u64 } else { fp::rint64(f64_(a), m).to_bits() }
}

/// To integer with `frac` fraction bits; `is` is 2 for 32-bit, 3 for 64-bit.
fn ftoi(a: u64, es: u32, is: u32, unsigned: bool, m: Round, frac: u32) -> u64 {
    if is_nan(a, es) {
        return 0;
    }
    let v = if es == 2 { f32_(a) as f64 } else { f64_(a) };
    // Scaling by a power of two is exact unless it overflows, and then the
    // conversion saturates anyway.
    let v = if frac > 0 { v * f64::from_bits((1023 + frac as u64) << 52) } else { v };
    let v = fp::rint64(v, m);
    match (is, unsigned) {
        (2, false) => v as i32 as u32 as u64,
        (2, true) => v as u32 as u64,
        (3, false) => v as i64 as u64,
        _ => v as u64,
    }
}

fn itof(a: u64, es: u32, is: u32, unsigned: bool, frac: u32) -> u64 {
    let down = f64::from_bits((1023 - frac as u64) << 52);
    let v = if is == 2 {
        let d = if unsigned { a as u32 as f64 } else { a as i32 as f64 };
        if es == 3 {
            return (d * down).to_bits();
        }
        return ((if unsigned { a as u32 as f32 } else { a as i32 as f32 }) * down as f32).to_bits() as u64;
    } else {
        a
    };
    if es == 2 {
        let f = if unsigned { v as f32 } else { v as i64 as f32 };
        ((f as f64 * down) as f32).to_bits() as u64
    } else {
        ((if unsigned { v as f64 } else { v as i64 as f64 }) * down).to_bits()
    }
}

fn fcvt(a: u64, from: u32, to: u32) -> u64 {
    // NaNs keep their payload's top bits.
    match (from, to) {
        (2, 3) => {
            if f32_(a).is_nan() {
                let f = a as u32;
                return ((f >> 31) as u64) << 63 | 0x7FF8 << 48 | ((f & 0x3F_FFFF) as u64) << 29;
            }
            (f32_(a) as f64).to_bits()
        }
        (3, 2) => {
            if f64_(a).is_nan() {
                return a >> 63 << 31 | 0x7FC0_0000 | a >> 29 & 0x3F_FFFF;
            }
            (f64_(a) as f32).to_bits() as u64
        }
        (1, 2) => fp::half_to_f32(a as u16).to_bits() as u64,
        (1, _) => fcvt(fcvt(a, 1, 2), 2, 3),
        (2, _) => {
            if f32_(a).is_nan() {
                return a >> 16 & 0x8000 | 0x7E00 | a >> 13 & 0x1FF;
            }
            fp::f64_to_half(f32_(a) as f64) as u64
        }
        _ => fp::f64_to_half(f64_(a)) as u64,
    }
}

fn fcompare(a: u64, b: u64, es: u32, f: fn(f64, f64) -> bool) -> bool {
    if es == 2 { f(f32_(a) as f64, f32_(b) as f64) } else { f(f64_(a), f64_(b)) }
}

fn fabs(v: u64, es: u32) -> u64 {
    v & !sign_bit(es)
}

/// FRECPE and FRSQRTE: 8 bits of estimate, from the architecture pseudocode.
fn recip_estimate(a: u64, es: u32) -> u64 {
    if is_nan(a, es) {
        return quiet(a, es);
    }
    let sign = a & sign_bit(es);
    let m = fabs(a, es);
    let (frac_bits, bias, max_exp) = if es == 2 { (23, 127i32, 255) } else { (52, 1023, 2047) };
    let inf = (max_exp as u64) << frac_bits;
    if m == inf {
        return sign;
    }
    if m == 0 {
        return sign | inf;
    }
    let mut exp = (m >> frac_bits) as i32;
    let mut frac = m << (52 - frac_bits) & ((1 << 52) - 1);
    if exp == 0 {
        // Too small to invert.
        if frac >> 50 == 0 {
            return sign | inf;
        }
        if frac >> 51 == 0 {
            exp = -1;
            frac = frac << 2 & ((1 << 52) - 1);
        } else {
            frac = frac << 1 & ((1 << 52) - 1);
        }
    }
    let scaled = (256 | frac >> 44) as u32;
    let est = recip_table(scaled) as u64;
    let mut rexp = 2 * bias - 1 - exp;
    let mut rfrac = (est & 0xFF) << 44;
    if rexp == 0 {
        rfrac = 1 << 51 | rfrac >> 1;
    } else if rexp == -1 {
        rfrac = 1 << 50 | rfrac >> 2;
        rexp = 0;
    }
    sign | (rexp as u64) << frac_bits | rfrac >> (52 - frac_bits)
}

fn recip_table(a: u32) -> u32 {
    let a = a * 2 + 1;
    let b = (1 << 19) / a;
    (b + 1) / 2
}

fn rsqrt_estimate(a: u64, es: u32) -> u64 {
    if is_nan(a, es) {
        return quiet(a, es);
    }
    let sign = a & sign_bit(es);
    let m = fabs(a, es);
    let (frac_bits, bias) = if es == 2 { (23, 127i32) } else { (52, 1023) };
    let inf = (if es == 2 { 255u64 } else { 2047 }) << frac_bits;
    if m == 0 {
        return sign | inf;
    }
    if sign != 0 {
        return default_nan(es);
    }
    if m == inf {
        return 0;
    }
    let mut exp = (m >> frac_bits) as i32;
    let mut frac = m << (52 - frac_bits) & ((1 << 52) - 1);
    if exp == 0 {
        while frac >> 51 == 0 {
            frac = frac << 1 & ((1 << 52) - 1);
            exp -= 1;
        }
        frac = frac << 1 & ((1 << 52) - 1);
    }
    let scaled = if exp & 1 == 0 { 256 | frac >> 44 } else { 128 | frac >> 45 } as u32;
    let est = rsqrt_table(scaled) as u64;
    let rexp = (3 * bias - 1 - exp) / 2;
    (rexp as u64) << frac_bits | (est & 0xFF) << 44 >> (52 - frac_bits)
}

fn rsqrt_table(a: u32) -> u32 {
    let a = if a < 256 { a * 2 + 1 } else { ((a >> 1 << 1) + 1) * 2 };
    let mut b = 512u32;
    while a * (b + 1) * (b + 1) < 1 << 28 {
        b += 1;
    }
    (b + 1) / 2
}

/// Round-mode field of FCVT*/FRINT*.
fn rmode(m: u32) -> Round {
    [Round::Even, Round::Up, Round::Down, Round::Zero][m as usize & 3]
}

fn fp_imm(imm8: u32, es: u32) -> u64 {
    let (s, b, rest) = ((imm8 >> 7) as u64, (imm8 >> 6 & 1) as u64, (imm8 & 63) as u64);
    if es == 2 {
        s << 31 | (if b != 0 { 0x3E0 } else { 0x400 } as u64) << 20 | rest << 19
    } else {
        s << 63 | (if b != 0 { 0x3FC } else { 0x400 } as u64) << 52 | rest << 48
    }
}

impl Cpu {
    fn s(&self, n: u32, es: u32) -> u64 {
        get(self.v[n as usize], es, 0)
    }
    fn set_s(&mut self, n: u32, v: u64) {
        self.v[n as usize] = v as u128;
    }

    fn mode(&self) -> Round {
        rmode(self.fpcr >> 22)
    }

    pub(crate) fn fp_simd(&mut self, i: u32) -> Res {
        match i >> 24 {
            0x1E | 0x9E => self.scalar_fp(i),
            0x1F => {
                let Some(es) = ftype(i) else { return self.undef(i) };
                let (a, n, m) = (self.s(i >> 10 & 31, es), self.s(i >> 5 & 31, es), self.s(i >> 16 & 31, es));
                let sg = sign_bit(es);
                // o1 negates the addend, and o1 xor o0 the product.
                let (o1, o0) = (i >> 21 & 1, i >> 15 & 1);
                let neg = |v: u64, on: bool| if on { v ^ sg } else { v };
                let r = fma(neg(a, o1 != 0), neg(n, o1 != o0), m, es);
                self.set_s(i & 31, r);
                Ok(())
            }
            0x0E | 0x2E | 0x4E | 0x6E => self.vector(i),
            0x0F | 0x2F | 0x4F | 0x6F => {
                if i >> 10 & 1 == 0 {
                    self.by_element(i, false)
                } else if i >> 19 & 15 == 0 {
                    self.modified_imm(i)
                } else {
                    self.shift_imm(i, false)
                }
            }
            0x5E | 0x7E => self.scalar_simd(i),
            0x5F | 0x7F => {
                if i >> 10 & 1 == 0 {
                    self.by_element(i, true)
                } else {
                    self.shift_imm(i, true)
                }
            }
            _ => self.undef(i),
        }
    }

    fn scalar_fp(&mut self, i: u32) -> Res {
        let (rd, rn, rm) = (i & 31, i >> 5 & 31, i >> 16 & 31);
        let sf = i >> 31 != 0;
        let is = if sf { 3 } else { 2 };
        if i >> 21 & 1 == 0 {
            // Fixed point.
            let Some(es) = ftype(i) else { return self.undef(i) };
            let frac = 64 - (i >> 10 & 63);
            if !sf && frac > 32 {
                return self.undef(i);
            }
            match i >> 16 & 31 {
                2 | 3 => {
                    let r = itof(self.r(rn), es, is, i >> 16 & 1 != 0, frac);
                    self.set_s(rd, r);
                }
                0x18 | 0x19 => {
                    let r = ftoi(self.s(rn, es), es, is, i >> 16 & 1 != 0, Round::Zero, frac);
                    self.set(rd, r);
                }
                _ => return self.undef(i),
            }
            return Ok(());
        }
        let opts = i >> 10 & 63;
        if opts == 0 {
            // To and from general registers.
            let op = i >> 16 & 31;
            match (i >> 22 & 3, op, sf) {
                (0, 6, false) => {
                    let v = self.s(rn, 2);
                    self.set(rd, v);
                    return Ok(());
                }
                (0, 7, false) => {
                    let v = self.r(rn) as u32 as u64;
                    self.set_s(rd, v);
                    return Ok(());
                }
                (1, 6, true) => {
                    let v = self.s(rn, 3);
                    self.set(rd, v);
                    return Ok(());
                }
                (1, 7, true) => {
                    let v = self.r(rn);
                    self.set_s(rd, v);
                    return Ok(());
                }
                (2, 14, true) => {
                    let v = (self.v[rn as usize] >> 64) as u64;
                    self.set(rd, v);
                    return Ok(());
                }
                (2, 15, true) => {
                    let v = self.r(rn);
                    put(&mut self.v[rd as usize], 3, 1, v);
                    return Ok(());
                }
                _ => {}
            }
            let Some(es) = ftype(i) else { return self.undef(i) };
            let a = self.s(rn, es);
            let m = rmode(op >> 3);
            match (op >> 3, op & 7) {
                (_, 0 | 1) => {
                    let r = ftoi(a, es, is, op & 1 != 0, m, 0);
                    self.set(rd, r);
                }
                (0, 2 | 3) => {
                    let r = itof(self.r(rn), es, is, op & 1 != 0, 0);
                    self.set_s(rd, r);
                }
                (0, 4 | 5) => {
                    let r = ftoi(a, es, is, op & 1 != 0, Round::Away, 0);
                    self.set(rd, r);
                }
                _ => return self.undef(i),
            }
            return Ok(());
        }
        if sf {
            return self.undef(i);
        }
        let Some(es) = ftype(i) else {
            // FCVT from half.
            if i >> 22 & 3 == 3 && opts & 31 == 16 && i >> 16 & 31 == 2 {
                let to = if i >> 15 & 1 != 0 { 3 } else { 2 };
                let r = fcvt(self.s(rn, 1), 1, to);
                self.set_s(rd, r);
                return Ok(());
            }
            return self.undef(i);
        };
        let a = self.s(rn, es);
        if opts & 31 == 16 {
            // One source.
            let r = match i >> 15 & 63 {
                0 => a,
                1 => fabs(a, es),
                2 => a ^ sign_bit(es),
                3 => fsqrt(a, es),
                4 if es == 3 => fcvt(a, 3, 2),
                5 if es == 2 => fcvt(a, 2, 3),
                7 => fcvt(a, es, 1),
                k @ 8..=11 => frint(a, es, rmode(k)),
                12 => frint(a, es, Round::Away),
                14 | 15 => frint(a, es, self.mode()),
                _ => return self.undef(i),
            };
            self.set_s(rd, r);
        } else if opts & 15 == 8 {
            if opts != 8 || i & 7 != 0 {
                return self.undef(i);
            }
            let b = if i >> 3 & 1 != 0 { 0 } else { self.s(rm, es) };
            self.fcmp(a, b, es);
        } else if opts & 7 == 4 {
            if rn != 0 {
                return self.undef(i);
            }
            let r = fp_imm(i >> 13 & 255, es);
            self.set_s(rd, r);
        } else {
            match opts & 3 {
                1 => {
                    if self.cond(i >> 12 & 15) {
                        let b = self.s(rm, es);
                        self.fcmp(a, b, es);
                    } else {
                        self.set_nzcv(i << 28);
                    }
                }
                2 => {
                    if i >> 12 & 15 > 8 {
                        return self.undef(i);
                    }
                    let r = fbin(i >> 12 & 15, a, self.s(rm, es), es);
                    self.set_s(rd, r);
                }
                3 => {
                    let r = if self.cond(i >> 12 & 15) { a } else { self.s(rm, es) };
                    self.set_s(rd, r);
                }
                _ => return self.undef(i),
            }
        }
        Ok(())
    }

    fn fcmp(&mut self, a: u64, b: u64, es: u32) {
        let f = if is_nan(a, es) || is_nan(b, es) {
            0b0011
        } else if fcompare(a, b, es, |x, y| x == y) {
            0b0110
        } else if fcompare(a, b, es, |x, y| x < y) {
            0b1000
        } else {
            0b0010
        };
        self.set_nzcv(f << 28);
    }

    fn vector(&mut self, i: u32) -> Res {
        let q = i >> 30 & 1 != 0;
        let u = i >> 29 & 1 != 0;
        let es = i >> 22 & 3;
        let (rd, rn, rm) = ((i & 31) as usize, (i >> 5 & 31) as usize, (i >> 16 & 31) as usize);
        if i >> 21 & 1 != 0 {
            return match i >> 10 & 3 {
                1 | 3 => {
                    if let Some(r) = self.three_same(i, q, u, es) {
                        self.v[rd] = r;
                        Ok(())
                    } else {
                        self.undef(i)
                    }
                }
                0 => self.three_diff(i, q, u, es),
                _ => match i >> 17 & 15 {
                    0 => self.misc(i, q, u, es),
                    8 => self.across(i, q, u, es),
                    _ => self.undef(i),
                },
            };
        }
        if u {
            if i >> 15 & 1 != 0 || i >> 10 & 1 != 0 {
                if i >> 22 & 3 == 0 && i >> 10 & 33 == 1 && q {
                    return self.copy(i, q, u);
                }
                return self.undef(i);
            }
            // EXT
            let n = i >> 11 & 15;
            if !q && n > 7 {
                return self.undef(i);
            }
            let (a, b) = (self.v[rn], self.v[rm]);
            self.v[rd] = if q {
                if n == 0 { a } else { a >> (n * 8) | b << (128 - n * 8) }
            } else {
                let w = a as u64 as u128 | (b as u64 as u128) << 64;
                (w >> (n * 8)) as u64 as u128
            };
            return Ok(());
        }
        if i >> 15 & 1 != 0 {
            return self.undef(i);
        }
        match i >> 10 & 3 {
            0 if es == 0 => {
                // TBL, TBX
                let len = (i >> 13 & 3) as usize + 1;
                let idx = self.v[rm];
                let mut r = if i >> 12 & 1 != 0 { self.v[rd] } else { 0 };
                for k in 0..if q { 16 } else { 8 } {
                    let ix = get(idx, 0, k) as usize;
                    if ix < len * 16 {
                        let x = get(self.v[(rn + ix / 16) & 31], 0, (ix & 15) as u32);
                        put(&mut r, 0, k, x);
                    }
                }
                self.v[rd] = if q { r } else { r as u64 as u128 };
                Ok(())
            }
            2 => {
                let (a, b) = (self.v[rn], self.v[rm]);
                let n = (if q { 16 } else { 8 }) >> es;
                if es == 3 && !q {
                    return self.undef(i);
                }
                let mut r = 0;
                let part = i >> 14 & 1;
                for k in 0..n {
                    let x = match i >> 12 & 3 {
                        1 => {
                            // UZP
                            let ix = 2 * k + part;
                            if ix < n { get(a, es, ix) } else { get(b, es, ix - n) }
                        }
                        2 => {
                            let src = (k & !1) + part;
                            get(if k & 1 == 0 { a } else { b }, es, src)
                        }
                        3 => {
                            let src = k / 2 + part * n / 2;
                            get(if k & 1 == 0 { a } else { b }, es, src)
                        }
                        _ => return self.undef(i),
                    };
                    put(&mut r, es, k, x);
                }
                self.v[rd] = r;
                Ok(())
            }
            1 | 3 if es == 0 => self.copy(i, q, u),
            _ => self.undef(i),
        }
    }

    fn copy(&mut self, i: u32, q: bool, u: bool) -> Res {
        let imm5 = i >> 16 & 31;
        let es = imm5.trailing_zeros();
        if es > 3 {
            return self.undef(i);
        }
        let idx = imm5 >> (es + 1);
        let (rd, rn) = (i & 31, i >> 5 & 31);
        let op = i >> 11 & 15;
        if u {
            let x = get(self.v[rn as usize], es, op >> es);
            put(&mut self.v[rd as usize], es, idx, x);
            return Ok(());
        }
        match op {
            0 | 1 => {
                if es == 3 && !q {
                    return self.undef(i);
                }
                let x = if op == 0 { get(self.v[rn as usize], es, idx) } else { self.r(rn) };
                self.v[rd as usize] = map1(q, es, 0, |_| x);
            }
            3 if q => {
                let x = self.r(rn);
                put(&mut self.v[rd as usize], es, idx, x);
            }
            5 => {
                if es == 3 || (es == 2 && !q) {
                    return self.undef(i);
                }
                let x = sx(get(self.v[rn as usize], es, idx), es) as u64;
                self.set_w(rd, x, q);
            }
            7 => {
                if (es == 3) != q {
                    return self.undef(i);
                }
                let x = get(self.v[rn as usize], es, idx);
                self.set(rd, x);
            }
            _ => return self.undef(i),
        }
        Ok(())
    }

    fn three_same(&self, i: u32, q: bool, u: bool, es: u32) -> Option<u128> {
        let (rd, rn, rm) = ((i & 31) as usize, (i >> 5 & 31) as usize, (i >> 16 & 31) as usize);
        let (d, a, b) = (self.v[rd], self.v[rn], self.v[rm]);
        let op = i >> 11 & 31;
        let wide = |v: u64| if u { zx(v, es) as i128 } else { sx(v, es) as i128 };
        let sat = |v: i128| if u { usat(v, es) } else { ssat(v, es) };
        if op == 3 {
            let r = match (u, es) {
                (false, 0) => a & b,
                (false, 1) => a & !b,
                (false, 2) => a | b,
                (false, _) => a | !b,
                (true, 0) => a ^ b,
                (true, 1) => b ^ (b ^ a) & d,
                (true, 2) => d ^ (d ^ a) & b,
                (true, _) => d ^ (d ^ a) & !b,
            };
            return Some(if q { r } else { r as u64 as u128 });
        }
        if op >= 0x18 {
            // Floating point; bit 23 is part of the opcode.
            let fe = 2 + (i >> 22 & 1);
            let alt = i >> 23 & 1 != 0;
            if fe == 3 && !q {
                return None;
            }
            let sg = sign_bit(fe);
            let pair = |op: u32| {
                let n = (if q { 16 } else { 8 }) >> fe;
                let mut r = 0;
                for k in 0..n {
                    let src = if k < n / 2 { a } else { b };
                    let j = k % (n / 2) * 2;
                    put(&mut r, fe, k, fbin(op, get(src, fe, j), get(src, fe, j + 1), fe));
                }
                Some(r)
            };
            let bin = |op: u32| Some(map2(q, fe, a, b, |x, y| fbin(op, x, y, fe)));
            let rel = |f: fn(f64, f64) -> bool, abs: bool| {
                Some(map2(q, fe, a, b, |x, y| {
                    let (x, y) = if abs { (fabs(x, fe), fabs(y, fe)) } else { (x, y) };
                    cmp(fcompare(x, y, fe, f), fe)
                }))
            };
            return match (u, alt, op) {
                (false, false, 0x18) => bin(6),
                (false, true, 0x18) => bin(7),
                (true, false, 0x18) => pair(6),
                (true, true, 0x18) => pair(7),
                (false, false, 0x19) => Some(map3(q, fe, d, a, b, |d, x, y| fma(d, x, y, fe))),
                (false, true, 0x19) => Some(map3(q, fe, d, a, b, |d, x, y| fma(d, x ^ sg, y, fe))),
                (false, false, 0x1A) => bin(2),
                (false, true, 0x1A) => bin(3),
                (true, false, 0x1A) => pair(2),
                (true, true, 0x1A) => Some(map2(q, fe, a, b, |x, y| fabs(fbin(3, x, y, fe), fe))),
                (false, false, 0x1B) => Some(map2(q, fe, a, b, |x, y| fmulx(x, y, fe))),
                (true, false, 0x1B) => bin(0),
                (false, false, 0x1C) => rel(|x, y| x == y, false),
                (true, false, 0x1C) => rel(|x, y| x >= y, false),
                (true, true, 0x1C) => rel(|x, y| x > y, false),
                (true, false, 0x1D) => rel(|x, y| x >= y, true),
                (true, true, 0x1D) => rel(|x, y| x > y, true),
                (false, false, 0x1E) => bin(4),
                (false, true, 0x1E) => bin(5),
                (true, false, 0x1E) => pair(4),
                (true, true, 0x1E) => pair(5),
                (false, false, 0x1F) => Some(map2(q, fe, a, b, |x, y| recip_step(x, y, fe, false))),
                (false, true, 0x1F) => Some(map2(q, fe, a, b, |x, y| recip_step(x, y, fe, true))),
                (true, false, 0x1F) => bin(1),
                _ => None,
            };
        }
        if es == 3 && !q {
            return None;
        }
        let no64 = es == 3;
        let pair = |f: &dyn Fn(u64, u64) -> u64| {
            let n = (if q { 16 } else { 8 }) >> es;
            let mut r = 0;
            for k in 0..n {
                let src = if k < n / 2 { a } else { b };
                let j = k % (n / 2) * 2;
                put(&mut r, es, k, f(get(src, es, j), get(src, es, j + 1)));
            }
            r
        };
        Some(match (op, u) {
            (0, _) if !no64 => map2(q, es, a, b, |x, y| ((wide(x) + wide(y)) >> 1) as u64),
            (1, _) => map2(q, es, a, b, |x, y| sat(wide(x) + wide(y))),
            (2, _) if !no64 => map2(q, es, a, b, |x, y| ((wide(x) + wide(y) + 1) >> 1) as u64),
            (4, _) if !no64 => map2(q, es, a, b, |x, y| ((wide(x) - wide(y)) >> 1) as u64),
            (5, _) => map2(q, es, a, b, |x, y| sat(wide(x) - wide(y))),
            (6, _) => map2(q, es, a, b, |x, y| cmp(wide(x) > wide(y), es)),
            (7, _) => map2(q, es, a, b, |x, y| cmp(wide(x) >= wide(y), es)),
            (8, _) => map2(q, es, a, b, |x, y| var_shift(x, y, es, !u, false, false)),
            (9, _) => map2(q, es, a, b, |x, y| var_shift(x, y, es, !u, false, true)),
            (10, _) => map2(q, es, a, b, |x, y| var_shift(x, y, es, !u, true, false)),
            (11, _) => map2(q, es, a, b, |x, y| var_shift(x, y, es, !u, true, true)),
            (12, _) if !no64 => map2(q, es, a, b, |x, y| wide(x).max(wide(y)) as u64),
            (13, _) if !no64 => map2(q, es, a, b, |x, y| wide(x).min(wide(y)) as u64),
            (14, _) if !no64 => map2(q, es, a, b, |x, y| (wide(x) - wide(y)).unsigned_abs() as u64),
            (15, _) if !no64 => map3(q, es, d, a, b, |d, x, y| d.wrapping_add((wide(x) - wide(y)).unsigned_abs() as u64)),
            (16, false) => map2(q, es, a, b, |x, y| x.wrapping_add(y)),
            (16, true) => map2(q, es, a, b, |x, y| x.wrapping_sub(y)),
            (17, false) => map2(q, es, a, b, |x, y| cmp(x & y != 0, es)),
            (17, true) => map2(q, es, a, b, |x, y| cmp(x == y, es)),
            (18, false) if !no64 => map3(q, es, d, a, b, |d, x, y| d.wrapping_add(x.wrapping_mul(y))),
            (18, true) if !no64 => map3(q, es, d, a, b, |d, x, y| d.wrapping_sub(x.wrapping_mul(y))),
            (19, false) if !no64 => map2(q, es, a, b, |x, y| x.wrapping_mul(y)),
            (19, true) if es == 0 => map2(q, 0, a, b, poly8),
            (20, _) if !no64 => pair(&|x, y| wide(x).max(wide(y)) as u64),
            (21, _) if !no64 => pair(&|x, y| wide(x).min(wide(y)) as u64),
            (22, _) if es == 1 || es == 2 => map2(q, es, a, b, |x, y| sqdmulh(x, y, es, u)),
            (23, false) => pair(&|x, y| x.wrapping_add(y)),
            _ => return None,
        })
    }

    fn three_diff(&mut self, i: u32, q: bool, u: bool, es: u32) -> Res {
        let (rd, rn, rm) = ((i & 31) as usize, (i >> 5 & 31) as usize, (i >> 16 & 31) as usize);
        let op = i >> 12 & 15;
        let (d, a, b) = (self.v[rd], self.v[rn], self.v[rm]);
        if op == 14 {
            if u || (es != 0 && es != 3) {
                return self.undef(i);
            }
            let half = |v: u128| if q { (v >> 64) as u64 } else { v as u64 };
            if es == 3 {
                return self.undef(i);
            }
            let mut r = 0;
            for k in 0..8 {
                let (x, y) = (half(a) >> (k * 8) & 255, half(b) >> (k * 8) & 255);
                let mut p = 0;
                for j in 0..8 {
                    if y >> j & 1 != 0 {
                        p ^= x << j;
                    }
                }
                put(&mut r, 1, k, p);
            }
            self.v[rd] = r;
            return Ok(());
        }
        if es == 3 {
            return self.undef(i);
        }
        let w = es + 1;
        let n = 8 >> es;
        let hi = if q { n } else { 0 };
        let ext = |v: u64| if u { zx(v, es) as i64 } else { sx(v, es) };
        let mut r = 0u128;
        match op {
            // Long and wide.
            0..=3 | 5 | 7 | 8 | 10 | 12 | 9 | 11 | 13 => {
                if matches!(op, 9 | 11 | 13) && (u || es == 0) {
                    return self.undef(i);
                }
                for k in 0..n {
                    let y = ext(get(b, es, k + hi));
                    let x = if op == 1 || op == 3 { get(a, w, k) as i64 } else { ext(get(a, es, k + hi)) };
                    let acc = get(d, w, k);
                    let dbl = || ssat(2 * x as i128 * y as i128, w);
                    let v = match op {
                        0 | 1 => x.wrapping_add(y) as u64,
                        2 | 3 => x.wrapping_sub(y) as u64,
                        5 => acc.wrapping_add((x - y).unsigned_abs()),
                        7 => (x - y).unsigned_abs(),
                        8 => acc.wrapping_add(x.wrapping_mul(y) as u64),
                        10 => acc.wrapping_sub(x.wrapping_mul(y) as u64),
                        12 => x.wrapping_mul(y) as u64,
                        9 => ssat(sx(acc, w) as i128 + sx(dbl(), w) as i128, w),
                        11 => ssat(sx(acc, w) as i128 - sx(dbl(), w) as i128, w),
                        _ => dbl(),
                    };
                    put(&mut r, w, k, v);
                }
            }
            // Narrow, high half.
            4 | 6 => {
                let bits = 8 << es;
                if q {
                    r = d as u64 as u128;
                }
                for k in 0..n {
                    let (x, y) = (get(a, w, k), get(b, w, k));
                    let v = if op == 4 { x.wrapping_add(y) } else { x.wrapping_sub(y) };
                    let v = if u { v.wrapping_add(1 << (bits - 1)) } else { v };
                    put(&mut r, es, k + hi, v >> bits);
                }
            }
            _ => return self.undef(i),
        }
        self.v[rd] = r;
        Ok(())
    }

    fn misc(&mut self, i: u32, q: bool, u: bool, es: u32) -> Res {
        let (rd, rn) = ((i & 31) as usize, (i >> 5 & 31) as usize);
        let (d, a) = (self.v[rd], self.v[rn]);
        let op = i >> 12 & 31;
        let r = match (op, u) {
            // REV64, REV32, REV16
            (0, false) | (0, true) | (1, false) => {
                let group = match (op, u) {
                    (0, false) => 3,
                    (0, true) => 2,
                    _ => 1,
                };
                if es >= group {
                    return self.undef(i);
                }
                let per = 1 << (group - es);
                let mut r = 0;
                for k in 0..(if q { 16 } else { 8 }) >> es {
                    put(&mut r, es, k ^ (per - 1), get(a, es, k));
                }
                r
            }
            (2, _) | (6, _) if es < 3 => {
                let mut r = 0;
                for k in 0..(if q { 8 } else { 4 }) >> es {
                    let f = |v: u64| if u { zx(v, es) } else { sx(v, es) as u64 };
                    let s = f(get(a, es, 2 * k)).wrapping_add(f(get(a, es, 2 * k + 1)));
                    let acc = if op == 6 { get(d, es + 1, k) } else { 0 };
                    put(&mut r, es + 1, k, s.wrapping_add(acc));
                }
                r
            }
            (3, _) => map2(q, es, a, d, |x, y| {
                if u { usat(zx(y, es) as i128 + sx(x, es) as i128, es) } else { ssat(sx(y, es) as i128 + zx(x, es) as i128, es) }
            }),
            (4, false) if es < 3 => map1(q, es, a, |x| {
                let x = sx(x, es);
                ((x ^ x >> 63) as u64).leading_zeros() as u64 - (64 - (8 << es)) as u64 - 1
            }),
            (4, true) if es < 3 => map1(q, es, a, |x| x.leading_zeros() as u64 - (64 - (8u64 << es))),
            (5, false) if es == 0 => map1(q, 0, a, |x| x.count_ones() as u64),
            (5, true) if es == 0 => map1(q, 0, a, |x| !x),
            (5, true) if es == 1 => map1(q, 0, a, |x| (x as u8).reverse_bits() as u64),
            (7, false) => map1(q, es, a, |x| ssat((sx(x, es) as i128).abs(), es)),
            (7, true) => map1(q, es, a, |x| ssat(-(sx(x, es) as i128), es)),
            (8, false) => map1(q, es, a, |x| cmp(sx(x, es) > 0, es)),
            (8, true) => map1(q, es, a, |x| cmp(sx(x, es) >= 0, es)),
            (9, false) => map1(q, es, a, |x| cmp(x == 0, es)),
            (9, true) => map1(q, es, a, |x| cmp(sx(x, es) <= 0, es)),
            (10, false) => map1(q, es, a, |x| cmp(sx(x, es) < 0, es)),
            (11, false) => map1(q, es, a, |x| sx(x, es).unsigned_abs()),
            (11, true) => map1(q, es, a, |x| x.wrapping_neg()),
            // Narrowing: XTN, SQXTUN, SQXTN, UQXTN.
            (18, _) | (20, _) if es < 3 => {
                let w = es + 1;
                let n = 8 >> es;
                let mut r = if q { d as u64 as u128 } else { 0 };
                for k in 0..n {
                    let x = get(a, w, k);
                    let v = match (op, u) {
                        (18, false) => x,
                        (18, true) => usat(sx(x, w) as i128, es),
                        (_, false) => ssat(sx(x, w) as i128, es),
                        _ => usat(zx(x, w) as i128, es),
                    };
                    put(&mut r, es, k + if q { n } else { 0 }, v);
                }
                r
            }
            (19, true) if es < 3 => {
                let n = 8 >> es;
                let mut r = 0;
                for k in 0..n {
                    put(&mut r, es + 1, k, zx(get(a, es, k + if q { n } else { 0 }), es) << (8 << es));
                }
                r
            }
            _ => {
                return match self.misc_fp(i, q, u, op, a, d) {
                    Some(r) => {
                        self.v[rd] = r;
                        Ok(())
                    }
                    None => self.undef(i),
                }
            }
        };
        if es == 3 && !q {
            return self.undef(i);
        }
        self.v[rd] = r;
        Ok(())
    }

    fn misc_fp(&self, i: u32, q: bool, u: bool, op: u32, a: u128, d: u128) -> Option<u128> {
        let fe = 2 + (i >> 22 & 1);
        let alt = i >> 23 & 1 != 0;
        // Width conversions.
        match (op, u, alt) {
            (0x16, false, false) => {
                // FCVTN
                let n = 8 >> (fe - 1);
                let mut r = if q { d as u64 as u128 } else { 0 };
                for k in 0..n {
                    put(&mut r, fe - 1, k + if q { n } else { 0 }, fcvt(get(a, fe, k), fe, fe - 1));
                }
                return Some(r);
            }
            (0x17, false, false) => {
                let n = 8 >> (fe - 1);
                let mut r = 0;
                for k in 0..n {
                    put(&mut r, fe, k, fcvt(get(a, fe - 1, k + if q { n } else { 0 }), fe - 1, fe));
                }
                return Some(r);
            }
            _ => {}
        }
        if fe == 3 && !q {
            return None;
        }
        let m1 = |f: &dyn Fn(u64) -> u64| Some(map1(q, fe, a, f));
        let rel = |f: fn(f64, f64) -> bool| Some(map1(q, fe, a, |x| cmp(fcompare(x, 0, fe, f), fe)));
        match (op, u, alt) {
            (0x0C, false, true) => rel(|x, y| x > y),
            (0x0C, true, true) => rel(|x, y| x >= y),
            (0x0D, false, true) => rel(|x, y| x == y),
            (0x0D, true, true) => rel(|x, y| x <= y),
            (0x0E, false, true) => rel(|x, y| x < y),
            (0x0F, false, true) => m1(&|x| fabs(x, fe)),
            (0x0F, true, true) => m1(&|x| x ^ sign_bit(fe)),
            (0x18, false, false) => m1(&|x| frint(x, fe, Round::Even)),
            (0x18, false, true) => m1(&|x| frint(x, fe, Round::Up)),
            (0x18, true, false) => m1(&|x| frint(x, fe, Round::Away)),
            (0x19, false, false) => m1(&|x| frint(x, fe, Round::Down)),
            (0x19, false, true) => m1(&|x| frint(x, fe, Round::Zero)),
            (0x19, true, _) => {
                let m = self.mode();
                m1(&|x| frint(x, fe, m))
            }
            (0x1A, _, false) => m1(&|x| ftoi(x, fe, fe, u, Round::Even, 0)),
            (0x1A, _, true) => m1(&|x| ftoi(x, fe, fe, u, Round::Up, 0)),
            (0x1B, _, false) => m1(&|x| ftoi(x, fe, fe, u, Round::Down, 0)),
            (0x1B, _, true) => m1(&|x| ftoi(x, fe, fe, u, Round::Zero, 0)),
            (0x1C, _, false) => m1(&|x| ftoi(x, fe, fe, u, Round::Away, 0)),
            (0x1D, _, false) => m1(&|x| itof(x, fe, fe, u, 0)),
            (0x1D, false, true) => m1(&|x| recip_estimate(x, fe)),
            (0x1D, true, true) => m1(&|x| rsqrt_estimate(x, fe)),
            (0x1F, true, true) => m1(&|x| fsqrt(x, fe)),
            _ => None,
        }
    }

    fn across(&mut self, i: u32, q: bool, u: bool, es: u32) -> Res {
        let (rd, rn) = (i & 31, (i >> 5 & 31) as usize);
        let a = self.v[rn];
        let op = i >> 12 & 31;
        if op == 12 || op == 15 {
            // FMAXNMV, FMAXV and the minima: single precision only.
            if !u || !q || es & 1 != 0 {
                return self.undef(i);
            }
            let alt = i >> 23 & 1;
            let f = if op == 12 { 6 + alt } else { 4 + alt };
            let lo = fbin(f, get(a, 2, 0), get(a, 2, 1), 2);
            let hi = fbin(f, get(a, 2, 2), get(a, 2, 3), 2);
            let r = fbin(f, lo, hi, 2);
            self.set_s(rd, r);
            return Ok(());
        }
        if es == 3 || (es == 2 && !q) {
            return self.undef(i);
        }
        let n = (if q { 16 } else { 8 }) >> es;
        let w = |k: u32| if u { zx(get(a, es, k), es) as i64 } else { sx(get(a, es, k), es) };
        let lanes = 0..n;
        let r = match (op, u) {
            (3, _) => zx(lanes.map(w).sum::<i64>() as u64, es + 1),
            (10, _) => zx(lanes.map(w).max().unwrap_or(0) as u64, es),
            (26, _) => zx(lanes.map(w).min().unwrap_or(0) as u64, es),
            (27, false) => zx(lanes.fold(0u64, |s, k| s.wrapping_add(get(a, es, k))), es),
            _ => return self.undef(i),
        };
        self.set_s(rd, r);
        Ok(())
    }

    fn modified_imm(&mut self, i: u32) -> Res {
        let q = i >> 30 & 1 != 0;
        let op = i >> 29 & 1;
        let cmode = i >> 12 & 15;
        let imm8 = (i >> 16 & 7) << 5 | i >> 5 & 31;
        let rd = (i & 31) as usize;
        if i >> 11 & 1 != 0 {
            return self.undef(i);
        }
        let rep = |v: u64, es: u32| map1(true, es, 0, |_| v);
        let imm = match cmode {
            0..=7 => rep((imm8 as u64) << (8 * (cmode >> 1)), 2),
            8..=11 => rep((imm8 as u64) << (8 * (cmode >> 1 & 1)), 1),
            12 => rep((imm8 as u64) << 8 | 0xFF, 2),
            13 => rep((imm8 as u64) << 16 | 0xFFFF, 2),
            14 if op == 0 => rep(imm8 as u64, 0),
            14 => {
                let mut v = 0u64;
                for k in 0..8 {
                    if imm8 >> k & 1 != 0 {
                        v |= 0xFF << (k * 8);
                    }
                }
                rep(v, 3)
            }
            _ if op == 0 => rep(fp_imm(imm8, 2), 2),
            _ => {
                if !q {
                    return self.undef(i);
                }
                rep(fp_imm(imm8, 3), 3)
            }
        };
        let logical = cmode < 12 && cmode & 1 != 0;
        let d = self.v[rd];
        let r = match (logical, op) {
            (true, 0) => d | imm,
            (true, _) => d & !imm,
            (false, 1) if cmode < 14 => !imm,
            _ => imm,
        };
        self.v[rd] = if q { r } else { r as u64 as u128 };
        Ok(())
    }

    fn shift_imm(&mut self, i: u32, scalar: bool) -> Res {
        let q = i >> 30 & 1 != 0 && !scalar;
        let u = i >> 29 & 1 != 0;
        let immh = i >> 19 & 15;
        let imm = i >> 16 & 127;
        let op = i >> 11 & 31;
        let (rd, rn) = ((i & 31) as usize, (i >> 5 & 31) as usize);
        if immh == 0 {
            return self.undef(i);
        }
        let es = 31 - immh.leading_zeros();
        let bits = 8u32 << es;
        let (d, a) = (self.v[rd], self.v[rn]);
        let right = 2 * bits - imm;
        let left = imm - bits;
        let narrow = matches!(op, 16..=19);
        if !narrow && op != 20 && es == 3 && !q && !scalar {
            return self.undef(i);
        }
        let wide = |v: u64| if u { zx(v, es) as i128 } else { sx(v, es) as i128 };
        let shr = |x: u64, round: bool| {
            let v = wide(x) + if round { 1i128 << (right - 1) } else { 0 };
            (v >> right) as u64
        };
        // Scalars are one lane.
        let one = |f: &dyn Fn(u64, u64) -> u64| {
            if scalar {
                let mut r = 0;
                put(&mut r, es, 0, f(get(d, es, 0), get(a, es, 0)));
                r
            } else {
                map2(q, es, d, a, f)
            }
        };
        let only64 = scalar && es != 3;
        let r = match (op, u) {
            (0, _) if !only64 => one(&|_, x| shr(x, false)),
            (2, _) if !only64 => one(&|d, x| d.wrapping_add(shr(x, false))),
            (4, _) if !only64 => one(&|_, x| shr(x, true)),
            (6, _) if !only64 => one(&|d, x| d.wrapping_add(shr(x, true))),
            (8, true) if !only64 => one(&|d, x| {
                let mask = if right == 64 { 0 } else { u64::MAX >> (64 - bits) >> right };
                d & !mask | (if right == 64 { 0 } else { x >> right }) & mask
            }),
            (10, false) if !only64 => one(&|_, x| x << left),
            (10, true) if !only64 => one(&|d, x| d & ((1u64 << left) - 1) | x << left),
            (12, true) => one(&|_, x| usat((sx(x, es) as i128) << left, es)),
            (14, false) => one(&|_, x| ssat((sx(x, es) as i128) << left, es)),
            (14, true) => one(&|_, x| usat((zx(x, es) as i128) << left, es)),
            (16..=19, _) if es < 3 => {
                let w = es + 1;
                let n = if scalar { 1 } else { 8 >> es };
                // op bit 0 rounds.
                let rnd = if op & 1 != 0 { 1i128 << (right - 1) } else { 0 };
                if scalar && op < 18 && !u {
                    return self.undef(i);
                }
                let mut r = if q { d as u64 as u128 } else { 0 };
                for k in 0..n {
                    let x = get(a, w, k);
                    let v = match (op >> 1, u) {
                        (8, false) => ((zx(x, w) as i128 + rnd) >> right) as u64,
                        (8, true) => usat((sx(x, w) as i128 + rnd) >> right, es),
                        (_, false) => ssat((sx(x, w) as i128 + rnd) >> right, es),
                        _ => usat((zx(x, w) as i128 + rnd) >> right, es),
                    };
                    put(&mut r, es, k + if q { n } else { 0 }, v);
                }
                r
            }
            (20, _) if es < 3 && !scalar => {
                let n = 8 >> es;
                let mut r = 0;
                for k in 0..n {
                    let x = get(a, es, k + if q { n } else { 0 });
                    let x = if u { zx(x, es) } else { sx(x, es) as u64 };
                    put(&mut r, es + 1, k, x << left);
                }
                r
            }
            (28, _) if es >= 2 => one(&|_, x| itof(x, es, es, u, right)),
            (31, _) if es >= 2 => one(&|_, x| ftoi(x, es, es, u, Round::Zero, right)),
            _ => return self.undef(i),
        };
        self.v[rd] = r;
        Ok(())
    }

    fn by_element(&mut self, i: u32, scalar: bool) -> Res {
        let q = i >> 30 & 1 != 0 && !scalar;
        let u = i >> 29 & 1 != 0;
        let es = i >> 22 & 3;
        let op = i >> 12 & 15;
        let (rd, rn) = ((i & 31) as usize, (i >> 5 & 31) as usize);
        let (h, l, m) = (i >> 11 & 1, i >> 21 & 1, i >> 20 & 1);
        let (d, a) = (self.v[rd], self.v[rn]);
        let float = matches!((op, u), (1, false) | (5, false) | (9, _));
        if float {
            if es < 2 || (es == 3 && (l != 0 || (!q && !scalar))) {
                return self.undef(i);
            }
            let rm = (m << 4 | i >> 16 & 15) as usize;
            let y = get(self.v[rm], es, if es == 2 { h << 1 | l } else { h });
            let f = |d: u64, x: u64| match (op, u) {
                (1, _) => fma(d, x, y, es),
                (5, _) => fma(d, x ^ sign_bit(es), y, es),
                (_, false) => fbin(0, x, y, es),
                _ => fmulx(x, y, es),
            };
            self.v[rd] = if scalar { f(get(d, es, 0), get(a, es, 0)) as u128 } else { map2(q, es, d, a, f) };
            return Ok(());
        }
        let (idx, rm) = match es {
            1 => (h << 2 | l << 1 | m, i >> 16 & 15),
            2 => (h << 1 | l, m << 4 | i >> 16 & 15),
            _ => return self.undef(i),
        };
        let y = get(self.v[rm as usize], es, idx);
        let n = if scalar { 1 } else { (if q { 16 } else { 8 }) >> es };
        let mut r = 0u128;
        match (op, u) {
            (0, true) | (4, true) | (8, false) | (12, false) | (13, false) => {
                if scalar && op < 12 {
                    return self.undef(i);
                }
                for k in 0..n {
                    let x = get(a, es, k);
                    let acc = get(d, es, k);
                    let v = match op {
                        0 => acc.wrapping_add(x.wrapping_mul(y)),
                        4 => acc.wrapping_sub(x.wrapping_mul(y)),
                        8 => x.wrapping_mul(y),
                        _ => sqdmulh(x, y, es, op == 13),
                    };
                    put(&mut r, es, k, v);
                }
            }
            (2, _) | (6, _) | (10, _) | (3, false) | (7, false) | (11, false) => {
                let dbl = op & 1 != 0;
                if scalar && !dbl {
                    return self.undef(i);
                }
                let w = es + 1;
                let lanes = if scalar { 1 } else { 8 >> es };
                let ext = |v: u64| if u { zx(v, es) as i64 } else { sx(v, es) };
                for k in 0..lanes {
                    let x = ext(get(a, es, k + if q { lanes } else { 0 }));
                    let p = x.wrapping_mul(ext(y)) as u64;
                    let acc = get(d, w, k);
                    let p2 = ssat(2 * x as i128 * ext(y) as i128, w);
                    let v = match op {
                        2 => acc.wrapping_add(p),
                        6 => acc.wrapping_sub(p),
                        10 => p,
                        3 => ssat(sx(acc, w) as i128 + sx(p2, w) as i128, w),
                        7 => ssat(sx(acc, w) as i128 - sx(p2, w) as i128, w),
                        _ => p2,
                    };
                    put(&mut r, w, k, v);
                }
            }
            _ => return self.undef(i),
        }
        self.v[rd] = r;
        Ok(())
    }

    /// Scalar forms: the low lane of the vector instruction.
    fn scalar_simd(&mut self, i: u32) -> Res {
        let (rd, rn) = ((i & 31) as usize, (i >> 5 & 31) as usize);
        let u = i >> 29 & 1 != 0;
        let es = i >> 22 & 3;
        if i >> 21 & 1 == 0 {
            // DUP (element)
            if i >> 10 & 63 != 1 || es != 0 || u {
                return self.undef(i);
            }
            let imm5 = i >> 16 & 31;
            let e = imm5.trailing_zeros();
            if e > 3 {
                return self.undef(i);
            }
            self.v[rd] = get(self.v[rn], e, imm5 >> (e + 1)) as u128;
            return Ok(());
        }
        let keep = |v: u128, e: u32| get(v, e, 0) as u128;
        match i >> 10 & 3 {
            1 | 3 => {
                let op = i >> 11 & 31;
                let ok = match op {
                    1 | 5 | 9 | 11 => true,
                    6 | 7 | 8 | 10 | 16 | 17 => es == 3,
                    22 => es == 1 || es == 2,
                    0x1A => u && es >= 2,
                    0x1B => !u && es < 2,
                    0x1C => !(es >= 2 && !u),
                    0x1D => u,
                    0x1F => !u,
                    _ => false,
                };
                if !ok {
                    return self.undef(i);
                }
                let e = if op >= 0x18 { 2 + (es & 1) } else { es };
                match self.three_same(i, true, u, es) {
                    Some(r) => self.v[rd] = keep(r, e),
                    None => return self.undef(i),
                }
                Ok(())
            }
            0 => {
                // SQDMLAL, SQDMLSL, SQDMULL
                if u || !(es == 1 || es == 2) || !matches!(i >> 12 & 15, 9 | 11 | 13) {
                    return self.undef(i);
                }
                self.three_diff(i, false, u, es)?;
                self.v[rd] = keep(self.v[rd], es + 1);
                Ok(())
            }
            _ => match i >> 17 & 15 {
                0 => {
                    let op = i >> 12 & 31;
                    let fe = 2 + (es & 1);
                    match op {
                        3 | 7 => {
                            self.misc(i, true, u, es)?;
                            self.v[rd] = keep(self.v[rd], es);
                        }
                        8 | 9 | 10 | 11 if es == 3 => {
                            self.misc(i, true, u, es)?;
                            self.v[rd] = keep(self.v[rd], 3);
                        }
                        18 | 20 if es < 3 && (op == 20 || u) => {
                            self.misc(i, false, u, es)?;
                            self.v[rd] = keep(self.v[rd], es);
                        }
                        0x0C..=0x0E if es >= 2 => {
                            self.misc(i, true, u, es)?;
                            self.v[rd] = keep(self.v[rd], fe);
                        }
                        0x1A..=0x1D => {
                            self.misc(i, true, u, es)?;
                            self.v[rd] = keep(self.v[rd], fe);
                        }
                        _ => return self.undef(i),
                    }
                    Ok(())
                }
                8 => {
                    // Pairwise.
                    let a = self.v[rn];
                    let fe = 2 + (es & 1);
                    let (x, y) = (get(a, fe, 0), get(a, fe, 1));
                    let alt = es >> 1;
                    let r = match (i >> 12 & 31, u) {
                        (27, false) if es == 3 => get(a, 3, 0).wrapping_add(get(a, 3, 1)),
                        (12, true) => fbin(6 + alt, x, y, fe),
                        (13, true) if alt == 0 => fbin(2, x, y, fe),
                        (15, true) => fbin(4 + alt, x, y, fe),
                        _ => return self.undef(i),
                    };
                    self.v[rd] = r as u128;
                    Ok(())
                }
                _ => self.undef(i),
            },
        }
    }

    pub(crate) fn simd_load_store<B: Bus>(&mut self, bus: &mut B, i: u32) -> Res {
        let q = i >> 30 & 1 != 0;
        let load = i >> 22 & 1 != 0;
        let post = i >> 23 & 1 != 0;
        let (rt, rn, rm) = (i & 31, i >> 5 & 31, i >> 16 & 31);
        let base = self.rsp(rn);
        if i >> 31 != 0 || (!post && rm != 0 && i >> 24 & 1 == 0) {
            return self.undef(i);
        }
        let mut va = base;
        if i >> 24 & 1 == 0 {
            // Multiple structures.
            if i >> 21 & 1 != 0 {
                return self.undef(i);
            }
            let (rpt, selem) = match i >> 12 & 15 {
                0 => (1, 4),
                2 => (4, 1),
                4 => (1, 3),
                6 => (3, 1),
                7 => (1, 1),
                8 => (1, 2),
                10 => (2, 1),
                _ => return self.undef(i),
            };
            let es = i >> 10 & 3;
            if es == 3 && !q && selem != 1 {
                return self.undef(i);
            }
            for r in 0..rpt {
                for e in 0..(if q { 16 } else { 8 }) >> es {
                    for s in 0..selem {
                        let t = ((rt + r + s) & 31) as usize;
                        if load {
                            let x = self.ld(bus, va, 1 << es)?;
                            if e == 0 {
                                self.v[t] = 0;
                            }
                            put(&mut self.v[t], es, e, x);
                        } else {
                            self.st(bus, va, 1 << es, get(self.v[t], es, e))?;
                        }
                        va = va.wrapping_add(1 << es);
                    }
                }
            }
        } else {
            // Single structure.
            let op = i >> 13 & 7;
            let selem = ((op & 1) << 1 | i >> 21 & 1) + 1;
            let (s, size) = (i >> 12 & 1, i >> 10 & 3);
            let qb = i >> 30 & 1;
            let (es, idx, replicate) = match op >> 1 {
                0 => (0, qb << 3 | s << 2 | size, false),
                1 if size & 1 == 0 => (1, qb << 2 | s << 1 | size >> 1, false),
                2 if size == 0 => (2, qb << 1 | s, false),
                2 if size == 1 && s == 0 => (3, qb, false),
                3 if load && s == 0 => (size, 0, true),
                _ => return self.undef(i),
            };
            for k in 0..selem {
                let t = ((rt + k) & 31) as usize;
                if replicate {
                    let x = self.ld(bus, va, 1 << es)?;
                    self.v[t] = map1(q, es, 0, |_| x);
                } else if load {
                    let x = self.ld(bus, va, 1 << es)?;
                    put(&mut self.v[t], es, idx, x);
                } else {
                    self.st(bus, va, 1 << es, get(self.v[t], es, idx))?;
                }
                va = va.wrapping_add(1 << es);
            }
        }
        if post {
            let next = if rm == 31 { va } else { base.wrapping_add(self.r(rm)) };
            self.set_rsp(rn, next);
        }
        Ok(())
    }
}

fn ftype(i: u32) -> Option<u32> {
    match i >> 22 & 3 {
        0 => Some(2),
        1 => Some(3),
        _ => None,
    }
}

fn poly8(a: u64, b: u64) -> u64 {
    (0..8).fold(0, |p, j| if b >> j & 1 != 0 { p ^ a << j } else { p }) & 0xFF
}

fn sqdmulh(x: u64, y: u64, es: u32, round: bool) -> u64 {
    let bits = 8 << es;
    let p = 2 * sx(x, es) as i128 * sx(y, es) as i128 + if round { 1 << (bits - 1) } else { 0 };
    ssat(p >> bits, es)
}

/// FRECPS `2 - a·b` and FRSQRTS `(3 - a·b) / 2`.
fn recip_step(a: u64, b: u64, es: u32, sqrt: bool) -> u64 {
    let a = a ^ sign_bit(es);
    if let Some(n) = nan2(a, b, es) {
        return n;
    }
    let inf = |v: u64| if es == 2 { f32_(v).is_infinite() } else { f64_(v).is_infinite() };
    let zero = |v: u64| v & !sign_bit(es) == 0;
    let k = if sqrt { 3.0f64 } else { 2.0 };
    if (inf(a) && zero(b)) || (zero(a) && inf(b)) {
        let v = k / if sqrt { 2.0 } else { 1.0 };
        return if es == 2 { (v as f32).to_bits() as u64 } else { v.to_bits() };
    }
    let acc = if es == 2 { (k as f32).to_bits() as u64 } else { k.to_bits() };
    let r = fma(acc, a, b, es);
    if !sqrt {
        return r;
    }
    if inf(r) && !inf(a) && !inf(b) {
        // Only the sum before halving overflowed: halve the larger factor,
        // which is exact, and drop the negligible addend.
        let (l, s) = if fabs(a, es) > fabs(b, es) { (a, b) } else { (b, a) };
        return if es == 2 { (f32_(l) * 0.5 * f32_(s)).to_bits() as u64 } else { (f64_(l) * 0.5 * f64_(s)).to_bits() };
    }
    if es == 2 { (f32_(r) / 2.0).to_bits() as u64 } else { (f64_(r) / 2.0).to_bits() }
}
