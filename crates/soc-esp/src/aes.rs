//! The block cipher of the AES accelerator.

const fn xt(x: u8) -> u8 {
    x << 1 ^ (x >> 7) * 0x1B
}

const fn boxes() -> ([u8; 256], [u8; 256]) {
    let (mut s, mut inv) = ([0u8; 256], [0u8; 256]);
    let (mut p, mut q) = (1u8, 1u8);
    loop {
        // p runs through all values, q through their inverses.
        p ^= xt(p);
        q ^= q << 1;
        q ^= q << 2;
        q ^= q << 4;
        q ^= (q >> 7) * 9;
        let x = q ^ q.rotate_left(1) ^ q.rotate_left(2) ^ q.rotate_left(3) ^ q.rotate_left(4) ^ 0x63;
        s[p as usize] = x;
        inv[x as usize] = p;
        if p == 1 {
            break;
        }
    }
    s[0] = 0x63;
    inv[0x63] = 0;
    (s, inv)
}

static SBOX: ([u8; 256], [u8; 256]) = boxes();

pub type Block = [u8; 16];

pub struct Aes {
    rounds: usize,
    key: [[u8; 4]; 60],
}

impl Aes {
    /// `key` is 16, 24 or 32 bytes long.
    pub fn new(key: &[u8]) -> Self {
        let nk = key.len() / 4;
        let rounds = nk + 6;
        let mut w = [[0u8; 4]; 60];
        let mut rcon = 1u8;
        for i in 0..4 * (rounds + 1) {
            if i < nk {
                w[i].copy_from_slice(&key[i * 4..i * 4 + 4]);
                continue;
            }
            let mut t = w[i - 1];
            if i % nk == 0 {
                t.rotate_left(1);
                t = t.map(|x| SBOX.0[x as usize]);
                t[0] ^= rcon;
                rcon = xt(rcon);
            } else if nk > 6 && i % nk == 4 {
                t = t.map(|x| SBOX.0[x as usize]);
            }
            for k in 0..4 {
                w[i][k] = w[i - nk][k] ^ t[k];
            }
        }
        Aes { rounds, key: w }
    }

    fn add(&self, s: &mut Block, round: usize) {
        for (i, x) in s.iter_mut().enumerate() {
            *x ^= self.key[round * 4 + i / 4][i % 4];
        }
    }

    pub fn encrypt(&self, b: &Block) -> Block {
        let mut s = *b;
        self.add(&mut s, 0);
        for r in 1..=self.rounds {
            let t = s;
            for (i, x) in s.iter_mut().enumerate() {
                *x = SBOX.0[t[(i + 4 * (i % 4)) % 16] as usize];
            }
            if r < self.rounds {
                for c in s.chunks_exact_mut(4) {
                    let a = [c[0], c[1], c[2], c[3]];
                    let all = a[0] ^ a[1] ^ a[2] ^ a[3];
                    for k in 0..4 {
                        c[k] = a[k] ^ all ^ xt(a[k] ^ a[(k + 1) % 4]);
                    }
                }
            }
            self.add(&mut s, r);
        }
        s
    }

    pub fn decrypt(&self, b: &Block) -> Block {
        let mut s = *b;
        for r in (1..=self.rounds).rev() {
            self.add(&mut s, r);
            if r < self.rounds {
                for c in s.chunks_exact_mut(4) {
                    let a = [c[0], c[1], c[2], c[3]];
                    let all = a[0] ^ a[1] ^ a[2] ^ a[3];
                    let (u, v) = (xt(xt(a[0] ^ a[2])), xt(xt(a[1] ^ a[3])));
                    let w = xt(u ^ v);
                    for k in 0..4 {
                        c[k] = a[k] ^ all ^ xt(a[k] ^ a[(k + 1) % 4]) ^ w ^ if k % 2 == 0 { u } else { v };
                    }
                }
            }
            let t = s;
            for (i, x) in t.iter().enumerate() {
                s[(i + 4 * (i % 4)) % 16] = SBOX.1[*x as usize];
            }
        }
        self.add(&mut s, 0);
        s
    }
}

/// One block in a chaining mode (as numbered by the hardware).
pub fn chain(aes: &Aes, mode: u32, decrypt: bool, inc128: bool, iv: &mut Block, b: &Block) -> Block {
    let xor = |a: &Block, b: &Block| -> Block { core::array::from_fn(|i| a[i] ^ b[i]) };
    match mode {
        1 if decrypt => {
            let o = xor(&aes.decrypt(b), iv);
            *iv = *b;
            o
        }
        1 => {
            *iv = aes.encrypt(&xor(b, iv));
            *iv
        }
        2 => {
            *iv = aes.encrypt(iv);
            xor(b, iv)
        }
        3 => {
            let o = xor(b, &aes.encrypt(iv));
            for x in iv[if inc128 { 0 } else { 12 }..].iter_mut().rev() {
                *x = x.wrapping_add(1);
                if *x != 0 {
                    break;
                }
            }
            o
        }
        4 => core::array::from_fn(|i| {
            let o = b[i] ^ aes.encrypt(iv)[0];
            iv.rotate_left(1);
            iv[15] = if decrypt { b[i] } else { o };
            o
        }),
        5 => {
            let o = xor(b, &aes.encrypt(iv));
            *iv = if decrypt { *b } else { o };
            o
        }
        _ if decrypt => aes.decrypt(b),
        _ => aes.encrypt(b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standard_vectors() {
        // FIPS 197, appendix C.
        let plain: Block = core::array::from_fn(|i| (i * 0x11) as u8);
        let key: [u8; 32] = core::array::from_fn(|i| i as u8);
        for (n, first) in [(16, 0x69), (24, 0xDD), (32, 0x8E)] {
            let a = Aes::new(&key[..n]);
            let c = a.encrypt(&plain);
            assert_eq!(c[0], first);
            assert_eq!(a.decrypt(&c), plain);
        }
    }

    #[test]
    fn modes_invert() {
        let a = Aes::new(&[7; 16]);
        for mode in 0..6 {
            let (mut x, mut y) = ([0xFFu8; 16], [0xFFu8; 16]);
            for n in 0..4u8 {
                let p: Block = core::array::from_fn(|i| n * 31 + i as u8);
                let c = chain(&a, mode, false, true, &mut x, &p);
                assert_ne!(c, p);
                assert_eq!(chain(&a, mode, true, true, &mut y, &c), p, "mode {mode}");
                assert_eq!(x, y);
            }
        }
    }
}
