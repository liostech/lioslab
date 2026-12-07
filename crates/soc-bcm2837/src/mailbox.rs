//! The VideoCore mailbox: property channel and framebuffer.

use crate::{gpio::ACT_LED, le, Soc, ARM_RAM, RAM_SIZE};
use lio_core::Fifo;

/// Where the GPU places the framebuffer and other allocations.
const FB_BASE: u32 = ARM_RAM + (1 << 20);
const FB_MAX: u32 = RAM_SIZE as u32 - FB_BASE;

pub struct Mbox {
    /// Replies, as 4 little-endian bytes each.
    fifo: Fifo<32>,
    config: u32,
    width: u32,
    height: u32,
    vwidth: u32,
    vheight: u32,
    depth: u32,
    xoff: u32,
    yoff: u32,
    /// 1 RGB, 0 BGR.
    order: u32,
    active: bool,
    blank: bool,
    /// Generic timer lines last seen per core, for the local controller.
    pub timers: [u32; 4],
}

impl Mbox {
    pub const fn new() -> Mbox {
        Mbox {
            fifo: Fifo::new(),
            config: 0,
            width: 640,
            height: 480,
            vwidth: 640,
            vheight: 480,
            depth: 32,
            xoff: 0,
            yoff: 0,
            order: 1,
            active: false,
            blank: false,
            timers: [0; 4],
        }
    }

    pub fn irq(&self) -> bool {
        self.config & 1 != 0 && !self.fifo.is_empty()
    }

    fn pitch(&self) -> u32 {
        (self.vwidth * self.depth / 8 + 15) & !15
    }

    fn size(&self) -> u32 {
        self.pitch() * self.vheight
    }

    /// Address (0 when there is none), width, height, pitch, depth, order.
    pub fn framebuffer(&self, what: u32) -> u32 {
        if !self.active || self.blank {
            return 0;
        }
        match what {
            0 => FB_BASE + self.yoff * self.pitch() + self.xoff * (self.depth / 8),
            1 => self.width,
            2 => self.height,
            3 => self.pitch(),
            4 => self.depth,
            _ => self.order,
        }
    }

    fn clamp(&mut self) {
        self.width = self.width.clamp(1, 1920);
        self.height = self.height.clamp(1, 1200);
        self.vwidth = self.vwidth.clamp(self.width, 4096);
        self.vheight = self.vheight.clamp(self.height, 4096);
        if !matches!(self.depth, 8 | 16 | 24 | 32) {
            self.depth = 32;
        }
        while self.size() > FB_MAX {
            self.vheight = self.vheight / 2;
            if self.vheight < self.height {
                self.vheight = self.height;
                break;
            }
        }
        self.xoff = self.xoff.min(self.vwidth - self.width);
        self.yoff = self.yoff.min(self.vheight - self.height);
        if self.yoff * self.pitch() + self.height * self.pitch() > FB_MAX {
            self.yoff = 0;
        }
    }
}

impl Soc {
    fn word(&self, a: u32) -> u32 {
        if a as usize <= RAM_SIZE - 4 { le(self.ram, a as usize, 4) as u32 } else { 0 }
    }

    fn put_word(&mut self, a: u32, v: u32) {
        if a as usize <= RAM_SIZE - 4 {
            self.ram[a as usize..a as usize + 4].copy_from_slice(&v.to_le_bytes());
        }
    }

    pub fn mbox_read(&mut self, off: u32) -> u32 {
        match off {
            0x880 => {
                if self.mbox.fifo.is_empty() {
                    return 0;
                }
                let mut b = [0; 4];
                for x in &mut b {
                    *x = self.mbox.fifo.pop().unwrap_or(0);
                }
                u32::from_le_bytes(b)
            }
            // Status: empty bit for the read side; the write side never fills.
            0x898 => (self.mbox.fifo.is_empty() as u32) << 30,
            0x8B8 => 1 << 30,
            0x89C => self.mbox.config | (self.mbox.irq() as u32) << 4,
            _ => 0,
        }
    }

    pub fn mbox_write(&mut self, off: u32, v: u32) {
        match off {
            0x89C => self.mbox.config = v & 7,
            0x8A0 => {
                let addr = v & 0x3FFF_FFF0;
                match v & 15 {
                    8 => self.properties(addr),
                    1 => self.legacy_fb(addr),
                    _ => return,
                }
                // Channel 1 answers with a zero for success.
                let reply = if v & 15 == 1 { 1 } else { v };
                if self.mbox.fifo.len() <= 28 {
                    for b in reply.to_le_bytes() {
                        self.mbox.fifo.push(b);
                    }
                }
            }
            _ => {}
        }
    }

    fn legacy_fb(&mut self, a: u32) {
        let w: [u32; 8] = core::array::from_fn(|i| self.word(a + i as u32 * 4));
        let m = &mut self.mbox;
        (m.width, m.height, m.vwidth, m.vheight) = (w[0], w[1], w[2], w[3]);
        (m.depth, m.xoff, m.yoff) = (w[5], w[6], w[7]);
        m.clamp();
        m.active = true;
        let (pitch, size) = (m.pitch(), m.size());
        self.put_word(a + 16, pitch);
        self.put_word(a + 32, FB_BASE | 0xC000_0000);
        self.put_word(a + 36, size);
    }

    fn properties(&mut self, a: u32) {
        let total = self.word(a);
        let mut p = a + 8;
        let end = a.wrapping_add(total.min(1 << 16));
        while p + 12 <= end {
            let tag = self.word(p);
            if tag == 0 {
                break;
            }
            let size = self.word(p + 4).min(1 << 16);
            let d = p + 12;
            let n = self.property(tag, d, size);
            if let Some(n) = n {
                self.put_word(p + 8, 1 << 31 | n);
            }
            p = d + (size + 3 & !3);
        }
        self.put_word(a + 4, 0x8000_0000);
    }

    fn reply(&mut self, d: u32, size: u32, vals: &[u32]) -> Option<u32> {
        for (i, v) in vals.iter().enumerate() {
            if (i as u32 + 1) * 4 <= size {
                self.put_word(d + i as u32 * 4, *v);
            }
        }
        Some(vals.len() as u32 * 4)
    }

    fn clock(id: u32) -> u32 {
        match id {
            1 => 200_000_000,
            2 => 48_000_000,
            3 => 1_200_000_000,
            4 => 250_000_000,
            5..=8 => 300_000_000,
            9 => 500_000_000,
            10 => 25_200_000,
            _ => 0,
        }
    }

    fn property(&mut self, tag: u32, d: u32, size: u32) -> Option<u32> {
        let (a, b) = (self.word(d), self.word(d + 4));
        let vals: [u32; 4];
        let n: usize;
        macro_rules! r {
            ($($v:expr),*) => {{
                let v = [$($v),*];
                n = v.len();
                let mut t = [0; 4];
                t[..n].copy_from_slice(&v);
                vals = t;
            }};
        }
        match tag {
            0x0000_0001 => r!(0x5F9F_9C9A),
            0x0001_0001 => r!(0),
            0x0001_0002 => r!(0x00A0_2082),
            0x0001_0003 => r!(0x0000_27B8, 0x0100),
            0x0001_0004 => r!(0x1234_5678, 0),
            0x0001_0005 => r!(0, ARM_RAM),
            0x0001_0006 => r!(ARM_RAM, RAM_SIZE as u32 - ARM_RAM),
            0x0001_0007 => r!(0, 3, 0, 4),
            0x0002_0001 | 0x0002_8001 => r!(a, b & 1 | (tag >> 15 & 1 == 0) as u32),
            0x0002_0002 => r!(a, 0),
            0x0003_0001 | 0x0003_8001 => r!(a, 1),
            0x0003_0002 | 0x0003_8002 | 0x0003_0004 | 0x0003_0007 | 0x0003_0047 => r!(a, Self::clock(a)),
            0x0003_0003 | 0x0003_8003 | 0x0003_0005 | 0x0003_0008 => r!(a, 1_200_000),
            0x0003_0006 => r!(a, 45_000),
            0x0003_000A => r!(a, 85_000),
            0x0003_000C => r!(1),
            0x0003_000D => r!(ARM_RAM | 0xC000_0000),
            0x0003_000E | 0x0003_000F => r!(0),
            0x0003_0043 => r!(0, 1, 0, 0),
            0x0003_8043 => r!(0),
            0x0004_0013 => r!(1),
            0x0004_801F | 0x0004_8020 => r!(0),
            0x0003_0041 => r!(0, self.gpio.act as u32),
            0x0003_8041 => {
                if a == 130 {
                    self.gpio.act = b & 1 != 0;
                    self.pad_update(ACT_LED);
                }
                r!(0)
            }
            0x0004_0001 => {
                self.mbox.clamp();
                self.mbox.active = true;
                let s = self.mbox.size();
                r!(FB_BASE | 0xC000_0000, s)
            }
            0x0004_8001 => {
                self.mbox.active = false;
                r!()
            }
            0x0004_0002 => {
                self.mbox.blank = a & 1 != 0;
                r!(a & 1)
            }
            0x0004_0003 => r!(self.mbox.width, self.mbox.height),
            0x0004_4003 | 0x0004_4004 => r!(a, b),
            0x0004_8003 => {
                (self.mbox.width, self.mbox.height) = (a, b);
                self.mbox.clamp();
                r!(self.mbox.width, self.mbox.height)
            }
            0x0004_0004 => r!(self.mbox.vwidth, self.mbox.vheight),
            0x0004_8004 => {
                (self.mbox.vwidth, self.mbox.vheight) = (a, b);
                self.mbox.clamp();
                r!(self.mbox.vwidth, self.mbox.vheight)
            }
            0x0004_0005 => r!(self.mbox.depth),
            0x0004_4005 => r!(a),
            0x0004_8005 => {
                self.mbox.depth = a;
                self.mbox.clamp();
                r!(self.mbox.depth)
            }
            0x0004_0006 => r!(self.mbox.order),
            0x0004_4006 => r!(a),
            0x0004_8006 => {
                self.mbox.order = a & 1;
                r!(a & 1)
            }
            0x0004_0007 | 0x0004_4007 | 0x0004_8007 => r!(2),
            0x0004_0008 => r!(self.mbox.pitch()),
            0x0004_0009 => r!(self.mbox.xoff, self.mbox.yoff),
            0x0004_4009 => r!(a, b),
            0x0004_8009 => {
                (self.mbox.xoff, self.mbox.yoff) = (a, b);
                self.mbox.clamp();
                r!(self.mbox.xoff, self.mbox.yoff)
            }
            0x0004_000A | 0x0004_400A | 0x0004_800A => r!(0, 0, 0, 0),
            0x0004_800B => r!(0),
            0x0004_800E | 0x0004_800F => r!(0),
            0x0005_0001 => r!(),
            0x0006_0001 => r!(0x7F35),
            _ => {
                self.missing(tag);
                return None;
            }
        }
        self.reply(d, size, &vals[..n])
    }
}
