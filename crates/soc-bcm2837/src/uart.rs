//! The PL011 (UART 0) and the mini UART (UART 1).

use crate::{Soc, CLOCK_HZ, CYCLES_US, NEVER};
use lio_core::Fifo;

pub struct Pl011 {
    rx: Fifo<1024>,
    /// When the transmitter has sent everything.
    idle_at: u64,
    cr: u32,
    ibrd: u32,
    fbrd: u32,
    lcrh: u32,
    ifls: u32,
    imsc: u32,
    ris: u32,
    /// The transmit interrupt is owed once the FIFO drains.
    tx_owed: bool,
}

impl Pl011 {
    pub const fn new() -> Pl011 {
        Pl011 {
            rx: Fifo::new(),
            idle_at: 0,
            cr: 0x300,
            ibrd: 26,
            fbrd: 3,
            lcrh: 0,
            ifls: 0x12,
            imsc: 0,
            ris: 0,
            tx_owed: false,
        }
    }

    pub fn receive(&mut self, b: u8) {
        if self.cr & 0x201 == 0x201 {
            self.rx.push(b);
            // Receive, or receive timeout for less than a FIFO level.
            self.ris |= if self.lcrh & 0x10 == 0 || self.rx.len() >= 8 { 0x10 } else { 0x40 };
        }
    }

    fn byte_time(&self) -> u64 {
        // 48 MHz clock, 16x oversampling, 10 bits.
        let div = ((self.ibrd as u64) << 6 | self.fbrd as u64).max(64);
        10 * div * 16 * CLOCK_HZ / 64 / 48_000_000
    }

    /// When the number of queued bytes next changes.
    pub fn change(&self, now: u64) -> u64 {
        let t = self.byte_time();
        let queued = self.idle_at.saturating_sub(now).div_ceil(t);
        if queued == 0 { NEVER } else { self.idle_at - (queued - 1) * t }
    }

    pub fn event(&self, now: u64) -> u64 {
        if self.tx_owed && self.imsc & 0x20 != 0 { self.idle_at.max(now + 1) } else { NEVER }
    }

    fn pending(&self, now: u64) -> u32 {
        self.ris | if self.tx_owed && now >= self.idle_at { 0x20 } else { 0 }
    }

    pub fn irq(&self, now: u64) -> bool {
        self.pending(now) & self.imsc != 0
    }
}

pub struct Mini {
    rx: Fifo<1024>,
    idle_at: u64,
    enabled: bool,
    ier: u32,
    lcr: u32,
    mcr: u32,
    cntl: u32,
    baud: u32,
    scratch: u32,
}

impl Mini {
    pub const fn new() -> Mini {
        Mini {
            rx: Fifo::new(),
            idle_at: 0,
            enabled: false,
            ier: 0,
            lcr: 0,
            mcr: 0,
            cntl: 3,
            baud: 270,
            scratch: 0,
        }
    }

    pub fn receive(&mut self, b: u8) {
        if self.enabled && self.cntl & 1 != 0 {
            self.rx.push(b);
        }
    }

    fn byte_time(&self) -> u64 {
        // 250 MHz core clock, 8x oversampling.
        10 * 8 * (self.baud as u64 + 1) * CLOCK_HZ / 250_000_000
    }

    /// When the number of queued bytes next changes.
    pub fn change(&self, now: u64) -> u64 {
        let t = self.byte_time();
        let queued = self.idle_at.saturating_sub(now).div_ceil(t);
        if queued == 0 { NEVER } else { self.idle_at - (queued - 1) * t }
    }

    pub fn event(&self, now: u64) -> u64 {
        if self.ier & 2 != 0 && now < self.idle_at { self.idle_at } else { NEVER }
    }

    pub fn irq(&self, now: u64) -> bool {
        self.enabled && (self.ier & 1 != 0 && !self.rx.is_empty() || self.ier & 2 != 0 && now >= self.idle_at)
    }
}

impl Soc {
    /// The PL011 is on GPIO 32 and 33, where the Bluetooth chip is.
    fn bt_wired(&self) -> bool {
        self.gpio.fsel[3] >> 6 & 0x3F == 0x3F
    }

    /// Bytes from the Bluetooth chip; when there is more.
    pub fn bt_service(&mut self) -> u64 {
        if !self.bt_wired() {
            return NEVER;
        }
        let host = self.pads.host;
        self.bt.poll(self.now / CYCLES_US, &host);
        // Request to send is honoured: no more than the FIFO holds.
        while self.now >= self.bt_at && self.uart.rx.len() < 16 {
            let Some(b) = self.bt.pop() else {
                self.bt_at = NEVER;
                break;
            };
            self.uart.receive(b);
            self.bt_at = self.now + self.uart.byte_time();
        }
        if self.bt.waiting() && self.bt_at == NEVER {
            self.bt_at = self.now + 1;
        }
        let byte = if self.uart.rx.len() < 16 { self.bt_at } else { NEVER };
        byte.max(self.now + 1).min(self.bt.next().saturating_mul(CYCLES_US))
    }

    pub fn uart_read(&mut self, off: u32) -> u32 {
        let now = self.now;
        let u = &mut self.uart;
        match off {
            0x00 => {
                let b = u.rx.pop().unwrap_or(0);
                if u.rx.is_empty() {
                    u.ris &= !0x50;
                }
                b as u32
            }
            0x18 => {
                let queued = u.idle_at.saturating_sub(now).div_ceil(u.byte_time());
                let depth = if u.lcrh & 0x10 != 0 { 17 } else { 2 };
                (u.rx.is_empty() as u32) << 4
                    | (queued <= 1) as u32 * 0x80
                    | (queued >= depth) as u32 * 0x20
                    | (queued > 0) as u32 * 8
                    | (u.rx.len() >= 16) as u32 * 0x40
            }
            0x24 => u.ibrd,
            0x28 => u.fbrd,
            0x2C => u.lcrh,
            0x30 => u.cr,
            0x34 => u.ifls,
            0x38 => u.imsc,
            0x3C => u.pending(now),
            0x40 => u.pending(now) & u.imsc,
            0xFE0 => 0x11,
            0xFE4 => 0x10,
            0xFE8 => 0x34,
            0xFF0 => 0x0D,
            0xFF4 => 0xF0,
            0xFF8 => 0x05,
            0xFFC => 0xB1,
            _ => 0,
        }
    }

    pub fn uart_write(&mut self, off: u32, v: u32) {
        let now = self.now;
        let u = &mut self.uart;
        match off {
            0x00 => {
                if u.cr & 0x101 == 0x101 {
                    u.idle_at = u.idle_at.max(now) + u.byte_time();
                    u.tx_owed = true;
                    if u.cr & 0x80 != 0 {
                        u.receive(v as u8);
                    } else if self.bt_wired() {
                        let host = self.pads.host;
                        self.bt.put(v as u8, now / CYCLES_US, &host);
                        self.bt_at = self.bt_at.max(now + 1);
                    } else {
                        self.pads.uart_tx(0, v as u8);
                    }
                }
            }
            0x24 => u.ibrd = v & 0xFFFF,
            0x28 => u.fbrd = v & 63,
            0x2C => u.lcrh = v & 0xFF,
            0x30 => u.cr = v & 0xFFFF,
            0x34 => u.ifls = v & 63,
            0x38 => u.imsc = v & 0x7FF,
            0x44 => {
                u.ris &= !v;
                if v & 0x20 != 0 && now >= u.idle_at {
                    u.tx_owed = false;
                }
            }
            _ => {}
        }
    }

    pub fn mini_read(&mut self, off: u32) -> u32 {
        let now = self.now;
        let m = &mut self.mini;
        match off {
            0x00 => m.irq(now) as u32,
            0x04 => m.enabled as u32,
            0x40 => {
                if m.lcr & 0x80 != 0 {
                    return m.baud & 0xFF;
                }
                m.rx.pop().unwrap_or(0) as u32
            }
            0x44 => if m.lcr & 0x80 != 0 { m.baud >> 8 } else { m.ier },
            0x48 => {
                let id = if m.ier & 1 != 0 && !m.rx.is_empty() {
                    4
                } else if m.ier & 2 != 0 && now >= m.idle_at {
                    2
                } else {
                    1
                };
                0xC0 | id
            }
            0x4C => m.lcr,
            0x50 => m.mcr,
            0x54 => {
                let queued = m.idle_at.saturating_sub(now).div_ceil(m.byte_time());
                !m.rx.is_empty() as u32 | (queued < 8) as u32 * 0x20 | (queued == 0) as u32 * 0x40
            }
            0x58 => 0x20,
            0x5C => m.scratch,
            0x60 => m.cntl,
            0x64 => {
                let queued = m.idle_at.saturating_sub(now).div_ceil(m.byte_time()).min(8) as u32;
                let have = m.rx.len().min(8) as u32;
                (have > 0) as u32
                    | (queued < 8) as u32 * 2
                    | 4
                    | (queued == 0) as u32 * 8
                    | (queued == 0) as u32 * 0x300
                    | have << 16
                    | queued << 24
            }
            0x68 => m.baud,
            _ => 0,
        }
    }

    pub fn mini_write(&mut self, off: u32, v: u32) {
        let now = self.now;
        let m = &mut self.mini;
        match off {
            0x04 => m.enabled = v & 1 != 0,
            0x40 => {
                if m.lcr & 0x80 != 0 {
                    m.baud = m.baud & !0xFF | v & 0xFF;
                } else if m.enabled && m.cntl & 2 != 0 {
                    m.idle_at = m.idle_at.max(now) + m.byte_time();
                    self.pads.uart_tx(1, v as u8);
                }
            }
            0x44 => {
                if m.lcr & 0x80 != 0 {
                    m.baud = m.baud & 0xFF | (v & 0xFF) << 8;
                } else {
                    m.ier = v & 0xF;
                }
            }
            0x48 => {
                if v & 2 != 0 {
                    m.rx.clear();
                }
            }
            0x4C => m.lcr = v & 0xFF,
            0x50 => m.mcr = v & 2,
            0x5C => m.scratch = v & 0xFF,
            0x60 => m.cntl = v & 0xFF,
            0x68 => m.baud = v & 0xFFFF,
            _ => {}
        }
    }
}
