use crate::{Soc, NEVER};

#[derive(Clone, Copy)]
pub struct Adc {
    sr: u32,
    cr1: u32,
    cr2: u32,
    smpr: [u32; 2],
    sqr: [u32; 3],
    other: [u32; 8],
    dr: u32,
    index: u32,
    at: u64,
}

impl Adc {
    pub const fn new() -> Adc {
        Adc { sr: 0, cr1: 0, cr2: 0, smpr: [0; 2], sqr: [0; 3], other: [0; 8], dr: 0, index: 0, at: NEVER }
    }
    pub fn irq(&self) -> bool {
        self.sr & 2 != 0 && self.cr1 & 0x20 != 0
    }
    pub fn next(&self) -> u64 {
        self.at
    }
    pub fn dma(&self) -> bool {
        self.cr2 & 0x100 != 0 && self.sr & 2 != 0
    }
    fn channel(&self, i: u32) -> u32 {
        match i {
            0..=5 => self.sqr[2] >> (i * 5) & 31,
            6..=11 => self.sqr[1] >> ((i - 6) * 5) & 31,
            _ => self.sqr[0] >> ((i - 12) * 5) & 31,
        }
    }
    fn sample_time(&self, ch: u32) -> u64 {
        let s = if ch < 10 { self.smpr[1] >> (ch * 3) } else { self.smpr[0] >> ((ch - 10).min(7) * 3) } & 7;
        // Half ADC cycles including the 12.5-cycle conversion.
        [28, 40, 52, 82, 108, 136, 168, 504][s as usize]
    }
}

impl Soc {
    fn adc_start(&mut self, n: usize) {
        let pclk = self.pclk(2);
        let div = [2, 4, 6, 8][(self.misc.cfgr >> 14 & 3) as usize];
        let a = &mut self.adc[n];
        let t = a.sample_time(a.channel(a.index)) * div * pclk / 2 / 65536;
        a.at = self.now + t.max(1);
    }

    pub fn adc_service(&mut self, n: usize) {
        if self.now < self.adc[n].at {
            return;
        }
        let a = &self.adc[n];
        let ch = a.channel(a.index);
        let mv = match ch {
            0..=7 => self.pads.millivolts(ch as usize),
            8 | 9 => self.pads.millivolts(16 + ch as usize - 8),
            10..=15 => self.pads.millivolts(32 + ch as usize - 10),
            16 => 1430,
            17 => 1200,
            _ => 0,
        } as u32;
        let mut v = (mv * 4095 + 1650) / 3300;
        let a = &mut self.adc[n];
        a.at = NEVER;
        v = v.min(4095);
        a.dr = if a.cr2 & 0x800 != 0 { v << 4 } else { v };
        let last = a.cr1 & 0x100 == 0 || a.index >= a.sqr[0] >> 20 & 15;
        // With scanning EOC marks the end of the group, but DMA takes each one.
        if last || a.cr2 & 0x100 != 0 {
            a.sr |= 2;
        }
        a.index = if last { 0 } else { a.index + 1 };
        self.dma_service();
        if !last || self.adc[n].cr2 & 2 != 0 {
            self.adc_start(n);
        }
    }

    pub fn adc_read(&mut self, n: usize, off: u32) -> u32 {
        let a = &mut self.adc[n];
        match off {
            0x00 => a.sr,
            0x04 => a.cr1,
            0x08 => a.cr2,
            0x0C | 0x10 => a.smpr[(off - 0xC) as usize / 4],
            0x14..=0x28 => a.other[(off - 0x14) as usize / 4],
            0x2C..=0x34 => a.sqr[(off - 0x2C) as usize / 4],
            0x38 => a.other[6],
            0x4C => {
                a.sr &= !2;
                self.touched = true;
                a.dr
            }
            _ => 0,
        }
    }

    pub fn adc_write(&mut self, n: usize, off: u32, v: u32) {
        let a = &mut self.adc[n];
        match off {
            0x00 => a.sr &= v,
            0x04 => a.cr1 = v,
            0x08 => {
                let old = a.cr2;
                // Calibration finishes at once.
                a.cr2 = v & !0x0050_000C;
                let again = old & 1 != 0 && v & 1 != 0 && old & !0x0050_000C == a.cr2;
                let start = v >> 22 & 1 != 0 && v >> 20 & 1 != 0;
                if v & 1 == 0 {
                    a.at = NEVER;
                } else if (start || again) && a.at == NEVER {
                    a.index = 0;
                    a.sr |= 0x10;
                    self.adc_start(n);
                }
            }
            0x0C | 0x10 => a.smpr[(off - 0xC) as usize / 4] = v,
            0x14..=0x28 => a.other[(off - 0x14) as usize / 4] = v,
            0x2C..=0x34 => a.sqr[(off - 0x2C) as usize / 4] = v,
            0x38 => a.other[6] = v,
            _ => {}
        }
    }
}
