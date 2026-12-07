//! SPI NOR flash behind the memory-SPI controller (SPI1).

use crate::Chip;

pub struct Flash {
    wel: bool,
    sr: [u8; 2],
}

/// Register offsets that moved between the ESP32 and its successors.
struct Layout {
    user: usize,
    mosi_len: usize,
    miso_len: usize,
    status: usize,
    w0: usize,
}

const fn layout(chip: Chip) -> Layout {
    match chip {
        Chip::Esp32 => Layout { user: 0x1C, mosi_len: 0x28, miso_len: 0x2C, status: 0x10, w0: 0x80 },
        _ => Layout { user: 0x18, mosi_len: 0x24, miso_len: 0x28, status: 0x2C, w0: 0x58 },
    }
}

impl Flash {
    pub const fn new() -> Self {
        Flash { wel: false, sr: [0, 2] }
    }

    fn erase(&mut self, mem: &mut [u8], addr: u32, size: usize) {
        let a = (addr as usize & (mem.len() - 1)) & !(size - 1);
        if core::mem::take(&mut self.wel) {
            mem[a..a + size].fill(0xFF);
        }
    }

    fn program(&mut self, mem: &mut [u8], addr: u32, data: &[u8]) {
        if !core::mem::take(&mut self.wel) {
            return;
        }
        let mask = mem.len() - 1;
        for (i, b) in data.iter().enumerate() {
            let a = (addr & !0xFF) | (addr.wrapping_add(i as u32) & 0xFF);
            mem[a as usize & mask] &= b;
        }
    }

    fn jedec(mem: &[u8]) -> [u8; 3] {
        [0xEF, 0x40, mem.len().trailing_zeros() as u8]
    }

    /// One command as the chip sees it. `out` is what follows the address.
    fn command(&mut self, mem: &mut [u8], op: u8, addr: u32, out: &[u8], inp: &mut [u8]) {
        let mask = mem.len() - 1;
        match op {
            0x03 | 0x0B | 0x3B | 0xBB | 0x6B | 0xEB | 0x13 | 0x0C | 0x3C | 0xBC | 0x6C | 0xEC => {
                for (i, b) in inp.iter_mut().enumerate() {
                    *b = mem[addr as usize + i & mask];
                }
            }
            0x02 | 0x32 | 0x12 => self.program(mem, addr, out),
            0x20 | 0x21 => self.erase(mem, addr, 4096),
            0x52 => self.erase(mem, addr, 32768),
            0xD8 | 0xDC => self.erase(mem, addr, 65536),
            0xC7 | 0x60 => {
                if core::mem::take(&mut self.wel) {
                    mem.fill(0xFF);
                }
            }
            0x06 => self.wel = true,
            0x04 => self.wel = false,
            0x05 => inp.fill(self.sr[0] | (self.wel as u8) << 1),
            0x35 => inp.fill(self.sr[1]),
            0x15 => inp.fill(0),
            0x01 => {
                for (s, b) in self.sr.iter_mut().zip(out) {
                    *s = b & 0xFC;
                }
                self.sr[1] |= 2;
                self.wel = false;
            }
            0x31 => {
                if let Some(b) = out.first() {
                    self.sr[1] = b | 2;
                }
                self.wel = false;
            }
            0x9F => {
                for (i, b) in inp.iter_mut().enumerate() {
                    *b = Self::jedec(mem)[i % 3];
                }
            }
            0x4B => {
                for (i, b) in inp.iter_mut().enumerate() {
                    *b = [0xE6, 0x60, 0x58, 0x38, 0x83, 0x4C, 0x1A, 0x2B][i & 7];
                }
            }
            0x90 => {
                let dev_id = mem.len().trailing_zeros().saturating_sub(1) as u8;
                for (i, b) in inp.iter_mut().enumerate() {
                    *b = [0xEF, dev_id][i & 1];
                }
            }
            _ => inp.fill(0),
        }
    }

    /// Respond to a SPI1 command targeting CS1 (external Quad PSRAM, APMemory/Espressif protocol).
    fn psram_command(&mut self, psram: &mut [u8], op: u8, addr: u32, out: &[u8], inp: &mut [u8]) {
        if psram.is_empty() {
            inp.fill(0xFF);
            return;
        }
        let mask = psram.len() - 1;
        match op {
            // Read ID (0x9F): MFID=0x0D, KGD=0x5D (Known Good Die), EID density bits[7:5]:
            // 0 = 16Mbit (2MB), 1 = 32Mbit (4MB), 2 = 64Mbit (8MB)
            0x9F => {
                let density = match psram.len() >> 20 {
                    8.. => 2u8 << 5,
                    4.. => 1u8 << 5,
                    _ => 0u8,
                };
                let id = [0x0D, 0x5D, density | 0x05, 0x11, 0x22, 0x33, 0x44, 0x55];
                for (i, b) in inp.iter_mut().enumerate() {
                    *b = id[i % id.len()];
                }
            }
            // Quad / Fast Read
            0x03 | 0x0B | 0xEB => {
                for (i, b) in inp.iter_mut().enumerate() {
                    *b = psram[(addr as usize + i) & mask];
                }
            }
            // Quad / Standard Write
            0x02 | 0x38 => {
                for (i, &b) in out.iter().enumerate() {
                    psram[(addr as usize + i) & mask] = b;
                }
            }
            // Reset Enable (0x66), Reset (0x99), Enter QPI (0x35), Exit QPI (0xF5), Wrap Toggle (0xC0)
            0x66 | 0x99 | 0x35 | 0xF5 | 0xC0 => {}
            _ => inp.fill(0),
        }
    }

    /// A write to the command register starts an operation; all are instant.
    pub fn start(&mut self, regs: &mut [u32], cmd: u32, chip: Chip, mem: &mut [u8], psram: &mut [u8]) {
        let l = layout(chip);
        let w0 = l.w0 / 4;
        // On ESP32-S3 SPI_MEM_MISC_REG (0x34): bit 0 = CS0_DIS, bit 1 = CS1_DIS.
        let cs1 = chip == Chip::S3 && (regs[0x34 / 4] & 1 != 0) && (regs[0x34 / 4] & 2 == 0);
        let mut buf = [0u8; 64];
        let get = |regs: &[u32], buf: &mut [u8; 64]| {
            for i in 0..16 {
                buf[i * 4..i * 4 + 4].copy_from_slice(&regs[w0 + i].to_le_bytes());
            }
        };
        let put = |regs: &mut [u32], data: &[u8]| {
            for (i, b) in data.iter().enumerate() {
                let w = &mut regs[w0 + i / 4];
                *w = *w & !(0xFF << (8 * (i % 4))) | (*b as u32) << (8 * (i % 4));
            }
        };
        let addr = regs[1] & 0xFF_FFFF;
        let len = ((regs[1] >> 24) as usize).min(64);
        if cmd & 1 << 18 != 0 {
            let user = regs[l.user / 4];
            let user1 = regs[l.user / 4 + 1];
            let user2 = regs[l.user / 4 + 2];
            // Some drivers put the opcode in front of the data instead.
            let op = if user >> 31 != 0 { user2 as u8 } else { 0xFF };
            let abits = (user1 >> 26) + 1;
            let is_4byte = matches!(op, 0x13 | 0x0C | 0x3C | 0xBC | 0x6C | 0xEC | 0x12 | 0x21 | 0xDC);
            let a = if user & 1 << 30 == 0 {
                0
            } else if chip == Chip::Esp32 {
                // On ESP32, SPI_ADDR_REG is MSB-aligned; DIO/QIO reads (0xBB/0xEB) pack
                // 4 or 8 continuous-read mode bits below the 24-bit flash address (abits=28/32).
                let addr_bits = if is_4byte { abits.min(32) } else { abits.min(24) };
                regs[1] >> (32 - addr_bits)
            } else {
                regs[1]
            };
            let mosi = if user & 1 << 27 != 0 { ((regs[l.mosi_len / 4] & 0x3FF) as usize + 1) / 8 } else { 0 };
            let miso = if user & 1 << 28 != 0 { ((regs[l.miso_len / 4] & 0x3FF) as usize + 8) / 8 } else { 0 };
            let hi = |bit: u32| if user & 1 << bit != 0 { 32 } else { 0 };
            get(regs, &mut buf);
            let out_at = hi(25);
            let in_at = hi(24);
            let mut inp = [0u8; 64];
            let n = miso.min(64 - in_at);
            let out = &buf[out_at..out_at + mosi.min(64 - out_at)];
            if cs1 {
                self.psram_command(psram, op, a, out, &mut inp[..n]);
            } else {
                self.command(mem, op, a, out, &mut inp[..n]);
            }
            if n > 0 {
                let mut all = buf;
                all[in_at..in_at + n].copy_from_slice(&inp[..n]);
                put(regs, &all[..in_at + n]);
            }
            return;
        }
        let mut inp = [0u8; 64];
        match cmd {
            c if c & 1 << 31 != 0 => {
                let n = if len > 0 { len } else { ((regs[l.miso_len / 4] & 0x3FF) as usize + 8) / 8 }.min(64);
                self.command(mem, 0x03, addr, &[], &mut inp[..n]);
                put(regs, &inp[..n]);
            }
            c if c & 1 << 30 != 0 => self.wel = true,
            c if c & 1 << 29 != 0 => self.wel = false,
            c if c & 1 << 28 != 0 => {
                let j = Self::jedec(mem);
                put(regs, &[j[0], j[1], j[2], 0]);
            }
            c if c & 1 << 27 != 0 => {
                regs[l.status / 4] = self.sr[0] as u32 | (self.wel as u32) << 1 | (self.sr[1] as u32) << 8
            }
            c if c & 1 << 26 != 0 => {
                let v = regs[l.status / 4];
                self.sr = [v as u8 & 0xFC, (v >> 8) as u8 | 2];
                self.wel = false;
            }
            c if c & 1 << 25 != 0 => {
                get(regs, &mut buf);
                let n = if len > 0 { len } else { ((regs[l.mosi_len / 4] & 0x3FF) as usize + 8) / 8 }.min(64);
                self.program(mem, addr, &buf[..n]);
            }
            c if c & 1 << 24 != 0 => self.erase(mem, addr, 4096),
            c if c & 1 << 23 != 0 => self.erase(mem, addr, 65536),
            c if c & 1 << 22 != 0 => {
                if core::mem::take(&mut self.wel) {
                    mem.fill(0xFF);
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn esp32_dio_read_ignores_trailing_mode_bits_in_addr_reg() {
        let mut flash = Flash::new();
        let mut mem = vec![0xFFu8; 4 << 20];
        // Write marker bytes at 0x2cf000 (MicroPython VFS partition offset)
        mem[0x2cf000..0x2cf004].copy_from_slice(&[0xDE, 0xAD, 0xBE, 0xEF]);
        let mut regs = [0u32; 64];
        // ESP-IDF DIO fast read (0xBB): 24-bit address + 4-bit mode (0xF) -> abits=28, regs[1]=(addr<<8)|0xF0
        regs[1] = (0x2cf000 << 8) | 0xF0;
        regs[0x1C / 4] = (1 << 31) | (1 << 30) | (1 << 28); // USR_CMD | USR_ADDR | USR_MISO
        regs[0x20 / 4] = 27 << 26; // abits = 28
        regs[0x24 / 4] = 0xBB; // DIO Fast Read
        regs[0x2C / 4] = 31; // 4 bytes MISO
        flash.start(&mut regs, 1 << 18, Chip::Esp32, &mut mem, &mut []);
        assert_eq!(regs[0x80 / 4].to_le_bytes(), [0xDE, 0xAD, 0xBE, 0xEF]);
    }

    #[test]
    fn jedec_and_rdid_match_dynamic_flash_size() {
        for (size, expected_cap, expected_dev) in [
            (4 << 20, 0x16u8, 0x15u8),
            (8 << 20, 0x17u8, 0x16u8),
            (16 << 20, 0x18u8, 0x17u8),
        ] {
            let mut flash = Flash::new();
            let mut mem = vec![0xFFu8; size];
            let mut jedec = [0u8; 3];
            flash.command(&mut mem, 0x9F, 0, &[], &mut jedec);
            assert_eq!(jedec, [0xEF, 0x40, expected_cap]);
            let mut rdid = [0u8; 2];
            flash.command(&mut mem, 0x90, 0, &[], &mut rdid);
            assert_eq!(rdid, [0xEF, expected_dev]);
        }
    }
}
