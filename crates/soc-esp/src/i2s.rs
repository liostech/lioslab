//! I2S digital audio controller (ESP32 built-in DMA, ESP32-C3 / ESP32-S3 GDMA).
//! Drives real-time DMA descriptor rings in virtual time and bridges PCM audio
//! chunks to/from the host (INMP441 microphone, MAX98357A amplifier/speaker).

use crate::Chip;

pub const MAX_DMA_BUF: usize = 4096;

pub struct I2s {
    pub regs: [u32; 64],
    pub int_raw: u32,
    pub int_ena: u32,

    pub tx_on: bool,
    pub tx_desc: u32,
    pub tx_next_at: u64,
    pub tx_eof_desc: u32,
    pub tx_eof_buf: u32,

    pub rx_on: bool,
    pub rx_desc: u32,
    pub rx_next_at: u64,
    pub rx_eof_desc: u32,

    pub tx_cfg: [u32; 7],
    pub rx_cfg: [u32; 7],
}

impl I2s {
    pub const fn new() -> Self {
        I2s {
            regs: [0; 64],
            int_raw: 0,
            int_ena: 0,
            tx_on: false,
            tx_desc: 0,
            tx_next_at: u64::MAX,
            tx_eof_desc: 0,
            tx_eof_buf: 0,
            rx_on: false,
            rx_desc: 0,
            rx_next_at: u64::MAX,
            rx_eof_desc: 0,
            tx_cfg: [u32::MAX; 7],
            rx_cfg: [u32::MAX; 7],
        }
    }

    pub fn irq(&self) -> bool {
        self.int_raw & self.int_ena != 0
    }

    pub fn next_event(&self) -> u64 {
        let mut t = u64::MAX;
        if self.tx_on {
            t = t.min(self.tx_next_at);
        }
        if self.rx_on {
            t = t.min(self.rx_next_at);
        }
        t
    }

    pub fn read(&self, off: usize, chip: Chip) -> u32 {
        match (chip, off) {
            (_, 0x0C) => self.int_raw,
            (_, 0x10) => self.int_raw & self.int_ena,
            (_, 0x14) => self.int_ena,
            (Chip::Esp32, 0x30) => {
                (self.regs[0x30 / 4] & 0x0FFF_FFFF) | if self.tx_on { 0 } else { 1 << 31 }
            }
            (Chip::Esp32, 0x34) => {
                (self.regs[0x34 / 4] & 0x0FFF_FFFF) | if self.rx_on { 0 } else { 1 << 31 }
            }
            (Chip::Esp32, 0x38) => self.tx_eof_desc,
            (Chip::Esp32, 0x3C) => self.rx_eof_desc,
            (Chip::Esp32, 0x40) => self.tx_eof_buf,
            (Chip::Esp32, 0x48) => self.rx_desc,
            (Chip::Esp32, 0x54) => self.tx_desc,
            (Chip::Esp32, 0xBC) => !self.tx_on as u32,
            (Chip::C3 | Chip::S3, 0x68) => !self.tx_on as u32,
            _ => {
                let idx = off / 4;
                if idx < self.regs.len() { self.regs[idx] } else { 0 }
            }
        }
    }

    pub fn write(&mut self, off: usize, val: u32, now: u64, chip: Chip) {
        let idx = off / 4;
        match (chip, off) {
            (_, 0x0C) | (_, 0x10) => return,
            (_, 0x14) => {
                self.int_ena = val;
                return;
            }
            (_, 0x18) => {
                self.int_raw &= !val;
                return;
            }
            (Chip::Esp32, 0x08) => {
                self.regs[idx] = val & !0x0F;
                if val & (1 << 0 | 1 << 2) != 0 {
                    self.tx_on = false;
                    self.tx_next_at = u64::MAX;
                }
                if val & (1 << 1 | 1 << 3) != 0 {
                    self.rx_on = false;
                    self.rx_next_at = u64::MAX;
                }
                let want_tx = val & (1 << 4) != 0;
                let want_rx = val & (1 << 5) != 0;
                if want_tx && self.tx_desc != 0 && !self.tx_on {
                    self.tx_on = true;
                    self.tx_next_at = now;
                } else if !want_tx {
                    self.tx_on = false;
                    self.tx_next_at = u64::MAX;
                }
                if want_rx && self.rx_desc != 0 && !self.rx_on {
                    self.rx_on = true;
                    self.rx_next_at = now;
                } else if !want_rx {
                    self.rx_on = false;
                    self.rx_next_at = u64::MAX;
                }
            }
            (Chip::Esp32, 0x30) => {
                self.regs[idx] = val & 0x0FFF_FFFF;
                if val & (1 << 28) != 0 {
                    self.tx_on = false;
                    self.tx_desc = 0;
                    self.tx_next_at = u64::MAX;
                } else if val & (1 << 29) != 0 {
                    self.tx_desc = 0x3FF0_0000 | (val & 0xF_FFFF);
                    if self.regs[0x08 / 4] & (1 << 4) != 0 {
                        self.tx_on = true;
                        self.tx_next_at = now;
                    }
                } else if val & (1 << 30) != 0 && self.tx_desc != 0 {
                    if self.regs[0x08 / 4] & (1 << 4) != 0 {
                        self.tx_on = true;
                        self.tx_next_at = now;
                    }
                }
            }
            (Chip::Esp32, 0x34) => {
                self.regs[idx] = val & 0x0FFF_FFFF;
                if val & (1 << 28) != 0 {
                    self.rx_on = false;
                    self.rx_desc = 0;
                    self.rx_next_at = u64::MAX;
                } else if val & (1 << 29) != 0 {
                    self.rx_desc = 0x3FF0_0000 | (val & 0xF_FFFF);
                    if self.regs[0x08 / 4] & (1 << 5) != 0 {
                        self.rx_on = true;
                        self.rx_next_at = now;
                    }
                } else if val & (1 << 30) != 0 && self.rx_desc != 0 {
                    if self.regs[0x08 / 4] & (1 << 5) != 0 {
                        self.rx_on = true;
                        self.rx_next_at = now;
                    }
                }
            }
            (Chip::Esp32, 0x60) => {
                self.regs[idx] = val & !0x0F;
                if val & 1 != 0 {
                    self.rx_on = false;
                    self.rx_desc = 0;
                    self.rx_next_at = u64::MAX;
                }
                if val & 2 != 0 {
                    self.tx_on = false;
                    self.tx_desc = 0;
                    self.tx_next_at = u64::MAX;
                }
            }
            (Chip::C3 | Chip::S3, 0x20) => {
                // RX_UPDATE (bit 8) and reset bits (0, 1) are self-clearing on S3/C3.
                self.regs[idx] = val & !(1 << 8 | 1 << 1 | 1 << 0);
                if val & (1 << 0 | 1 << 1) != 0 {
                    self.rx_on = false;
                    self.rx_next_at = u64::MAX;
                }
                let want_rx = val & (1 << 2) != 0;
                if want_rx && self.rx_desc != 0 && !self.rx_on {
                    self.rx_on = true;
                    self.rx_next_at = now;
                } else if !want_rx {
                    self.rx_on = false;
                    self.rx_next_at = u64::MAX;
                }
            }
            (Chip::C3 | Chip::S3, 0x24) => {
                // TX_UPDATE (bit 8) and reset bits (0, 1) are self-clearing on S3/C3.
                self.regs[idx] = val & !(1 << 8 | 1 << 1 | 1 << 0);
                if val & (1 << 0 | 1 << 1) != 0 {
                    self.tx_on = false;
                    self.tx_next_at = u64::MAX;
                }
                let want_tx = val & (1 << 2) != 0;
                if want_tx && self.tx_desc != 0 && !self.tx_on {
                    self.tx_on = true;
                    self.tx_next_at = now;
                } else if !want_tx {
                    self.tx_on = false;
                    self.tx_next_at = u64::MAX;
                }
            }
            _ => {
                if idx < self.regs.len() {
                    self.regs[idx] = val;
                }
            }
        }
    }

    /// Infer `(sample_rate_hz, bits_per_sample, channels)` from current I2S registers.
    pub fn format(&self, chip: Chip, rx: bool) -> (u32, u32, u32) {
        match chip {
            Chip::Esp32 => {
                let sr = self.regs[0xB0 / 4];
                let clkm = self.regs[0xAC / 4];
                let conf = self.regs[0x08 / 4];
                let fifo = self.regs[0x20 / 4];
                let chan = self.regs[0xA0 / 4];

                let bck_div = if rx { (sr >> 6) & 0x3F } else { sr & 0x3F }.max(1);
                let bits_reg = if rx { (sr >> 18) & 0x3F } else { (sr >> 12) & 0x3F };
                let fifo_mod = if rx { (fifo >> 16) & 7 } else { (fifo >> 13) & 7 };
                let bits = match fifo_mod {
                    2 | 3 => 32,
                    _ if bits_reg >= 24 => 32,
                    _ => 16,
                };
                let mono = (fifo_mod & 1 != 0)
                    || if rx {
                        (conf >> 15) & 1 != 0 || ((chan >> 3) & 3) != 0
                    } else {
                        (conf >> 14) & 1 != 0 || (chan & 7) != 0
                    };
                let channels = if mono { 1 } else { 2 };

                let div_num = (clkm & 0xFF).max(1) as f64;
                let div_b = ((clkm >> 8) & 0x3F) as f64;
                let div_a = ((clkm >> 14) & 0x3F) as f64;
                let denom = div_num + if div_a > 0.0 { div_b / div_a } else { 0.0 };
                let bclk = 160_000_000.0 / (denom * bck_div as f64);
                let slot_bits = if bits_reg >= 8 { bits_reg } else { bits };
                let rate = (bclk / (slot_bits as f64 * 2.0) + 0.5) as u32;
                (rate.clamp(4000, 96000), bits, channels)
            }
            Chip::C3 | Chip::S3 => {
                let conf = self.regs[(if rx { 0x20 } else { 0x24 }) / 4];
                let conf1 = self.regs[(if rx { 0x28 } else { 0x2C }) / 4];
                let clkm = self.regs[(if rx { 0x30 } else { 0x34 }) / 4];
                let div = self.regs[(if rx { 0x38 } else { 0x3C }) / 4];
                let tdm = self.regs[(if rx { 0x50 } else { 0x54 }) / 4];

                let bck_div = ((conf1 >> 7) & 0x3F) + 1;
                let bits_mod = ((conf1 >> 13) & 0x1F) + 1;
                let half_bits = ((conf1 >> 18) & 0x3F) + 1;
                let bits = if bits_mod > 16 { 32 } else { 16 };

                let active_slots = (tdm & 0xFFFF).count_ones();
                let mono = (conf >> 5) & 1 != 0 || active_slots == 1;
                let channels = if mono { 1 } else { 2 };

                let src_hz = match (clkm >> 27) & 3 {
                    1 => 40_000_000.0,
                    3 => 240_000_000.0,
                    _ => 160_000_000.0,
                };
                let div_num = (clkm & 0xFF).max(1) as f64;
                let z = (div & 0x1FF) as f64;
                let y = ((div >> 9) & 0x1FF) as f64;
                let x = ((div >> 18) & 0x1FF) as f64;
                let yn1 = (div >> 27) & 1 != 0;
                let frac = if z == 0.0 && y == 0.0 {
                    0.0
                } else {
                    let b = if yn1 { x * z + y } else { z };
                    let a = if yn1 { (x + 1.0) * z + y } else { x * z + y };
                    if a > 0.0 { b / a } else { 0.0 }
                };
                let bclk = src_hz / ((div_num + frac) * bck_div as f64);
                let rate = (bclk / (half_bits as f64 * 2.0) + 0.5) as u32;
                (rate.clamp(4000, 96000), bits, channels)
            }
        }
    }

    /// Cycles for `bytes` of PCM audio at the current sample rate & format.
    pub fn duration_cycles(&self, chip: Chip, rx: bool, bytes: usize) -> u64 {
        let (rate, bits, channels) = self.format(chip, rx);
        let bytes_per_sec = (rate as u64) * ((bits / 8) as u64) * (channels as u64);
        let cycles = (bytes as u64).saturating_mul(chip.hz()) / bytes_per_sec.max(1);
        cycles.max(chip.hz() / 2000) // floor at 0.5 ms so zero-length never spin-loops
    }

    /// Configured RX EOF byte count per descriptor.
    pub fn rx_eof_bytes(&self, chip: Chip) -> usize {
        match chip {
            Chip::Esp32 => {
                let words = self.regs[0x24 / 4] as usize;
                if words > 0 { words * 4 } else { 0 }
            }
            Chip::C3 | Chip::S3 => {
                // ESP32-S3/C3 I2S_RXEOF_NUM_REG is at 0x64 (in bytes, or 0x60 on older revs).
                let raw = self.regs[0x64 / 4] as usize;
                if raw > 0 { raw } else { self.regs[0x60 / 4] as usize }
            }
        }
    }
}
