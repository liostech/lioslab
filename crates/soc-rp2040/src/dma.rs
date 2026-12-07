//! DMA channel state. The transfer engine itself lives on the bus, which is
//! the only thing that can touch memory and peripherals.

#[derive(Clone, Copy)]
pub struct Chan {
    pub read: u32,
    pub write: u32,
    pub count: u32,
    pub reload: u32,
    pub ctrl: u32,
    pub busy: bool,
}

impl Chan {
    const ZERO: Chan = Chan { read: 0, write: 0, count: 0, reload: 0, ctrl: 0, busy: false };
    pub fn treq(&self) -> usize {
        ((self.ctrl >> 15) & 0x3F) as usize
    }
}

pub struct Dma {
    pub ch: [Chan; 12],
    pub intr: u32,
    pub inte: [u32; 2],
    pub intf: [u32; 2],
    pub timer: [u32; 4],
    pub timer_at: [u64; 4],
    pub sniff_ctrl: u32,
    pub sniff: u32,
    /// Channels whose write register asked to start.
    pub trigger: u32,
    pub poked: bool,
}

impl Dma {
    pub const fn new() -> Self {
        Dma {
            ch: [Chan::ZERO; 12],
            intr: 0,
            inte: [0; 2],
            intf: [0; 2],
            timer: [0; 4],
            timer_at: [u64::MAX; 4],
            sniff_ctrl: 0,
            sniff: 0,
            trigger: 0,
            poked: false,
        }
    }

    pub fn irq(&self, n: usize) -> bool {
        (self.intr | self.intf[n]) & self.inte[n] & 0xFFF != 0
    }

    pub fn any_busy(&self) -> bool {
        self.ch.iter().any(|c| c.busy)
    }

    pub fn timer_period(&self, i: usize) -> u64 {
        let (x, y) = ((self.timer[i] >> 16) as u64, (self.timer[i] & 0xFFFF) as u64);
        if x == 0 { 0 } else { (y / x).max(1) }
    }

    pub fn next(&self) -> u64 {
        let mut n = u64::MAX;
        for c in &self.ch {
            if c.busy {
                if let t @ 0x3B..=0x3E = c.treq() {
                    n = n.min(self.timer_at[t - 0x3B]);
                }
            }
        }
        n
    }

    pub fn read(&self, off: usize) -> u32 {
        if off < 0x300 {
            let c = &self.ch[off / 0x40];
            let ctrl = c.ctrl & !(1 << 24) | (c.busy as u32) << 24;
            return match off % 0x40 {
                0x00 | 0x14 | 0x28 | 0x3C => c.read,
                0x04 | 0x18 | 0x2C | 0x34 => c.write,
                0x08 | 0x1C | 0x24 | 0x38 => c.count,
                _ => ctrl,
            };
        }
        match off {
            0x400 => self.intr,
            0x404 => self.inte[0],
            0x408 => self.intf[0],
            0x40C => (self.intr | self.intf[0]) & self.inte[0],
            0x414 => self.inte[1],
            0x418 => self.intf[1],
            0x41C => (self.intr | self.intf[1]) & self.inte[1],
            0x420..=0x42C => self.timer[(off - 0x420) / 4],
            0x434 => self.sniff_ctrl,
            0x438 => self.sniff,
            0x448 => 12,
            _ => 0,
        }
    }

    pub fn write(&mut self, off: usize, val: u32, now: u64) {
        self.poked = true;
        if off < 0x300 {
            let i = off / 0x40;
            let c = &mut self.ch[i];
            let r = off % 0x40;
            match r {
                0x00 | 0x14 | 0x28 | 0x3C => c.read = val,
                0x04 | 0x18 | 0x2C | 0x34 => c.write = val,
                0x08 | 0x1C | 0x24 | 0x38 => c.reload = val,
                _ => c.ctrl = val & 0x00FF_FFFF,
            }
            // The last register of each alias triggers, unless written as zero.
            if matches!(r, 0x0C | 0x1C | 0x2C | 0x3C) {
                if val != 0 {
                    self.trigger |= 1 << i;
                } else if c.ctrl & (1 << 21) != 0 {
                    self.intr |= 1 << i;
                }
            }
            return;
        }
        match off {
            0x400 | 0x40C | 0x41C => self.intr &= !val,
            0x404 => self.inte[0] = val,
            0x408 => self.intf[0] = val,
            0x414 => self.inte[1] = val,
            0x418 => self.intf[1] = val,
            0x420..=0x42C => {
                let i = (off - 0x420) / 4;
                self.timer[i] = val;
                let p = self.timer_period(i);
                self.timer_at[i] = if p == 0 { u64::MAX } else { now + p };
            }
            0x430 => self.trigger |= val & 0xFFF,
            0x434 => self.sniff_ctrl = val,
            0x438 => self.sniff = val,
            0x444 => {
                for (i, c) in self.ch.iter_mut().enumerate() {
                    if val & (1 << i) != 0 {
                        c.busy = false;
                        c.count = 0;
                    }
                }
            }
            _ => {}
        }
    }

    /// Feed one transferred datum through the sniffer.
    pub fn sniff_word(&mut self, v: u32, bytes: u32) {
        let calc = (self.sniff_ctrl >> 5) & 0xF;
        let v = if self.sniff_ctrl & (1 << 9) != 0 { v.swap_bytes() >> (32 - 8 * bytes) } else { v };
        match calc {
            0 | 1 => {
                for i in 0..bytes {
                    let mut b = (v >> (8 * i)) as u8;
                    if calc == 1 {
                        b = b.reverse_bits();
                    }
                    self.sniff ^= (b as u32) << 24;
                    for _ in 0..8 {
                        self.sniff = self.sniff << 1 ^ if self.sniff >> 31 != 0 { 0x04C1_1DB7 } else { 0 };
                    }
                }
            }
            2 | 3 => {
                for i in 0..bytes {
                    let mut b = (v >> (8 * i)) as u8;
                    if calc == 3 {
                        b = b.reverse_bits();
                    }
                    let mut crc = self.sniff as u16 ^ (b as u16) << 8;
                    for _ in 0..8 {
                        crc = crc << 1 ^ if crc >> 15 != 0 { 0x1021 } else { 0 };
                    }
                    self.sniff = crc as u32;
                }
            }
            14 => self.sniff ^= v.count_ones() & 1,
            _ => self.sniff = self.sniff.wrapping_add(v),
        }
    }
}
