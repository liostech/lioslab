//! UART (PL011), SPI (PL022) and I2C (DW_apb_i2c) blocks. clk_peri is taken to
//! equal clk_sys.

use lio_core::*;

pub const NEVER: u64 = u64::MAX;

// ---------------------------------------------------------------------- UART

pub struct Uart {
    tx: Fifo<32>,
    rx: Fifo<32>,
    pub queue: Fifo<1024>,
    shift: Option<u8>,
    tx_at: u64,
    rx_at: u64,
    rx_timeout: u64,
    ibrd: u32,
    fbrd: u32,
    lcr_h: u32,
    cr: u32,
    ifls: u32,
    imsc: u32,
    dmacr: u32,
    ris: u32,
}

const U_RX: u32 = 1 << 4;
const U_TX: u32 = 1 << 5;
const U_RT: u32 = 1 << 6;

impl Uart {
    pub const fn new() -> Self {
        Uart {
            tx: Fifo::new(),
            rx: Fifo::new(),
            queue: Fifo::new(),
            shift: None,
            tx_at: NEVER,
            rx_at: NEVER,
            rx_timeout: NEVER,
            ibrd: 0,
            fbrd: 0,
            lcr_h: 0,
            cr: 0x300,
            ifls: 0x12,
            imsc: 0,
            dmacr: 0,
            ris: 0,
        }
    }

    fn fifo_on(&self) -> bool {
        self.lcr_h & 0x10 != 0
    }
    fn depth(&self) -> usize {
        if self.fifo_on() { 32 } else { 1 }
    }
    fn frame(&self) -> u64 {
        let bits = 2 + 5 + ((self.lcr_h >> 5) & 3) + ((self.lcr_h >> 3) & 1) + ((self.lcr_h >> 1) & 1);
        let div64 = (self.ibrd as u64) * 64 + self.fbrd as u64;
        (div64 * 16 * bits as u64 / 64).max(16)
    }
    fn level(sel: u32) -> usize {
        [4, 8, 16, 24, 28, 28, 28, 28][(sel & 7) as usize]
    }

    pub fn next(&self) -> u64 {
        self.tx_at.min(self.rx_at).min(self.rx_timeout)
    }

    pub fn feed(&mut self, byte: u8, now: u64) {
        self.queue.push(byte);
        if self.rx_at == NEVER {
            self.rx_at = now + self.frame();
        }
    }

    fn start_tx(&mut self, now: u64) {
        if self.shift.is_none() {
            if let Some(b) = self.tx.pop() {
                self.shift = Some(b);
                self.tx_at = now + self.frame();
            }
        }
    }

    fn update_tx_int(&mut self) {
        let mark = if self.fifo_on() { 32 - Self::level(self.ifls) } else { 0 };
        if self.tx.len() <= mark {
            self.ris |= U_TX;
        } else {
            self.ris &= !U_TX;
        }
    }

    fn update_rx_int(&mut self) {
        let mark = if self.fifo_on() { Self::level(self.ifls >> 3) } else { 1 };
        if self.rx.len() >= mark {
            self.ris |= U_RX;
        } else {
            self.ris &= !U_RX;
        }
    }

    pub fn service(&mut self, idx: u32, now: u64, pads: &mut Pads) {
        if self.tx_at <= now {
            let at = self.tx_at;
            self.tx_at = NEVER;
            if let Some(b) = self.shift.take() {
                pads.uart_tx(idx, b);
            }
            self.start_tx(at);
            self.update_tx_int();
        }
        if self.rx_at <= now {
            self.rx_at = NEVER;
            if self.cr & 0x201 == 0x201 {
                if self.rx.len() < self.depth() {
                    if let Some(b) = self.queue.pop() {
                        self.rx.push(b);
                        self.rx_timeout = now + self.frame() * 4;
                    }
                }
            } else {
                self.queue.clear();
            }
            self.update_rx_int();
            if !self.queue.is_empty() && self.rx.len() < self.depth() {
                self.rx_at = now + self.frame();
            }
        }
        if self.rx_timeout <= now {
            self.rx_timeout = NEVER;
            if !self.rx.is_empty() {
                self.ris |= U_RT;
            }
        }
    }

    pub fn irq(&self) -> bool {
        self.ris & self.imsc != 0
    }
    pub fn dreq_tx(&self) -> bool {
        self.dmacr & 2 != 0 && self.tx.len() < self.depth()
    }
    pub fn dreq_rx(&self) -> bool {
        self.dmacr & 1 != 0 && !self.rx.is_empty()
    }

    pub fn read(&mut self, off: usize, peek: bool, now: u64) -> u32 {
        match off {
            0x00 => {
                if peek {
                    return self.rx.peek().unwrap_or(0) as u32;
                }
                let b = self.rx.pop().unwrap_or(0);
                self.update_rx_int();
                if self.rx.is_empty() {
                    self.ris &= !U_RT;
                    self.rx_timeout = NEVER;
                }
                if !self.queue.is_empty() && self.rx_at == NEVER {
                    self.rx_at = now + self.frame();
                }
                b as u32
            }
            0x18 => {
                ((self.tx.is_empty() as u32) << 7)
                    | (((self.rx.len() >= self.depth()) as u32) << 6)
                    | (((self.tx.len() >= self.depth()) as u32) << 5)
                    | ((self.rx.is_empty() as u32) << 4)
                    | ((self.shift.is_some() as u32) << 3)
            }
            0x24 => self.ibrd,
            0x28 => self.fbrd,
            0x2C => self.lcr_h,
            0x30 => self.cr,
            0x34 => self.ifls,
            0x38 => self.imsc,
            0x3C => self.ris,
            0x40 => self.ris & self.imsc,
            0x48 => self.dmacr,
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

    pub fn write(&mut self, off: usize, val: u32, now: u64) {
        match off {
            0x00 => {
                if self.tx.len() < self.depth() {
                    self.tx.push(val as u8);
                }
                self.start_tx(now);
                self.update_tx_int();
            }
            0x24 => self.ibrd = val & 0xFFFF,
            0x28 => self.fbrd = val & 0x3F,
            0x2C => {
                self.lcr_h = val & 0xFF;
            }
            0x30 => self.cr = val,
            0x34 => {
                self.ifls = val;
                self.update_rx_int();
            }
            0x38 => self.imsc = val & 0x7FF,
            0x44 => self.ris &= !val,
            0x48 => self.dmacr = val,
            _ => {}
        }
    }
}

// ----------------------------------------------------------------------- SPI

#[derive(Clone, Copy)]
struct Fifo16 {
    buf: [u16; 8],
    head: usize,
    len: usize,
}

impl Fifo16 {
    const fn new() -> Self {
        Fifo16 { buf: [0; 8], head: 0, len: 0 }
    }
    fn push(&mut self, v: u16) {
        if self.len < 8 {
            self.buf[(self.head + self.len) & 7] = v;
            self.len += 1;
        }
    }
    fn pop(&mut self) -> Option<u16> {
        if self.len == 0 {
            return None;
        }
        let v = self.buf[self.head];
        self.head = (self.head + 1) & 7;
        self.len -= 1;
        Some(v)
    }
}

pub struct Spi {
    cr0: u32,
    cr1: u32,
    cpsr: u32,
    imsc: u32,
    dmacr: u32,
    ris: u32,
    tx: Fifo16,
    rx: Fifo16,
    shift: Option<u16>,
    at: u64,
}

impl Spi {
    pub const fn new() -> Self {
        Spi {
            cr0: 0,
            cr1: 0,
            cpsr: 0,
            imsc: 0,
            dmacr: 0,
            ris: 0,
            tx: Fifo16::new(),
            rx: Fifo16::new(),
            shift: None,
            at: NEVER,
        }
    }
    fn bits(&self) -> u32 {
        (self.cr0 & 0xF) + 1
    }
    fn frame(&self) -> u64 {
        let scr = ((self.cr0 >> 8) & 0xFF) as u64 + 1;
        (self.cpsr.max(2) as u64 * scr * self.bits() as u64).max(8)
    }
    pub fn next(&self) -> u64 {
        self.at
    }
    fn start(&mut self, idx: u32, now: u64, pads: &mut Pads) {
        // SSE=1 (bit 1) and MS=0 (bit 2 clear = master mode)
        if self.cr1 & 6 != 2 || self.shift.is_some() {
            return;
        }
        if let Some(v) = self.tx.pop() {
            // The exchange happens now; its result becomes visible at `at`.
            let r = if self.cr1 & 1 != 0 { v as u32 } else { pads.spi(idx, v as u32, self.bits()) };
            self.shift = Some((r & mask(self.bits())) as u16);
            self.at = now + self.frame();
        }
    }
    pub fn service(&mut self, idx: u32, now: u64, pads: &mut Pads) {
        while self.at <= now {
            let at = self.at;
            self.at = NEVER;
            if let Some(v) = self.shift.take() {
                if self.rx.len == 8 {
                    self.ris |= 1;
                }
                self.rx.push(v);
            }
            self.start(idx, at, pads);
        }
    }
    fn raw(&self) -> u32 {
        self.ris
            | ((self.rx.len > 0) as u32) << 1
            | ((self.rx.len >= 4) as u32) << 2
            | ((self.tx.len <= 4) as u32) << 3
    }
    pub fn irq(&self) -> bool {
        self.raw() & self.imsc != 0
    }
    pub fn dreq_tx(&self) -> bool {
        self.dmacr & 2 != 0 && self.tx.len < 8
    }
    pub fn dreq_rx(&self) -> bool {
        self.dmacr & 1 != 0 && self.rx.len > 0
    }
    pub fn read(&mut self, off: usize, peek: bool) -> u32 {
        match off {
            0x00 => self.cr0,
            0x04 => self.cr1,
            0x08 => {
                if peek {
                    self.rx.buf[self.rx.head] as u32
                } else {
                    self.rx.pop().unwrap_or(0) as u32
                }
            }
            0x0C => {
                (self.tx.len == 0) as u32
                    | ((self.tx.len < 8) as u32) << 1
                    | ((self.rx.len > 0) as u32) << 2
                    | ((self.rx.len == 8) as u32) << 3
                    | ((self.shift.is_some() || self.tx.len > 0) as u32) << 4
            }
            0x10 => self.cpsr,
            0x14 => self.imsc,
            0x18 => self.raw(),
            0x1C => self.raw() & self.imsc,
            0x24 => self.dmacr,
            _ => 0,
        }
    }
    pub fn write(&mut self, idx: u32, off: usize, val: u32, now: u64, pads: &mut Pads) {
        match off {
            0x00 => self.cr0 = val & 0xFFFF,
            0x04 => {
                self.cr1 = val;
                self.start(idx, now, pads);
            }
            0x08 => {
                self.tx.push(val as u16);
                self.start(idx, now, pads);
            }
            0x10 => self.cpsr = val & 0xFF,
            0x14 => self.imsc = val & 0xF,
            0x20 => self.ris &= !val,
            0x24 => self.dmacr = val,
            _ => {}
        }
    }
    pub fn slave_xfer(&mut self, mosi: u32, _bits: u32) -> u32 {
        // SSE=1 (bit 1) and MS=1 (bit 2 = slave mode)
        if self.cr1 & 6 != 6 {
            return 0xFFFF_FFFF;
        }
        let m = mask(self.bits());
        let out = self.tx.pop().unwrap_or(0) as u32 & m;
        if self.rx.len == 8 {
            self.ris |= 1;
        }
        self.rx.push((mosi & m) as u16);
        out
    }
}

fn mask(bits: u32) -> u32 {
    if bits >= 32 { u32::MAX } else { (1 << bits) - 1 }
}

// ----------------------------------------------------------------------- I2C

#[derive(Clone, Copy)]
struct CmdFifo {
    buf: [u16; 16],
    head: usize,
    len: usize,
}

impl CmdFifo {
    const fn new() -> Self {
        CmdFifo { buf: [0; 16], head: 0, len: 0 }
    }
}

pub struct I2c {
    regs: [u32; 64],
    cmd: CmdFifo,
    rx: Fifo<16>,
    raw: u32,
    abrt: u32,
    /// Direction of the open transfer: Some(read).
    open: Option<bool>,
    at: u64,
    flushing: bool,
}

const I_RX_FULL: u32 = 1 << 2;
const I_TX_EMPTY: u32 = 1 << 4;
const I_RD_REQ: u32 = 1 << 5;
const I_TX_ABRT: u32 = 1 << 6;
const I_RX_DONE: u32 = 1 << 7;
const I_ACTIVITY: u32 = 1 << 8;
const I_STOP: u32 = 1 << 9;
const I_START: u32 = 1 << 10;

impl I2c {
    pub const fn new() -> Self {
        let mut regs = [0; 64];
        regs[0x00 / 4] = 0x65;
        regs[0x04 / 4] = 0x55;
        regs[0x14 / 4] = 0x28;
        regs[0x18 / 4] = 0x2F;
        regs[0x1C / 4] = 0x06;
        regs[0x20 / 4] = 0x0D;
        regs[0x30 / 4] = 0x8FF;
        regs[0x7C / 4] = 1;
        regs[0xA0 / 4] = 7;
        I2c {
            regs,
            cmd: CmdFifo::new(),
            rx: Fifo::new(),
            raw: 0,
            abrt: 0,
            open: None,
            at: NEVER,
            flushing: false,
        }
    }
    fn enabled(&self) -> bool {
        self.regs[0x6C / 4] & 1 != 0
    }
    fn byte_time(&self) -> u64 {
        let fast = (self.regs[0] >> 1) & 3 >= 2;
        let (h, l) = if fast { (0x1C, 0x20) } else { (0x14, 0x18) };
        9 * (self.regs[h / 4] + self.regs[l / 4]).max(20) as u64
    }
    pub fn next(&self) -> u64 {
        self.at
    }
    fn kick(&mut self, now: u64) {
        // Only run master transactions when MASTER_MODE (IC_CON bit 0) is set;
        // slave TX writes into IC_DATA_CMD stay queued for i2c_slave_read().
        if self.at == NEVER && self.enabled() && (self.regs[0] & 1 != 0) && !self.flushing && self.cmd.len > 0 {
            let restart = self.open.is_none();
            self.at = now + self.byte_time() * if restart { 2 } else { 1 };
        }
    }
    pub fn service(&mut self, idx: u32, now: u64, pads: &mut Pads) {
        if self.at > now {
            return;
        }
        self.at = NEVER;
        if !self.enabled() || (self.regs[0] & 1 == 0) || self.cmd.len == 0 {
            return;
        }
        let cmd = self.cmd.buf[self.cmd.head];
        let read = cmd & 0x100 != 0;
        if read && self.rx.is_full() {
            self.at = now + self.byte_time();
            return;
        }
        self.cmd.head = (self.cmd.head + 1) & 15;
        self.cmd.len -= 1;
        let mut failed = 0;
        if self.open != Some(read) || cmd & 0x400 != 0 {
            let tar = self.regs[0x04 / 4] & 0x7F;
            self.raw |= I_START | I_ACTIVITY;
            let ack = pads.i2c(idx, I2C_START, tar << 1 | read as u32) != 0;
            self.open = Some(read);
            if !ack {
                failed = 1; // ABRT_7B_ADDR_NOACK
            }
        }
        let stop = cmd & 0x200 != 0;
        if failed == 0 {
            if read {
                let b = pads.i2c(idx, I2C_READ, !stop as u32) as u8;
                self.rx.push(b);
            } else if pads.i2c(idx, I2C_WRITE, (cmd & 0xFF) as u32) == 0 {
                failed = 1 << 3; // ABRT_TXDATA_NOACK
            }
        }
        if failed != 0 {
            self.abrt |= failed | (self.cmd.len as u32) << 23;
            self.raw |= I_TX_ABRT;
            self.cmd = CmdFifo::new();
            self.flushing = true;
        }
        if stop || failed != 0 {
            pads.i2c(idx, I2C_STOP, 0);
            self.open = None;
            self.raw |= I_STOP;
        }
        self.kick(now);
    }
    fn status_raw(&self) -> u32 {
        let mut r = self.raw;
        if self.rx.len() as u32 > self.regs[0x38 / 4] {
            r |= I_RX_FULL;
        }
        if self.cmd.len as u32 <= self.regs[0x3C / 4] {
            // With TX_EMPTY_CTRL the last byte must also have left the shifter.
            r |= I_TX_EMPTY;
        }
        r
    }
    pub fn irq(&self) -> bool {
        self.status_raw() & self.regs[0x30 / 4] != 0
    }
    pub fn dreq_tx(&self) -> bool {
        self.regs[0x88 / 4] & 2 != 0 && self.cmd.len as u32 <= self.regs[0x8C / 4]
    }
    pub fn dreq_rx(&self) -> bool {
        self.regs[0x88 / 4] & 1 != 0 && self.rx.len() as u32 > self.regs[0x90 / 4]
    }
    pub fn read(&mut self, off: usize, peek: bool) -> u32 {
        let clear = |me: &mut Self, m: u32| {
            let v = (me.raw & m != 0) as u32;
            if !peek {
                me.raw &= !m;
            }
            v
        };
        match off {
            0x10 => {
                if peek {
                    self.rx.peek().unwrap_or(0) as u32
                } else {
                    self.rx.pop().unwrap_or(0) as u32
                }
            }
            0x2C => self.status_raw() & self.regs[0x30 / 4],
            0x34 => self.status_raw(),
            0x40 => {
                let v = clear(self, 0xFFF);
                if !peek {
                    self.abrt = 0;
                    self.flushing = false;
                }
                v
            }
            0x44 => clear(self, 1),
            0x48 => clear(self, 2),
            0x4C => clear(self, 8),
            0x50 => clear(self, 1 << 5),
            0x54 => {
                let v = clear(self, I_TX_ABRT);
                if !peek {
                    self.abrt = 0;
                    self.flushing = false;
                }
                v
            }
            0x58 => clear(self, 1 << 7),
            0x5C => clear(self, I_ACTIVITY),
            0x60 => clear(self, I_STOP),
            0x64 => clear(self, I_START),
            0x68 => clear(self, 1 << 11),
            0x70 => {
                let busy = (self.at != NEVER || self.open.is_some()) as u32;
                busy | busy << 5
                    | ((self.cmd.len < 16) as u32) << 1
                    | ((self.cmd.len == 0) as u32) << 2
                    | ((!self.rx.is_empty()) as u32) << 3
                    | ((self.rx.is_full()) as u32) << 4
            }
            0x74 => self.cmd.len as u32,
            0x78 => self.rx.len() as u32,
            0x80 => self.abrt,
            0x9C => self.enabled() as u32,
            0xFC => 0x4457_0140,
            o if o < 256 => self.regs[o / 4],
            _ => 0,
        }
    }
    pub fn write(&mut self, idx: u32, off: usize, val: u32, now: u64, pads: &mut Pads) {
        match off {
            0x10 => {
                if self.cmd.len < 16 && !self.flushing && self.enabled() {
                    self.cmd.buf[(self.cmd.head + self.cmd.len) & 15] = val as u16 & 0x7FF;
                    self.cmd.len += 1;
                    self.kick(now);
                }
            }
            0x6C => {
                self.regs[0x6C / 4] = val;
                if val & 1 == 0 {
                    if self.open.take().is_some() {
                        pads.i2c(idx, I2C_STOP, 0);
                    }
                    self.cmd = CmdFifo::new();
                    self.rx.clear();
                    self.at = NEVER;
                    self.raw = 0;
                    self.flushing = false;
                }
            }
            0x2C | 0x34 | 0x40..=0x68 | 0x70..=0x78 | 0x80 => {}
            o if o < 256 => self.regs[o / 4] = val,
            _ => {}
        }
    }

    /// Handle an external I2C master operation when DW_apb_i2c is configured in slave mode.
    pub fn slave_op(&mut self, op: u32, arg: u32) -> u32 {
        // Slave mode is enabled when IC_ENABLE[0]==1, IC_CON[0]==0 (MASTER_MODE=0),
        // and IC_CON[6]==0 (IC_SLAVE_DISABLE=0).
        if !self.enabled() || (self.regs[0] & 0x41) != 0 {
            return 0xFFFF_FFFF;
        }
        match op {
            I2C_START => {
                let addr = (arg >> 1) & 0x7F;
                let sar = self.regs[0x08 / 4] & 0x7F;
                if addr != sar {
                    self.open = None;
                    return 0xFFFF_FFFF;
                }
                let read = arg & 1 != 0;
                self.open = Some(read);
                self.raw |= I_START | I_ACTIVITY;
                if read {
                    self.raw |= I_RD_REQ;
                }
                1
            }
            I2C_WRITE => {
                if self.open != Some(false) {
                    return 0xFFFF_FFFF;
                }
                if !self.rx.is_full() {
                    self.rx.push((arg & 0xFF) as u8);
                    1
                } else {
                    0
                }
            }
            I2C_READ => {
                if self.open != Some(true) {
                    return 0xFFFF_FFFF;
                }
                self.raw |= I_RD_REQ;
                if self.cmd.len > 0 {
                    let b = self.cmd.buf[self.cmd.head] & 0xFF;
                    self.cmd.head = (self.cmd.head + 1) & 15;
                    self.cmd.len -= 1;
                    if arg == 0 {
                        self.raw |= I_RX_DONE;
                    }
                    b as u32
                } else {
                    0xFF
                }
            }
            I2C_STOP => {
                if self.open.take().is_none() {
                    return 0xFFFF_FFFF;
                }
                self.raw |= I_STOP;
                0
            }
            _ => 0xFFFF_FFFF,
        }
    }
}
