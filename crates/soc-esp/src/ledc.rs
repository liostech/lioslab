//! LED PWM controller. Slow outputs are reported edge by edge, fast ones only
//! by their duty cycle.

use crate::Chip;

pub const EDGE_MIN: u64 = 8192;

#[derive(Clone, Copy)]
struct Channel {
    duty: u32,
    active: u32,
    t0: u64,
    next: u64,
    level: bool,
}

pub struct Ledc {
    regs: [u32; 128],
    ch: [Channel; 16],
    raw: u32,
    /// Channels whose output may have changed.
    pub dirty: u32,
}

impl Ledc {
    pub const fn new() -> Self {
        Ledc {
            regs: [0; 128],
            ch: [Channel { duty: 0, active: 0, t0: 0, next: u64::MAX, level: false }; 16],
            raw: 0,
            dirty: 0,
        }
    }
    const fn channels(chip: Chip) -> usize {
        match chip {
            Chip::Esp32 => 16,
            Chip::C3 => 6,
            Chip::S3 => 8,
        }
    }
    /// Word index of a channel's registers.
    const fn base(n: usize) -> usize {
        n * 5
    }
    fn timer_word(&self, n: usize, chip: Chip) -> usize {
        let t = (self.regs[Self::base(n)] & 3) as usize;
        match chip {
            Chip::Esp32 => (if n < 8 { 0x140 } else { 0x160 }) / 4 + t * 2,
            _ => 0xA0 / 4 + t * 2,
        }
    }
    /// (period in cycles, resolution in bits)
    fn timing(&self, n: usize, chip: Chip) -> (u64, u32) {
        let c = self.regs[self.timer_word(n, chip)];
        let (res, div, src) = if chip == Chip::Esp32 {
            let src = if c & 1 << 25 != 0 { 80_000_000 } else { 1_000_000 };
            (c & 0x1F, c >> 5 & 0x3FFFF, src)
        } else {
            let src = match self.regs[0xD0 / 4] & 3 {
                2 => 17_500_000,
                3 => 40_000_000,
                _ => 80_000_000,
            };
            (c & 0xF, c >> 4 & 0x3FFFF, src)
        };
        let p = ((div.max(256) as u64) << res) * chip.hz() / (256 * src);
        (p.max(1), res)
    }
    fn enabled(&self, n: usize, chip: Chip) -> bool {
        self.regs[Self::base(n)] & 4 != 0 && n < Self::channels(chip)
    }
    pub fn duty(&self, n: usize, chip: Chip) -> u8 {
        if n >= 16 || !self.enabled(n, chip) {
            return 0;
        }
        let (_, res) = self.timing(n, chip);
        let full = 1u64 << res;
        ((self.ch[n].active as u64 >> 4).min(full) * 255 / full) as u8
    }
    /// Is the waveform too fast for edges?
    pub fn fast(&self, n: usize, chip: Chip) -> bool {
        n < 16 && self.enabled(n, chip) && self.timing(n, chip).0 < EDGE_MIN
    }
    pub fn level(&self, n: usize) -> bool {
        n < 16 && self.ch[n].level
    }
    pub fn irq(&self, chip: Chip) -> bool {
        self.raw & self.regs[Self::int(chip) + 2] != 0
    }
    const fn int(chip: Chip) -> usize {
        match chip {
            Chip::Esp32 => 0x180 / 4,
            _ => 0xC0 / 4,
        }
    }
    const fn done_bit(n: usize, chip: Chip) -> u32 {
        match chip {
            Chip::Esp32 => 1 << (8 + n),
            _ => 1 << (4 + n),
        }
    }

    fn update(&mut self, n: usize, now: u64, chip: Chip) {
        let on = self.enabled(n, chip);
        let idle = self.regs[Self::base(n)] & 8 != 0;
        let (period, res) = self.timing(n, chip);
        let high = (self.ch[n].active as u64 >> 4).min(1 << res) * period >> res;
        let hpoint = (self.regs[Self::base(n) + 1] as u64) * period >> res;
        let c = &mut self.ch[n];
        let old = c.level;
        c.next = u64::MAX;
        if !on {
            c.level = idle;
        } else if high == 0 || high >= period {
            c.level = high != 0;
        } else if period < EDGE_MIN {
            c.level = high * 2 >= period;
        } else {
            let pos = (now - c.t0.min(now) + period - hpoint % period) % period;
            c.level = pos < high;
            c.next = now + if pos < high { high - pos } else { period - pos };
        }
        if c.level != old {
            self.dirty |= 1 << n;
        }
    }

    pub fn next_event(&self) -> u64 {
        self.ch.iter().map(|c| c.next).min().unwrap_or(u64::MAX)
    }
    pub fn service(&mut self, now: u64, chip: Chip) {
        for n in 0..16 {
            if now >= self.ch[n].next {
                self.update(n, now, chip);
            }
        }
    }
    pub fn read(&self, off: usize, chip: Chip) -> u32 {
        let i = Self::int(chip);
        match off / 4 {
            w if w == i => self.raw,
            w if w == i + 1 => self.raw & self.regs[i + 2],
            w if w < Self::channels(chip) * 5 && w % 5 == 4 => self.ch[w / 5].active,
            w => self.regs.get(w).copied().unwrap_or(0),
        }
    }
    pub fn write(&mut self, off: usize, val: u32, now: u64, chip: Chip) {
        let w = off / 4;
        let i = Self::int(chip);
        if w == i + 3 {
            self.raw &= !val;
            return;
        }
        let Some(r) = self.regs.get_mut(w) else { return };
        *r = val;
        if w < Self::channels(chip) * 5 {
            let n = w / 5;
            match w % 5 {
                2 => self.ch[n].duty = val & 0x1FF_FFFF,
                3 if val >> 31 != 0 => {
                    // Fades jump to their end point.
                    let steps = (val >> 20 & 0x3FF) as i64 * (val & 0x3FF) as i64 * 16;
                    let d = self.ch[n].duty as i64;
                    let end = if val & 1 << 30 != 0 { d + steps } else { d - steps };
                    self.ch[n].active = end.clamp(0, 0x1FF_FFFF) as u32;
                    self.regs[w] &= !(1 << 31);
                    self.raw |= Self::done_bit(n, chip);
                    self.dirty |= 1 << n;
                }
                _ => {}
            }
            self.dirty |= 1 << n;
            self.update(n, now, chip);
        } else {
            for n in 0..Self::channels(chip) {
                if self.enabled(n, chip) {
                    self.ch[n].t0 = now;
                    self.update(n, now, chip);
                    self.dirty |= 1 << n;
                }
            }
        }
    }
}
