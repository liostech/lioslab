//! SSI controller in serial mode plus the W25Q16-class flash chip behind it.
//! XIP reads bypass this entirely; only the boot ROM's program, erase and ID
//! routines come through here.

#[derive(Clone, Copy, PartialEq)]
enum Cmd {
    None,
    Read,
    Program,
    Status,
    Jedec,
    UniqueId,
    Ignore,
}

pub struct Ssi {
    pub regs: [u32; 64],
    rx: [u8; 16],
    head: usize,
    len: usize,
    cmd: Cmd,
    count: usize,
    addr: u32,
    wel: bool,
    pub cs_low: bool,
}

impl Ssi {
    pub const fn new() -> Self {
        Ssi {
            regs: [0; 64],
            rx: [0; 16],
            head: 0,
            len: 0,
            cmd: Cmd::None,
            count: 0,
            addr: 0,
            wel: false,
            cs_low: false,
        }
    }

    /// Chip select is driven through the QSPI_SS output override.
    pub fn set_cs(&mut self, low: bool, flash: &mut [u8]) {
        if low != self.cs_low {
            self.cs_low = low;
            if !low {
                self.finish(flash);
            }
            self.cmd = Cmd::None;
            self.count = 0;
        }
    }

    fn finish(&mut self, flash: &mut [u8]) {
        let erase = |flash: &mut [u8], addr: u32, size: usize| {
            let a = (addr as usize & (flash.len() - 1)) & !(size - 1);
            if let Some(s) = flash.get_mut(a..a + size) {
                s.fill(0xFF);
            }
        };
        if self.cmd == Cmd::Ignore && self.wel && self.count >= 4 {
            match self.regs[63] {
                0x20 => erase(flash, self.addr, 4096),
                0x52 => erase(flash, self.addr, 32768),
                0xD8 => erase(flash, self.addr, 65536),
                _ => {}
            }
            if matches!(self.regs[63], 0x20 | 0x52 | 0xD8) {
                self.wel = false;
            }
        }
        if self.cmd == Cmd::Program {
            self.wel = false;
        }
    }

    fn exchange(&mut self, out: u8, flash: &mut [u8]) -> u8 {
        let n = self.count;
        self.count += 1;
        if n == 0 {
            self.regs[63] = out as u32; // current opcode, for `finish`
            self.addr = 0;
            self.cmd = match out {
                0x03 | 0x0B => Cmd::Read,
                0x02 if self.wel => Cmd::Program,
                0x05 | 0x35 => Cmd::Status,
                0x9F => Cmd::Jedec,
                0x4B => Cmd::UniqueId,
                0x06 => {
                    self.wel = true;
                    Cmd::Ignore
                }
                0x04 => {
                    self.wel = false;
                    Cmd::Ignore
                }
                0xC7 | 0x60 => {
                    if self.wel {
                        flash.fill(0xFF);
                    }
                    Cmd::Ignore
                }
                _ => Cmd::Ignore,
            };
            return 0;
        }
        if n <= 3 && matches!(self.cmd, Cmd::Read | Cmd::Program | Cmd::Ignore) {
            self.addr = self.addr << 8 | out as u32;
            return 0;
        }
        let mask = flash.len() - 1;
        match self.cmd {
            Cmd::Read => {
                let v = flash[self.addr as usize & mask];
                self.addr += 1;
                v
            }
            Cmd::Program => {
                flash[self.addr as usize & mask] &= out;
                // Programming wraps within the 256-byte page.
                self.addr = (self.addr & !0xFF) | (self.addr + 1) & 0xFF;
                0
            }
            Cmd::Status => {
                if self.regs[63] == 0x35 {
                    2 // QE set
                } else {
                    (self.wel as u8) << 1
                }
            }
            Cmd::Jedec => [0xEF, 0x40, 0x15][(n - 1) % 3],
            Cmd::UniqueId => {
                if n >= 5 {
                    [0xE6, 0x60, 0x58, 0x38, 0x83, 0x4C, 0x1A, 0x2B][(n - 5) & 7]
                } else {
                    0
                }
            }
            _ => 0,
        }
    }

    pub fn read(&mut self, off: usize, peek: bool) -> u32 {
        match off {
            0x20 => 0,
            0x24 => self.len as u32,
            0x28 => 1 << 1 | 1 << 2 | ((self.len > 0) as u32) << 3,
            0x58 => 0x5149_5053,
            0x5C => 0x3430_312A,
            0x60..=0xEC => {
                if self.len == 0 {
                    return 0;
                }
                let v = self.rx[self.head];
                if !peek {
                    self.head = (self.head + 1) & 15;
                    self.len -= 1;
                }
                v as u32
            }
            o if o < 0xF0 => self.regs[o / 4],
            _ => 0,
        }
    }

    pub fn write(&mut self, off: usize, val: u32, flash: &mut [u8]) {
        match off {
            0x60..=0xEC => {
                // Without a forced chip select each write is its own transaction
                // (boot2 reads status this way); treat SSIENR gaps as deselects.
                let v = self.exchange(val as u8, flash);
                if self.len < 16 {
                    self.rx[(self.head + self.len) & 15] = v;
                    self.len += 1;
                }
            }
            0x08 => {
                self.regs[2] = val;
                if val == 0 {
                    self.len = 0;
                    if !self.cs_low {
                        self.finish(flash);
                        self.count = 0;
                        self.cmd = Cmd::None;
                    }
                }
            }
            o if o < 0xF0 => self.regs[o / 4] = val,
            _ => {}
        }
    }
}
