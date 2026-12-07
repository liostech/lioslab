//! 54 GPIOs with their alternate functions, pulls and edge detection, plus
//! pad 54: the activity LED behind the GPU's expander.

use crate::{Soc, PIN_COUNT};
use lio_core::*;

pub const ACT_LED: usize = 54;

pub struct Gpio {
    pub fsel: [u32; 6],
    out: u64,
    pull: [u8; 54],
    pud: u32,
    eds: u64,
    /// Rising, falling, high, low.
    detect: [u64; 4],
    level: u64,
    pub act: bool,
}

impl Gpio {
    pub const fn new() -> Gpio {
        Gpio { fsel: [0; 6], out: 0, pull: [0; 54], pud: 0, eds: 0, detect: [0; 4], level: 0, act: false }
    }

    /// 0 input, 1 output, 4..7 alt 0..3, 3 alt 4, 2 alt 5.
    pub fn func(&self, pin: usize) -> u32 {
        self.fsel[pin / 10] >> (pin % 10 * 3) & 7
    }

    pub fn alt(&self, pin: usize) -> Option<u32> {
        match self.func(pin) {
            f @ 4..=7 => Some(f - 4),
            3 => Some(4),
            2 => Some(5),
            _ => None,
        }
    }
}

impl Soc {
    pub fn gpio_reset(&mut self) {
        for p in 0..54 {
            self.gpio.pull[p] = match p {
                0..=8 | 34..=36 => PULL_UP,
                9..=27 | 37..=43 | 46..=53 => PULL_DOWN,
                _ => PULL_NONE,
            };
        }
        for p in 0..PIN_COUNT {
            self.pad_update(p);
        }
        self.gpio.level = self.levels();
        self.gpio.eds = 0;
    }

    fn levels(&self) -> u64 {
        (self.pads.mask(0) as u64 | (self.pads.mask(32) as u64) << 32) & ((1 << 54) - 1)
    }

    /// Recompute what the chip puts on a pad.
    pub fn pad_update(&mut self, p: usize) {
        if p == ACT_LED {
            let cfg = PadCfg { driven: Some(self.gpio.act), mode: MODE_OUTPUT, ..PadCfg::OFF };
            return self.pads.set(p, cfg);
        }
        let g = &self.gpio;
        let func = g.func(p);
        let mut cfg = PadCfg { driven: None, pull: g.pull[p], mode: MODE_INPUT, func: func as u8, duty: 0 };
        match func {
            0 => {}
            1 => {
                cfg.mode = MODE_OUTPUT;
                cfg.driven = Some(g.out >> p & 1 != 0);
            }
            _ => {
                cfg.mode = MODE_ALT;
                let alt = g.alt(p).unwrap_or(0);
                match (p, alt) {
                    // UART transmitters idle high.
                    (14, 0 | 5) | (32, 3 | 5) | (36, 2) | (40, 5) => cfg.driven = Some(true),
                    // SPI0: CE1, CE0, MOSI, SCLK.
                    (7, 0) => cfg.driven = Some(!self.spi.selected(1)),
                    (8, 0) => cfg.driven = Some(!self.spi.selected(0)),
                    (10 | 11, 0) => cfg.driven = Some(false),
                    // I2C lines float up.
                    (0..=3, 0) => cfg.pull = PULL_UP,
                    _ => {
                        if let Some(ch) = pwm_channel(p, alt) {
                            let (level, duty) = self.pwm.output(ch);
                            cfg.driven = Some(level);
                            cfg.duty = duty;
                        }
                    }
                }
            }
        }
        self.pads.set(p, cfg);
    }

    pub fn pads_for_pwm(&mut self) {
        for p in [12, 13, 18, 19, 40, 41, 45] {
            if self.gpio.alt(p).is_some() {
                self.pad_update(p);
            }
        }
    }

    pub fn gpio_changes(&mut self) {
        if self.pads.any_changed {
            self.pads.take_changed();
            let now = self.levels();
            let (rise, fall) = (now & !self.gpio.level, !now & self.gpio.level);
            self.gpio.level = now;
            self.gpio.eds |= rise & self.gpio.detect[0] | fall & self.gpio.detect[1];
        }
        self.gpio.eds |= self.gpio.level & self.gpio.detect[2] | !self.gpio.level & self.gpio.detect[3];
    }

    /// GPU interrupts 49 to 52.
    pub fn gpio_irq(&self) -> u64 {
        let e = self.gpio.eds;
        let mut r = 0;
        if e & 0xFFF_FFFF != 0 {
            r |= 1 << 49;
        }
        if e >> 28 & 0x3_FFFF != 0 {
            r |= 1 << 50;
        }
        if e >> 46 != 0 {
            r |= 1 << 51;
        }
        if e != 0 {
            r |= 1 << 52;
        }
        r
    }

    pub fn gpio_read(&mut self, off: u32) -> u32 {
        match off {
            0x00..=0x17 => self.gpio.fsel[off as usize / 4],
            0x34 => self.levels() as u32,
            0x38 => (self.levels() >> 32) as u32,
            0x40 | 0x44 => {
                self.gpio_changes();
                if off == 0x40 { self.gpio.eds as u32 } else { (self.gpio.eds >> 32) as u32 }
            }
            0x4C | 0x50 | 0x58 | 0x5C | 0x64 | 0x68 | 0x70 | 0x74 | 0x7C | 0x80 | 0x88 | 0x8C => {
                let i = (off - 0x4C) / 12;
                let v = self.gpio.detect[if i >= 4 { i as usize - 4 } else { i as usize }];
                if (off - 0x4C) % 12 == 4 { (v >> 32) as u32 } else { v as u32 }
            }
            0x94 => self.gpio.pud,
            _ => 0,
        }
    }

    pub fn gpio_write(&mut self, off: u32, v: u32) {
        match off {
            0x00..=0x17 => {
                let w = off as usize / 4;
                self.gpio.fsel[w] = v;
                for p in w * 10..((w + 1) * 10).min(54) {
                    self.pad_update(p);
                }
            }
            0x1C | 0x20 | 0x28 | 0x2C => {
                let base = if off == 0x20 || off == 0x2C { 32 } else { 0 };
                if off < 0x28 {
                    self.gpio.out |= (v as u64) << base;
                } else {
                    self.gpio.out &= !((v as u64) << base);
                }
                let mut bits = v;
                while bits != 0 {
                    let p = base + bits.trailing_zeros() as usize;
                    bits &= bits - 1;
                    if p < 54 {
                        self.pad_update(p);
                    }
                }
            }
            0x40 => self.gpio.eds &= !(v as u64),
            0x44 => self.gpio.eds &= !((v as u64) << 32),
            0x4C | 0x50 | 0x58 | 0x5C | 0x64 | 0x68 | 0x70 | 0x74 | 0x7C | 0x80 | 0x88 | 0x8C => {
                self.gpio_changes();
                // The asynchronous detectors behave like the sampled ones.
                let i = ((off - 0x4C) / 12) as usize;
                let d = &mut self.gpio.detect[if i >= 4 { i - 4 } else { i }];
                *d = if (off - 0x4C) % 12 == 4 {
                    *d & 0xFFFF_FFFF | (v as u64) << 32
                } else {
                    *d & !0xFFFF_FFFF | v as u64
                };
            }
            0x94 => self.gpio.pud = v & 3,
            0x98 | 0x9C => {
                let base = if off == 0x9C { 32 } else { 0 };
                let pull = match self.gpio.pud {
                    1 => PULL_DOWN,
                    2 => PULL_UP,
                    _ => PULL_NONE,
                };
                for b in 0..32 {
                    if v >> b & 1 != 0 && base + b < 54 {
                        self.gpio.pull[base + b] = pull;
                        self.pad_update(base + b);
                    }
                }
            }
            _ => {}
        }
    }
}

fn pwm_channel(pin: usize, alt: u32) -> Option<usize> {
    match (pin, alt) {
        (12, 0) | (18, 5) | (40, 0) => Some(0),
        (13, 0) | (19, 5) | (41, 0) | (45, 0) => Some(1),
        _ => None,
    }
}
