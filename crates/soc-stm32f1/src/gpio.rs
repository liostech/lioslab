//! GPIO ports A to D, AFIO remapping and EXTI.

use crate::Soc;
use lio_core::*;

pub struct Gpio {
    /// Mode nibbles per port.
    crl: [u32; 4],
    crh: [u32; 4],
    odr: [u32; 4],
    evcr: u32,
    pub mapr: u32,
    exticr: [u32; 4],
    imr: u32,
    emr: u32,
    rtsr: u32,
    ftsr: u32,
    pr: u32,
    level: [u32; 4],
}

impl Gpio {
    pub const fn new() -> Gpio {
        Gpio {
            crl: [0x4444_4444; 4],
            crh: [0x4444_4444; 4],
            odr: [0; 4],
            evcr: 0,
            mapr: 0,
            exticr: [0; 4],
            imr: 0,
            emr: 0,
            rtsr: 0,
            ftsr: 0,
            pr: 0,
            level: [0; 4],
        }
    }

    fn mode(&self, pad: usize) -> u32 {
        let (port, n) = (pad >> 4, pad & 15);
        (if n < 8 { self.crl[port] } else { self.crh[port] }) >> (n % 8 * 4) & 15
    }
}

/// Peripheral function of a pad, as the SDK's chip table knows it.
pub const FUNC_USART: u8 = 1;
pub const FUNC_SPI: u8 = 2;
pub const FUNC_I2C: u8 = 3;
pub const FUNC_TIM: u8 = 4;

impl Soc {
    /// What an enabled peripheral wants from a pad: function, level it drives
    /// (None for inputs and open-drain buses), duty.
    fn alternate(&self, pad: usize, output: bool) -> (u8, Option<bool>, u8) {
        const A: usize = 0;
        const B: usize = 16;
        const C: usize = 32;
        let m = self.gpio.mapr;
        let bit = |n: u32| m >> n & 1 != 0;
        // I2C1, I2C2
        for n in 0..2 {
            if self.i2c[n].enabled() {
                let base = if n == 1 { B + 10 } else if bit(1) { B + 8 } else { B + 6 };
                if pad == base || pad == base + 1 {
                    return (FUNC_I2C, None, 0);
                }
            }
        }
        for n in 0..3 {
            if self.usart[n].enabled() {
                let (tx, rx) = match n {
                    0 if bit(2) => (B + 6, B + 7),
                    0 => (A + 9, A + 10),
                    1 if bit(3) => (48 + 5, 48 + 6),
                    1 => (A + 2, A + 3),
                    _ => match m >> 4 & 3 {
                        0 => (B + 10, B + 11),
                        1 => (C + 10, C + 11),
                        _ => (48 + 8, 48 + 9),
                    },
                };
                if pad == tx {
                    return (FUNC_USART, Some(true), 0);
                }
                if pad == rx {
                    return (FUNC_USART, None, 0);
                }
            }
        }
        for n in 0..2 {
            if self.spi[n].enabled() {
                let (nss, sck) = match n {
                    0 if bit(0) => (A + 15, B + 3),
                    0 => (A + 4, A + 5),
                    _ => (B + 12, B + 13),
                };
                if pad == nss {
                    return (FUNC_SPI, if self.spi[n].drives_nss() { Some(false) } else { None }, 0);
                }
                if pad == sck {
                    return (FUNC_SPI, Some(self.spi[n].idle_clock()), 0);
                }
                // MISO; a master leaves an output pad to the timer.
                if pad == sck + 1 && !(output && self.timer_output(pad).is_some()) {
                    return (FUNC_SPI, None, 0);
                }
                if pad == sck + 2 {
                    return (FUNC_SPI, Some(false), 0);
                }
            }
        }
        if let Some((level, duty)) = self.timer_output(pad) {
            return (FUNC_TIM, Some(level), duty);
        }
        (0, None, 0)
    }

    fn timer_output(&self, pad: usize) -> Option<(bool, u8)> {
        if let Some(ch) = self.complement_pad(pad) {
            if let Some(v) = self.tim[0].complement(ch) {
                return Some(v);
            }
        }
        let (t, ch) = self.timer_pad(pad)?;
        // Only TIM1 has a master switch for its outputs.
        self.tim[t].output(ch, t != 0 || self.tim[0].main_output())
    }

    /// TIM1's complementary outputs.
    pub fn complement_pad(&self, pad: usize) -> Option<usize> {
        match (self.gpio.mapr >> 6 & 3, pad) {
            (0, 0x1D..=0x1F) => Some(pad - 0x1D),
            (1, 7) => Some(0),
            (1, 0x10 | 0x11) => Some(pad - 0x10 + 1),
            _ => None,
        }
    }

    /// The timer channel a pad belongs to under the current remapping.
    pub fn timer_pad(&self, pad: usize) -> Option<(usize, usize)> {
        let m = self.gpio.mapr;
        let t2 = m >> 8 & 3;
        let t3 = m >> 10 & 3;
        let t1 = m >> 6 & 3;
        Some(match pad {
            8..=11 if t1 < 3 => (0, pad - 8),
            0 if t2 & 1 == 0 => (1, 0),
            15 if t2 & 1 == 1 => (1, 0),
            1 if t2 & 1 == 0 => (1, 1),
            0x13 if t2 & 1 == 1 => (1, 1),
            2 if t2 & 2 == 0 => (1, 2),
            0x1A if t2 & 2 == 2 => (1, 2),
            3 if t2 & 2 == 0 => (1, 3),
            0x1B if t2 & 2 == 2 => (1, 3),
            6 | 7 if t3 == 0 => (2, pad - 6),
            0x14 | 0x15 if t3 == 2 => (2, pad - 0x14),
            0x10 | 0x11 if t3 != 3 => (2, pad - 0x10 + 2),
            0x26..=0x29 if t3 == 3 => (2, pad - 0x26),
            0x16..=0x19 => (3, pad - 0x16),
            _ => return None,
        })
    }

    pub fn pad_update(&mut self, pad: usize) {
        let mode = self.gpio.mode(pad);
        let out = self.gpio.odr[pad >> 4] >> (pad & 15) & 1 != 0;
        let (func, level, duty) = self.alternate(pad, mode & 3 != 0 && mode & 8 != 0);
        let mut cfg = PadCfg { driven: None, pull: PULL_NONE, mode: MODE_INPUT, func, duty: 0 };
        if mode & 3 == 0 {
            match mode >> 2 {
                0 => cfg.mode = MODE_DISABLED, // analog
                2 => cfg.pull = if out { PULL_UP } else { PULL_DOWN },
                _ => {}
            }
        } else {
            let open_drain = mode & 4 != 0;
            let v = if mode & 8 == 0 {
                cfg.mode = MODE_OUTPUT;
                Some(out)
            } else {
                cfg.mode = MODE_ALT;
                cfg.duty = duty;
                level
            };
            cfg.driven = if open_drain && v == Some(true) { None } else { v };
        }
        self.pads.set(pad, cfg);
    }

    pub fn all_pads(&mut self) {
        for p in 0..crate::PIN_COUNT {
            self.pad_update(p);
        }
    }

    pub fn gpio_read(&mut self, port: usize, off: u32) -> u32 {
        if port >= 4 {
            return 0;
        }
        let g = &self.gpio;
        match off {
            0x00 => g.crl[port],
            0x04 => g.crh[port],
            0x08 => self.pads.mask(port * 16) & 0xFFFF,
            0x0C => g.odr[port],
            _ => 0,
        }
    }

    pub fn gpio_write(&mut self, port: usize, off: u32, v: u32) {
        if port >= 4 {
            return;
        }
        let old = self.gpio.odr[port];
        match off {
            0x00 | 0x04 => {
                let r = if off == 0 { &mut self.gpio.crl[port] } else { &mut self.gpio.crh[port] };
                let diff = core::mem::replace(r, v) ^ v;
                for n in 0..8 {
                    if diff >> (n * 4) & 15 != 0 {
                        self.pad_update(port * 16 + n + off as usize * 2);
                    }
                }
                return;
            }
            0x0C => self.gpio.odr[port] = v & 0xFFFF,
            0x10 => self.gpio.odr[port] = old & !(v >> 16) | v & 0xFFFF,
            0x14 => self.gpio.odr[port] = old & !v & 0xFFFF,
            _ => return,
        }
        let mut diff = old ^ self.gpio.odr[port];
        while diff != 0 {
            let n = diff.trailing_zeros() as usize;
            diff &= diff - 1;
            self.pad_update(port * 16 + n);
        }
    }

    pub fn afio_read(&self, off: u32) -> u32 {
        match off {
            0x00 => self.gpio.evcr,
            0x04 => self.gpio.mapr,
            0x08..=0x14 => self.gpio.exticr[(off - 8) as usize / 4],
            _ => 0,
        }
    }

    pub fn afio_write(&mut self, off: u32, v: u32) {
        match off {
            0x00 => self.gpio.evcr = v,
            0x04 => {
                self.gpio.mapr = v & 0x00FF_FFFF;
                self.all_pads();
            }
            0x08..=0x14 => self.gpio.exticr[(off - 8) as usize / 4] = v & 0xFFFF,
            _ => {}
        }
    }

    pub fn exti_read(&mut self, off: u32) -> u32 {
        self.exti_pads();
        let g = &self.gpio;
        match off {
            0x00 => g.imr,
            0x04 => g.emr,
            0x08 => g.rtsr,
            0x0C => g.ftsr,
            0x14 => g.pr,
            _ => 0,
        }
    }

    pub fn exti_write(&mut self, off: u32, v: u32) {
        let g = &mut self.gpio;
        match off {
            0x00 => g.imr = v,
            0x04 => g.emr = v,
            0x08 => g.rtsr = v,
            0x0C => g.ftsr = v,
            0x10 => g.pr |= v & g.imr,
            0x14 => g.pr &= !v,
            _ => {}
        }
    }

    pub fn exti_pads(&mut self) {
        if !self.pads.any_changed {
            return;
        }
        self.pads.take_changed();
        for port in 0..4 {
            let now = self.pads.mask(port * 16) & 0xFFFF;
            let diff = core::mem::replace(&mut self.gpio.level[port], now) ^ now;
            let g = &mut self.gpio;
            for n in 0..16 {
                if diff >> n & 1 != 0 && g.exticr[n / 4] >> (n % 4 * 4) & 15 == port as u32 {
                    let edge = if now >> n & 1 != 0 { g.rtsr } else { g.ftsr };
                    g.pr |= edge & 1 << n;
                }
            }
        }
    }

    pub fn exti_irq(&self) -> u128 {
        let p = self.gpio.pr & self.gpio.imr;
        let mut r = (p as u128 & 31) << 6;
        if p & 0x3E0 != 0 {
            r |= 1 << 23;
        }
        if p & 0xFC00 != 0 {
            r |= 1 << 40;
        }
        r
    }
}
