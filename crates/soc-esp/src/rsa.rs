//! Big number arithmetic of the RSA accelerator: little-endian words, up to
//! 4096 bits. The numbers live in the register blocks.

pub const WORDS: usize = 128;
pub type Num = [u32; WORDS];

/// x * y / 2^32n mod m, with `dash` = -1/m mod 2^32.
fn mont(x: &Num, y: &Num, m: &Num, dash: u32, n: usize) -> Num {
    let mut t = [0u32; WORDS + 2];
    for &xi in &x[..n] {
        let mut c = 0u64;
        for j in 0..n {
            c += t[j] as u64 + xi as u64 * y[j] as u64;
            t[j] = c as u32;
            c >>= 32;
        }
        c += t[n] as u64;
        t[n] = c as u32;
        t[n + 1] = (c >> 32) as u32;
        let q = t[0].wrapping_mul(dash) as u64;
        let mut c = t[0] as u64 + q * m[0] as u64 >> 32;
        for j in 1..n {
            c += t[j] as u64 + q * m[j] as u64;
            t[j - 1] = c as u32;
            c >>= 32;
        }
        c += t[n] as u64;
        t[n - 1] = c as u32;
        t[n] = t[n + 1] + (c >> 32) as u32;
    }
    let mut out = [0; WORDS];
    out[..n].copy_from_slice(&t[..n]);
    let above = t[n] != 0 || out[..n].iter().rev().cmp(m[..n].iter().rev()).is_ge();
    if above {
        let mut borrow = false;
        for j in 0..n {
            let (a, b1) = out[j].overflowing_sub(m[j]);
            let (a, b2) = a.overflowing_sub(borrow as u32);
            out[j] = a;
            borrow = b1 || b2;
        }
    }
    out
}

fn one() -> Num {
    let mut o = [0; WORDS];
    o[0] = 1;
    o
}

/// The numbers one operation works on; `z` starts out as R^2 mod m.
pub struct Op {
    pub x: Num,
    pub y: Num,
    pub m: Num,
    pub z: Num,
    pub dash: u32,
    pub n: usize,
}

impl Op {
    fn mont(&self, a: &Num, b: &Num) -> Num {
        mont(a, b, &self.m, self.dash, self.n)
    }
    /// One multiplication step: x * z / R mod m.
    pub fn step(&self) -> Num {
        self.mont(&self.x, &self.z)
    }
    pub fn modmul(&self) -> Num {
        self.mont(&self.mont(&self.x, &self.z), &self.y)
    }
    pub fn modexp(&self) -> Num {
        let base = self.mont(&self.x, &self.z);
        let mut acc = self.mont(&one(), &self.z);
        for i in (0..self.n * 32).rev() {
            acc = self.mont(&acc, &acc);
            if self.y[i / 32] >> (i % 32) & 1 != 0 {
                acc = self.mont(&acc, &base);
            }
        }
        self.mont(&acc, &one())
    }
}

/// x * y, `n` words each.
pub fn mul(x: &[u32], y: &[u32], n: usize) -> Num {
    let mut t = [0; WORDS];
    let n = n.min(WORDS / 2);
    for i in 0..n {
        let mut c = 0u64;
        for j in 0..n {
            c += t[i + j] as u64 + x[i] as u64 * y[j] as u64;
            t[i + j] = c as u32;
            c >>= 32;
        }
        t[i + n] = c as u32;
    }
    t
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_modulus() {
        let num = |v: u64| {
            let mut n = [0; WORDS];
            n[0] = v as u32;
            n[1] = (v >> 32) as u32;
            n
        };
        let m = 0xFFFF_FFFF_FFFF_FFC5u64; // prime
        let mut inv = 1u32;
        for _ in 0..5 {
            inv = inv.wrapping_mul(2u32.wrapping_sub((m as u32).wrapping_mul(inv)));
        }
        let r = ((1u128 << 64) % m as u128) as u64;
        let r2 = (r as u128 * r as u128 % m as u128) as u64;
        let (x, y) = (0x1234_5678_9ABC_DEF0u64, 0xFEDC_BA98_7654_3210u64);
        let mut op = Op { x: num(x), y: num(y), m: num(m), z: num(r2), dash: inv.wrapping_neg(), n: 2 };
        assert_eq!(op.modmul(), num((x as u128 * y as u128 % m as u128) as u64));
        // Fermat.
        op.y = num(m - 1);
        assert_eq!(op.modexp(), one());
        let p = x as u128 * y as u128;
        let z = mul(&num(x), &num(y), 2);
        assert_eq!(u128::from(z[0]) | u128::from(z[1]) << 32 | u128::from(z[2]) << 64 | u128::from(z[3]) << 96, p);
    }
}
