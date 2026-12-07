use crate::{Soc, NEVER};

#[derive(Clone, Copy)]
pub struct Spi {
    cr1: u32,
    cr2: u32,
    crcpr: u32,
    rx: u32,
    rxne: bool,
    /// A frame waiting in the data register.
    queued: Option<u32>,
    /// The frame being shifted: what it will receive, and when.
    shifting: Option<u32>,
    done_at: u64,
}

impl Spi {
    pub const fn new() -> Spi {
        Spi { cr1: 0, cr2: 0, crcpr: 7, rx: 0, rxne: false, queued: None, shifting: None, done_at: NEVER }
    }
    pub fn enabled(&self) -> bool {
        self.cr1 & 0x40 != 0
    }
    pub fn idle_clock(&self) -> bool {
        self.cr1 & 2 != 0
    }
    pub fn drives_nss(&self) -> bool {
        self.cr1 & 0x204 == 4 && self.cr2 & 4 != 0
    }
    fn sr(&self) -> u32 {
        self.rxne as u32 | (self.queued.is_none() as u32) << 1 | (self.shifting.is_some() as u32) << 7
    }
    pub fn irq(&self) -> bool {
        let s = self.sr();
        s & 1 != 0 && self.cr2 & 0x40 != 0 || s & 2 != 0 && self.cr2 & 0x80 != 0 && self.enabled()
    }
    pub fn next(&self) -> u64 {
        if self.shifting.is_some() { self.done_at } else { NEVER }
    }
    pub fn dma_tx(&self) -> bool {
        self.cr2 & 2 != 0 && self.enabled() && self.queued.is_none()
    }
    pub fn dma_rx(&self) -> bool {
        self.cr2 & 1 != 0 && self.rxne
    }
}

impl Soc {
    fn spi_start(&mut self, n: usize) {
        if self.spi[n].shifting.is_some() || self.spi[n].cr1 & 0x44 != 0x44 {
            return;
        }
        let pclk = self.pclk(if n == 0 { 2 } else { 1 });
        let s = &mut self.spi[n];
        let Some(v) = s.queued.take() else { return };
        let bits = if s.cr1 & 0x800 != 0 { 16 } else { 8 };
        let v = if s.cr1 & 0x80 != 0 { v.reverse_bits() >> (32 - bits) } else { v };
        s.done_at = s.done_at.min(self.now).max(self.now) + ((bits as u64) << (s.cr1 >> 3 & 7)) * 2 * pclk / 65536;
        let r = self.pads.spi(n as u32, v & ((1 << bits) - 1), bits);
        let s = &mut self.spi[n];
        s.shifting = Some(if s.cr1 & 0x80 != 0 { r.reverse_bits() >> (32 - bits) } else { r });
    }

    pub fn spi_service(&mut self, n: usize) {
        let now = self.now;
        let s = &mut self.spi[n];
        if now >= s.done_at {
            if let Some(r) = s.shifting.take() {
                s.rx = r;
                s.rxne = true;
                s.done_at = NEVER;
                self.spi_start(n);
            }
        }
    }

    pub fn spi_read(&mut self, n: usize, off: u32) -> u32 {
        let s = &mut self.spi[n];
        match off {
            0x00 => s.cr1,
            0x04 => s.cr2,
            0x08 => s.sr(),
            0x0C => {
                s.rxne = false;
                self.touched = true;
                s.rx
            }
            0x10 => s.crcpr,
            _ => 0,
        }
    }

    pub fn spi_write(&mut self, n: usize, off: u32, v: u32) {
        let s = &mut self.spi[n];
        match off {
            0x00 => {
                let diff = s.cr1 ^ v;
                s.cr1 = v & 0xFFFF;
                if diff & 0x342 != 0 {
                    self.all_pads();
                }
            }
            0x04 => s.cr2 = v & 0xFF,
            0x0C => {
                s.queued = Some(v & 0xFFFF);
                if s.enabled() {
                    self.spi_start(n);
                }
            }
            0x10 => s.crcpr = v,
            _ => {}
        }
    }

    pub fn spi_slave_xfer(&mut self, n: usize, mosi: u32, bits: u32) -> u32 {
        let Some(s) = self.spi.get_mut(n) else { return 0xFFFF_FFFF };
        // SPE=1 (0x40) and MSTR=0 (0x04)
        if s.cr1 & 0x44 != 0x40 {
            return 0xFFFF_FFFF;
        }
        let width = if s.cr1 & 0x800 != 0 { 16 } else { 8 };
        let mask = (1u32 << width) - 1;
        let lsb = s.cr1 & 0x80 != 0;
        let out = s.queued.take().unwrap_or(0) & mask;
        let miso = if lsb { out.reverse_bits() >> (32 - width) } else { out };
        let rx = mosi & mask;
        s.rx = if lsb { rx.reverse_bits() >> (32 - width) } else { rx };
        s.rxne = true;
        self.touched = true;
        let _ = bits;
        miso
    }
}
