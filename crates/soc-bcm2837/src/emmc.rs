//! The Arasan controller. On the Pi 3 it talks SDIO to the Wi-Fi chip, which
//! is not modelled: every command times out.

use crate::Soc;

pub struct Emmc {
    regs: [u32; 64],
}

const INT: usize = 12;
const INT_MASK: usize = 13;
const INT_EN: usize = 14;

impl Emmc {
    pub const fn new() -> Emmc {
        Emmc { regs: [0; 64] }
    }
    pub fn irq(&self) -> bool {
        self.regs[INT] & self.regs[INT_EN] != 0
    }
}

impl Soc {
    pub fn emmc_ready(&self, _write: bool) -> bool {
        false
    }
    pub fn emmc_read(&mut self, off: u32) -> u32 {
        match off {
            // Version 3 host, no capabilities beyond the basics.
            0xFC => 0x9902_0000,
            0x40 => 0,
            0x24 => 0x1FF_0000,
            _ => self.emmc.regs[off as usize / 4 & 63],
        }
    }
    pub fn emmc_write(&mut self, off: u32, v: u32) {
        let r = &mut self.emmc.regs;
        match off {
            0x0C => {
                r[3] = v;
                r[INT] |= 1 << 16 & r[INT_MASK];
                if r[INT] >> 16 != 0 {
                    r[INT] |= 1 << 15;
                }
            }
            // Resets finish at once.
            0x2C => r[11] = v & !0x0700_0000 | (v & 1) << 1,
            0x30 => {
                r[INT] &= !v;
                if r[INT] >> 16 == 0 {
                    r[INT] &= !(1 << 15);
                }
            }
            _ => r[off as usize / 4 & 63] = v,
        }
    }
}
