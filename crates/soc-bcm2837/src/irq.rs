//! System timer, ARM timer, the GPU interrupt controller and the per-core
//! local controller.

use crate::{Soc, CLOCK_HZ, CYCLES_US, NEVER};

pub struct Irq {
    /// GPU interrupts 0..63, then the basic ones at 64..72.
    enable: u64,
    basic: u32,
    fiq: u32,
    st_cs: u32,
    st_cmp: [u32; 4],
    /// Where each compare was last checked.
    st_seen: u64,
    at_ctl: u32,
    at_load: u32,
    at_div: u32,
    at_start: u64,
    at_zero: u64,
    at_irq: bool,
    at_free: u64,
    routing: u32,
    timer_ctl: [u32; 4],
    mbox_ctl: [u32; 4],
    mbox: [[u32; 4]; 4],
    lt_ctl: u32,
    lt_route: u32,
    lt_at: u64,
    control: u32,
    prescale: u32,
}

impl Irq {
    pub const fn new() -> Irq {
        Irq {
            enable: 0,
            basic: 0,
            fiq: 0,
            st_cs: 0,
            st_cmp: [0; 4],
            st_seen: 0,
            at_ctl: 0x3E_0020,
            at_load: 0,
            at_div: 0x7D,
            at_start: 0,
            at_zero: NEVER,
            at_irq: false,
            at_free: 0,
            routing: 0,
            timer_ctl: [0; 4],
            mbox_ctl: [0; 4],
            mbox: [[0; 4]; 4],
            lt_ctl: 0,
            lt_route: 0,
            lt_at: NEVER,
            control: 0,
            prescale: 0x8000_0000,
        }
    }
}

impl Soc {
    // ---- system timer, 1 MHz ----

    fn systimer_check(&mut self) {
        let now = self.us();
        let span = now - self.irq.st_seen.min(now);
        if span == 0 {
            return;
        }
        for i in 0..4 {
            // The compare matched if it lies in (seen, now].
            let ahead = self.irq.st_cmp[i].wrapping_sub(self.irq.st_seen as u32);
            if ahead != 0 && (ahead as u64) <= span {
                self.irq.st_cs |= 1 << i;
            }
        }
        self.irq.st_seen = now;
    }

    pub fn systimer_read(&mut self, off: u32) -> u32 {
        self.systimer_check();
        match off {
            0x00 => self.irq.st_cs,
            0x04 => self.us() as u32,
            0x08 => (self.us() >> 32) as u32,
            0x0C..=0x18 => self.irq.st_cmp[(off - 0xC) as usize / 4],
            _ => 0,
        }
    }

    pub fn systimer_write(&mut self, off: u32, v: u32) {
        self.systimer_check();
        match off {
            0x00 => self.irq.st_cs &= !v,
            0x0C..=0x18 => self.irq.st_cmp[(off - 0xC) as usize / 4] = v,
            _ => {}
        }
    }

    // ---- ARM timer (SP804-like) ----

    fn armtimer_tick(&self) -> u64 {
        // The 250 MHz APB clock through the pre-divider and prescaler.
        let pre = [1, 16, 256, 1][(self.irq.at_ctl >> 2 & 3) as usize];
        ((self.irq.at_div as u64 + 1) * pre * CLOCK_HZ).div_ceil(250_000_000).max(1)
    }

    fn armtimer_arm(&mut self) {
        self.irq.at_start = self.now;
        self.irq.at_zero = if self.irq.at_ctl & 0x80 != 0 {
            self.now + (self.irq.at_load as u64).max(1) * self.armtimer_tick()
        } else {
            NEVER
        };
    }

    pub fn armtimer_read(&mut self, off: u32) -> u32 {
        match off {
            0x400 | 0x418 => self.irq.at_load,
            0x404 => {
                if self.irq.at_zero == NEVER {
                    self.irq.at_load
                } else {
                    ((self.irq.at_zero - self.now.min(self.irq.at_zero)) / self.armtimer_tick()) as u32
                }
            }
            0x408 => self.irq.at_ctl,
            0x410 => self.irq.at_irq as u32,
            0x414 => (self.irq.at_irq && self.irq.at_ctl & 0x20 != 0) as u32,
            0x41C => self.irq.at_div,
            0x420 => {
                let div = (self.irq.at_ctl >> 16 & 0xFF) as u64 + 1;
                ((self.now - self.irq.at_free) * 5 / 2 / div) as u32
            }
            _ => 0,
        }
    }

    pub fn armtimer_write(&mut self, off: u32, v: u32) {
        match off {
            0x400 => {
                self.irq.at_load = v;
                self.armtimer_arm();
            }
            0x408 => {
                let was = self.irq.at_ctl;
                self.irq.at_ctl = v;
                if (was ^ v) & 0x8C != 0 {
                    self.armtimer_arm();
                }
            }
            0x40C => self.irq.at_irq = false,
            0x418 => self.irq.at_load = v,
            0x41C => self.irq.at_div = v & 0x3FF,
            _ => {}
        }
    }

    /// Timers that are due, and when the next thing happens.
    pub fn device_events(&mut self) -> u64 {
        let mut next = NEVER;
        self.systimer_check();
        for i in 0..4 {
            if self.irq.enable >> i & 1 != 0 || self.irq.fiq == 0x80 | i as u32 {
                let ahead = self.irq.st_cmp[i].wrapping_sub(self.irq.st_seen as u32);
                let ahead = if ahead == 0 { 1 << 32 } else { ahead as u64 };
                next = next.min((self.irq.st_seen + ahead) * CYCLES_US);
            }
        }
        if self.now >= self.irq.at_zero {
            self.irq.at_irq = true;
            let period = (self.irq.at_load as u64).max(1) * self.armtimer_tick();
            let late = (self.now - self.irq.at_zero) / period;
            self.irq.at_zero += (late + 1) * period;
        }
        next = next.min(self.irq.at_zero);
        if self.now >= self.irq.lt_at {
            self.irq.lt_ctl |= 1 << 31;
            self.irq.lt_at = self.now + self.local_period();
        }
        next = next.min(self.irq.lt_at);
        next = next.min(self.uart.event(self.now)).min(self.mini.event(self.now));
        for b in &self.i2c {
            next = next.min(b.event(self.now));
        }
        next.min(self.spi.event(self.now))
    }

    // ---- GPU interrupt controller ----

    pub fn gpu_pending(&self) -> u64 {
        let mut p = (self.irq.st_cs & 15) as u64 | self.gpio_irq();
        if self.mini.irq(self.now) {
            p |= 1 << 29;
        }
        if self.i2c.iter().any(|b| b.irq(self.now)) {
            p |= 1 << 53;
        }
        if self.spi.irq(self.now) {
            p |= 1 << 54;
        }
        if self.sd.irq() {
            p |= 1 << 56;
        }
        if self.emmc.irq() {
            p |= 1 << 62;
        }
        p |= self.dma.irq();
        if self.usb.irq() {
            p |= 1 << 9;
        }
        if self.uart.irq(self.now) {
            p |= 1 << 57;
        }
        p
    }

    fn basic_pending(&self) -> u32 {
        (self.irq.at_irq && self.irq.at_ctl & 0x20 != 0) as u32 | (self.mbox.irq() as u32) << 1
    }

    /// (IRQ, FIQ) as the GPU side asserts them.
    pub fn gpu_lines(&mut self) -> (bool, bool) {
        let (p, b) = (self.gpu_pending(), self.basic_pending());
        let irq = p & self.irq.enable != 0 || b & self.irq.basic != 0;
        let src = self.irq.fiq & 0x7F;
        let fiq = self.irq.fiq & 0x80 != 0 && if src < 64 { p >> src & 1 != 0 } else { b >> (src - 64) & 1 != 0 };
        (irq, fiq)
    }

    pub fn irq_read(&mut self, off: u32) -> u32 {
        self.gpio_changes();
        self.systimer_check();
        let p = self.gpu_pending() & self.irq.enable;
        match off {
            0x200 => {
                let mut v = self.basic_pending() & self.irq.basic;
                let quick = [7u32, 9, 10, 18, 19, 53, 54, 55, 56, 57, 62];
                let mut rest = p;
                for (i, n) in quick.iter().enumerate() {
                    if p >> n & 1 != 0 {
                        v |= 1 << (10 + i);
                        rest &= !(1 << n);
                    }
                }
                v | (rest as u32 != 0) as u32 * 0x100 | (rest >> 32 != 0) as u32 * 0x200
            }
            0x204 => p as u32,
            0x208 => (p >> 32) as u32,
            0x20C => self.irq.fiq,
            0x210 | 0x21C => self.irq.enable as u32,
            0x214 | 0x220 => (self.irq.enable >> 32) as u32,
            0x218 | 0x224 => self.irq.basic,
            _ => 0,
        }
    }

    pub fn irq_write(&mut self, off: u32, v: u32) {
        match off {
            0x20C => self.irq.fiq = v & 0xFF,
            0x210 => self.irq.enable |= v as u64,
            0x214 => self.irq.enable |= (v as u64) << 32,
            0x218 => self.irq.basic |= v & 0xFF,
            0x21C => self.irq.enable &= !(v as u64),
            0x220 => self.irq.enable &= !((v as u64) << 32),
            0x224 => self.irq.basic &= !v,
            _ => {}
        }
    }

    // ---- local (per-core) controller ----

    fn local_period(&self) -> u64 {
        // 38.4 MHz.
        ((self.irq.lt_ctl & 0xFFF_FFFF) as u64 * CLOCK_HZ / 38_400_000).max(1)
    }

    /// Interrupt sources of a core and whether each raises IRQ or FIQ.
    fn local_source(&self, core: usize, timers: u32, gpu: (bool, bool)) -> (u32, u32) {
        let i = &self.irq;
        let (mut irq, mut fiq) = (0, 0);
        let ctl = i.timer_ctl[core];
        irq |= timers & ctl & 15;
        fiq |= timers & ctl >> 4 & 15;
        for m in 0..4 {
            if i.mbox[core][m] != 0 {
                if i.mbox_ctl[core] >> (4 + m) & 1 != 0 {
                    fiq |= 16 << m;
                } else if i.mbox_ctl[core] >> m & 1 != 0 {
                    irq |= 16 << m;
                }
            }
        }
        if gpu.0 && i.routing as usize & 3 == core {
            irq |= 1 << 8;
        }
        if gpu.1 && i.routing as usize >> 2 & 3 == core {
            fiq |= 1 << 8;
        }
        if i.lt_ctl >> 31 != 0 && i.lt_ctl >> 29 & 1 != 0 && i.lt_route as usize & 3 == core {
            if i.lt_route & 4 != 0 {
                fiq |= 1 << 11;
            } else {
                irq |= 1 << 11;
            }
        }
        (irq, fiq)
    }

    pub fn local_lines(&mut self, core: usize, timers: u32, gpu: (bool, bool)) -> (bool, bool) {
        self.irq_timers(core, timers);
        let (i, f) = self.local_source(core, timers, gpu);
        (i != 0, f != 0)
    }

    fn irq_timers(&mut self, core: usize, timers: u32) {
        self.mbox.timers[core] = timers;
    }

    pub fn local_read(&mut self, off: u32) -> u32 {
        let core = (off >> 2 & 3) as usize;
        match off {
            0x00 => self.irq.control,
            0x08 => self.irq.prescale,
            0x0C => self.irq.routing,
            0x1C => (self.now * 192 / 1000) as u32,
            0x20 => (self.now * 192 / 1000 >> 32) as u32,
            0x24 => self.irq.lt_route,
            0x34 => self.irq.lt_ctl,
            0x40..=0x4F => self.irq.timer_ctl[core],
            0x50..=0x5F => self.irq.mbox_ctl[core],
            0x60..=0x7F => {
                self.gpio_changes();
                self.systimer_check();
                let gpu = self.gpu_lines();
                let (i, f) = self.local_source(core, self.mbox.timers[core], gpu);
                if off < 0x70 { i } else { f }
            }
            0xC0..=0xFF => self.irq.mbox[(off >> 4 & 3) as usize][core],
            _ => 0,
        }
    }

    pub fn local_write(&mut self, off: u32, v: u32) {
        let core = (off >> 2 & 3) as usize;
        match off {
            0x00 => self.irq.control = v,
            0x08 => self.irq.prescale = v,
            0x0C => self.irq.routing = v & 15,
            0x24 => self.irq.lt_route = v & 7,
            0x34 => {
                self.irq.lt_ctl = v & 0x3FFF_FFFF | self.irq.lt_ctl & 1 << 31;
                self.irq.lt_at = if v >> 28 & 1 != 0 { self.now + self.local_period() } else { NEVER };
            }
            0x38 => {
                if v >> 31 != 0 {
                    self.irq.lt_ctl &= !(1 << 31);
                }
                if v >> 30 & 1 != 0 && self.irq.lt_at != NEVER {
                    self.irq.lt_at = self.now + self.local_period();
                }
            }
            0x40..=0x4F => self.irq.timer_ctl[core] = v & 0xFF,
            0x50..=0x5F => self.irq.mbox_ctl[core] = v & 0xFF,
            0x80..=0xBF => self.irq.mbox[(off >> 4 & 3) as usize][core] |= v,
            0xC0..=0xFF => self.irq.mbox[(off >> 4 & 3) as usize][core] &= !v,
            _ => {}
        }
    }
}
