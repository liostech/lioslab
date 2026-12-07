//! 8- and 16-bit timer/counters, event driven: the counter is only brought up
//! to date when something looks at it or an interesting value is reached.

use crate::chip::TimerDef;

pub const F_OVF: u8 = 1 << 0;
pub const F_A: u8 = 1 << 1;
pub const F_ICF: u8 = 1 << 5;

#[derive(Clone, Copy, PartialEq)]
enum Wave {
    Normal,
    Ctc,
    Fast,
    Phase,
}

pub struct Timer {
    pub def: &'static TimerDef,
    pub a: u8,
    pub b: u8,
    pub timsk: u8,
    pub tifr: u8,
    tcnt: u16,
    down: bool,
    ocr: [u16; 3],
    ocr_buf: [u16; 3],
    icr: u16,
    /// Shared high-byte latch of 16-bit registers.
    temp: u8,
    last_tick: u64,
    wave: Wave,
    top: u16,
    pub oc: [bool; 3],
}

impl Timer {
    pub fn new(def: &'static TimerDef) -> Self {
        let mut t = Timer {
            def,
            a: 0,
            b: 0,
            timsk: 0,
            tifr: 0,
            tcnt: 0,
            down: false,
            ocr: [0; 3],
            ocr_buf: [0; 3],
            icr: 0,
            temp: 0,
            last_tick: 0,
            wave: Wave::Normal,
            top: 0xFF,
            oc: [false; 3],
        };
        t.mode_changed();
        t
    }

    fn max(&self) -> u16 {
        if self.def.wide { 0xFFFF } else { 0xFF }
    }

    fn div(&self) -> u64 {
        match (self.b & 7, self.def.async_prescaler) {
            (1, _) => 1,
            (2, _) => 8,
            (3, false) => 64,
            (4, false) => 256,
            (5, false) => 1024,
            (3, true) => 32,
            (4, true) => 64,
            (5, true) => 128,
            (6, true) => 256,
            (7, true) => 1024,
            _ => 0, // stopped, or counting edges
        }
    }

    fn mode_changed(&mut self) {
        let max = self.max();
        let (wave, top) = if self.def.wide {
            match (self.a & 3) | ((self.b >> 3) & 3) << 2 {
                0 | 13 => (Wave::Normal, max),
                1 => (Wave::Phase, 0xFF),
                2 => (Wave::Phase, 0x1FF),
                3 => (Wave::Phase, 0x3FF),
                4 => (Wave::Ctc, self.ocr[0]),
                5 => (Wave::Fast, 0xFF),
                6 => (Wave::Fast, 0x1FF),
                7 => (Wave::Fast, 0x3FF),
                8 | 10 => (Wave::Phase, self.icr),
                9 | 11 => (Wave::Phase, self.ocr[0]),
                12 => (Wave::Ctc, self.icr),
                14 => (Wave::Fast, self.icr),
                _ => (Wave::Fast, self.ocr[0]),
            }
        } else {
            match (self.a & 3) | ((self.b >> 3) & 1) << 2 {
                1 => (Wave::Phase, 0xFF),
                2 => (Wave::Ctc, self.ocr[0]),
                3 => (Wave::Fast, 0xFF),
                5 => (Wave::Phase, self.ocr[0]),
                7 => (Wave::Fast, self.ocr[0]),
                _ => (Wave::Normal, 0xFF),
            }
        };
        self.wave = wave;
        self.top = top;
        if wave != Wave::Phase {
            self.down = false;
        }
    }

    fn com(&self, ch: usize) -> u8 {
        (self.a >> (6 - ch * 2)) & 3
    }

    /// Whether channel `ch` owns its pin.
    pub fn connected(&self, ch: usize) -> bool {
        if ch >= self.def.channels as usize {
            return false;
        }
        match self.com(ch) {
            0 => false,
            1 if matches!(self.wave, Wave::Fast | Wave::Phase) => ch == 0 && self.top_is_ocra(),
            _ => true,
        }
    }

    fn top_is_ocra(&self) -> bool {
        if self.def.wide {
            matches!((self.a & 3) | ((self.b >> 3) & 3) << 2, 9 | 11 | 15 | 14)
        } else {
            matches!((self.a & 3) | ((self.b >> 3) & 1) << 2, 5 | 7)
        }
    }

    fn match_action(&mut self, ch: usize) {
        self.tifr |= F_A << ch;
        let com = self.com(ch);
        match self.wave {
            Wave::Normal | Wave::Ctc => match com {
                1 => self.oc[ch] = !self.oc[ch],
                2 => self.oc[ch] = false,
                3 => self.oc[ch] = true,
                _ => {}
            },
            Wave::Fast => match com {
                1 => self.oc[ch] = !self.oc[ch],
                2 => self.oc[ch] = false,
                3 => self.oc[ch] = true,
                _ => {}
            },
            Wave::Phase => {
                let high = match self.ocr[ch] {
                    0 => false,
                    v if v >= self.top => true,
                    _ => self.down,
                };
                match com {
                    1 => self.oc[ch] = !self.oc[ch],
                    2 => self.oc[ch] = high,
                    3 => self.oc[ch] = !high,
                    _ => {}
                }
            }
        }
    }

    fn load_buffers(&mut self) {
        self.ocr = self.ocr_buf;
        self.mode_changed();
    }

    /// Ticks until the next value at which anything can happen.
    fn to_next(&self) -> u64 {
        let n = self.def.channels as usize;
        if self.wave == Wave::Phase {
            let c = self.tcnt;
            let mut best = if self.down { c.max(1) as u64 } else { self.top.saturating_sub(c).max(1) as u64 };
            for &o in &self.ocr[..n] {
                if !self.down && o > c {
                    best = best.min((o - c) as u64);
                } else if self.down && o < c {
                    best = best.min((c - o) as u64);
                }
            }
            return best;
        }
        let c = self.tcnt;
        let mut best = (self.max() - c) as u64 + 1;
        if self.top >= c {
            best = best.min((self.top - c) as u64 + 1);
        }
        for &o in &self.ocr[..n] {
            if o >= c {
                best = best.min((o - c) as u64 + 1);
            }
        }
        best
    }

    /// Bring the counter up to `now`. Returns true if a flag or pin changed.
    pub fn advance(&mut self, now: u64) -> bool {
        let div = self.div();
        if div == 0 {
            return false;
        }
        let t = now / div;
        let n = t - self.last_tick.min(t);
        self.last_tick = t;
        self.count(n)
    }

    /// The level of the external clock pin changed.
    pub fn edge(&mut self, rising: bool) -> bool {
        let want = if rising { 7 } else { 6 };
        !self.def.async_prescaler && self.b & 7 == want && self.count(1)
    }

    /// The level of the input capture pin changed. Call `advance` first.
    pub fn capture(&mut self, rising: bool) -> bool {
        let hit = (self.b & 0x40 != 0) == rising && !self.icr_is_top();
        if hit {
            self.icr = self.tcnt;
            self.tifr |= F_ICF;
        }
        hit
    }

    fn count(&mut self, mut n: u64) -> bool {
        let before = (self.tifr, self.oc);
        while n > 0 {
            let dist = self.to_next();
            let step = dist.min(n);
            n -= step;
            if self.wave == Wave::Phase {
                if self.down {
                    self.tcnt = self.tcnt.saturating_sub(step as u16);
                } else {
                    self.tcnt = self.tcnt.saturating_add(step as u16);
                }
                if step < dist {
                    break;
                }
                let c = self.tcnt;
                for ch in 0..self.def.channels as usize {
                    if self.ocr[ch] == c {
                        self.match_action(ch);
                    }
                }
                if !self.down && c >= self.top {
                    self.down = true;
                    self.tcnt = self.top;
                    self.load_buffers();
                    if self.icr_is_top() {
                        self.tifr |= F_ICF;
                    }
                } else if self.down && c == 0 {
                    self.down = false;
                    self.tifr |= F_OVF;
                }
                continue;
            }
            if step < dist {
                self.tcnt += step as u16;
                break;
            }
            // Leaving value `x`.
            let x = (self.tcnt as u64 + step - 1) as u16;
            for ch in 0..self.def.channels as usize {
                if self.ocr[ch] == x {
                    self.match_action(ch);
                }
            }
            if x == self.top || x == self.max() {
                self.tcnt = 0;
                if x == self.max() || self.wave == Wave::Fast {
                    self.tifr |= F_OVF;
                }
                if x == self.top && self.icr_is_top() {
                    self.tifr |= F_ICF;
                }
                if self.wave == Wave::Fast {
                    for ch in 0..self.def.channels as usize {
                        match self.com(ch) {
                            2 => self.oc[ch] = true,
                            3 => self.oc[ch] = false,
                            _ => {}
                        }
                    }
                    self.load_buffers();
                }
            } else {
                self.tcnt = x + 1;
            }
        }
        before != (self.tifr, self.oc)
    }

    fn icr_is_top(&self) -> bool {
        self.def.wide && matches!((self.a & 3) | ((self.b >> 3) & 3) << 2, 8 | 10 | 12 | 14)
    }

    /// Cycle at which the timer next needs attention.
    pub fn next_event(&self) -> u64 {
        let div = self.div();
        let drives = (0..3).any(|c| self.connected(c));
        if div == 0 || (self.timsk == 0 && !drives) {
            return u64::MAX;
        }
        (self.last_tick + self.to_next()) * div
    }

    /// Register read, if `addr` belongs to this timer. Call `advance` first.
    pub fn read(&mut self, addr: u16, peek: bool) -> Option<u8> {
        let d = self.def;
        if addr == d.tccra {
            return Some(self.a);
        }
        if addr == d.tccrb {
            return Some(self.b);
        }
        if addr == d.timsk {
            return Some(self.timsk);
        }
        if addr == d.tifr {
            return Some(self.tifr);
        }
        if !d.wide {
            return match addr {
                a if a == d.tcnt => Some(self.tcnt as u8),
                a if a == d.ocr[0] => Some(self.ocr_buf[0] as u8),
                a if a == d.ocr[1] => Some(self.ocr_buf[1] as u8),
                _ => None,
            };
        }
        if addr == d.tccra + 2 {
            return Some(0);
        }
        let reg = addr & !1;
        let v = if reg == d.tcnt {
            self.tcnt
        } else if reg == d.icr {
            self.icr
        } else if let Some(ch) = (0..d.channels as usize).find(|&c| d.ocr[c] == reg) {
            // OCR reads bypass the temp latch.
            let v = self.ocr_buf[ch];
            return Some(if addr & 1 == 0 { v as u8 } else { (v >> 8) as u8 });
        } else {
            return None;
        };
        if addr & 1 == 0 {
            if !peek {
                self.temp = (v >> 8) as u8;
            }
            Some(v as u8)
        } else if peek {
            Some((v >> 8) as u8)
        } else {
            Some(self.temp)
        }
    }

    /// Returns true if `addr` belongs to this timer. Call `advance` first.
    pub fn write(&mut self, addr: u16, val: u8, now: u64) -> bool {
        let d = self.def;
        if addr == d.tccra {
            self.a = val;
            self.mode_changed();
            return true;
        }
        if addr == d.tccrb {
            self.b = val;
            let div = self.div();
            self.last_tick = if div == 0 { 0 } else { now / div };
            self.mode_changed();
            return true;
        }
        if addr == d.timsk {
            self.timsk = val;
            return true;
        }
        if addr == d.tifr {
            self.tifr &= !val;
            return true;
        }
        if !d.wide {
            if addr == d.tcnt {
                self.tcnt = val as u16;
            } else if addr == d.ocr[0] {
                self.set_ocr(0, val as u16);
            } else if addr == d.ocr[1] {
                self.set_ocr(1, val as u16);
            } else {
                return false;
            }
            return true;
        }
        if addr == d.tccra + 2 {
            return true;
        }
        let reg = addr & !1;
        let ch = (0..d.channels as usize).find(|&c| d.ocr[c] == reg);
        if reg != d.tcnt && reg != d.icr && ch.is_none() {
            return false;
        }
        if addr & 1 == 1 {
            self.temp = val;
            return true;
        }
        let v = (self.temp as u16) << 8 | val as u16;
        if reg == d.tcnt {
            self.tcnt = v;
        } else if reg == d.icr {
            self.icr = v;
            self.mode_changed();
        } else if let Some(ch) = ch {
            self.set_ocr(ch, v);
        }
        true
    }

    fn set_ocr(&mut self, ch: usize, v: u16) {
        self.ocr_buf[ch] = v;
        if matches!(self.wave, Wave::Normal | Wave::Ctc) {
            self.ocr[ch] = v;
            self.mode_changed();
        }
    }
}
