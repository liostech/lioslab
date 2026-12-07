//! General-purpose SPI masters (SPI2/SPI3).

use crate::Chip;
use lio_core::Pads;

pub struct Spi {
    pub regs: [u32; 96],
    raw: u32,
    done_at: u64,
}

pub struct Layout {
    user: usize,
    mosi_len: usize,
    miso_len: usize,
    clock: usize,
    pub w0: usize,
    usr_bit: u32,
}

pub const fn layout(chip: Chip) -> Layout {
    match chip {
        Chip::Esp32 => {
            Layout { user: 0x1C, mosi_len: 0x28, miso_len: 0x2C, clock: 0x18, w0: 0x80, usr_bit: 1 << 18 }
        }
        _ => Layout { user: 0x10, mosi_len: 0x1C, miso_len: 0x1C, clock: 0x0C, w0: 0x98, usr_bit: 1 << 24 },
    }
}

/// What the SoC must move through DMA for the transfer just started.
pub struct Request {
    pub mosi_bits: u32,
    pub miso_bits: u32,
    pub full_duplex: bool,
}

impl Spi {
    pub const fn new() -> Self {
        Spi { regs: [0; 96], raw: 0, done_at: u64::MAX }
    }
    pub fn irq(&self, chip: Chip) -> bool {
        match chip {
            // SLAVE register: TRANS_DONE bit 4, its enable bit 9.
            Chip::Esp32 => self.regs[0x38 / 4] & 1 << 4 != 0 && self.regs[0x38 / 4] & 1 << 9 != 0,
            _ => self.raw & self.regs[0x34 / 4] != 0,
        }
    }
    pub fn next_event(&self) -> u64 {
        self.done_at
    }
    pub fn service(&mut self, now: u64, chip: Chip) {
        if now >= self.done_at {
            self.done_at = u64::MAX;
            self.raw |= 1 << 12;
            if chip == Chip::Esp32 {
                self.regs[0x38 / 4] |= 1 << 4;
            }
        }
    }
    fn bit_cycles_x16(&self, chip: Chip) -> u64 {
        let c = self.regs[layout(chip).clock / 4];
        let apb16 = chip.hz() / 80_000_000 * 16;
        if c >> 31 != 0 {
            return apb16;
        }
        let pre = if chip == Chip::Esp32 { c >> 18 & 0x1FFF } else { c >> 18 & 0xF };
        apb16 * (pre as u64 + 1) * ((c >> 12 & 0x3F) as u64 + 1)
    }

    pub fn read(&self, off: usize, chip: Chip) -> u32 {
        let l = layout(chip);
        match off {
            0 => (self.regs[0] & !l.usr_bit & !(1 << 23)) | if self.done_at != u64::MAX { l.usr_bit } else { 0 },
            0x3C if chip != Chip::Esp32 => self.raw,
            0x40 if chip != Chip::Esp32 => self.raw & self.regs[0x34 / 4],
            o => self.regs.get(o / 4).copied().unwrap_or(0),
        }
    }

    /// Returns a request when a transfer was started; the caller performs it
    /// with `transfer`.
    pub fn write(&mut self, off: usize, val: u32, chip: Chip) -> Option<Request> {
        let l = layout(chip);
        match off {
            0 if val & l.usr_bit != 0 => {
                let user = self.regs[l.user / 4];
                let bits = |r: usize, on: bool| {
                    if !on {
                        0
                    } else if chip == Chip::Esp32 {
                        (self.regs[r / 4] & 0xFF_FFFF) + 1
                    } else {
                        (self.regs[r / 4] & 0x3_FFFF) + 1
                    }
                };
                return Some(Request {
                    mosi_bits: bits(l.mosi_len, user & 1 << 27 != 0),
                    miso_bits: bits(l.miso_len, user & 1 << 28 != 0),
                    full_duplex: user & 1 != 0,
                });
            }
            0x38 if chip != Chip::Esp32 => self.raw &= !val,
            0x3C | 0x40 if chip != Chip::Esp32 => {}
            o => {
                if let Some(r) = self.regs.get_mut(o / 4) {
                    *r = val;
                }
            }
        }
        None
    }

    /// Run the command, address and data phases. `out(i)` supplies byte i,
    /// `inp(i, b)` receives it; `None`-like behaviour is the caller's business.
    pub fn transfer(
        &mut self,
        bus: u32,
        rq: &Request,
        now: u64,
        chip: Chip,
        pads: &mut Pads,
        out: &mut dyn FnMut(usize) -> u8,
        inp: &mut dyn FnMut(usize, u8),
    ) {
        let l = layout(chip);
        let user = self.regs[l.user / 4];
        let user1 = self.regs[l.user / 4 + 1];
        let user2 = self.regs[l.user / 4 + 2];
        let ctrl = self.regs[8 / 4];
        // ESP32: CTRL bit 26/25; later chips: bit 26.., both LSB-first flags.
        let lsb_wr = ctrl & 1 << 26 != 0;
        let lsb_rd = ctrl & 1 << 25 != 0;
        let mut total = 0u64;
        if user >> 31 != 0 {
            let n = (user2 >> 28) + 1;
            // 16-bit commands go out low byte first.
            for i in 0..n.div_ceil(8) {
                let k = (n - i * 8).min(8);
                let b = user2 >> (8 * i) & 0xFF;
                pads.spi(bus, if k < 8 { b >> (8 - k) } else { b }, k);
            }
            total += n as u64;
        }
        if user & 1 << 30 != 0 {
            let n = if chip == Chip::Esp32 { (user1 >> 26) + 1 } else { (user1 >> 27) + 1 };
            let a = self.regs[1];
            for i in 0..n.div_ceil(8) {
                let k = (n - i * 8).min(8);
                let b = if i < 4 { a >> (24 - 8 * i) & 0xFF } else { 0 };
                pads.spi(bus, if k < 8 { b >> (8 - k) } else { b }, k);
            }
            total += n as u64;
        }
        if user & 1 << 29 != 0 {
            total += (user1 & 0xFF) as u64 + 1;
        }
        let one = |pads: &mut Pads, b: u8, k: u32| {
            let b = if lsb_wr { b.reverse_bits() } else { b };
            let v = pads.spi(bus, if k < 8 { (b >> (8 - k)) as u32 } else { b as u32 }, k) as u8;
            let v = if k < 8 { v << (8 - k) } else { v };
            if lsb_rd { v.reverse_bits() } else { v }
        };
        let (m, s) = (rq.mosi_bits, rq.miso_bits);
        if rq.full_duplex || s == 0 {
            let n = m.max(if rq.full_duplex { s } else { 0 });
            for i in 0..n.div_ceil(8) {
                let k = (n - i * 8).min(8);
                let b = if i * 8 < m { out(i as usize) } else { 0 };
                let v = one(pads, b, k);
                if i * 8 < s {
                    inp(i as usize, v);
                }
            }
            total += n as u64;
        } else {
            for i in 0..m.div_ceil(8) {
                let b = out(i as usize);
                one(pads, b, (m - i * 8).min(8));
            }
            for i in 0..s.div_ceil(8) {
                let v = one(pads, 0, (s - i * 8).min(8));
                inp(i as usize, v);
            }
            total += (m + s) as u64;
        }
        self.done_at = now + (total * self.bit_cycles_x16(chip) / 16).max(1);
    }
}
