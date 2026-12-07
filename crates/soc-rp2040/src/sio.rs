//! Single-cycle IO: inter-core FIFOs, spinlocks, dividers, interpolators.

#[derive(Clone, Copy)]
struct Div {
    a: u32,
    b: u32,
    q: u32,
    r: u32,
    dirty: bool,
}

impl Div {
    const fn new() -> Self {
        Div { a: 0, b: 0, q: 0, r: 0, dirty: false }
    }
    fn compute(&mut self, signed: bool) {
        (self.q, self.r) = if signed {
            let (a, b) = (self.a as i32, self.b as i32);
            if b == 0 {
                (if a < 0 { 1 } else { u32::MAX }, self.a)
            } else {
                (a.wrapping_div(b) as u32, a.wrapping_rem(b) as u32)
            }
        } else if self.b == 0 {
            (u32::MAX, self.a)
        } else {
            (self.a / self.b, self.a % self.b)
        };
        self.dirty = true;
    }
}

#[derive(Clone, Copy)]
struct Interp {
    accum: [u32; 2],
    base: [u32; 3],
    ctrl: [u32; 2],
}

impl Interp {
    const fn new() -> Self {
        Interp { accum: [0; 2], base: [0; 3], ctrl: [0; 2] }
    }

    /// Masked, sign-extended lane value and the result lane value.
    fn lanes(&self, is0: bool) -> ([u32; 2], [u32; 3], u32) {
        let mut masked = [0u32; 2];
        let mut res = [0u32; 3];
        let mut over = 0;
        for l in 0..2 {
            let c = self.ctrl[l];
            let shift = c & 31;
            let lsb = (c >> 5) & 31;
            let msb = (c >> 10) & 31;
            let src = if c & (1 << 16) != 0 { self.accum[1 - l] } else { self.accum[l] };
            let shifted = src >> shift;
            let keep = if msb >= lsb {
                let w = msb - lsb + 1;
                (if w == 32 { u32::MAX } else { (1 << w) - 1 }) << lsb
            } else {
                0
            };
            let mut v = shifted & keep;
            if shifted & !(if msb == 31 { u32::MAX } else { (1 << (msb + 1)) - 1 }) != 0 {
                over |= 1 << l;
            }
            if c & (1 << 15) != 0 && v & (1 << msb) != 0 && msb < 31 {
                v |= !0 << (msb + 1);
            }
            masked[l] = v;
            let add = if c & (1 << 18) != 0 { src } else { v };
            res[l] = add.wrapping_add(self.base[l]);
        }
        res[2] = masked[0].wrapping_add(masked[1]).wrapping_add(self.base[2]);
        if is0 && self.ctrl[0] & (1 << 21) != 0 {
            // Blend mode
            let alpha = masked[1] & 0xFF;
            let (b0, b1) = (self.base[0], self.base[1]);
            res[1] = if self.ctrl[1] & (1 << 15) != 0 {
                let d = b1 as i32 as i64 - b0 as i32 as i64;
                (b0 as i32 as i64 + ((d * alpha as i64) >> 8)) as u32
            } else {
                let d = b1 as i64 - b0 as i64;
                (b0 as i64 + ((d * alpha as i64) >> 8)) as u32
            };
            res[0] = alpha;
            res[2] = masked[0].wrapping_add(self.base[2]);
        } else if !is0 && self.ctrl[0] & (1 << 22) != 0 {
            // Clamp mode
            let v = masked[0];
            res[0] = if self.ctrl[0] & (1 << 15) != 0 {
                (v as i32).max(self.base[0] as i32).min(self.base[1] as i32) as u32
            } else {
                v.max(self.base[0]).min(self.base[1])
            };
        }
        (masked, res, over)
    }

    fn result(&self, n: usize, is0: bool, pop: bool) -> (u32, Interp) {
        let (_, res, _) = self.lanes(is0);
        let mut next = *self;
        if pop {
            for l in 0..2 {
                // CROSS_RESULT feeds the other lane's result back.
                let from = if self.ctrl[l] & (1 << 17) != 0 { 1 - l } else { l };
                next.accum[l] = res[from];
            }
        }
        let force = if n < 2 { ((self.ctrl[n] >> 19) & 3) << 28 } else { 0 };
        (res[n] | force, next)
    }
}

pub struct Sio {
    fifo: [[u32; 8]; 2],
    fifo_head: [usize; 2],
    fifo_len: [usize; 2],
    fifo_err: [u32; 2],
    locks: u32,
    div: [Div; 2],
    interp: [[Interp; 2]; 2],
    /// A FIFO write raises an event on both cores.
    pub sev: bool,
}

impl Sio {
    pub const fn new() -> Self {
        Sio {
            fifo: [[0; 8]; 2],
            fifo_head: [0; 2],
            fifo_len: [0; 2],
            fifo_err: [0; 2],
            locks: 0,
            div: [Div::new(); 2],
            interp: [[Interp::new(); 2]; 2],
            sev: false,
        }
    }

    /// FIFO interrupt line of `core`.
    pub fn irq(&self, core: usize) -> bool {
        self.fifo_len[core] > 0 || self.fifo_err[core] != 0
    }

    /// `None`: not a register of this block.
    pub fn read(&mut self, core: usize, off: usize, peek: bool) -> Option<u32> {
        Some(match off {
            0x050 => {
                (self.fifo_len[core] > 0) as u32
                    | ((self.fifo_len[1 - core] < 8) as u32) << 1
                    | self.fifo_err[core]
            }
            0x058 => {
                if self.fifo_len[core] == 0 {
                    if !peek {
                        self.fifo_err[core] |= 8;
                    }
                    0
                } else {
                    let v = self.fifo[core][self.fifo_head[core]];
                    if !peek {
                        self.fifo_head[core] = (self.fifo_head[core] + 1) & 7;
                        self.fifo_len[core] -= 1;
                    }
                    v
                }
            }
            0x05C => self.locks,
            0x060 | 0x068 => self.div[core].a,
            0x064 | 0x06C => self.div[core].b,
            0x070 => {
                let q = self.div[core].q;
                if !peek {
                    self.div[core].dirty = false;
                }
                q
            }
            0x074 => self.div[core].r,
            0x078 => 1 | (self.div[core].dirty as u32) << 1,
            0x080..=0x0FC => {
                let which = (off - 0x80) / 0x40;
                let i = self.interp[core][which];
                match (off - 0x80) % 0x40 {
                    0x00 => i.accum[0],
                    0x04 => i.accum[1],
                    0x08 => i.base[0],
                    0x0C => i.base[1],
                    0x10 => i.base[2],
                    r @ 0x14..=0x1C => {
                        let (v, next) = i.result((r - 0x14) / 4, which == 0, !peek);
                        if !peek {
                            self.interp[core][which] = next;
                        }
                        v
                    }
                    r @ 0x20..=0x28 => i.result((r - 0x20) / 4, which == 0, false).0,
                    0x2C => {
                        let over = i.lanes(which == 0).2;
                        i.ctrl[0] | over << 23 | ((over != 0) as u32) << 25
                    }
                    0x30 => i.ctrl[1],
                    0x34 => i.lanes(which == 0).0[0],
                    0x38 => i.lanes(which == 0).0[1],
                    _ => 0,
                }
            }
            0x100..=0x17C => {
                let bit = 1 << ((off - 0x100) / 4);
                if self.locks & bit != 0 {
                    0
                } else {
                    if !peek {
                        self.locks |= bit;
                    }
                    bit
                }
            }
            _ => return None,
        })
    }

    pub fn write(&mut self, core: usize, off: usize, val: u32) -> bool {
        match off {
            0x050 => self.fifo_err[core] &= !val,
            0x054 => {
                let to = 1 - core;
                if self.fifo_len[to] < 8 {
                    let at = (self.fifo_head[to] + self.fifo_len[to]) & 7;
                    self.fifo[to][at] = val;
                    self.fifo_len[to] += 1;
                    self.sev = true;
                } else {
                    self.fifo_err[core] |= 4;
                }
            }
            0x060 | 0x068 => {
                self.div[core].a = val;
                self.div[core].compute(off == 0x068);
            }
            0x064 | 0x06C => {
                self.div[core].b = val;
                self.div[core].compute(off == 0x06C);
            }
            0x070 => self.div[core].q = val,
            0x074 => self.div[core].r = val,
            0x080..=0x0FC => {
                let i = &mut self.interp[core][(off - 0x80) / 0x40];
                match (off - 0x80) % 0x40 {
                    0x00 => i.accum[0] = val,
                    0x04 => i.accum[1] = val,
                    0x08 => i.base[0] = val,
                    0x0C => i.base[1] = val,
                    0x10 => i.base[2] = val,
                    0x2C => i.ctrl[0] = val & 0x3F_FFFF | val & (1 << 22),
                    0x30 => i.ctrl[1] = val & 0x1F_FFFF,
                    0x34 => i.accum[0] = i.accum[0].wrapping_add(val & 0xFF_FFFF),
                    0x38 => i.accum[1] = i.accum[1].wrapping_add(val & 0xFF_FFFF),
                    0x3C => {
                        let (lo, hi) = (val & 0xFFFF, val >> 16);
                        let sx = |v: u32, on: bool| if on { v as u16 as i16 as i32 as u32 } else { v };
                        i.base[0] = sx(lo, i.ctrl[0] & (1 << 15) != 0);
                        i.base[1] = sx(hi, i.ctrl[1] & (1 << 15) != 0);
                    }
                    _ => {}
                }
            }
            0x100..=0x17C => self.locks &= !(1 << ((off - 0x100) / 4)),
            _ => return false,
        }
        true
    }
}
