//! Correctly rounded (to nearest, ties to even) square root, fused
//! multiply-add and rounding to integers, which `core` does not provide.

/// `(negative, m, e)` with value `±m·2^e`, for finite input.
fn split(v: f64) -> (bool, u64, i32) {
    let b = v.to_bits();
    let frac = b & ((1 << 52) - 1);
    let exp = (b >> 52 & 0x7FF) as i32;
    if exp == 0 { (b >> 63 != 0, frac, -1074) } else { (b >> 63 != 0, frac | 1 << 52, exp - 1075) }
}

/// Round `m·2^e` (with the lowest bit of `m` sticky) to a float with `prec`
/// mantissa bits and minimum exponent `emin` (of the lowest subnormal bit).
/// Returns mantissa and exponent.
fn round(m: u128, e: i32, prec: u32, emin: i32) -> (u64, i32) {
    let len = 128 - m.leading_zeros();
    let mut drop = len as i32 - prec as i32;
    if e + drop < emin {
        drop = emin - e;
    }
    if drop <= 0 {
        return (m as u64, e);
    }
    if drop > 127 {
        return (0, e + drop);
    }
    let keep = (m >> drop) as u64;
    let rest = m & ((1 << drop) - 1);
    let half = 1u128 << (drop - 1);
    let up = rest > half || (rest == half && keep & 1 == 1);
    (keep + up as u64, e + drop)
}

fn pack64(neg: bool, m: u128, e: i32) -> f64 {
    let (m, e) = round(m, e, 53, -1074);
    let sign = (neg as u64) << 63;
    if m == 0 {
        return f64::from_bits(sign);
    }
    // Normalise so that bit 52 is set unless subnormal.
    let mut m = m;
    let mut e = e;
    while m >= 1 << 53 {
        m >>= 1;
        e += 1;
    }
    while m < 1 << 52 && e > -1074 {
        m <<= 1;
        e -= 1;
    }
    if e > 971 {
        return f64::from_bits(sign | 0x7FF << 52);
    }
    let exp = if m >> 52 == 0 { 0 } else { (e + 1075) as u64 };
    f64::from_bits(sign | exp << 52 | m & ((1 << 52) - 1))
}

fn pack32(neg: bool, m: u128, e: i32) -> f32 {
    let (mut m, mut e) = round(m, e, 24, -149);
    let sign = (neg as u32) << 31;
    if m == 0 {
        return f32::from_bits(sign);
    }
    while m >= 1 << 24 {
        m >>= 1;
        e += 1;
    }
    while m < 1 << 23 && e > -149 {
        m <<= 1;
        e -= 1;
    }
    if e > 104 {
        return f32::from_bits(sign | 0xFF << 23);
    }
    let exp = if m >> 23 == 0 { 0 } else { (e + 150) as u32 };
    f32::from_bits(sign | exp << 23 | m as u32 & ((1 << 23) - 1))
}

/// Exact `a·b + c` as sign, mantissa, exponent; `None` when special values or
/// zeros make plain arithmetic right.
fn fma_parts(a: f64, b: f64, c: f64) -> Option<(bool, u128, i32)> {
    if !a.is_finite() || !b.is_finite() || !c.is_finite() || a == 0.0 || b == 0.0 || c == 0.0 {
        return None;
    }
    let (sa, ma, ea) = split(a);
    let (sb, mb, eb) = split(b);
    let (sc, mc, ec) = split(c);
    let norm = |m: u128, e: i32| {
        let s = m.leading_zeros() - 2;
        (m << s, e - s as i32)
    };
    let (mut p, mut ep) = norm(ma as u128 * mb as u128, ea + eb);
    let sp = sa != sb;
    let (mut q, mut eq) = norm(mc as u128, ec);
    let shift = |m: u128, d: i32| if d > 126 { 1 } else { m >> d | (m & ((1 << d) - 1) != 0) as u128 };
    if ep > eq {
        q = shift(q, ep - eq);
        eq = ep;
    } else if eq > ep {
        p = shift(p, eq - ep);
        ep = eq;
    }
    let _ = eq;
    if sp == sc {
        return Some((sp, p + q, ep));
    }
    if p == q {
        return Some((false, 0, 0));
    }
    Some(if p > q { (sp, p - q, ep) } else { (sc, q - p, ep) })
}

pub fn fma64(a: f64, b: f64, c: f64) -> f64 {
    // Even when the product overflows on its own.
    if c.is_infinite() && a.is_finite() && b.is_finite() {
        return c;
    }
    match fma_parts(a, b, c) {
        None => {
            if c == 0.0 && a.is_finite() && b.is_finite() && a != 0.0 && b != 0.0 { a * b } else { a * b + c }
        }
        Some((s, m, e)) => pack64(s, m, e),
    }
}

pub fn fma32(a: f32, b: f32, c: f32) -> f32 {
    // Even when the product overflows on its own.
    if c.is_infinite() && a.is_finite() && b.is_finite() {
        return c;
    }
    match fma_parts(a as f64, b as f64, c as f64) {
        None => {
            if c == 0.0 && a.is_finite() && b.is_finite() && a != 0.0 && b != 0.0 { a * b } else { a * b + c }
        }
        Some((s, m, e)) => pack32(s, m, e),
    }
}

pub fn sqrt64(v: f64) -> f64 {
    if v == 0.0 || v.is_nan() || v == f64::INFINITY {
        return v;
    }
    if v < 0.0 {
        return f64::from_bits(0x7FF8 << 48);
    }
    let (_, m, e) = split(v);
    let mut s = m.leading_zeros() as i32 + 62;
    if (e - s) & 1 != 0 {
        s -= 1;
    }
    let m = (m as u128) << s;
    let r = m.isqrt();
    pack64(false, r << 2 | (r * r != m) as u128, (e - s) / 2 - 2)
}

pub fn sqrt32(v: f32) -> f32 {
    // A double has more than twice the precision of a float, so rounding
    // twice is exact for square roots.
    sqrt64(v as f64) as f32
}

/// Rounding to an integral value.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Round {
    Even,
    Up,
    Down,
    Zero,
    Away,
}

pub fn rint64(v: f64, mode: Round) -> f64 {
    let mag = f64::from_bits(v.to_bits() & !(1 << 63));
    if !(mag < 4503599627370496.0) {
        return v;
    }
    let neg = v.to_bits() >> 63 != 0;
    let t = (mag as u64) as f64;
    let frac = mag - t;
    let up = match mode {
        Round::Zero => false,
        Round::Up => !neg && frac > 0.0,
        Round::Down => neg && frac > 0.0,
        Round::Away => frac >= 0.5,
        Round::Even => frac > 0.5 || (frac == 0.5 && t as u64 & 1 == 1),
    };
    let r = t + up as u64 as f64;
    f64::from_bits(r.to_bits() | (neg as u64) << 63)
}

/// `f64` to `f32` is exact here: an integral `f32` stays one.
pub fn rint32(v: f32, mode: Round) -> f32 {
    rint64(v as f64, mode) as f32
}

/// IEEE half precision, as used by FCVT.
pub fn half_to_f32(h: u16) -> f32 {
    let sign = (h as u32 & 0x8000) << 16;
    let exp = (h >> 10 & 31) as u32;
    let frac = (h & 0x3FF) as u32;
    let bits = match (exp, frac) {
        (0, 0) => 0,
        (0, f) => {
            let s = f.leading_zeros() - 21;
            (113 - s) << 23 | (f << (s + 13)) & 0x7F_FFFF
        }
        (31, 0) => 0xFF << 23,
        (31, f) => 0xFF << 23 | 1 << 22 | f << 13,
        _ => (exp + 112) << 23 | frac << 13,
    };
    f32::from_bits(sign | bits)
}

pub fn f64_to_half(v: f64) -> u16 {
    let sign = (v.to_bits() >> 48) as u16 & 0x8000;
    if v.is_nan() {
        return sign | 0x7E00 | (v.to_bits() >> 42) as u16 & 0x1FF;
    }
    if v.is_infinite() {
        return sign | 0x7C00;
    }
    let (_, m, e) = split(v);
    if m == 0 {
        return sign;
    }
    let (mut m, mut e) = round(m as u128, e, 11, -24);
    while m >= 1 << 11 {
        m >>= 1;
        e += 1;
    }
    while m != 0 && m < 1 << 10 && e > -24 {
        m <<= 1;
        e -= 1;
    }
    if e > 5 {
        return sign | 0x7C00;
    }
    let exp = if m >> 10 == 0 { 0 } else { (e + 25) as u16 };
    sign | exp << 10 | m as u16 & 0x3FF
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;

    fn rng(s: &mut u64) -> u64 {
        *s ^= *s << 13;
        *s ^= *s >> 7;
        *s ^= *s << 17;
        *s
    }

    #[test]
    fn matches_the_hardware() {
        let mut s = 0x1234_5678_9ABC_DEF1;
        for i in 0..400_000u64 {
            let mut f = || {
                let r = rng(&mut s);
                // Mix raw bit patterns with values of similar magnitude.
                if i & 1 == 0 {
                    f64::from_bits(r)
                } else {
                    f64::from_bits(r & !(0x7FF << 52) | (1000 + (r >> 53 & 63)) << 52)
                }
            };
            let (a, b, c) = (f(), f(), f());
            let same = |x: f64, y: f64| x.to_bits() == y.to_bits() || (x.is_nan() && y.is_nan());
            assert!(same(fma64(a, b, c), a.mul_add(b, c)), "{a:e} {b:e} {c:e}");
            assert!(same(sqrt64(a), a.sqrt()), "{a:e}");
            let (x, y, z) = (f32::from_bits(a.to_bits() as u32), f32::from_bits(b.to_bits() as u32), f32::from_bits(c.to_bits() as u32));
            let same = |x: f32, y: f32| x.to_bits() == y.to_bits() || (x.is_nan() && y.is_nan());
            assert!(same(fma32(x, y, z), x.mul_add(y, z)), "{x:e} {y:e} {z:e}");
            assert!(same(sqrt32(x), x.sqrt()));
            assert!(rint64(b, Round::Up).to_bits() == b.ceil().to_bits() || b.is_nan());
            assert!(rint64(b, Round::Even).to_bits() == b.round_ties_even().to_bits() || b.is_nan());
            assert!(rint64(b, Round::Away).to_bits() == b.round().to_bits() || b.is_nan());
        }
    }
}
