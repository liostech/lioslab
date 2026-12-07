//! DMA1. Requests are served the moment they appear.

use crate::Soc;
use lio_core::Bus;

#[derive(Clone, Copy)]
struct Chan {
    ccr: u32,
    ndtr: u32,
    par: u32,
    mar: u32,
    reload: u32,
    done: u32,
}

pub struct Dma {
    isr: u32,
    ch: [Chan; 7],
}

impl Dma {
    pub const fn new() -> Dma {
        Dma { isr: 0, ch: [Chan { ccr: 0, ndtr: 0, par: 0, mar: 0, reload: 0, done: 0 }; 7] }
    }

    pub fn irq(&self) -> u128 {
        let mut r = 0;
        for (i, c) in self.ch.iter().enumerate() {
            if self.isr >> (i * 4) & c.ccr & 0xE != 0 {
                r |= 1 << (11 + i);
            }
        }
        r
    }
}

impl Soc {
    /// Does a peripheral want channel `i` to move one item?
    fn dma_request(&self, i: usize) -> bool {
        // The direction tells transmit and receive requests apart.
        let to_periph = self.dma.ch[i].ccr & 0x10 != 0;
        let now = self.now;
        match (i, to_periph) {
            (0, false) => self.adc[0].dma(),
            (1, false) => self.spi[0].dma_rx(),
            (1, true) => self.usart[2].dma_tx(now),
            (2, true) => self.spi[0].dma_tx(),
            (2, false) => self.usart[2].dma_rx(),
            (3, true) => self.usart[0].dma_tx(now) || self.i2c[1].dma_tx(),
            (3, false) => self.spi[1].dma_rx(),
            (4, true) => self.spi[1].dma_tx(),
            (4, false) => self.usart[0].dma_rx() || self.i2c[1].dma_rx(),
            (5, true) => self.i2c[0].dma_tx(),
            (5, false) => self.usart[1].dma_rx(),
            (6, true) => self.usart[1].dma_tx(now),
            (6, false) => self.i2c[0].dma_rx(),
            _ => false,
        }
    }

    pub fn dma_service(&mut self) {
        for i in 0..7 {
            if self.dma.ch[i].ccr & 1 == 0 {
                continue;
            }
            let mem2mem = self.dma.ch[i].ccr & 0x4000 != 0;
            // A request that the transfer does not satisfy stays up; pace it.
            let mut left = if mem2mem { 65536 } else { 16 };
            while self.dma.ch[i].ndtr > 0 && self.dma.ch[i].ccr & 1 != 0 && (mem2mem || self.dma_request(i)) && left > 0 {
                left -= 1;
                self.dma_move(i);
            }
        }
    }

    fn dma_move(&mut self, i: usize) {
        let c = self.dma.ch[i];
        let (psize, msize) = (c.ccr >> 8 & 3, c.ccr >> 10 & 3);
        let p = c.par.wrapping_add(if c.ccr & 0x40 != 0 { c.done << psize } else { 0 });
        let m = c.mar.wrapping_add(if c.ccr & 0x80 != 0 { c.done << msize } else { 0 });
        let (from, fs, to, ts) = if c.ccr & 0x10 != 0 { (m, msize, p, psize) } else { (p, psize, m, msize) };
        let v = match fs {
            0 => self.read8(from) as u32,
            1 => self.read16(from) as u32,
            _ => self.read32(from),
        };
        match ts {
            0 => self.write8(to, v as u8),
            1 => self.write16(to, v as u16),
            _ => self.write32(to, v),
        }
        let c = &mut self.dma.ch[i];
        c.done += 1;
        c.ndtr -= 1;
        if c.ndtr == c.reload / 2 {
            self.dma.isr |= 5 << (i * 4);
        }
        if c.ndtr == 0 {
            self.dma.isr |= 3 << (i * 4);
            if c.ccr & 0x4020 == 0x20 {
                c.ndtr = c.reload;
                c.done = 0;
            }
        }
        self.touched = true;
    }

    pub fn dma_read(&self, off: u32) -> u32 {
        if off < 8 {
            return if off == 0 { self.dma.isr } else { 0 };
        }
        let Some(c) = self.dma.ch.get((off - 8) as usize / 20) else { return 0 };
        match (off - 8) % 20 {
            0 => c.ccr,
            4 => c.ndtr,
            8 => c.par,
            12 => c.mar,
            _ => 0,
        }
    }

    pub fn dma_write(&mut self, off: u32, v: u32) {
        if off < 8 {
            if off == 4 {
                for i in 0..7 {
                    // Clearing the global flag clears the channel's others.
                    let f = v >> (i * 4) & 15;
                    self.dma.isr &= !(if f & 1 != 0 { 15 } else { f } << (i * 4));
                }
            }
            return;
        }
        let Some(c) = self.dma.ch.get_mut((off - 8) as usize / 20) else { return };
        match (off - 8) % 20 {
            0 => {
                if v & 1 != 0 && c.ccr & 1 == 0 {
                    c.reload = c.ndtr;
                    c.done = 0;
                }
                c.ccr = v & 0x7FFF;
            }
            4 => c.ndtr = v & 0xFFFF,
            8 => c.par = v,
            12 => c.mar = v,
            _ => {}
        }
    }
}
