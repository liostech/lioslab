//! The I2C master, with the event flags drivers step through.

use crate::{Soc, NEVER};
use lio_core::*;

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Idle,
    /// START requested, sent at `at`.
    Starting,
    /// SB is up, waiting for the address.
    Address,
    /// ADDR is up.
    Addressed,
    Transmit,
    Receive,
}

#[derive(Clone, Copy)]
pub struct I2c {
    cr1: u32,
    cr2: u32,
    oar1: u32,
    ccr: u32,
    trise: u32,
    sr1: u32,
    phase: Phase,
    slave: bool,
    transmitter: bool,
    /// SR1 was read since ADDR came up.
    pub(crate) sr1_read: bool,
    dr: u32,
    /// Second received byte, waiting behind DR.
    shift: Option<u8>,
    /// A byte is on the wire until `at`.
    busy: bool,
    queued: Option<u8>,
    first: bool,
    acked: bool,
    at: u64,
    bit: u64,
}

const SB: u32 = 1;
const ADDR: u32 = 2;
const BTF: u32 = 4;
const STOPF: u32 = 0x10;
const RXNE: u32 = 0x40;
const TXE: u32 = 0x80;
const AF: u32 = 0x400;

impl I2c {
    pub const fn new() -> I2c {
        I2c {
            cr1: 0,
            cr2: 0,
            oar1: 0,
            ccr: 0,
            trise: 2,
            sr1: 0,
            phase: Phase::Idle,
            slave: false,
            transmitter: false,
            sr1_read: false,
            dr: 0,
            shift: None,
            busy: false,
            queued: None,
            first: false,
            acked: false,
            at: NEVER,
            bit: 720,
        }
    }
    pub fn enabled(&self) -> bool {
        self.cr1 & 1 != 0
    }
    /// Event and error lines, as bits 0 and 1.
    pub fn irq(&self) -> u128 {
        let ev = self.sr1 & (SB | ADDR | BTF | STOPF) != 0 || self.cr2 & 0x400 != 0 && self.sr1 & (RXNE | TXE) != 0;
        (self.cr2 & 0x200 != 0 && ev) as u128 | ((self.cr2 & 0x100 != 0 && self.sr1 & AF != 0) as u128) << 1
    }
    pub fn next(&self) -> u64 {
        self.at
    }
    pub fn dma_tx(&self) -> bool {
        self.cr2 & 0x800 != 0 && self.phase == Phase::Transmit && self.sr1 & TXE != 0
    }
    pub fn dma_rx(&self) -> bool {
        self.cr2 & 0x800 != 0 && self.sr1 & RXNE != 0
    }
}

impl Soc {
    pub fn i2c_service(&mut self, n: usize) {
        let now = self.now;
        if now < self.i2c[n].at {
            return;
        }
        let d = &mut self.i2c[n];
        d.at = NEVER;
        match d.phase {
            Phase::Starting => {
                d.phase = Phase::Address;
                d.sr1 = d.sr1 & !(BTF | TXE | RXNE) | SB;
                d.cr1 &= !0x100;
                d.shift = None;
                d.queued = None;
            }
            Phase::Address => {
                // The address byte has gone out.
                let addr = d.dr;
                d.busy = false;
                let ok = self.pads.i2c(n as u32, I2C_START, addr) & 1 != 0;
                let d = &mut self.i2c[n];
                if ok {
                    d.phase = Phase::Addressed;
                    d.transmitter = addr & 1 == 0;
                    d.sr1 |= ADDR;
                    d.sr1_read = false;
                    // The first data byte may already wait in DR; TXE is up
                    // once the address phase ends.
                } else {
                    d.sr1 |= AF;
                }
            }
            Phase::Transmit if d.busy => {
                d.busy = false;
                let byte = d.dr;
                let ok = self.pads.i2c(n as u32, I2C_WRITE, byte) & 1 != 0;
                let d = &mut self.i2c[n];
                if !ok {
                    d.sr1 |= AF;
                } else if let Some(b) = d.queued.take() {
                    self.i2c_send(n, b);
                } else {
                    d.sr1 |= BTF | TXE;
                }
                self.i2c_pending(n);
            }
            Phase::Receive if d.busy => {
                d.busy = false;
                // POS moves the acknowledge bit to the second byte.
                d.acked = d.cr1 & 0x400 != 0 || (d.cr1 & 0x800 != 0 && d.first);
                d.first = false;
                let ack = d.acked as u32;
                let b = self.pads.i2c(n as u32, I2C_READ, ack) as u8;
                let d = &mut self.i2c[n];
                if d.sr1 & RXNE == 0 {
                    d.dr = b as u32;
                    d.sr1 |= RXNE;
                    self.i2c_receive_next(n);
                } else {
                    d.shift = Some(b);
                    d.sr1 |= BTF;
                }
                self.i2c_pending(n);
            }
            _ => {}
        }
    }

    fn i2c_send(&mut self, n: usize, b: u8) {
        let now = self.now;
        let d = &mut self.i2c[n];
        d.dr = b as u32;
        d.busy = true;
        d.at = now + 9 * d.bit;
        d.sr1 = d.sr1 & !BTF | TXE;
    }

    fn i2c_receive_next(&mut self, n: usize) {
        let now = self.now;
        let d = &mut self.i2c[n];
        if d.phase == Phase::Receive && !d.busy && d.shift.is_none() && d.acked && d.cr1 & 0x200 == 0 {
            d.busy = true;
            d.at = now + 9 * d.bit;
        }
    }

    /// STOP or repeated START requested while a byte was on the wire.
    fn i2c_pending(&mut self, n: usize) {
        let now = self.now;
        let d = &mut self.i2c[n];
        if d.busy || d.queued.is_some() {
            return;
        }
        if d.cr1 & 0x200 != 0 && d.phase != Phase::Starting {
            d.cr1 &= !0x200;
            if d.phase != Phase::Idle {
                d.phase = Phase::Idle;
                d.sr1 &= !(TXE | SB | ADDR) & if d.shift.is_none() { !BTF } else { !0 };
                self.pads.i2c(n as u32, I2C_STOP, 0);
            }
        }
        let d = &mut self.i2c[n];
        if d.cr1 & 0x100 != 0 && d.phase != Phase::Starting && d.phase != Phase::Address {
            d.phase = Phase::Starting;
            d.at = now + d.bit;
        }
    }

    pub fn i2c_read(&mut self, n: usize, off: u32) -> u32 {
        let d = &mut self.i2c[n];
        match off {
            0x00 => d.cr1,
            0x04 => d.cr2,
            0x08 => d.oar1,
            0x10 => {
                self.touched = true;
                let v = d.dr;
                if d.sr1 & RXNE != 0 {
                    d.sr1 &= !(RXNE | BTF);
                    if let Some(b) = d.shift.take() {
                        d.dr = b as u32;
                        d.sr1 |= RXNE;
                    }
                    self.i2c_receive_next(n);
                }
                v
            }
            0x14 => {
                d.sr1_read = true;
                d.sr1
            }
            0x18 => {
                self.touched = true;
                let busy = d.phase != Phase::Idle && d.phase != Phase::Starting;
                // SR2: bit 0 = MSL (master mode only), bit 1 = BUSY, bit 2 = TRA
                let v = ((busy && !d.slave) as u32) | ((busy as u32) << 1) | (((busy && d.transmitter) as u32) << 2);
                if d.sr1 & ADDR != 0 && d.sr1_read {
                    d.sr1 &= !ADDR;
                    if d.slave {
                        if d.transmitter {
                            d.sr1 |= TXE;
                        }
                    } else if d.transmitter {
                        d.phase = Phase::Transmit;
                        d.sr1 |= TXE;
                        if let Some(b) = d.queued.take() {
                            self.i2c_send(n, b);
                        }
                    } else {
                        d.phase = Phase::Receive;
                        d.first = true;
                        d.busy = true;
                        d.at = self.now + 9 * d.bit;
                    }
                }
                v
            }
            0x1C => d.ccr,
            0x20 => d.trise,
            _ => 0,
        }
    }

    pub fn i2c_write(&mut self, n: usize, off: u32, v: u32) {
        let pclk = self.pclk(1);
        let now = self.now;
        let d = &mut self.i2c[n];
        match off {
            0x00 => {
                if v & 0x8000 != 0 {
                    *d = I2c::new();
                    d.cr1 = 0x8000;
                    return self.all_pads();
                }
                let diff = d.cr1 ^ v;
                d.cr1 = v;
                if d.sr1_read && d.sr1 & STOPF != 0 {
                    d.sr1 &= !STOPF;
                }
                if v & 1 == 0 {
                    d.phase = Phase::Idle;
                    d.sr1 = 0;
                    d.at = NEVER;
                    d.busy = false;
                    d.cr1 &= !0x300;
                } else {
                    self.i2c_pending(n);
                }
                if diff & 1 != 0 {
                    self.all_pads();
                }
            }
            0x04 => d.cr2 = v,
            0x08 => d.oar1 = v,
            0x10 => {
                if d.slave {
                    d.dr = v & 0xFF;
                    d.sr1 &= !TXE;
                } else {
                    match d.phase {
                        Phase::Address if d.sr1 & SB != 0 => {
                            d.sr1 &= !SB;
                            d.dr = v & 0xFF;
                            d.busy = true;
                            d.at = now + 9 * d.bit;
                        }
                        Phase::Addressed => {
                            d.queued = Some(v as u8);
                            d.sr1 &= !TXE;
                        }
                        Phase::Transmit => {
                            if d.busy {
                                d.queued = Some(v as u8);
                                d.sr1 &= !(TXE | BTF);
                            } else {
                                self.i2c_send(n, v as u8);
                            }
                        }
                        _ => {
                            d.dr = v & 0xFF;
                        }
                    }
                }
            }
            0x14 => d.sr1 &= v | 0xFF,
            0x1C => {
                d.ccr = v;
                let k = match (v >> 15 & 1, v >> 14 & 1) {
                    (0, _) => 2,
                    (_, 0) => 3,
                    _ => 25,
                };
                d.bit = ((v as u64 & 0xFFF) * k * pclk >> 16).max(10);
            }
            0x20 => d.trise = v,
            _ => {}
        }
    }

    pub fn i2c_slave_op(&mut self, n: usize, op: u32, arg: u32) -> u32 {
        let Some(d) = self.i2c.get_mut(n) else { return 0xFFFF_FFFF };
        // PE (bit 0) must be enabled.
        if d.cr1 & 1 == 0 {
            return 0xFFFF_FFFF;
        }
        self.touched = true;
        self.epoch += 1;
        match op {
            I2C_START => {
                // ACK (bit 10) must be set to acknowledge own 7-bit address in OAR1[7:1].
                if d.cr1 & 0x400 == 0 {
                    return 0xFFFF_FFFF;
                }
                let addr = (arg >> 1) & 0x7F;
                let own = (d.oar1 >> 1) & 0x7F;
                if addr != own {
                    return 0xFFFF_FFFF;
                }
                d.slave = true;
                d.transmitter = arg & 1 != 0;
                d.phase = if d.transmitter { Phase::Transmit } else { Phase::Receive };
                d.sr1 |= ADDR;
                if d.transmitter {
                    d.sr1 |= TXE;
                }
                d.sr1_read = false;
                1
            }
            I2C_WRITE => {
                if d.phase != Phase::Receive {
                    return 0xFFFF_FFFF;
                }
                d.dr = arg & 0xFF;
                d.sr1 |= RXNE;
                (d.cr1 & 0x400 != 0) as u32
            }
            I2C_READ => {
                if d.phase != Phase::Transmit {
                    return 0xFFFF_FFFF;
                }
                let out = d.dr & 0xFF;
                d.sr1 |= TXE;
                if arg == 0 {
                    d.sr1 |= AF;
                }
                out
            }
            I2C_STOP => {
                if d.phase == Phase::Idle {
                    return 0xFFFF_FFFF;
                }
                d.slave = false;
                d.phase = Phase::Idle;
                d.sr1 |= STOPF;
                0
            }
            _ => 0xFFFF_FFFF,
        }
    }
}
