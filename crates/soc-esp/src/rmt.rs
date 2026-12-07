//! Remote-control peripheral, transmit side: pulse trains such as WS2812 data
//! and infrared codes.

use crate::Chip;

#[derive(Clone, Copy)]
struct Channel {
    /// Index of the next half-word, counted from the channel's memory start.
    pos: usize,
    sent: u32,
    next: u64,
    level: bool,
}

pub struct Rmt {
    regs: [u32; 64],
    pub mem: [u32; 512],
    ch: [Channel; 8],
    raw: u32,
    pub dirty: u32,
}

impl Rmt {
    pub const fn new() -> Self {
        Rmt {
            regs: [0; 64],
            mem: [0; 512],
            ch: [Channel { pos: 0, sent: 0, next: u64::MAX, level: false }; 8],
            raw: 0,
            dirty: 0,
        }
    }
    const fn tx_channels(chip: Chip) -> usize {
        match chip {
            Chip::Esp32 => 8,
            Chip::C3 => 2,
            Chip::S3 => 4,
        }
    }
    const fn block_words(chip: Chip) -> usize {
        if matches!(chip, Chip::Esp32) { 64 } else { 48 }
    }
    const fn mem_base(chip: Chip) -> usize {
        if matches!(chip, Chip::C3) { 0x400 } else { 0x800 }
    }
    const fn conf(n: usize, chip: Chip) -> usize {
        match chip {
            Chip::Esp32 => 0x20 / 4 + n * 2,
            Chip::C3 => 0x10 / 4 + n,
            Chip::S3 => 0x20 / 4 + n,
        }
    }
    const fn int(chip: Chip) -> usize {
        match chip {
            Chip::Esp32 => 0xA0 / 4,
            Chip::C3 => 0x38 / 4,
            Chip::S3 => 0x70 / 4,
        }
    }
    fn tick(&self, n: usize, chip: Chip) -> u64 {
        let c = self.regs[Self::conf(n, chip)];
        if chip == Chip::Esp32 {
            let div = match c & 0xFF {
                0 => 256,
                d => d as u64,
            };
            // Reference tick or APB.
            let src = if self.regs[Self::conf(n, chip) + 1] & 1 << 17 != 0 { 80 } else { 1 };
            return div * (240 / src);
        }
        let div = match c >> 8 & 0xFF {
            0 => 256,
            d => d as u64,
        };
        let sys = self.regs[if chip == Chip::C3 { 0x68 / 4 } else { 0xC0 / 4 }];
        let src = match sys >> 24 & 3 {
            3 => 40_000_000,
            2 => 17_500_000,
            _ => 80_000_000u64,
        };
        (div * ((sys >> 4 & 0xFF) as u64 + 1) * chip.hz() / src).max(1)
    }
    fn mem_words(&self, n: usize, chip: Chip) -> usize {
        let c = self.regs[Self::conf(n, chip)];
        let blocks = if chip == Chip::Esp32 { c >> 24 & 0xF } else { c >> 16 & 7 };
        blocks.max(1) as usize * Self::block_words(chip)
    }
    fn limit(&self, n: usize, chip: Chip) -> u32 {
        let base = match chip {
            Chip::Esp32 => 0xD0,
            Chip::C3 => 0x58,
            Chip::S3 => 0xA0,
        };
        self.regs[base / 4 + n] & 0x1FF
    }
    fn wrap(&self, n: usize, chip: Chip) -> bool {
        match chip {
            Chip::Esp32 => self.regs[0xF0 / 4] & 2 != 0,
            _ => self.regs[Self::conf(n, chip)] & 1 << 4 != 0,
        }
    }
    fn idle_level(&self, n: usize, chip: Chip) -> bool {
        match chip {
            Chip::Esp32 => self.regs[Self::conf(n, chip) + 1] & 1 << 18 != 0,
            _ => self.regs[Self::conf(n, chip)] & 1 << 5 != 0,
        }
    }
    fn end_bit(n: usize, chip: Chip) -> u32 {
        if chip == Chip::Esp32 { 1 << (3 * n) } else { 1 << n }
    }
    fn thr_bit(n: usize, chip: Chip) -> u32 {
        match chip {
            Chip::Esp32 => 1 << (24 + n),
            _ => 1 << (8 + n),
        }
    }
    pub fn level(&self, n: usize) -> bool {
        n < 8 && self.ch[n].level
    }
    pub fn irq(&self, chip: Chip) -> bool {
        self.raw & self.regs[Self::int(chip) + 2] != 0
    }
    pub fn next_event(&self) -> u64 {
        self.ch.iter().map(|c| c.next).min().unwrap_or(u64::MAX)
    }

    fn set_level(&mut self, n: usize, level: bool) {
        if self.ch[n].level != level {
            self.ch[n].level = level;
            self.dirty |= 1 << n;
        }
    }

    /// Put the next half-word on the line.
    fn advance(&mut self, n: usize, chip: Chip) {
        let size = self.mem_words(n, chip);
        let mut pos = self.ch[n].pos;
        if pos >= size * 2 {
            if !self.wrap(n, chip) {
                return self.finish(n, chip);
            }
            pos = 0;
        }
        let word = self.mem[(n * Self::block_words(chip) + pos / 2) & 511];
        let half = word >> (16 * (pos & 1)) & 0xFFFF;
        let dur = half & 0x7FFF;
        if dur == 0 {
            return self.finish(n, chip);
        }
        self.ch[n].pos = pos + 1;
        self.set_level(n, half >> 15 != 0);
        self.ch[n].next += dur as u64 * self.tick(n, chip);
        if pos & 1 == 1 {
            self.ch[n].sent += 1;
            let lim = self.limit(n, chip);
            if lim != 0 && self.ch[n].sent >= lim {
                self.ch[n].sent = 0;
                self.raw |= Self::thr_bit(n, chip);
            }
        }
    }

    fn finish(&mut self, n: usize, chip: Chip) {
        self.ch[n].next = u64::MAX;
        self.raw |= Self::end_bit(n, chip);
        let idle = self.idle_level(n, chip);
        self.set_level(n, idle);
    }

    /// Process at most one edge per channel, so that the SoC can report it.
    pub fn service(&mut self, now: u64, chip: Chip) {
        for n in 0..8 {
            if now >= self.ch[n].next {
                self.advance(n, chip);
            }
        }
    }

    pub fn read(&self, off: usize, chip: Chip) -> u32 {
        let mb = Self::mem_base(chip);
        if off >= mb {
            return self.mem.get((off - mb) / 4).copied().unwrap_or(0);
        }
        let i = Self::int(chip);
        match off / 4 {
            w if w == i => self.raw,
            w if w == i + 1 => self.raw & self.regs[i + 2],
            w => self.regs.get(w).copied().unwrap_or(0),
        }
    }

    pub fn write(&mut self, off: usize, val: u32, now: u64, chip: Chip) {
        let mb = Self::mem_base(chip);
        if off >= mb {
            if let Some(m) = self.mem.get_mut((off - mb) / 4) {
                *m = val;
            }
            return;
        }
        let w = off / 4;
        let i = Self::int(chip);
        if w == i + 3 {
            self.raw &= !val;
            return;
        }
        let Some(r) = self.regs.get_mut(w) else { return };
        *r = val;
        for n in 0..Self::tx_channels(chip) {
            let (word, start, rd_rst, stop) = match chip {
                Chip::Esp32 => (Self::conf(n, chip) + 1, 1, 1 << 3, 0),
                _ => (Self::conf(n, chip), 1, 1 << 1, 1 << 7),
            };
            if w != word {
                continue;
            }
            if val & rd_rst != 0 {
                self.ch[n].pos = 0;
                self.ch[n].sent = 0;
            }
            if val & stop != 0 {
                self.ch[n].next = u64::MAX;
                self.regs[w] &= !stop;
            }
            if val & start != 0 && self.ch[n].next == u64::MAX {
                self.regs[w] &= !start;
                self.ch[n].next = now;
                self.advance(n, chip);
            } else if self.ch[n].next == u64::MAX {
                let idle = self.idle_level(n, chip);
                self.set_level(n, idle);
            }
        }
    }
}
