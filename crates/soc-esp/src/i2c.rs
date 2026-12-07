//! I2C master. A command list is executed as soon as it is started; the
//! completion interrupt is delayed by the time the bus would have needed.

use crate::Chip;
use lio_core::*;

const RX_WM: u32 = 1 << 0;
const TX_WM: u32 = 1 << 1;
const END: u32 = 1 << 3;
const BYTE_DONE: u32 = 1 << 4;
const MASTER_DONE: u32 = 1 << 6;
const COMPLETE: u32 = 1 << 7;
const START: u32 = 1 << 9;
const NACK: u32 = 1 << 10;

pub struct I2c {
    regs: [u32; 64],
    tx: Fifo<32>,
    rx: Fifo<32>,
    raw: u32,
    done_at: u64,
    pending: u32,
    /// The next byte written is an address.
    addr_next: bool,
    nacked: bool,
    on_bus: bool,
}

impl I2c {
    pub const fn new() -> Self {
        I2c {
            regs: [0; 64],
            tx: Fifo::new(),
            rx: Fifo::new(),
            raw: 0,
            done_at: u64::MAX,
            pending: 0,
            addr_next: false,
            nacked: false,
            on_bus: false,
        }
    }

    fn levels(&mut self) {
        let f = self.regs[0x18 / 4];
        if self.rx.len() as u32 > f & 0x1F {
            self.raw |= RX_WM;
        } else {
            self.raw &= !RX_WM;
        }
        if (self.tx.len() as u32) < (f >> 5 & 0x1F) {
            self.raw |= TX_WM;
        } else {
            self.raw &= !TX_WM;
        }
    }

    pub fn irq(&mut self) -> bool {
        self.levels();
        self.raw & self.regs[0x28 / 4] != 0
    }
    pub fn next_event(&self) -> u64 {
        self.done_at
    }
    pub fn service(&mut self, now: u64) {
        if now >= self.done_at {
            self.done_at = u64::MAX;
            self.raw |= self.pending;
            self.pending = 0;
        }
    }

    fn bit_cycles(&self, chip: Chip) -> u64 {
        let lo = (self.regs[0] & 0x3FFF) as u64;
        let hi = (self.regs[0x38 / 4] & 0x1FF) as u64;
        let src = if chip == Chip::Esp32 {
            80_000_000
        } else {
            40_000_000 / ((self.regs[0x54 / 4] & 0xFF) as u64 + 1)
        };
        ((lo + hi + 2) * chip.hz() / src).clamp(200, 100_000)
    }

    fn run(&mut self, bus: u32, now: u64, chip: Chip, pads: &mut Pads) {
        // ESP32 numbers its opcodes differently from its successors.
        let op = |v: u32| {
            let o = v >> 11 & 7;
            if chip == Chip::Esp32 {
                match o {
                    0 => 6,
                    1 => 1,
                    2 => 3,
                    3 => 2,
                    _ => 4,
                }
            } else {
                o
            }
        };
        let mut bits = 1u64;
        let mut done = 0;
        self.raw |= START;
        let count = if chip == Chip::Esp32 { 16 } else { 8 };
        for i in 0..count {
            let slot = 0x58 / 4 + i;
            let c = self.regs[slot];
            let n = c & 0xFF;
            match op(c) {
                6 => {
                    self.addr_next = true;
                    self.on_bus = true;
                    self.nacked = false;
                    bits += 1;
                }
                1 => {
                    for _ in 0..n {
                        let Some(b) = self.tx.pop() else { break };
                        bits += 9;
                        let ack = if core::mem::take(&mut self.addr_next) {
                            pads.i2c(bus, I2C_START, b as u32)
                        } else if self.nacked {
                            0
                        } else {
                            pads.i2c(bus, I2C_WRITE, b as u32)
                        };
                        // ack_check compares against the expected level.
                        if c & 1 << 8 != 0 && (ack == 0) != (c >> 9 & 1 != 0) {
                            self.nacked = true;
                            done |= NACK;
                            break;
                        }
                    }
                }
                3 => {
                    for k in 0..n {
                        bits += 9;
                        let last_nack = c >> 10 & 1 != 0 && k + 1 == n;
                        let b = pads.i2c(bus, I2C_READ, !last_nack as u32);
                        self.rx.push(b as u8);
                    }
                }
                2 => {
                    if core::mem::take(&mut self.on_bus) {
                        pads.i2c(bus, I2C_STOP, 0);
                    }
                    bits += 1;
                    self.regs[slot] |= 1 << 31;
                    done |= COMPLETE | MASTER_DONE;
                    break;
                }
                4 => {
                    self.regs[slot] |= 1 << 31;
                    done |= END;
                    break;
                }
                _ => break,
            }
            self.regs[slot] |= 1 << 31;
            if done & NACK != 0 {
                if core::mem::take(&mut self.on_bus) {
                    pads.i2c(bus, I2C_STOP, 0);
                }
                done |= COMPLETE;
                break;
            }
        }
        self.pending |= done | BYTE_DONE;
        self.done_at = now + bits * self.bit_cycles(chip);
    }

    pub fn read(&mut self, off: usize, peek: bool) -> u32 {
        match off {
            0x08 => {
                (self.nacked as u32)
                    | ((self.done_at != u64::MAX) as u32) << 4
                    | (self.rx.len() as u32) << 8
                    | (self.tx.len() as u32) << 18
            }
            0x1C if peek => self.rx.peek().unwrap_or(0) as u32,
            0x1C => self.rx.pop().unwrap_or(0) as u32,
            0x20 => {
                self.levels();
                self.raw
            }
            0x2C => {
                self.levels();
                self.raw & self.regs[0x28 / 4]
            }
            o if o < 0x100 => self.regs[o / 4],
            _ => 0,
        }
    }

    pub fn write(&mut self, off: usize, val: u32, bus: u32, now: u64, chip: Chip, pads: &mut Pads) {
        match off {
            0x04 => {
                self.regs[1] = val & !(1 << 5 | 1 << 10 | 1 << 11);
                if val & 1 << 10 != 0 && chip != Chip::Esp32 {
                    self.abort(bus, pads);
                }
                if val & 1 << 5 != 0 {
                    self.run(bus, now, chip, pads);
                }
            }
            0x18 => {
                self.regs[0x18 / 4] = val;
                if val & 1 << 12 != 0 {
                    self.rx.clear();
                }
                if val & 1 << 13 != 0 {
                    self.tx.clear();
                }
            }
            0x1C => {
                self.tx.push(val as u8);
            }
            0x24 => self.raw &= !val,
            // Bus-clear request completes at once.
            0x80 if chip != Chip::Esp32 => self.regs[0x80 / 4] = val & !1,
            o if o < 0x100 => self.regs[o / 4] = val,
            _ => {}
        }
    }

    fn abort(&mut self, bus: u32, pads: &mut Pads) {
        if core::mem::take(&mut self.on_bus) {
            pads.i2c(bus, I2C_STOP, 0);
        }
        self.done_at = u64::MAX;
        self.pending = 0;
        self.addr_next = false;
    }
}
