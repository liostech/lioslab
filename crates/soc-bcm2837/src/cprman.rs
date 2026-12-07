//! The clock manager, apart from the PWM and general-purpose clocks. PLLs lock
//! at once. What is programmed here does not change how fast devices run.

pub struct Cprman {
    /// CM registers, then the PLLs' analogue ones.
    cm: [u32; 128],
    a2w: [u32; 512],
}

impl Cprman {
    /// As the firmware leaves it: 19.2 MHz crystal, PLLD at 2 GHz, VPU at 250 MHz.
    pub const fn new() -> Cprman {
        let mut c = Cprman { cm: [0; 128], a2w: [0; 512] };
        (c.cm[0x08 / 4], c.cm[0x0C / 4]) = (0x16, 2 << 12);
        (c.cm[0xE0 / 4], c.cm[0xE4 / 4]) = (0x11, 10 << 12);
        (c.cm[0xF0 / 4], c.cm[0xF4 / 4]) = (0x16, 10 << 12 | 1707);
        // PLL A to D: control, fraction; core and peripheral dividers.
        let mut i = 0;
        while i < 4 {
            c.a2w[0x100 / 4 + i * 8] = 1 << 17 | 1 << 12 | 104;
            c.a2w[0x200 / 4 + i * 8] = 174_762;
            let mut d = 0x300;
            while d < 0x700 {
                c.a2w[d / 4 + i * 8] = 4;
                d += 0x100;
            }
            i += 1;
        }
        c
    }

    pub fn read(&self, off: u32) -> u32 {
        match off {
            0x114 => 0x1F00,
            _ => {
                let v = self.cm.get(off as usize / 4).copied().unwrap_or(0);
                // A clock that is enabled is running.
                if off & 4 == 0 && off < 0x100 { v | (v & 16) << 3 } else { v }
            }
        }
    }

    pub fn write(&mut self, off: u32, v: u32) {
        if v >> 24 == 0x5A {
            if let Some(r) = self.cm.get_mut(off as usize / 4) {
                *r = v & 0xFF_FFFF;
            }
        }
    }

    pub fn a2w_read(&self, off: u32) -> u32 {
        self.a2w.get((off & 0x7FF) as usize / 4).copied().unwrap_or(0)
    }

    pub fn a2w_write(&mut self, off: u32, v: u32) {
        if v >> 24 == 0x5A && off < 0x800 {
            self.a2w[off as usize / 4] = v & 0xFF_FFFF;
        }
    }
}
