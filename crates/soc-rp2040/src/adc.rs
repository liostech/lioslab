//! 12-bit ADC: GPIO26..29 plus the temperature sensor.

use lio_core::Pads;

const NEVER: u64 = u64::MAX;
/// In cycles of the 48 MHz ADC clock.
const CONVERSION: u64 = 96;

pub struct Adc {
    cs: u32,
    result: u32,
    fcs: u32,
    div: u32,
    inte: u32,
    intf: u32,
    fifo: [u16; 8],
    head: usize,
    len: usize,
    at: u64,
    /// clk_sys.
    pub mhz: u64,
}

impl Adc {
    pub const fn new() -> Self {
        Adc { cs: 0, result: 0, fcs: 0, div: 0, inte: 0, intf: 0, fifo: [0; 8], head: 0, len: 0, at: NEVER, mhz: 125 }
    }

    pub fn next(&self) -> u64 {
        self.at
    }

    fn interval(&self) -> u64 {
        ((self.div >> 8) as u64 + 1).max(CONVERSION) * self.mhz / 48
    }

    pub fn service(&mut self, now: u64, pads: &Pads) {
        if self.at > now {
            return;
        }
        let at = self.at;
        self.at = NEVER;
        let ch = (self.cs >> 12) & 7;
        self.result = match ch {
            0..=3 => (pads.millivolts(26 + ch as usize) as u32 * 4096 / 3300).min(4095),
            4 if self.cs & 2 != 0 => 876, // 0.706 V, 27 C
            _ => 0,
        };
        if self.fcs & 1 != 0 {
            if self.len < 8 {
                let v = if self.fcs & 2 != 0 { self.result >> 4 } else { self.result };
                self.fifo[(self.head + self.len) & 7] = v as u16;
                self.len += 1;
            } else {
                self.fcs |= 1 << 11;
            }
        }
        let rr = (self.cs >> 16) & 0x1F;
        if rr != 0 {
            let mut n = ch;
            for _ in 0..5 {
                n = (n + 1) % 5;
                if rr & (1 << n) != 0 {
                    break;
                }
            }
            self.cs = self.cs & !0x7000 | n << 12;
        }
        if self.cs & 8 != 0 {
            self.at = at + self.interval();
        }
    }

    fn intr(&self) -> u32 {
        let th = ((self.fcs >> 24) & 0xF) as usize;
        (self.len >= th && self.len > 0) as u32
    }
    pub fn irq(&self) -> bool {
        (self.intr() | self.intf) & self.inte != 0
    }
    pub fn dreq(&self) -> bool {
        self.fcs & 8 != 0 && self.intr() != 0
    }

    pub fn read(&mut self, off: usize, peek: bool) -> u32 {
        match off {
            0x00 => self.cs & !0x104 | ((self.at == NEVER || self.cs & 8 != 0) as u32) << 8,
            0x04 => self.result,
            0x08 => {
                self.fcs & 0x0F00_0C0F
                    | ((self.len == 0) as u32) << 8
                    | ((self.len == 8) as u32) << 9
                    | (self.len as u32) << 16
            }
            0x0C => {
                if self.len == 0 {
                    return 0;
                }
                let v = self.fifo[self.head];
                if !peek {
                    self.head = (self.head + 1) & 7;
                    self.len -= 1;
                }
                v as u32
            }
            0x10 => self.div,
            0x14 => self.intr(),
            0x18 => self.inte,
            0x1C => self.intf,
            0x20 => (self.intr() | self.intf) & self.inte,
            _ => 0,
        }
    }

    pub fn write(&mut self, off: usize, val: u32, now: u64) {
        match off {
            0x00 => {
                self.cs = val & 0x1F_740F & !4;
                if val & 1 == 0 {
                    self.at = NEVER;
                } else if val & 4 != 0 || val & 8 != 0 {
                    if self.at == NEVER {
                        self.at = now + CONVERSION * self.mhz / 48;
                    }
                }
            }
            0x08 => {
                let w1c = self.fcs & 0xC00 & !val;
                self.fcs = val & 0x0F00_000F | w1c;
            }
            0x10 => self.div = val,
            0x18 => self.inte = val & 1,
            0x1C => self.intf = val & 1,
            _ => {}
        }
    }
}
