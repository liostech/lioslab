//! Eight PWM slices. Counters are computed on demand; slow outputs (period of
//! at least `EDGE_MIN` cycles) are reported edge by edge, faster ones only by
//! their duty cycle.

pub const EDGE_MIN: u64 = 4096;

#[derive(Clone, Copy)]
pub struct Slice {
    pub csr: u32,
    pub div: u32,
    cc: u32,
    top: u32,
    cc_next: u32,
    top_next: u32,
    /// Counter phase in 1/16 cycles at time `t0`.
    t0: u64,
    base: u64,
    wraps: u64,
    /// Level of the B pin, where that gates the counter, and edges counted
    /// towards the next step, in 1/16.
    gate: bool,
    edges: u64,
    pub level: [bool; 2],
}

impl Slice {
    const fn new() -> Self {
        Slice {
            csr: 0,
            div: 0x10,
            cc: 0,
            top: 0xFFFF,
            cc_next: 0,
            top_next: 0xFFFF,
            t0: 0,
            base: 0,
            wraps: 0,
            gate: false,
            edges: 0,
            level: [false; 2],
        }
    }
    fn div16(&self) -> u64 {
        if self.div & 0xFF0 == 0 { 0x1000 | (self.div & 0xF) as u64 } else { (self.div & 0xFFF) as u64 }
    }
    fn phase_correct(&self) -> bool {
        self.csr & 2 != 0
    }
    /// Counter ticks per full cycle.
    fn steps(&self) -> u64 {
        let t = self.top as u64 + 1;
        if self.phase_correct() { t * 2 } else { t }
    }
    pub fn period(&self) -> u64 {
        self.steps() * self.div16() / 16
    }
    pub fn duty(&self, ch: usize) -> u8 {
        let cc = (self.cc >> (16 * ch)) & 0xFFFF;
        let d = (cc.min(self.top + 1) as u64 * 255 / (self.top as u64 + 1)) as u8;
        if self.csr & (4 << ch) != 0 { 255 - d } else { d }
    }
    fn ticks(&self, now: u64) -> u64 {
        (now - self.t0.min(now)) * 16 / self.div16()
    }
    fn counter(&self, now: u64) -> u32 {
        let pos = (self.base + if self.on() { self.ticks(now) } else { 0 }) % self.steps();
        let t = self.top as u64 + 1;
        (if pos < t { pos } else { 2 * t - 1 - pos }) as u32
    }
    /// 0 free-running, 1 gated by the B pin, 2 and 3 counting its edges.
    pub fn div_mode(&self) -> u32 {
        (self.csr >> 4) & 3
    }
    fn on(&self) -> bool {
        self.csr & 1 != 0 && match self.div_mode() {
            0 => true,
            1 => self.gate,
            _ => false,
        }
    }
    fn rebase(&mut self, now: u64) {
        let pos = (self.base + if self.on() { self.ticks(now) } else { 0 }) % self.steps();
        self.base = pos;
        self.t0 = now;
        self.wraps = 0;
    }
    fn out(&self, ch: usize, now: u64) -> bool {
        let cc = (self.cc >> (16 * ch)) & 0xFFFF;
        (self.counter(now) < cc) != (self.csr & (4 << ch) != 0)
    }
}

pub struct Pwm {
    pub s: [Slice; 8],
    intr: u32,
    inte: u32,
    intf: u32,
    /// A slice's configuration changed; pins need resolving.
    pub touched: u32,
    /// Slices whose wrap a DMA channel waits for, and wraps not yet consumed.
    pub dreq_want: u32,
    pub wrapped: u32,
}

impl Pwm {
    pub const fn new() -> Self {
        Pwm { s: [Slice::new(); 8], intr: 0, inte: 0, intf: 0, touched: 0, dreq_want: 0, wrapped: 0 }
    }

    pub fn set_input(&mut self, i: usize, high: bool, now: u64) {
        let s = &mut self.s[i];
        s.rebase(now);
        s.gate = high;
    }

    /// The level of a B pin. Returns whether the slice's outputs changed.
    pub fn input(&mut self, i: usize, high: bool, now: u64) -> bool {
        let s = &mut self.s[i];
        if s.csr & 1 == 0 || s.gate == high {
            s.gate = high;
            return false;
        }
        let mode = s.div_mode();
        if mode < 2 {
            s.rebase(now);
            s.gate = high;
            return false;
        }
        s.gate = high;
        if (mode == 2) != high {
            return false;
        }
        s.edges += 16;
        if s.edges < s.div16() {
            return false;
        }
        s.edges -= s.div16();
        s.base += 1;
        if s.base >= s.steps() {
            s.base = 0;
            s.cc = s.cc_next;
            s.top = s.top_next;
            self.intr |= 1 << i;
            self.wrapped |= 1 << i;
        }
        let lv = [s.out(0, now), s.out(1, now)];
        core::mem::replace(&mut s.level, lv) != lv
    }

    /// Wrap and compare events up to `now`. Returns slices whose pins changed.
    pub fn service(&mut self, now: u64) -> u32 {
        let mut changed = 0;
        for (i, s) in self.s.iter_mut().enumerate() {
            if !s.on() {
                continue;
            }
            let w = (s.base + s.ticks(now)) / s.steps();
            if w > s.wraps {
                s.wraps = w;
                self.intr |= 1 << i;
                self.wrapped |= 1 << i;
                if s.cc != s.cc_next || s.top != s.top_next {
                    s.rebase(now);
                    s.cc = s.cc_next;
                    s.top = s.top_next;
                    changed |= 1 << i;
                }
            }
            let lv = [s.out(0, now), s.out(1, now)];
            if lv != s.level {
                s.level = lv;
                changed |= 1 << i;
            }
        }
        changed
    }

    pub fn next(&self, now: u64, pins_used: u32) -> u64 {
        let mut best = u64::MAX;
        for (i, s) in self.s.iter().enumerate() {
            if !s.on() {
                continue;
            }
            let edges = pins_used & (1 << i) != 0 && s.period() >= EDGE_MIN;
            let wrap_irq = (self.inte | self.dreq_want) & (1 << i) != 0;
            let pending = s.cc != s.cc_next || s.top != s.top_next;
            if !(edges || wrap_irq || pending) {
                continue;
            }
            // Candidate positions within one period.
            let t = s.top as u64 + 1;
            let (a, b) = ((s.cc & 0xFFFF) as u64, (s.cc >> 16) as u64);
            let mut marks = [s.steps(), s.steps(), s.steps(), s.steps(), s.steps()];
            if edges {
                marks[0] = a.min(s.steps());
                marks[1] = b.min(s.steps());
                if s.phase_correct() {
                    marks[2] = if a <= t { 2 * t - a } else { s.steps() };
                    marks[3] = if b <= t { 2 * t - b } else { s.steps() };
                }
            }
            let cur = s.base + s.ticks(now);
            let cyc = cur / s.steps();
            let off = cur % s.steps();
            for m in marks {
                let target = if m > off { cyc * s.steps() + m } else { (cyc + 1) * s.steps() + m };
                let dt = ((target - s.base) * s.div16()).div_ceil(16);
                best = best.min(s.t0 + dt);
            }
        }
        best
    }

    pub fn irq(&self) -> bool {
        (self.intr | self.intf) & self.inte != 0
    }

    pub fn read(&self, off: usize, now: u64) -> u32 {
        if off < 0xA0 {
            let s = &self.s[off / 0x14];
            return match off % 0x14 {
                0x00 => s.csr,
                0x04 => s.div,
                0x08 => s.counter(now),
                0x0C => s.cc_next,
                _ => s.top_next,
            };
        }
        match off {
            0xA0 => self.s.iter().enumerate().map(|(i, s)| (s.csr & 1) << i).sum(),
            0xA4 => self.intr,
            0xA8 => self.inte,
            0xAC => self.intf,
            0xB0 => (self.intr | self.intf) & self.inte,
            _ => 0,
        }
    }

    pub fn write(&mut self, off: usize, val: u32, now: u64) {
        if off < 0xA0 {
            let i = off / 0x14;
            self.touched |= 1 << i;
            let s = &mut self.s[i];
            s.rebase(now);
            match off % 0x14 {
                0x00 => s.csr = val & 0xFF,
                0x04 => s.div = val & 0xFFF,
                0x08 => {
                    s.base = val as u64 & 0xFFFF;
                    s.t0 = now;
                }
                0x0C => s.cc_next = val,
                _ => s.top_next = val & 0xFFFF,
            }
            if s.csr & 1 == 0 {
                s.cc = s.cc_next;
                s.top = s.top_next;
            }
            return;
        }
        match off {
            0xA0 => {
                for (i, s) in self.s.iter_mut().enumerate() {
                    s.rebase(now);
                    s.csr = s.csr & !1 | (val >> i) & 1;
                    self.touched |= 1 << i;
                }
            }
            0xA4 => self.intr &= !val,
            0xA8 => self.inte = val & 0xFF,
            0xAC => self.intf = val & 0xFF,
            _ => {}
        }
    }
}
