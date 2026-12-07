//! The DMA controller. Transfers run as soon as their request line allows.

use crate::{Soc, RAM_SIZE};

#[derive(Clone, Copy)]
struct Chan {
    cs: u32,
    cb: u32,
    ti: u32,
    src: u32,
    dst: u32,
    len: u32,
    stride: u32,
    next: u32,
}

pub struct Dma {
    ch: [Chan; 15],
    enable: u32,
}

impl Dma {
    pub const fn new() -> Dma {
        Dma { ch: [Chan { cs: 0, cb: 0, ti: 0, src: 0, dst: 0, len: 0, stride: 0, next: 0 }; 15], enable: 0x7FFF }
    }

    /// GPU interrupts 16 to 28.
    pub fn irq(&self) -> u64 {
        let mut r = 0;
        for (i, c) in self.ch.iter().enumerate() {
            if c.cs & 4 != 0 {
                r |= 1 << (16 + i.min(11));
            }
        }
        if r != 0 { r | 1 << 28 } else { 0 }
    }
}

/// Bus address to physical.
fn phys(a: u32) -> u64 {
    if a >= 0x7E00_0000 && a < 0x8000_0000 { (a - 0x7E00_0000 + 0x3F00_0000) as u64 } else { (a & 0x3FFF_FFFF) as u64 }
}

impl Soc {
    fn dma_request(&self, ti: u32) -> bool {
        let (src, dst) = (ti & 0x400 != 0, ti & 0x40 != 0);
        if !src && !dst {
            return true;
        }
        match ti >> 16 & 31 {
            0 => true,
            13 => self.sd.ready(dst),
            11 => self.emmc_ready(dst),
            _ => false,
        }
    }

    fn dma_word(&mut self, a: u64) -> u32 {
        if a <= (RAM_SIZE - 4) as u64 {
            return crate::le(self.ram, a as usize, 4) as u32;
        }
        if a < 0x3F00_0000 { 0 } else { self.reg_read(a as u32) }
    }

    fn dma_load(&mut self, i: usize) {
        let cb = phys(self.dma.ch[i].cb & !31);
        let w: [u32; 6] = core::array::from_fn(|k| self.dma_word(cb + k as u64 * 4));
        let c = &mut self.dma.ch[i];
        (c.ti, c.src, c.dst, c.len, c.stride, c.next) = (w[0], w[1], w[2], w[3], w[4], w[5]);
        // Lite channels move at most 64 KB.
        if c.ti & 2 != 0 {
            let (y, x) = ((c.len >> 16 & 0x3FFF) + 1, c.len & 0xFFFF);
            if x == 0 {
                c.len = 0;
            } else {
                c.len = (y << 16) | x;
            }
        } else {
            c.len &= 0x3FFF_FFFF;
        }
    }

    fn dma_channel(&mut self, i: usize) {
        let mut budget = 1 << 24;
        while self.dma.ch[i].cs & 1 != 0 {
            let c = self.dma.ch[i];
            if c.cb == 0 {
                self.dma.ch[i].cs &= !1;
                return;
            }
            let two_d = c.ti & 2 != 0;
            let (mut src, mut dst) = (c.src, c.dst);
            let mut rows = if two_d { c.len >> 16 } else { 1 };
            let row = if two_d { c.len & 0xFFFF } else { c.len };
            let mut left = row;
            let mut waiting = false;
            while rows > 0 && left > 0 {
                if !self.dma_request(c.ti) {
                    waiting = true;
                    break;
                }
                let (pa, pb) = (phys(src), phys(dst));
                let ram = |a: u64, n: u32| a + n as u64 <= RAM_SIZE as u64;
                let (s_inc, d_inc) = (c.ti & 0x100 != 0, c.ti & 0x10 != 0);
                let n;
                if ram(pa, left) && ram(pb, left) && s_inc && d_inc && c.ti & 0x880 == 0 {
                    n = left;
                    self.ram.copy_within(pa as usize..pa as usize + n as usize, pb as usize);
                } else {
                    n = left.min(4);
                    let v = if c.ti & 0x800 != 0 { 0 } else { self.dma_word(pa) };
                    if c.ti & 0x80 == 0 {
                        if ram(pb, n) {
                            let b = v.to_le_bytes();
                            self.ram[pb as usize..pb as usize + n as usize].copy_from_slice(&b[..n as usize]);
                        } else if pb >= 0x3F00_0000 {
                            self.reg_write(pb as u32, v);
                        }
                    }
                }
                if s_inc {
                    src = src.wrapping_add(n);
                }
                if d_inc {
                    dst = dst.wrapping_add(n);
                }
                left -= n;
                budget -= 1;
                if left == 0 {
                    rows -= 1;
                    if two_d && rows > 0 {
                        left = row;
                        src = src.wrapping_add(c.stride as i16 as u32);
                        dst = dst.wrapping_add((c.stride >> 16) as i16 as u32);
                    }
                }
                if budget == 0 {
                    break;
                }
            }
            if self.resv_any {
                for k in 0..4 {
                    self.broken[k] = true;
                }
            }
            let ch = &mut self.dma.ch[i];
            (ch.src, ch.dst) = (src, dst);
            ch.len = if two_d { rows << 16 | left } else { left };
            if waiting || budget == 0 {
                return;
            }
            ch.cs |= 2;
            if ch.ti & 1 != 0 {
                ch.cs |= 4;
            }
            ch.cb = ch.next;
            if ch.cb == 0 {
                ch.cs &= !1;
                return;
            }
            self.dma_load(i);
        }
    }

    /// A request line may have changed.
    pub fn dma_poke(&mut self) {
        for i in 0..15 {
            if self.dma.ch[i].cs & 1 != 0 {
                self.dma_channel(i);
            }
        }
    }

    pub fn dma_read(&mut self, off: u32) -> u32 {
        match off {
            0xFE0 => {
                let mut r = 0;
                for (i, c) in self.dma.ch.iter().enumerate() {
                    r |= (c.cs >> 2 & 1) << i;
                }
                return r;
            }
            0xFF0 => return self.dma.enable,
            _ => {}
        }
        let Some(c) = self.dma.ch.get((off >> 8) as usize) else { return 0 };
        match off & 0xFF {
            0x00 => c.cs,
            0x04 => c.cb,
            0x08 => c.ti,
            0x0C => c.src,
            0x10 => c.dst,
            0x14 => c.len,
            0x18 => c.stride,
            0x1C => c.next,
            // Channels 7 and up are lite.
            0x20 => (off >> 8 >= 7) as u32 * (1 << 28) | 2 << 25,
            _ => 0,
        }
    }

    pub fn dma_write(&mut self, off: u32, v: u32) {
        if off == 0xFF0 {
            self.dma.enable = v & 0x7FFF;
            return;
        }
        let i = (off >> 8) as usize;
        let Some(c) = self.dma.ch.get_mut(i) else { return };
        match off & 0xFF {
            0x00 => {
                if v >> 31 != 0 {
                    *c = Chan { cs: 0, cb: 0, ti: 0, src: 0, dst: 0, len: 0, stride: 0, next: 0 };
                    return;
                }
                if v & 1 << 30 != 0 {
                    c.cb = c.next;
                    c.cs &= !1;
                    return;
                }
                let was = c.cs & 1;
                // END and INT are cleared by writing 1.
                c.cs = (c.cs & !v & 6) | (v & 0x30FF_0001);
                if v & 1 != 0 && was == 0 && c.cb != 0 {
                    self.dma_load(i);
                    self.dma_channel(i);
                }
            }
            0x04 => c.cb = v,
            0x1C => c.next = v,
            _ => {}
        }
    }
}
