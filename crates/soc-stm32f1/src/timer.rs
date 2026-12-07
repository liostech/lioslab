//! TIM1 to TIM4: time base in all its directions, output compare and PWM with
//! complementary outputs (without dead time), input capture, encoder mode.

use crate::{Soc, CLOCK_HZ, NEVER};

pub struct Timer {
    cr1: u32,
    cr2: u32,
    smcr: u32,
    dier: u32,
    sr: u32,
    ccmr: [u32; 2],
    ccer: u32,
    /// Active and preload values.
    psc: u32,
    psc_next: u32,
    arr: u32,
    arr_next: u32,
    ccr: [u32; 4],
    ccr_next: [u32; 4],
    rcr: u32,
    bdtr: u32,
    dcr: u32,
    /// Counter value at `start`, in 1/65536 ticks of 72 MHz.
    cnt: u32,
    start: u64,
    tick: u64,
    /// Timer position up to which compare events were handled.
    seen: u64,
    pub next: u64,
    /// The channels' reference signals, before polarity.
    level: [bool; 4],
    duty: [u8; 4],
    /// Update events still to skip.
    rep: u32,
    inputs: [bool; 4],
}

impl Timer {
    pub const fn new() -> Timer {
        Timer {
            cr1: 0,
            cr2: 0,
            smcr: 0,
            dier: 0,
            sr: 0,
            ccmr: [0; 2],
            ccer: 0,
            psc: 0,
            psc_next: 0,
            arr: 0xFFFF,
            arr_next: 0xFFFF,
            ccr: [0; 4],
            ccr_next: [0; 4],
            rcr: 0,
            bdtr: 0,
            dcr: 0,
            cnt: 0,
            start: 0,
            tick: 65536,
            seen: 0,
            next: NEVER,
            level: [false; 4],
            duty: [0; 4],
            rep: 0,
            inputs: [false; 4],
        }
    }

    pub fn irq(&self, n: usize) -> u128 {
        let p = self.sr & self.dier;
        if n == 0 {
            // TIM1 has separate lines.
            return ((p & 1) as u128) << 25 | ((p & 0x1E != 0) as u128) << 27;
        }
        ((p & 0x5F != 0) as u128) << (27 + n)
    }

    /// Counts per period.
    fn period(&self) -> u64 {
        let p = self.arr as u64 + 1;
        if self.centre() { (self.arr as u64 * 2).max(1) } else { p }
    }

    fn centre(&self) -> bool {
        self.cr1 & 0x60 != 0
    }

    fn encoder(&self) -> bool {
        matches!(self.smcr & 7, 1..=3)
    }

    fn running(&self) -> bool {
        self.cr1 & 1 != 0 && !self.encoder()
    }

    /// Counts since the period `cnt` belongs to began.
    fn position(&self, now: u64) -> u64 {
        if !self.running() {
            return self.cnt as u64;
        }
        self.cnt as u64 + ((now << 16).saturating_sub(self.start)) / self.tick
    }

    fn when(&self, pos: u64) -> u64 {
        if pos <= self.cnt as u64 {
            return 0;
        }
        (self.start + (pos - self.cnt as u64) * self.tick).div_ceil(65536)
    }

    fn counter(&self, now: u64) -> u32 {
        let p = self.position(now) % self.period();
        let p = if self.centre() && p > self.arr as u64 { self.period() - p } else { p };
        if self.cr1 & 0x70 == 0x10 { self.arr.wrapping_sub(p as u32) } else { p as u32 }
    }

    fn mode(&self, ch: usize) -> u32 {
        self.ccmr[ch / 2] >> (ch % 2 * 8)
    }

    fn is_output(&self, ch: usize) -> bool {
        self.mode(ch) & 3 == 0
    }

    /// Whether a channel drives its pin, or its complementary one.
    fn enabled(&self, ch: usize) -> bool {
        self.is_output(ch) && self.ccer >> (ch * 4) & 5 != 0
    }

    /// Level and duty cycle on a channel's pin. `main` is TIM1's output enable.
    pub fn output(&self, ch: usize, main: bool) -> Option<(bool, u8)> {
        if !main || !self.is_output(ch) || self.ccer >> (ch * 4) & 1 == 0 {
            return None;
        }
        Some(self.polarity(ch, self.ccer >> (ch * 4 + 1) & 1 != 0))
    }

    /// The same for the complementary output.
    pub fn complement(&self, ch: usize) -> Option<(bool, u8)> {
        let c = self.ccer >> (ch * 4);
        if ch > 2 || !self.main_output() || !self.is_output(ch) || c & 4 == 0 {
            return None;
        }
        // It is the complement of the main output, where there is one.
        Some(self.polarity(ch, (c & 8 != 0) != (c & 1 != 0)))
    }

    pub fn main_output(&self) -> bool {
        self.bdtr & 0x8000 != 0
    }

    fn polarity(&self, ch: usize, invert: bool) -> (bool, u8) {
        let d = self.duty[ch];
        (self.level[ch] != invert, if invert && d != 0 { 255 - d } else { d })
    }

    /// Positions in the period at which the counter equals the compare value.
    fn marks(&self, ch: usize) -> [u64; 2] {
        let c = self.ccr[ch] as u64;
        let arr = self.arr as u64;
        if c > arr {
            return [NEVER; 2];
        }
        match (self.centre(), self.cr1 & 0x10 != 0) {
            (true, _) if c == 0 || c == arr => [c, NEVER],
            (true, _) => [c, self.period() - c],
            (false, true) => [arr - c, NEVER],
            (false, false) => [c, NEVER],
        }
    }

    /// Whether a match at this position sets the channel's flag.
    fn flags_at(&self, pos: u64) -> bool {
        match self.cr1 >> 5 & 3 {
            0 | 3 => true,
            1 => pos >= self.arr as u64,
            _ => pos <= self.arr as u64,
        }
    }

    /// Whether the first PWM mode is active at a position.
    fn pwm_at(&self, ch: usize, pos: u64) -> bool {
        let c = self.ccr[ch] as u64;
        match (self.centre(), self.cr1 & 0x10 != 0) {
            (true, _) => pos < c || c > 0 && pos + c >= self.period(),
            (false, true) => (self.arr as u64).saturating_sub(pos) <= c,
            (false, false) => pos < c,
        }
    }

    /// Active part of a PWM period, as a number of counts.
    fn active(&self, ch: usize) -> u64 {
        let c = self.ccr[ch] as u64;
        let c = match (self.centre(), self.cr1 & 0x10 != 0) {
            (true, _) => c * 2,
            (false, true) => c + 1,
            (false, false) => c,
        };
        c.min(self.period())
    }

    /// An update is due; whether the repetition counter lets it happen.
    fn repeat(&mut self) -> bool {
        if self.rep > 0 {
            self.rep -= 1;
            return false;
        }
        self.rep = self.rcr & 0xFF;
        true
    }
}

impl Soc {
    fn tim_clock(&mut self, n: usize) {
        let clk = self.timer_clk(n);
        let t = &mut self.tim[n];
        t.tick = clk * (t.psc as u64 + 1);
    }

    /// Fold elapsed time into `cnt` so that rates can change.
    fn tim_rebase(&mut self, n: usize) {
        let now = self.now;
        let t = &mut self.tim[n];
        let p = t.position(now) % t.period();
        t.cnt = p as u32;
        t.seen = p;
        t.start = now << 16;
    }

    /// The RCC changed.
    pub fn tim_clocks(&mut self) {
        for n in 0..4 {
            self.tim_rebase(n);
            self.tim_clock(n);
        }
    }

    fn tim_update(&mut self, n: usize) {
        let t = &mut self.tim[n];
        t.psc = t.psc_next;
        t.arr = t.arr_next;
        t.ccr = t.ccr_next;
        self.tim_clock(n);
    }

    pub fn tim_service(&mut self, n: usize) {
        self.tim_inputs(n);
        if !self.tim[n].running() {
            self.tim[n].next = NEVER;
            self.tim_outputs(n);
            return;
        }
        let now = self.now;
        let mut guard = 0;
        loop {
            let t = &mut self.tim[n];
            let pos = t.position(now);
            let period = t.period();
            let upto = pos.min(period);
            for ch in 0..4 {
                for m in t.marks(ch) {
                    // Matches in (seen, upto], and zero at the very start.
                    let hit = m < period && (m > t.seen || (m == 0 && t.seen == 0)) && m <= upto;
                    if !hit || !t.is_output(ch) {
                        continue;
                    }
                    if t.flags_at(m) {
                        t.sr |= 2 << ch;
                    }
                    match t.mode(ch) >> 4 & 7 {
                        1 => t.level[ch] = true,
                        2 => t.level[ch] = false,
                        3 => t.level[ch] = !t.level[ch],
                        _ => {}
                    }
                }
            }
            // The turn of a centre-aligned counter is an update too. Its period
            // and prescaler change at the bottom only.
            let turn = t.arr as u64;
            if t.centre() && t.cr1 & 2 == 0 && turn < period && t.seen < turn && turn <= upto && t.repeat() {
                t.sr |= 1;
                t.ccr = t.ccr_next;
            }
            t.seen = upto;
            if pos < period {
                break;
            }
            // Update event.
            if t.cr1 & 2 == 0 && t.repeat() {
                t.sr |= 1;
                let at = t.when(period);
                t.cnt = 0;
                t.seen = 0;
                t.start = at << 16;
                let stop = t.cr1 & 8 != 0;
                self.tim_update(n);
                if stop {
                    let t = &mut self.tim[n];
                    t.cr1 &= !1;
                    break;
                }
            } else {
                let at = t.when(period);
                t.cnt = 0;
                t.seen = 0;
                t.start = at << 16;
            }
            guard += 1;
            if guard > 64 {
                // Periods far shorter than our steps: skip ahead.
                self.tim_rebase(n);
                break;
            }
        }
        self.tim_outputs(n);
        let t = &mut self.tim[n];
        let drives = (0..4).any(|c| t.enabled(c));
        let mut next = if t.dier & 1 != 0 || t.cr1 & 8 != 0 || drives || t.psc != t.psc_next || t.arr != t.arr_next || t.ccr != t.ccr_next {
            let turn = t.arr as u64;
            t.when(if t.centre() && t.seen < turn { turn } else { t.period() })
        } else {
            NEVER
        };
        if !t.running() {
            next = NEVER;
        }
        // PWM too fast to follow needs no events of its own.
        if drives && t.dier & 0x1F == 0 && t.cr1 & 8 == 0 && !slow(t) && t.arr == t.arr_next && t.ccr == t.ccr_next {
            next = NEVER;
        }
        for ch in 0..4 {
            let wanted = t.dier >> (ch + 1) & 1 != 0 || (t.enabled(ch) && slow(t));
            if !wanted || !t.running() {
                continue;
            }
            for m in t.marks(ch) {
                // Down-counting, an output changes after the match.
                for c in [m, m.saturating_add(1)] {
                    if c > t.seen && c < t.period() {
                        next = next.min(t.when(c));
                    }
                }
            }
        }
        t.next = next.max(now + 1);
        if next == NEVER {
            t.next = NEVER;
        }
    }

    fn tim_outputs(&mut self, n: usize) {
        let now = self.now;
        let mut changed = false;
        let t = &mut self.tim[n];
        for ch in 0..4 {
            if !t.enabled(ch) {
                continue;
            }
            let period = t.period();
            let m = t.mode(ch) >> 4 & 7;
            let (level, duty) = match m {
                6 | 7 => {
                    let on = if m == 6 { t.active(ch) } else { period - t.active(ch) };
                    if t.cr1 & 1 == 0 || on == 0 || on >= period {
                        (on > 0 && (t.cr1 & 1 != 0 || on >= period), 0)
                    } else if slow(t) {
                        let pos = t.position(now) % period;
                        (t.pwm_at(ch, pos) == (m == 6), 0)
                    } else {
                        (on * 2 >= period, (on * 255 / period).clamp(1, 254) as u8)
                    }
                }
                4 => (false, 0),
                5 => (true, 0),
                _ => (t.level[ch], 0),
            };
            if m >= 4 && (t.level[ch], t.duty[ch]) != (level, duty) {
                t.duty[ch] = duty;
                t.level[ch] = level;
                changed = true;
            } else if m < 4 {
                t.duty[ch] = 0;
                changed = true;
            }
        }
        if changed {
            self.tim_pads(n);
        }
    }

    fn tim_pads(&mut self, n: usize) {
        for p in 0..crate::PIN_COUNT {
            if self.timer_pad(p).is_some_and(|(t, _)| t == n) || n == 0 && self.complement_pad(p).is_some() {
                self.pad_update(p);
            }
        }
    }

    /// Input capture and encoder inputs.
    fn tim_inputs(&mut self, n: usize) {
        let t = &self.tim[n];
        let uses = t.encoder() || (0..4).any(|c| !t.is_output(c) && t.ccer >> (c * 4) & 1 != 0);
        if !uses {
            return;
        }
        let mut lv = [false; 4];
        for p in 0..crate::PIN_COUNT {
            if let Some((t, ch)) = self.timer_pad(p) {
                if t == n {
                    lv[ch] |= self.pads.is_high(p);
                }
            }
        }
        let now = self.now;
        let t = &mut self.tim[n];
        let old = core::mem::replace(&mut t.inputs, lv);
        if t.encoder() {
            let mode = t.smcr & 7;
            let pol = |c: usize| t.ccer >> (c * 4 + 1) & 1 != 0;
            let (a, b) = (lv[0] != pol(0), lv[1] != pol(1));
            let (oa, ob) = (old[0] != pol(0), old[1] != pol(1));
            let mut d = 0i32;
            if a != oa && mode & 2 != 0 {
                d += if a != b { 1 } else { -1 };
            }
            if b != ob && mode & 1 != 0 {
                d += if a == b { 1 } else { -1 };
            }
            if d != 0 {
                let p = t.arr as i32 + 1;
                t.cnt = (t.cnt as i32 + d).rem_euclid(p.max(1)) as u32;
            }
            return;
        }
        for ch in 0..4 {
            if t.is_output(ch) || t.ccer >> (ch * 4) & 1 == 0 {
                continue;
            }
            // 1: direct input, 2: the neighbouring one.
            let src = if t.mode(ch) & 3 == 1 { ch } else { ch ^ 1 };
            let falling = t.ccer >> (ch * 4 + 1) & 1 != 0;
            if lv[src] != old[src] && lv[src] != falling {
                let c = t.counter(now);
                t.ccr[ch] = c;
                t.ccr_next[ch] = c;
                if t.sr & 2 << ch != 0 {
                    t.sr |= 0x200 << ch;
                }
                t.sr |= 2 << ch;
                // Slave reset mode on this trigger.
                if t.smcr & 7 == 4 && (t.smcr >> 4 & 7) == 5 + src as u32 {
                    t.cnt = 0;
                    t.seen = 0;
                    t.start = now << 16;
                    t.sr |= 1;
                }
            }
        }
    }

    pub fn tim_read(&mut self, n: usize, off: u32) -> u32 {
        let now = self.now;
        if self.now >= self.tim[n].next || off == 0x10 {
            self.tim_service(n);
        }
        let t = &self.tim[n];
        match off {
            // Centre-aligned, the direction follows the counter.
            0x00 if t.centre() => t.cr1 & !0x10 | ((t.position(now) % t.period() >= t.arr as u64) as u32) << 4,
            0x00 => t.cr1,
            0x04 => t.cr2,
            0x08 => t.smcr,
            0x0C => t.dier,
            0x10 => t.sr,
            0x18 | 0x1C => t.ccmr[(off - 0x18) as usize / 4],
            0x20 => t.ccer,
            0x24 => t.counter(now),
            0x28 => t.psc_next,
            0x2C => t.arr_next,
            0x30 => t.rcr,
            0x34..=0x40 => t.ccr_next[(off - 0x34) as usize / 4],
            0x44 => t.bdtr,
            0x48 => t.dcr,
            _ => 0,
        }
    }

    pub fn tim_write(&mut self, n: usize, off: u32, v: u32) {
        self.tim_service(n);
        self.tim_rebase(n);
        let t = &mut self.tim[n];
        match off {
            0x00 => t.cr1 = v & 0x3FF,
            0x04 => t.cr2 = v,
            0x08 => t.smcr = v,
            0x0C => t.dier = v,
            0x10 => t.sr &= v,
            0x14 => {
                t.sr |= v & 0x1E;
                if v & 1 != 0 {
                    t.cnt = 0;
                    t.seen = 0;
                    t.start = self.now << 16;
                    t.rep = t.rcr & 0xFF;
                    // URS keeps software updates from flagging.
                    if t.cr1 & 6 == 0 {
                        t.sr |= 1;
                    }
                    self.tim_update(n);
                }
            }
            0x18 | 0x1C => t.ccmr[(off - 0x18) as usize / 4] = v,
            0x20 => t.ccer = v,
            0x24 => {
                t.cnt = v & 0xFFFF;
                t.seen = t.cnt as u64;
            }
            0x28 => t.psc_next = v & 0xFFFF,
            0x2C => {
                t.arr_next = v & 0xFFFF;
                if t.cr1 & 0x80 == 0 {
                    t.arr = t.arr_next;
                }
            }
            0x30 => t.rcr = v,
            0x34..=0x40 => {
                let c = (off - 0x34) as usize / 4;
                t.ccr_next[c] = v & 0xFFFF;
                if t.mode(c) & 8 == 0 || !t.is_output(c) {
                    t.ccr[c] = v & 0xFFFF;
                }
            }
            0x44 => t.bdtr = v,
            0x48 => t.dcr = v,
            _ => {}
        }
        self.tim_clock(n);
        self.tim_service(n);
        if matches!(off, 0x18 | 0x1C | 0x20 | 0x44) {
            self.tim_pads(n);
        }
    }
}

/// Slow enough to play edge by edge.
fn slow(t: &Timer) -> bool {
    t.period() * t.tick > (CLOCK_HZ / 5000) << 16
}
