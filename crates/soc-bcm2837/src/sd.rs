//! The SDHOST controller with an SD card behind it. Blocks come from the host.

use crate::Soc;
use lio_core::{BLOCK_READ, BLOCK_WRITE};

const NEW: u32 = 0x8000;
const FAIL: u32 = 0x4000;
const H_DATA: u32 = 1;
const H_CMD_TIMEOUT: u32 = 0x40;
const H_BLOCK: u32 = 0x200;
const H_BUSY: u32 = 0x400;

#[derive(Clone, Copy, PartialEq)]
enum Dir {
    None,
    Read,
    Write,
}

/// An SDHC card.
pub struct Card {
    pub sectors: u32,
    /// Idle, ready, ident, stby, tran, data, rcv, prg.
    state: u32,
    app: bool,
    rca: u32,
    buf: [u8; 512],
    pos: usize,
    len: usize,
    lba: u32,
    dir: Dir,
    multi: bool,
    /// Blocks left after CMD23, or endless.
    left: u32,
    preset: u32,
}

impl Card {
    const fn new() -> Card {
        Card {
            sectors: 0,
            state: 0,
            app: false,
            rca: 0,
            buf: [0; 512],
            pos: 0,
            len: 0,
            lba: 0,
            dir: Dir::None,
            multi: false,
            left: u32::MAX,
            preset: 0,
        }
    }

    fn status(&self) -> u32 {
        self.state << 9 | 1 << 8 | (self.app as u32) << 5
    }

    fn data(&mut self, bytes: &[u8]) {
        self.buf[..bytes.len()].copy_from_slice(bytes);
        self.pos = 0;
        self.len = bytes.len();
        self.dir = Dir::Read;
        self.multi = false;
    }
}

pub struct Sd {
    pub card: Card,
    cmd: u32,
    arg: u32,
    tout: u32,
    cdiv: u32,
    rsp: [u32; 4],
    hsts: u32,
    vdd: u32,
    edm: u32,
    hcfg: u32,
    hbct: u32,
    hblc: u32,
}

impl Sd {
    pub const fn new() -> Sd {
        Sd {
            card: Card::new(),
            cmd: 0,
            arg: 0,
            tout: 0,
            cdiv: 0,
            rsp: [0; 4],
            hsts: 0,
            vdd: 0,
            edm: 0,
            hcfg: 0,
            hbct: 0,
            hblc: 0,
        }
    }

    fn words(&self) -> u32 {
        let c = &self.card;
        match c.dir {
            Dir::None => 0,
            _ => ((c.len - c.pos) / 4) as u32,
        }
    }

    pub fn irq(&self) -> bool {
        let data = self.ready(false) || self.ready(true);
        self.hcfg & 1 << 10 != 0 && self.hsts & H_BUSY != 0
            || self.hcfg & 1 << 8 != 0 && self.hsts & H_BLOCK != 0
            || self.hcfg & 1 << 4 != 0 && data
    }

    /// Has data for, or room from, the DMA.
    pub fn ready(&self, write: bool) -> bool {
        self.card.dir == if write { Dir::Write } else { Dir::Read }
    }
}

impl Soc {
    fn sd_fill(&mut self) {
        let c = &mut self.sd.card;
        if c.lba >= c.sectors || (self.pads.host.block)(BLOCK_READ, c.lba, c.buf.as_mut_ptr(), 1) == 0 {
            c.buf.fill(0);
        }
        c.pos = 0;
        c.len = 512;
    }

    /// Returns the response, or None when the card stays silent.
    fn sd_command(&mut self, n: u32, arg: u32) -> Option<[u32; 4]> {
        let c = &mut self.sd.card;
        if c.sectors == 0 {
            return None;
        }
        let app = core::mem::take(&mut c.app);
        let r1 = |c: &Card| Some([c.status(), 0, 0, 0]);
        match (app, n) {
            (_, 0) => {
                let sectors = c.sectors;
                *c = Card::new();
                c.sectors = sectors;
                Some([0; 4])
            }
            (_, 2) => {
                c.state = 2;
                Some([0x1234_5600, 0x3031_0001, 0x494F_5344, 0x4C49_4F4C])
            }
            (_, 3) => {
                c.state = 3;
                c.rca = 0x4567;
                Some([c.rca << 16 | c.status() & 0x1FFF, 0, 0, 0])
            }
            (true, 6) => r1(c),
            (false, 6) => {
                let mut b = [0u8; 64];
                b[1] = 1;
                (b[2], b[3]) = (0x80, 3);
                for g in 0..6 {
                    (b[4 + g * 2], b[5 + g * 2]) = (0x80, 1);
                }
                // Group 1 function: high speed when asked for.
                let f = arg & 15;
                b[16] = if f == 15 { 0 } else { (f & 1) as u8 };
                b[13] = 3;
                c.data(&b);
                r1(c)
            }
            (_, 7) => {
                c.state = if arg >> 16 == c.rca { 4 } else { 3 };
                r1(c)
            }
            (_, 8) => Some([arg & 0xFFF, 0, 0, 0]),
            (_, 9) => {
                let size = (c.sectors / 1024).max(1) - 1;
                // CSD version 2, bits 127..0 in rsp 3..0.
                Some([0x0A40_0001, size << 16 | 0x7F80, 0x5B59_0000 | size >> 16 & 0x3F, 0x400E_0032])
            }
            (_, 10) => Some([0x1234_5600, 0x3031_0001, 0x494F_5344, 0x4C49_4F4C]),
            (_, 12) => {
                c.dir = Dir::None;
                c.state = 4;
                c.left = u32::MAX;
                r1(c)
            }
            (true, 13) => {
                let mut b = [0; 64];
                b[0] = 0x80;
                c.data(&b);
                r1(c)
            }
            (_, 13) | (_, 16) => r1(c),
            (_, 23) => {
                c.preset = arg & 0xFFFF;
                r1(c)
            }
            (_, 17 | 18) => {
                c.lba = arg;
                c.multi = n == 18;
                c.left = if n == 17 { 1 } else { core::mem::take(&mut c.preset) };
                if c.left == 0 {
                    c.left = u32::MAX;
                }
                c.state = 5;
                c.dir = Dir::Read;
                self.sd_fill();
                r1(&self.sd.card)
            }
            (_, 24 | 25) => {
                c.lba = arg;
                c.multi = n == 25;
                c.left = if n == 24 { 1 } else { core::mem::take(&mut c.preset) };
                if c.left == 0 {
                    c.left = u32::MAX;
                }
                c.state = 6;
                c.dir = Dir::Write;
                c.pos = 0;
                c.len = 512;
                r1(c)
            }
            (_, 32 | 33 | 38) => r1(c),
            (true, 41) => {
                c.state = 1;
                Some([0xC0FF_8000, 0, 0, 0])
            }
            (true, 42) => r1(c),
            (true, 51) => {
                c.data(&[0x02, 0xB5, 0x80, 0x02, 0, 0, 0, 0]);
                r1(c)
            }
            (_, 55) => {
                c.app = true;
                r1(c)
            }
            // Not an SDIO or MMC card.
            _ => None,
        }
    }

    fn sd_block_done(&mut self) {
        let c = &mut self.sd.card;
        if self.sd.hcfg & 1 << 8 != 0 {
            self.sd.hsts |= H_BLOCK;
        }
        if c.len != 512 {
            c.dir = Dir::None;
            return;
        }
        if c.dir == Dir::Write {
            if c.lba < c.sectors {
                (self.pads.host.block)(BLOCK_WRITE, c.lba, c.buf.as_mut_ptr(), 1);
            }
            self.sd.hsts |= H_BUSY;
        }
        c.lba = c.lba.wrapping_add(1);
        if c.left != u32::MAX {
            c.left -= 1;
        }
        self.sd.hblc = self.sd.hblc.saturating_sub(1);
        if c.left == 0 || !c.multi || self.sd.hblc == 0 {
            c.dir = Dir::None;
            c.state = 4;
        } else if c.dir == Dir::Read {
            self.sd_fill();
        } else {
            c.pos = 0;
        }
    }

    pub fn sd_read(&mut self, off: u32) -> u32 {
        let s = &mut self.sd;
        match off {
            0x00 => s.cmd,
            0x04 => s.arg,
            0x08 => s.tout,
            0x0C => s.cdiv,
            0x10..=0x1C => s.rsp[(off - 0x10) as usize / 4],
            0x20 => s.hsts | (s.card.dir != Dir::None) as u32 * H_DATA,
            0x30 => s.vdd,
            0x34 => {
                let (fsm, fill) = match s.card.dir {
                    Dir::None => (1, 0),
                    Dir::Read => (2, s.words().min(16)),
                    Dir::Write => (3, 0),
                };
                s.edm & !0x1FF | fsm | fill << 4
            }
            0x38 => s.hcfg,
            0x3C => s.hbct,
            0x40 => {
                let c = &mut s.card;
                if c.dir != Dir::Read {
                    return 0;
                }
                let p = c.pos;
                let v = u32::from_le_bytes([c.buf[p], c.buf[p + 1], c.buf[p + 2], c.buf[p + 3]]);
                c.pos += 4;
                if c.pos >= c.len {
                    self.sd_block_done();
                }
                self.brk = true;
                v
            }
            0x50 => s.hblc,
            _ => 0,
        }
    }

    pub fn sd_write(&mut self, off: u32, v: u32) {
        let s = &mut self.sd;
        match off {
            0x00 => {
                s.cmd = v & 0x7FFF;
                if v & NEW == 0 {
                    return;
                }
                let r = self.sd_command(v & 63, self.sd.arg);
                let s = &mut self.sd;
                match r {
                    Some(r) => {
                        s.cmd &= !(NEW | FAIL);
                        if v & 0x400 == 0 {
                            s.rsp = r;
                        }
                        if v & 0x800 != 0 {
                            s.hsts |= H_BUSY;
                        }
                    }
                    None if v & 0x400 != 0 => {}
                    None => {
                        s.cmd |= FAIL;
                        s.hsts |= H_CMD_TIMEOUT;
                    }
                }
                self.dma_poke();
            }
            0x04 => s.arg = v,
            0x08 => s.tout = v,
            0x0C => s.cdiv = v & 0x7FF,
            0x20 => s.hsts &= !v,
            0x30 => s.vdd = v & 1,
            0x34 => {
                s.edm = v & !0x1FF;
                if v & 1 << 19 != 0 {
                    s.edm &= !(1 << 19);
                }
            }
            0x38 => s.hcfg = v,
            0x3C => s.hbct = v & 0x3FF,
            0x40 => {
                let c = &mut s.card;
                if c.dir != Dir::Write {
                    return;
                }
                c.buf[c.pos..c.pos + 4].copy_from_slice(&v.to_le_bytes());
                c.pos += 4;
                if c.pos >= 512 {
                    self.sd_block_done();
                }
            }
            0x50 => s.hblc = v & 0x1FF,
            _ => {}
        }
    }
}
