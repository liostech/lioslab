//! GPIO controller, IO mux and GPIO matrix.

use crate::Chip;
use lio_core::*;

pub struct Gpio {
    pub out: u64,
    pub enable: u64,
    pub status: u64,
    pub pin: [u32; 49],
    pub in_sel: [u32; 256],
    pub out_sel: [u32; 49],
    pub mux: [u32; 49],
    /// Strap bits cleared by pins held low at power-on.
    pub strap_low: u32,
    /// Pins to re-evaluate.
    pub dirty: u64,
}

/// What a matrix signal puts on a pad.
pub enum Signal {
    Gpio,
    Level(bool, u8),
    OpenDrain,
    /// Not a signal we drive.
    Unknown,
}

const ESP32_MUX: [u8; 40] = [
    0x44, 0x88, 0x40, 0x84, 0x48, 0x6C, 0x60, 0x64, 0x68, 0x54, 0x58, 0x5C, 0x34, 0x38, 0x30, 0x3C, 0x4C, 0x50,
    0x70, 0x74, 0x78, 0x7C, 0x80, 0x8C, 0x90, 0x24, 0x28, 0x2C, 0, 0, 0, 0, 0x1C, 0x20, 0x14, 0x18, 0x04, 0x08,
    0x0C, 0x10,
];

impl Gpio {
    pub const fn new() -> Self {
        Gpio {
            out: 0,
            enable: 0,
            status: 0,
            pin: [0; 49],
            in_sel: [0; 256],
            out_sel: [0; 49],
            mux: [0; 49],
            strap_low: 0,
            dirty: u64::MAX,
        }
    }
    pub fn reset(&mut self, chip: Chip) {
        *self = Gpio::new();
        self.out_sel = [chip.gpio_sig(); 49];
        let gpio_fn = chip.gpio_func() << 12;
        for (n, m) in self.mux.iter_mut().enumerate() {
            let default_periph = match chip {
                Chip::C3 => matches!(n, 4..=7 | 11..=17 | 20 | 21),
                Chip::S3 => matches!(n, 26..=32 | 39..=44),
                // Every ESP32 pad but the UART's and the flash's comes up as a
                // plain input whatever its function number says.
                Chip::Esp32 => matches!(n, 1 | 3 | 6..=11),
            };
            *m = if default_periph { 0 } else { gpio_fn };
        }
        // Weak pull-ups on the strapping pins the boards leave open.
        match chip {
            Chip::C3 => self.mux[9] |= 1 << 8,
            Chip::S3 => self.mux[0] |= 1 << 8,
            Chip::Esp32 => {
                for n in [0, 5, 15] {
                    self.mux[n] |= 1 << 8;
                }
                for n in [2, 4, 12] {
                    self.mux[n] |= 1 << 7;
                }
            }
        }
    }

    pub fn mux_pin(chip: Chip, off: usize) -> Option<usize> {
        match chip {
            Chip::Esp32 => ESP32_MUX.iter().position(|&o| o as usize == off && off != 0),
            _ if off >= 4 => {
                let n = off / 4 - 1;
                (n < chip.pins()).then_some(n)
            }
            _ => None,
        }
    }

    /// The matrix signal a pad outputs; IO-mux functions are normalised to the
    /// equivalent signal.
    pub fn signal(&self, n: usize, chip: Chip) -> Option<u32> {
        let f = self.mux[n] >> 12 & 7;
        if f == chip.gpio_func() {
            return Some(self.out_sel[n] & chip.sig_mask());
        }
        // Direct functions: (pin, function) -> output signal.
        let table: &[(usize, u32, u32)] = match chip {
            Chip::C3 => &[(21, 0, 6), (6, 2, 63), (2, 2, 64), (7, 2, 65), (10, 2, 68)],
            Chip::S3 => &[(43, 0, 12), (12, 4, 101), (13, 4, 102), (11, 4, 103), (10, 4, 110)],
            Chip::Esp32 => &[
                (1, 0, 14),
                (14, 1, 8),
                (12, 1, 9),
                (13, 1, 10),
                (15, 1, 11),
                (18, 1, 63),
                (19, 1, 64),
                (23, 1, 65),
                (5, 1, 68),
                (17, 4, 198),
                (10, 4, 17),
            ],
        };
        table.iter().find(|t| t.0 == n && t.1 == f).map(|t| t.2)
    }

    pub fn cfg(&self, n: usize, chip: Chip, sig: Option<(u32, Signal)>) -> PadCfg {
        let mux = self.mux[n];
        let sel = self.out_sel[n];
        let matrix = mux >> 12 & 7 == chip.gpio_func();
        let pull = match (mux >> 8 & 1, mux >> 7 & 1) {
            (1, _) => PULL_UP,
            (_, 1) => PULL_DOWN,
            _ => PULL_NONE,
        };
        let inv = matrix && sel & chip.inv_bit() != 0;
        let enabled = self.enable >> n & 1 != 0;
        let open_drain = self.pin[n] & 4 != 0;
        let drive = |v: bool| if open_drain && v { None } else { Some(v) };
        let (driven, mode, func, duty) = match sig {
            Some((s, Signal::Gpio)) if matrix && enabled => {
                (drive((self.out >> n & 1 != 0) != inv), MODE_OUTPUT, s as u8, 0)
            }
            Some((s, Signal::Level(v, d))) if enabled || !matrix => {
                let d = if inv && d != 0 { 255 - d } else { d };
                (drive(v != inv), MODE_ALT, s as u8, d)
            }
            Some((s, Signal::OpenDrain)) => (None, MODE_ALT, s as u8, 0),
            _ => (None, MODE_INPUT, 0, 0),
        };
        PadCfg { driven, pull, mode, func, duty }
    }

    pub fn read(&self, off: usize, chip: Chip, inputs: u64) -> Option<u32> {
        let (pin, in_sel, out_sel) = Self::bases(chip);
        Some(match off {
            0x04 => self.out as u32,
            0x10 => (self.out >> 32) as u32,
            0x20 => self.enable as u32,
            0x2C => (self.enable >> 32) as u32,
            0x38 => chip.strap() & !self.strap_low,
            0x3C => inputs as u32,
            0x40 => (inputs >> 32) as u32,
            0x44 => self.status as u32,
            0x50 => (self.status >> 32) as u32,
            0x5C if chip != Chip::Esp32 => self.pending(0, chip) as u32,
            0x68 if chip != Chip::Esp32 => (self.pending(0, chip) >> 32) as u32,
            0x60 if chip == Chip::Esp32 => self.pending(1, chip) as u32,
            0x68 if chip == Chip::Esp32 => self.pending(0, chip) as u32,
            0x74 if chip == Chip::Esp32 => (self.pending(1, chip) >> 32) as u32,
            0x7C if chip == Chip::Esp32 => (self.pending(0, chip) >> 32) as u32,
            o if o >= out_sel && o < out_sel + 4 * chip.pins() => self.out_sel[(o - out_sel) / 4],
            o if o >= in_sel && o < in_sel + 1024 => self.in_sel[(o - in_sel) / 4],
            o if o >= pin && o < pin + 4 * chip.pins() => self.pin[(o - pin) / 4],
            _ => return None,
        })
    }

    const fn bases(chip: Chip) -> (usize, usize, usize) {
        match chip {
            Chip::Esp32 => (0x88, 0x130, 0x530),
            _ => (0x74, 0x154, 0x554),
        }
    }

    pub fn write(&mut self, off: usize, val: u32, chip: Chip) {
        let (pin, in_sel, out_sel) = Self::bases(chip);
        let lo = val as u64;
        let hi = lo << 32;
        let set_lo = |r: u64| r & !0xFFFF_FFFF | lo;
        let set_hi = |r: u64| r & 0xFFFF_FFFF | hi;
        let (o0, e0) = (self.out, self.enable);
        match off {
            0x04 => self.out = set_lo(self.out),
            0x08 => self.out |= lo,
            0x0C => self.out &= !lo,
            0x10 => self.out = set_hi(self.out),
            0x14 => self.out |= hi,
            0x18 => self.out &= !hi,
            0x20 => self.enable = set_lo(self.enable),
            0x24 => self.enable |= lo,
            0x28 => self.enable &= !lo,
            0x2C => self.enable = set_hi(self.enable),
            0x30 => self.enable |= hi,
            0x34 => self.enable &= !hi,
            0x44 => self.status = set_lo(self.status),
            0x48 => self.status |= lo,
            0x4C => self.status &= !lo,
            0x50 => self.status = set_hi(self.status),
            0x54 => self.status |= hi,
            0x58 => self.status &= !hi,
            o if o >= out_sel && o < out_sel + 4 * chip.pins() => {
                self.out_sel[(o - out_sel) / 4] = val;
                self.dirty |= 1 << ((o - out_sel) / 4);
            }
            o if o >= in_sel && o < in_sel + 1024 => self.in_sel[(o - in_sel) / 4] = val,
            o if o >= pin && o < pin + 4 * chip.pins() => {
                self.pin[(o - pin) / 4] = val;
                self.dirty |= 1 << ((o - pin) / 4);
            }
            _ => {}
        }
        self.dirty |= (o0 ^ self.out) | (e0 ^ self.enable);
    }

    /// Latch edge and level interrupts. `changed` pins just moved.
    pub fn inputs(&mut self, changed: u64, levels: u64, pins: usize) {
        for n in 0..pins {
            let kind = self.pin[n] >> 7 & 7;
            if kind == 0 {
                continue;
            }
            let high = levels >> n & 1 != 0;
            let moved = changed >> n & 1 != 0;
            let hit = match kind {
                1 => moved && high,
                2 => moved && !high,
                3 => moved,
                4 => !high,
                5 => high,
                _ => false,
            };
            if hit {
                self.status |= 1 << n;
            }
        }
    }

    /// Pins with an interrupt pending for CPU `core`.
    pub fn pending(&self, core: usize, chip: Chip) -> u64 {
        // Enable bits: ESP32 has APP at 13 and PRO at 15; later chips share 13.
        let bit = if chip == Chip::Esp32 && core == 0 { 15 } else { 13 };
        let mut v = 0;
        let mut s = self.status;
        while s != 0 {
            let n = s.trailing_zeros() as usize;
            s &= s - 1;
            if n < 49 && self.pin[n] >> bit & 1 != 0 {
                v |= 1 << n;
            }
        }
        v
    }
}
