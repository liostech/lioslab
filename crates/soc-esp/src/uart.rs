//! UART controllers. The register layout is shared by the whole family; only
//! bit positions differ.

use crate::Chip;
use lio_core::{Fifo, Pads};

const FULL: u32 = 1 << 0;
const TX_EMPTY: u32 = 1 << 1;
const TOUT: u32 = 1 << 8;
const TX_DONE: u32 = 1 << 14;

pub struct Uart {
    pub regs: [u32; 64],
    rx: Fifo<128>,
    tx: Fifo<128>,
    raw: u32,
    tx_at: u64,
    rx_at: u64,
    tout_at: u64,
    rd_addr: u32,
    wr_addr: u32,
    /// Edges seen, for measuring the speed of the line.
    edges: u32,
    /// When a change of the enabled interrupts reaches the CPU.
    ena_at: u64,
    /// When the last character has left the line.
    done_at: u64,
}

impl Uart {
    pub const fn new() -> Self {
        let mut regs = [0; 64];
        regs[0x14 / 4] = 0x2B6;
        regs[0x20 / 4] = 0x1C;
        regs[0x78 / 4] = 0x0370_1000;
        Uart {
            regs,
            rx: Fifo::new(),
            tx: Fifo::new(),
            raw: 0,
            tx_at: u64::MAX,
            rx_at: 0,
            tout_at: u64::MAX,
            rd_addr: 0,
            wr_addr: 0,
            edges: 0,
            ena_at: u64::MAX,
            done_at: u64::MAX,
        }
    }

    /// CPU cycles per 10-bit character.
    fn char_cycles(&self, chip: Chip) -> u64 {
        let d = self.regs[0x14 / 4];
        let (div, src) = if chip == Chip::Esp32 {
            ((d & 0xF_FFFF) as u64 * 16 + (d >> 20 & 0xF) as u64, 80_000_000)
        } else {
            let c = self.regs[0x78 / 4];
            let src = match c >> 20 & 3 {
                1 => 80_000_000,
                2 => 17_500_000,
                _ => 40_000_000,
            };
            ((d & 0xFFF) as u64 * 16 + (d >> 20 & 0xF) as u64, src / ((c >> 12 & 0xFF) as u64 + 1))
        };
        let bits = 10 + (self.regs[0x20 / 4] >> 4 & 3 == 3) as u64;
        (bits * div.max(16) * chip.hz() / (16 * src)).max(100)
    }

    fn thresholds(&self, chip: Chip) -> (usize, usize, bool) {
        let c = self.regs[0x24 / 4];
        match chip {
            Chip::Esp32 => ((c & 0x7F) as usize, (c >> 8 & 0x7F) as usize, c >> 31 != 0),
            Chip::C3 => ((c & 0x1FF) as usize, (c >> 9 & 0x1FF) as usize, c >> 21 & 1 != 0),
            Chip::S3 => ((c & 0x3FF) as usize, (c >> 10 & 0x3FF) as usize, c >> 23 & 1 != 0),
        }
    }

    fn levels(&mut self, chip: Chip) {
        let (full, empty, _) = self.thresholds(chip);
        if self.rx.len() >= full.max(1) {
            self.raw |= FULL;
        }
        if self.tx.len() < empty.max(1) {
            self.raw |= TX_EMPTY;
        }
    }

    pub fn irq(&mut self, chip: Chip) -> bool {
        self.levels(chip);
        self.ena_at == u64::MAX && self.raw & self.regs[0xC / 4] != 0
    }

    pub fn can_rx(&self) -> bool {
        self.rx.len() < 120
    }

    pub fn push_rx(&mut self, b: u8, now: u64, chip: Chip) {
        // Start bit, data and stop bit.
        let line = (b as u32) << 1 | 0x200;
        self.edges += ((line ^ line << 1) & 0x3FF).count_ones();
        self.rx.push(b);
        self.wr_addr = (self.wr_addr + 1) & 127;
        let c = self.char_cycles(chip);
        self.rx_at = now + c;
        self.tout_at = now + 2 * c;
    }

    /// When the next inbound character may be taken off the line.
    pub fn rx_ready(&self, now: u64) -> bool {
        now >= self.rx_at && self.can_rx()
    }

    pub fn rx_time(&self) -> u64 {
        self.rx_at
    }

    pub fn next_event(&self) -> u64 {
        self.tx_at.min(self.tout_at).min(self.ena_at).min(self.done_at)
    }

    pub fn service(&mut self, n: u32, now: u64, chip: Chip, pads: &mut Pads) {
        if now >= self.tx_at {
            if let Some(b) = self.tx.pop() {
                pads.uart_tx(n, b);
            }
            if self.tx.is_empty() {
                self.tx_at = u64::MAX;
                // The buffer is empty a little before the line is idle.
                self.done_at = now + self.char_cycles(chip) / 10;
            } else {
                self.tx_at += self.char_cycles(chip);
                if self.tx_at < now {
                    self.tx_at = now;
                }
            }
        }
        if now >= self.done_at {
            self.done_at = u64::MAX;
            self.raw |= TX_DONE;
        }
        if now >= self.ena_at {
            self.ena_at = u64::MAX;
        }
        if now >= self.tout_at {
            self.tout_at = u64::MAX;
            if self.thresholds(chip).2 && !self.rx.is_empty() {
                self.raw |= TOUT;
            }
        }
    }

    pub fn read(&mut self, off: usize, chip: Chip, peek: bool) -> u32 {
        match off {
            0x00 => {
                if peek {
                    return self.rx.peek().unwrap_or(0) as u32;
                }
                match self.rx.pop() {
                    Some(b) => {
                        self.rd_addr = (self.rd_addr + 1) & 127;
                        // "Full" goes away with its cause; the boot loaders count on it.
                        if self.rx.len() < self.thresholds(chip).0.max(1) {
                            self.raw &= !FULL;
                        }
                        b as u32
                    }
                    None => 0,
                }
            }
            0x04 => {
                self.levels(chip);
                self.raw
            }
            0x08 => {
                self.levels(chip);
                self.raw & self.regs[0xC / 4]
            }
            // Idle lines read high.
            0x1C => {
                let line = 0xE000_E000;
                let s = self.rx.len() as u32 | (self.tx.len() as u32) << 16;
                if chip == Chip::Esp32 { s } else { s | line }
            }
            // Who sends to us does so at 115200 baud; the boot loader's clock is 40 MHz.
            0x28 | 0x2C | 0x70 | 0x74 if chip != Chip::Esp32 || off < 0x70 => 40_000_000 / 115_200 - 1,
            0x30 => self.edges.min(0x3FF),
            0x60 if chip == Chip::Esp32 => (self.rd_addr << 2) | (self.wr_addr << 13),
            0x6C => 0,
            0x80 => self.regs[0x80 / 4] & !(1 << 31),
            o if o < 0x100 => self.regs[o / 4],
            _ => 0,
        }
    }

    pub fn write(&mut self, off: usize, val: u32, now: u64, chip: Chip) {
        match off {
            0x00 => {
                self.tx.push(val as u8);
                self.done_at = u64::MAX;
                if self.tx_at == u64::MAX {
                    self.tx_at = now + self.char_cycles(chip);
                }
            }
            // The C3's boot loader counts on a few instructions passing here.
            0x0C => {
                if val & !self.regs[0xC / 4] != 0 {
                    self.ena_at = now + chip.hz() / 10_000_000;
                }
                self.regs[0xC / 4] = val;
            }
            0x10 => self.raw &= !val,
            0x20 => {
                if chip != Chip::Esp32 && val & !self.regs[0x20 / 4] & 1 << 27 != 0 {
                    self.edges = 0;
                }
                self.regs[0x20 / 4] = val;
                if val & 1 << 17 != 0 {
                    self.rx.clear();
                    self.rd_addr = 0;
                    self.wr_addr = 0;
                }
                if val & 1 << 18 != 0 {
                    self.tx.clear();
                    self.tx_at = u64::MAX;
                }
            }
            0x18 if chip == Chip::Esp32 => {
                if val & !self.regs[0x18 / 4] & 1 != 0 {
                    self.edges = 0;
                }
                self.regs[0x18 / 4] = val;
            }
            o if o < 0x100 => self.regs[o / 4] = val,
            _ => {}
        }
    }
}

/// The USB serial/JTAG controller of the C3 and S3, as a plain byte pipe.
pub struct UsbSerial {
    rx: Fifo<64>,
    raw: u32,
    ena: u32,
}

impl UsbSerial {
    pub const fn new() -> Self {
        UsbSerial { rx: Fifo::new(), raw: 1 << 3, ena: 0 }
    }
    pub fn irq(&self) -> bool {
        self.raw & self.ena != 0
    }
    pub fn can_rx(&self) -> bool {
        !self.rx.is_full()
    }
    pub fn push_rx(&mut self, b: u8) {
        self.rx.push(b);
        self.raw |= 1 << 2;
    }
    pub fn read(&mut self, off: usize, peek: bool) -> u32 {
        match off {
            0x00 if peek => self.rx.peek().unwrap_or(0) as u32,
            0x00 => self.rx.pop().unwrap_or(0) as u32,
            0x04 => 2 | (!self.rx.is_empty() as u32) << 2,
            // Start-of-frame packets keep arriving from the host.
            0x08 => self.raw | 2,
            0x0C => (self.raw | 2) & self.ena,
            0x10 => self.ena,
            0x18 => 0x4200,
            _ => 0,
        }
    }
    pub fn write(&mut self, off: usize, val: u32, pads: &mut Pads) {
        match off {
            0x00 => pads.uart_tx(crate::USB_UART as u32, val as u8),
            0x04 if val & 1 != 0 => self.raw |= 1 << 3,
            0x10 => self.ena = val,
            0x14 => {
                self.raw &= !val;
                // The endpoint is drained instantly.
                if !self.rx.is_empty() {
                    self.raw |= 1 << 2;
                }
            }
            _ => {}
        }
    }
}
