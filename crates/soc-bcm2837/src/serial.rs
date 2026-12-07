//! SPI0 and the two BSC (I2C) masters on the header.

use crate::{Soc, CLOCK_HZ, NEVER};
use lio_core::*;

pub struct Spi {
    cs: u32,
    clk: u32,
    dlen: u32,
    rx: Fifo<64>,
    idle_at: u64,
}

impl Spi {
    pub const fn new() -> Spi {
        Spi { cs: 0, clk: 0, dlen: 0, rx: Fifo::new(), idle_at: 0 }
    }

    pub fn selected(&self, n: u32) -> bool {
        self.cs & 0x80 != 0 && self.cs & 3 == n
    }

    fn byte_time(&self) -> u64 {
        let div = if self.clk == 0 { 65536 } else { (self.clk & !1).max(2) as u64 };
        8 * div * CLOCK_HZ / 250_000_000
    }

    fn status(&self, now: u64) -> u32 {
        let done = self.cs & 0x80 != 0 && now >= self.idle_at;
        let n = self.rx.len();
        self.cs
            | (done as u32) << 16
            | ((n > 0) as u32) << 17
            | ((n < 64) as u32) << 18
            | ((n >= 48) as u32) << 19
            | ((n >= 64) as u32) << 20
    }

    pub fn change(&self, now: u64) -> u64 {
        if now < self.idle_at { self.idle_at } else { NEVER }
    }

    pub fn event(&self, now: u64) -> u64 {
        if self.cs & 0x280 == 0x280 && now < self.idle_at { self.idle_at } else { NEVER }
    }

    pub fn irq(&self, now: u64) -> bool {
        let s = self.status(now);
        s & 0x200 != 0 && s >> 16 & 1 != 0 || s & 0x400 != 0 && s >> 19 & 1 != 0
    }
}

pub struct Bsc {
    c: u32,
    s: u32,
    dlen: u32,
    addr: u32,
    div: u32,
    fifo: Fifo<16>,
    left: u32,
    active: bool,
    read: bool,
    done_at: u64,
}

impl Bsc {
    pub const fn new() -> Bsc {
        Bsc {
            c: 0,
            s: 0,
            dlen: 0,
            addr: 0,
            div: 0x5DC,
            fifo: Fifo::new(),
            left: 0,
            active: false,
            read: false,
            done_at: 0,
        }
    }

    fn byte_time(&self) -> u64 {
        // 150 MHz core clock.
        9 * (if self.div == 0 { 32768 } else { self.div as u64 }) * CLOCK_HZ / 150_000_000
    }

    fn status(&self, now: u64) -> u32 {
        let busy = self.active || now < self.done_at;
        let n = self.fifo.len() as u32;
        let (tx, rx) = (!self.read, self.read);
        busy as u32
            | (self.s & 2) * (!busy as u32)
            | (self.active && tx && n < 12) as u32 * 4
            | (self.active && rx && n >= 12) as u32 * 8
            | (n < 16) as u32 * 0x10
            | (n > 0) as u32 * 0x20
            | (n == 0) as u32 * 0x40
            | (n == 16) as u32 * 0x80
            | self.s & 0x300
    }

    pub fn change(&self, now: u64) -> u64 {
        if now < self.done_at { self.done_at } else { NEVER }
    }

    pub fn event(&self, now: u64) -> u64 {
        if self.c & 0x700 != 0 && now < self.done_at { self.done_at } else { NEVER }
    }

    pub fn irq(&self, now: u64) -> bool {
        let s = self.status(now);
        self.c & 0x8000 != 0
            && (self.c & 0x100 != 0 && s & 2 != 0 || self.c & 0x200 != 0 && s & 4 != 0 || self.c & 0x400 != 0 && s & 8 != 0)
    }
}

impl Soc {
    pub fn spi_read(&mut self, off: u32) -> u32 {
        match off {
            0x00 => self.spi.status(self.now),
            0x04 => {
                // 32-bit access is only special in DMA mode.
                self.spi.rx.pop().unwrap_or(0) as u32
            }
            0x08 => self.spi.clk,
            0x0C => self.spi.dlen,
            _ => 0,
        }
    }

    pub fn spi_write(&mut self, off: u32, v: u32) {
        match off {
            0x00 => {
                if v & 0x20 != 0 {
                    self.spi.rx.clear();
                }
                self.spi.cs = v & 0x03E0_7FCF & !0x30;
                self.pad_update(7);
                self.pad_update(8);
            }
            0x04 => {
                if self.spi.cs & 0x80 != 0 && !self.spi.rx.is_full() {
                    self.spi.idle_at = self.spi.idle_at.max(self.now) + self.spi.byte_time();
                    let r = self.pads.spi(0, v & 0xFF, 8);
                    self.spi.rx.push(r as u8);
                }
            }
            0x08 => self.spi.clk = v & 0xFFFF,
            0x0C => self.spi.dlen = v & 0xFFFF,
            _ => {}
        }
    }

    pub fn bsc_read(&mut self, n: usize, off: u32) -> u32 {
        match off {
            0x00 => self.i2c[n].c,
            0x04 => self.i2c[n].status(self.now),
            0x08 => self.i2c[n].left,
            0x0C => self.i2c[n].addr,
            0x10 => {
                let b = self.i2c[n].fifo.pop().unwrap_or(0);
                self.bsc_move(n);
                b as u32
            }
            0x14 => self.i2c[n].div,
            0x18 => 0x0030_0030,
            0x1C => 0x40,
            _ => 0,
        }
    }

    pub fn bsc_write(&mut self, n: usize, off: u32, v: u32) {
        match off {
            0x00 => {
                if v & 0x30 != 0 {
                    self.i2c[n].fifo.clear();
                }
                self.i2c[n].c = v & 0x8701;
                if v & 0x8080 == 0x8080 {
                    let (now, b) = (self.now, &mut self.i2c[n]);
                    b.read = v & 1 != 0;
                    b.left = b.dlen;
                    b.done_at = b.done_at.max(now) + b.byte_time();
                    let addr = b.addr << 1 | v & 1;
                    if self.pads.i2c(n as u32, I2C_START, addr) & 1 == 0 {
                        self.pads.i2c(n as u32, I2C_STOP, 0);
                        let b = &mut self.i2c[n];
                        b.s |= 0x102;
                        b.active = false;
                    } else {
                        self.i2c[n].active = true;
                        self.bsc_move(n);
                    }
                }
            }
            0x04 => self.i2c[n].s &= !(v & 0x302),
            0x08 => self.i2c[n].dlen = v & 0xFFFF,
            0x0C => self.i2c[n].addr = v & 0x7F,
            0x10 => {
                self.i2c[n].fifo.push(v as u8);
                self.bsc_move(n);
            }
            0x14 => self.i2c[n].div = v & 0xFFFE,
            _ => {}
        }
    }

    /// Move bytes between the FIFO and the bus as far as possible.
    fn bsc_move(&mut self, n: usize) {
        while self.i2c[n].active {
            let b = &mut self.i2c[n];
            if b.left == 0 {
                b.active = false;
                b.s |= 2;
                self.pads.i2c(n as u32, I2C_STOP, 0);
                return;
            }
            if b.read {
                if b.fifo.is_full() {
                    return;
                }
                let more = b.left > 1;
                let byte = self.pads.i2c(n as u32, I2C_READ, more as u32) as u8;
                self.i2c[n].fifo.push(byte);
            } else {
                let Some(byte) = b.fifo.pop() else { return };
                if self.pads.i2c(n as u32, I2C_WRITE, byte as u32) & 1 == 0 {
                    let b = &mut self.i2c[n];
                    b.s |= 0x102;
                    b.active = false;
                    self.pads.i2c(n as u32, I2C_STOP, 0);
                    return;
                }
            }
            let b = &mut self.i2c[n];
            b.left -= 1;
            b.done_at += b.byte_time();
        }
    }
}
