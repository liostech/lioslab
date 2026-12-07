//! Single-precision coprocessor.
//!
//! The divide and square-root helpers (`mkdadj.s`, `addexpm.s`, `divn.s`, ...)
//! only ever appear as a fixed sequence, so the exact result is computed where
//! the sequence knows its operands and travels to the final `divn.s`.

use crate::Cpu;

fn scale(v: f32, n: i32) -> f32 {
    // 2^n for n in -15..=15
    let k = f32::from_bits(((127 + n) as u32) << 23);
    v * k
}

/// Mantissa with the exponent reduced to 0 or 1 (by parity).
fn norm(v: f32) -> f32 {
    if v == 0.0 || !v.is_finite() {
        return v;
    }
    let mut b = v.to_bits();
    let mut e = (b >> 23 & 0xFF) as i32 - 127;
    if b >> 23 & 0xFF == 0 {
        b = (v * f32::from_bits(0x4C00_0000)).to_bits(); // * 2^25
        e = (b >> 23 & 0xFF) as i32 - 127 - 25;
    }
    f32::from_bits(b & 0x807F_FFFF | ((127 + (e & 1)) as u32) << 23)
}

/// `a * b + c` with a single rounding. The product is exact in f64; the sum is
/// rounded to odd there, which makes the second rounding harmless.
pub fn fma(a: f32, b: f32, c: f32) -> f32 {
    let (p, c) = (a as f64 * b as f64, c as f64);
    let s = p + c;
    if !s.is_finite() {
        return s as f32;
    }
    let t = s - p;
    let err = (p - (s - t)) + (c - t);
    if err == 0.0 || s.to_bits() & 1 != 0 {
        return s as f32;
    }
    // Away from zero when the error has the sum's sign.
    let up = (err > 0.0) == (s > 0.0);
    f64::from_bits(if up { s.to_bits() + 1 } else { s.to_bits() - 1 }) as f32
}

pub fn sqrt(v: f32) -> f32 {
    if v < 0.0 || v.is_nan() {
        return f32::NAN;
    }
    if v == 0.0 || v.is_infinite() {
        return v;
    }
    // Newton on a bit-hack seed in f64; converges far past f32 precision.
    let x = v as f64;
    let mut y = f64::from_bits((x.to_bits() >> 1) + (0x3FFu64 << 51));
    for _ in 0..5 {
        y = 0.5 * (y + x / y);
    }
    y as f32
}

fn floor(v: f32) -> f32 {
    let a = if v < 0.0 { -v } else { v };
    if !(a < 8_388_608.0) {
        return v;
    }
    let t = v as i32 as f32;
    if t > v { t - 1.0 } else { t }
}

fn round_even(v: f32) -> f32 {
    let a = if v < 0.0 { -v } else { v };
    if !(a < 8_388_608.0) {
        return v;
    }
    let f = floor(v);
    let d = v - f;
    if d > 0.5 || d == 0.5 && (f as i32) & 1 != 0 { f + 1.0 } else { f }
}

fn to_i32(v: f32) -> u32 {
    // Saturating, NaN becomes the maximum as on hardware.
    if v.is_nan() { 0x7FFF_FFFF } else { v as i32 as u32 }
}

fn to_u32(v: f32) -> u32 {
    if v.is_nan() {
        u32::MAX
    } else if v < 0.0 {
        v as i32 as u32
    } else {
        v as u32
    }
}

impl Cpu {
    pub fn float(&self, n: usize) -> f32 {
        self.f[n]
    }
    #[inline]
    pub(crate) fn set_f(&mut self, n: u32, v: f32) {
        self.f[n as usize] = v;
        self.exact[n as usize] = None;
    }

    /// False for an undefined encoding.
    pub(crate) fn fp0(&mut self, op2: u32, r: u32, s: u32, t: u32) -> bool {
        let (fr, fs, ft) = (self.f[r as usize], self.f[s as usize], self.f[t as usize]);
        match op2 {
            0 => self.set_f(r, fs + ft),
            1 => self.set_f(r, fs - ft),
            2 => self.set_f(r, fs * ft),
            4 | 6 => self.set_f(r, fma(fs, ft, fr)),
            5 => self.set_f(r, fma(-fs, ft, fr)),
            7 => {
                let v = match self.exact[r as usize] {
                    Some(v) => v,
                    None => fma(fs, ft, fr),
                };
                self.set_f(r, v);
            }
            8 => self.set(r, to_i32(round_even(scale(fs, t as i32)))),
            9 => self.set(r, to_i32(scale(fs, t as i32))),
            10 => self.set(r, to_i32(floor(scale(fs, t as i32)))),
            11 => self.set(r, to_i32(-floor(-scale(fs, t as i32)))),
            12 => {
                let v = self.a(s) as i32 as f32;
                self.set_f(r, scale(v, -(t as i32)));
            }
            13 => {
                let v = self.a(s) as f32;
                self.set_f(r, scale(v, -(t as i32)));
            }
            14 => self.set(r, to_u32(scale(fs, t as i32))),
            15 => match t {
                0 => {
                    self.f[r as usize] = fs;
                    self.exact[r as usize] = self.exact[s as usize];
                }
                1 => self.set_f(r, f32::from_bits(fs.to_bits() & 0x7FFF_FFFF)),
                3 => self.set_f(r, [0.0, 1.0, 2.0, 0.5][s as usize & 3]),
                4 => self.set(r, fs.to_bits()),
                5 => {
                    let v = f32::from_bits(self.a(s));
                    self.set_f(r, v);
                }
                6 => self.set_f(r, f32::from_bits(fs.to_bits() ^ 0x8000_0000)),
                // DIV0, RECIP0, SQRT0/RSQRT0: first approximations
                7 => self.set_f(r, 1.0 / norm(fs)),
                8 => self.set_f(r, 1.0 / fs),
                9 => self.set_f(r, 1.0 / sqrt(norm(fs))),
                10 => self.set_f(r, 1.0 / sqrt(fs)),
                11 => self.set_f(r, -norm(fs)),
                // MKSADJ, MKDADJ
                12 => {
                    self.f[r as usize] = fs;
                    self.exact[r as usize] = Some(sqrt(fs));
                }
                13 => {
                    let q = fs / fr;
                    self.f[r as usize] = fs;
                    self.exact[r as usize] = Some(q);
                }
                // ADDEXP, ADDEXPM
                14 | 15 => {
                    if let Some(v) = self.exact[s as usize] {
                        self.exact[r as usize] = Some(v);
                    } else if t == 14 {
                        let e = (fs.to_bits() >> 23 & 0xFF) as i32 - 127;
                        self.set_f(r, scale(fr, e.clamp(-126, 127)));
                    }
                }
                _ => return false,
            },
            _ => return false,
        }
        true
    }

    pub(crate) fn fp1(&mut self, op2: u32, r: u32, s: u32, t: u32) -> bool {
        let (fs, ft) = (self.f[s as usize], self.f[t as usize]);
        let un = fs.is_nan() || ft.is_nan();
        let br = match op2 {
            1 => un,
            2 => fs == ft,
            3 => un || fs == ft,
            4 => fs < ft,
            5 => un || fs < ft,
            6 => fs <= ft,
            7 => un || fs <= ft,
            8..=13 => {
                let go = match op2 {
                    8 => self.a(t) == 0,
                    9 => self.a(t) != 0,
                    10 => (self.a(t) as i32) < 0,
                    11 => self.a(t) as i32 >= 0,
                    12 => self.br >> t & 1 == 0,
                    _ => self.br >> t & 1 != 0,
                };
                if go {
                    self.f[r as usize] = fs;
                    self.exact[r as usize] = self.exact[s as usize];
                }
                return true;
            }
            _ => return false,
        };
        self.set_br(r, br);
        true
    }
}
