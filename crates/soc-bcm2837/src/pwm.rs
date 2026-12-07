//! The two-channel PWM and its clock generator. Mark-space waveforms slower
//! than 5 kHz are played edge by edge; everything else is reported as a duty.

use crate::{Soc, CLOCK_HZ, NEVER};

#[derive(Clone, Copy)]
struct Chan {
    /// Cycles high and per period; period 0 when there are no edges to play.
    high: u64,
    period: u64,
    start: u64,
    level: bool,
    duty: u8,
    next: u64,
}

pub struct Pwm {
    ctl: u32,
    rng: [u32; 2],
    dat: [u32; 2],
    cm_ctl: u32,
    cm_div: u32,
    gp: [u32; 6],
    ch: [Chan; 2],
}

impl Pwm {
    pub const fn new() -> Pwm {
        Pwm {
            ctl: 0,
            rng: [32; 2],
            dat: [0; 2],
            // The firmware leaves it stopped on the oscillator.
            cm_ctl: 1,
            cm_div: 0,
            gp: [0; 6],
            ch: [Chan { high: 0, period: 0, start: 0, level: false, duty: 0, next: NEVER }; 2],
        }
    }

    pub fn clock_read(&self, off: u32) -> u32 {
        match off {
            0xA0 => self.cm_ctl | (self.cm_ctl & 16) << 3,
            0xA4 => self.cm_div,
            0x70..=0x84 => {
                let v = self.gp[(off - 0x70) as usize / 4];
                if off & 4 == 0 { v | (v & 16) << 3 } else { v }
            }
            _ => 0,
        }
    }

    pub fn clock_write(&mut self, off: u32, v: u32) {
        if v >> 24 != 0x5A {
            return;
        }
        let v = v & 0xFF_FFFF;
        match off {
            0xA0 => self.cm_ctl = v & 0x73F & !0x20,
            0xA4 => self.cm_div = v,
            0x70..=0x84 => self.gp[(off - 0x70) as usize / 4] = v,
            _ => {}
        }
    }

    pub fn read(&self, off: u32) -> u32 {
        match off {
            0x00 => self.ctl,
            // FIFO empty, both channels transmitting.
            0x04 => 2 | (self.ctl & 1) << 9 | (self.ctl >> 8 & 1) << 10,
            0x10 => self.rng[0],
            0x14 => self.dat[0],
            0x20 => self.rng[1],
            0x24 => self.dat[1],
            _ => 0,
        }
    }

    pub fn write(&mut self, off: u32, v: u32) {
        match off {
            0x00 => self.ctl = v & 0xBFBF & !0x40,
            0x10 => self.rng[0] = v,
            0x14 => self.dat[0] = v,
            0x20 => self.rng[1] = v,
            0x24 => self.dat[1] = v,
            _ => {}
        }
    }

    pub fn output(&self, ch: usize) -> (bool, u8) {
        (self.ch[ch].level, self.ch[ch].duty)
    }

    pub fn next_edge(&self) -> u64 {
        self.ch[0].next.min(self.ch[1].next)
    }

    /// PWM clock in Hz.
    fn hz(&self) -> u64 {
        let src: u64 = match self.cm_ctl & 15 {
            1 => 19_200_000,
            4 => 1_000_000_000,
            5 => 1_000_000_000,
            6 => 500_000_000,
            7 => 216_000_000,
            _ => 0,
        };
        let div = self.cm_div as u64;
        if self.cm_ctl & 16 == 0 || div >> 12 == 0 { 0 } else { src * 4096 / div }
    }
}

impl Soc {
    /// A register changed.
    pub fn pwm_update(&mut self) {
        let hz = self.pwm.hz();
        let now = self.now;
        for c in 0..2 {
            let ctl = self.pwm.ctl >> (8 * c);
            let (rng, dat) = (self.pwm.rng[c] as u64, (self.pwm.dat[c] as u64).min(self.pwm.rng[c] as u64));
            let invert = ctl & 0x10 != 0;
            let enabled = ctl & 1 != 0 && hz != 0 && rng != 0;
            let ch = &mut self.pwm.ch[c];
            let old_period = ch.period;
            ch.period = 0;
            ch.next = NEVER;
            ch.duty = 0;
            if !enabled {
                ch.level = invert || (ctl & 1 == 0 && ctl & 8 != 0);
                continue;
            }
            let (period, high) = (rng * CLOCK_HZ / hz, dat * CLOCK_HZ / hz);
            let on = if invert { rng - dat } else { dat };
            if dat == 0 || dat == rng {
                ch.level = on != 0;
            } else if ctl & 0x80 != 0 && period > CLOCK_HZ / 5000 && high > 0 {
                if old_period != period {
                    ch.start = now;
                }
                ch.period = period;
                ch.high = high;
                // Recomputed by pwm_run right away.
                ch.next = now;
            } else {
                ch.level = on * 2 >= rng;
                ch.duty = (on * 255 / rng).clamp(1, 254) as u8;
            }
        }
        self.pwm_run();
        self.pads_for_pwm();
    }

    pub fn pwm_run(&mut self) {
        let now = self.now;
        let mut changed = false;
        for c in 0..2 {
            let invert = self.pwm.ctl >> (8 * c) & 0x10 != 0;
            let ch = &mut self.pwm.ch[c];
            if now < ch.next || ch.period == 0 {
                continue;
            }
            let at = (now - ch.start) % ch.period;
            let first = at < ch.high;
            ch.level = first != invert;
            ch.next = now - at + if first { ch.high } else { ch.period };
            changed = true;
        }
        if changed {
            self.pads_for_pwm();
        }
    }
}
