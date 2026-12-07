//! General-purpose timer groups and the 16 MHz system timer. Counters are
//! computed on demand from the cycle count.

use crate::Chip;

#[derive(Clone, Copy)]
pub struct Timer {
    config: u32,
    base: u64,
    t0: u64,
    latch: u64,
    alarm: u64,
    load: u64,
}

impl Timer {
    const fn new() -> Self {
        Timer { config: 0x6000_2000, base: 0, t0: 0, latch: 0, alarm: 0, load: 0 }
    }
    /// CPU cycles per count.
    fn tick(&self, chip: Chip) -> u64 {
        let div = match self.config >> 13 & 0xFFFF {
            0 => 65536,
            1 => 2,
            n => n as u64,
        };
        let src = if chip != Chip::Esp32 && self.config & 1 << 9 != 0 { 40_000_000 } else { 80_000_000 };
        div * (chip.hz() / src)
    }
    fn on(&self) -> bool {
        self.config >> 31 != 0
    }
    fn up(&self) -> bool {
        self.config & 1 << 30 != 0
    }
    fn value(&self, now: u64, chip: Chip) -> u64 {
        let d = if self.on() { (now - self.t0.min(now)) / self.tick(chip) } else { 0 };
        if self.up() { self.base.wrapping_add(d) } else { self.base.wrapping_sub(d) }
    }
    fn rebase(&mut self, now: u64, chip: Chip) {
        self.base = self.value(now, chip);
        self.t0 = now;
    }
    fn alarm_at(&self, chip: Chip) -> u64 {
        if !self.on() || self.config & 1 << 10 == 0 {
            return u64::MAX;
        }
        let d = if self.up() { self.alarm as i64 - self.base as i64 } else { self.base as i64 - self.alarm as i64 };
        if d <= 0 { self.t0 } else { self.t0.saturating_add((d as u64).saturating_mul(self.tick(chip))) }
    }
    /// Returns true when the alarm fired.
    fn service(&mut self, now: u64, chip: Chip) -> bool {
        let at = self.alarm_at(chip);
        if now < at {
            return false;
        }
        if self.config & 1 << 29 != 0 {
            self.base = self.load;
            self.t0 = at;
        }
        self.config &= !(1 << 10);
        true
    }
    /// `r` is the register number within a block of nine.
    fn read(&self, r: usize) -> u32 {
        match r {
            0 => self.config,
            1 => self.latch as u32,
            2 => (self.latch >> 32) as u32,
            4 => self.alarm as u32,
            5 => (self.alarm >> 32) as u32,
            6 => self.load as u32,
            7 => (self.load >> 32) as u32,
            _ => 0,
        }
    }
    fn write(&mut self, r: usize, val: u32, now: u64, chip: Chip) {
        let lo = |old: u64| old & !0xFFFF_FFFF | val as u64;
        let hi = |old: u64| old & 0xFFFF_FFFF | (val as u64) << 32;
        match r {
            0 => {
                self.rebase(now, chip);
                self.config = val;
            }
            3 => self.latch = self.value(now, chip),
            4 => self.alarm = lo(self.alarm),
            5 => self.alarm = hi(self.alarm),
            6 => self.load = lo(self.load),
            7 => self.load = hi(self.load),
            8 => {
                self.base = self.load;
                self.t0 = now;
            }
            _ => {}
        }
    }
}

/// T0, T1 and (ESP32 only) the LACT timer.
pub struct Group {
    t: [Timer; 3],
    raw: u32,
    ena: u32,
    wdt: [u32; 8],
    cali: u32,
    cali_val: u32,
}

impl Group {
    pub const fn new() -> Self {
        Group { t: [Timer::new(); 3], raw: 0, ena: 0, wdt: [0; 8], cali: 0x3 << 13 | 1 << 12, cali_val: 0 }
    }
    const fn int_base(chip: Chip) -> usize {
        if matches!(chip, Chip::Esp32) { 0x98 } else { 0x70 }
    }
    fn int_bit(i: usize) -> u32 {
        [1, 2, 8][i]
    }
    /// Interrupt state of timer `i` (2 = LACT).
    pub fn irq(&self, i: usize) -> bool {
        self.raw & self.ena & Self::int_bit(i) != 0
    }
    pub fn next_event(&self, chip: Chip) -> u64 {
        self.t.iter().map(|t| t.alarm_at(chip)).min().unwrap_or(u64::MAX)
    }
    pub fn service(&mut self, now: u64, chip: Chip) {
        for i in 0..3 {
            if self.t[i].service(now, chip) {
                self.raw |= Self::int_bit(i);
            }
        }
    }
    fn locate(off: usize, chip: Chip) -> Option<(usize, usize)> {
        match off {
            0x00..=0x20 => Some((0, off / 4)),
            0x24..=0x44 => Some((1, (off - 0x24) / 4)),
            0x70..=0x94 if chip == Chip::Esp32 => match off {
                0x70 => Some((2, 0)),
                0x74 => None,
                _ => Some((2, (off - 0x74) / 4)),
            },
            _ => None,
        }
    }
    pub fn read(&self, off: usize, chip: Chip) -> u32 {
        if let Some((t, r)) = Self::locate(off, chip) {
            return self.t[t].read(r);
        }
        let ib = Self::int_base(chip);
        match off {
            0x48..=0x64 => self.wdt[(off - 0x48) / 4],
            0x68 => self.cali | 1 << 15,
            0x6C => self.cali_val << 7,
            0x80 if chip != Chip::Esp32 => 0,
            o if o == ib => self.ena,
            o if o == ib + 4 => self.raw,
            o if o == ib + 8 => self.raw & self.ena,
            _ => 0,
        }
    }
    pub fn write(&mut self, off: usize, val: u32, now: u64, chip: Chip) {
        if let Some((t, r)) = Self::locate(off, chip) {
            return self.t[t].write(r, val, now, chip);
        }
        let ib = Self::int_base(chip);
        match off {
            0x48..=0x64 => self.wdt[(off - 0x48) / 4] = val,
            0x68 => {
                self.cali = val;
                if val >> 31 != 0 {
                    let hz = match val >> 13 & 3 {
                        1 => 17_500_000 / 256,
                        2 => 32_768,
                        _ => chip.slow_hz(),
                    };
                    self.cali_val = ((val >> 16 & 0x7FFF) as u64 * 40_000_000 / hz) as u32;
                    self.cali &= !(1 << 31);
                }
            }
            o if o == ib => self.ena = val,
            o if o == ib + 12 => self.raw &= !val,
            _ => {}
        }
    }
}

const SYSTIMER_HZ: u64 = 16_000_000;

pub struct Systimer {
    conf: u32,
    base: [u64; 2],
    t0: [u64; 2],
    latch: [u64; 2],
    load: [u64; 2],
    target: [u64; 3],
    target_hi: [u32; 3],
    target_lo: [u32; 3],
    tconf: [u32; 3],
    armed: [bool; 3],
    raw: u32,
    ena: u32,
}

impl Systimer {
    pub const fn new() -> Self {
        Systimer {
            conf: 1 << 30,
            base: [0; 2],
            t0: [0; 2],
            latch: [0; 2],
            load: [0; 2],
            target: [0; 3],
            target_hi: [0; 3],
            target_lo: [0; 3],
            tconf: [0; 3],
            armed: [false; 3],
            raw: 0,
            ena: 0,
        }
    }
    fn on(&self, u: usize) -> bool {
        self.conf & 1 << (30 - u) != 0
    }
    fn value(&self, u: usize, now: u64, chip: Chip) -> u64 {
        let k = chip.hz() / SYSTIMER_HZ;
        self.base[u] + if self.on(u) { (now - self.t0[u].min(now)) / k } else { 0 }
    }
    fn unit(&self, i: usize) -> usize {
        (self.tconf[i] >> 31) as usize
    }
    fn at(&self, i: usize, chip: Chip) -> u64 {
        let u = self.unit(i);
        if !self.armed[i] || self.conf & 1 << (24 - i) == 0 || !self.on(u) {
            return u64::MAX;
        }
        let k = chip.hz() / SYSTIMER_HZ;
        self.t0[u] + self.target[i].saturating_sub(self.base[u]).saturating_mul(k)
    }
    pub fn irq(&self, i: usize) -> bool {
        self.raw & self.ena & 1 << i != 0
    }
    pub fn next_event(&self, chip: Chip) -> u64 {
        (0..3).map(|i| self.at(i, chip)).min().unwrap_or(u64::MAX)
    }
    pub fn service(&mut self, now: u64, chip: Chip) {
        for i in 0..3 {
            if now < self.at(i, chip) {
                continue;
            }
            self.raw |= 1 << i;
            let period = (self.tconf[i] & 0x3FF_FFFF) as u64;
            if self.tconf[i] & 1 << 30 != 0 && period != 0 {
                let v = self.value(self.unit(i), now, chip);
                self.target[i] += period;
                if self.target[i] <= v {
                    self.target[i] = v + period;
                }
            } else {
                self.armed[i] = false;
            }
        }
    }
    fn arm(&mut self, i: usize, now: u64, chip: Chip) {
        let period = (self.tconf[i] & 0x3FF_FFFF) as u64;
        self.target[i] = if self.tconf[i] & 1 << 30 != 0 {
            self.value(self.unit(i), now, chip) + period
        } else {
            (self.target_hi[i] as u64 & 0xF_FFFF) << 32 | self.target_lo[i] as u64
        };
        self.armed[i] = true;
    }
    pub fn read(&self, off: usize) -> u32 {
        match off {
            0x00 => self.conf,
            0x04 | 0x08 => 1 << 29,
            0x1C | 0x24 | 0x2C => self.target_hi[(off - 0x1C) / 8],
            0x20 | 0x28 | 0x30 => self.target_lo[(off - 0x20) / 8],
            0x34..=0x3C => self.tconf[(off - 0x34) / 4],
            0x40 | 0x48 => (self.latch[(off - 0x40) / 8] >> 32) as u32,
            0x44 | 0x4C => self.latch[(off - 0x44) / 8] as u32,
            0x64 => self.ena,
            0x68 => self.raw,
            0x70 => self.raw & self.ena,
            0xFC => 0x0200_6171,
            _ => 0,
        }
    }
    pub fn write(&mut self, off: usize, val: u32, now: u64, chip: Chip) {
        match off {
            0x00 => {
                for u in 0..2 {
                    self.base[u] = self.value(u, now, chip);
                    self.t0[u] = now;
                }
                let old = self.conf;
                self.conf = val;
                for i in 0..3 {
                    if val & !old & 1 << (24 - i) != 0 && !self.armed[i] {
                        self.arm(i, now, chip);
                    }
                }
            }
            0x04 | 0x08 if val & 1 << 30 != 0 => {
                let u = (off - 4) / 4;
                self.latch[u] = self.value(u, now, chip);
            }
            0x0C | 0x14 => {
                let l = &mut self.load[(off - 0x0C) / 8];
                *l = *l & 0xFFFF_FFFF | (val as u64 & 0xF_FFFF) << 32;
            }
            0x10 | 0x18 => {
                let l = &mut self.load[(off - 0x10) / 8];
                *l = *l & !0xFFFF_FFFF | val as u64;
            }
            0x1C | 0x24 | 0x2C => self.target_hi[(off - 0x1C) / 8] = val,
            0x20 | 0x28 | 0x30 => self.target_lo[(off - 0x20) / 8] = val,
            0x34..=0x3C => {
                let i = (off - 0x34) / 4;
                self.tconf[i] = val;
                // Periodic alarms need no reload to start over.
                if val & 1 << 30 != 0 && !self.armed[i] {
                    self.arm(i, now, chip);
                }
            }
            0x50..=0x58 => self.arm((off - 0x50) / 4, now, chip),
            0x5C | 0x60 => {
                let u = (off - 0x5C) / 4;
                self.base[u] = self.load[u];
                self.t0[u] = now;
            }
            0x64 => self.ena = val,
            0x6C => self.raw &= !val,
            _ => {}
        }
    }
}
