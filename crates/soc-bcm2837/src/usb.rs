//! The USB host controller, with the hub that is in the Pi's Ethernet chip,
//! the Ethernet itself, and a keyboard with a mouse. All of them run at high
//! speed, so nothing needs split transactions.

use crate::{le, Soc, CLOCK_HZ, NEVER, RAM_SIZE};
use lio_core::{NET_LINK, NET_RECV, NET_SEND};

const CHANNELS: usize = 8;
const MAC: [u8; 6] = [0xB8, 0x27, 0xEB, 0x4C, 0x49, 0x4F];
/// The network cable, as opposed to the radio ports.
const PORT_WIRE: u32 = 2;
const POLL: u64 = CLOCK_HZ / 1000;
const UFRAME: u64 = CLOCK_HZ / 8000;
/// Drivers hear of the start of every eighth microframe only.
const SOF: u64 = CLOCK_HZ / 1000;

// Devices.
const HUB: usize = 0;
const ETH: usize = 1;
const HID: usize = 2;

/// Inputs to the machine that stand for the keyboard and the mouse, next to
/// its UARTs: eight bytes are a keyboard report, four a mouse report.
pub const KEYS: u8 = 16;
pub const MOUSE: u8 = 17;

const HUB_DEVICE: [u8; 18] = [18, 1, 0, 2, 9, 0, 1, 64, 0x24, 0x04, 0x14, 0x95, 0, 2, 0, 0, 0, 1];
const HUB_CONFIG: [u8; 25] = [
    9, 2, 25, 0, 1, 1, 0, 0xE0, 1, // configuration, self-powered
    9, 4, 0, 0, 1, 9, 0, 0, 0, // interface
    7, 5, 0x81, 3, 1, 0, 12, // interrupt in
];
const HUB_INFO: [u8; 9] = [9, 0x29, 2, 9, 0, 50, 1, 0, 0xFF];

const HID_DEVICE: [u8; 18] = [18, 1, 0, 2, 0, 0, 0, 64, 0x09, 0x12, 0x01, 0x00, 0, 1, 0, 0, 0, 1];
const HID_CONFIG: [u8; 59] = [
    9, 2, 59, 0, 2, 1, 0, 0xA0, 25, // configuration
    9, 4, 0, 0, 1, 3, 1, 1, 0, // boot keyboard
    9, 0x21, 0x11, 1, 0, 1, 0x22, KEYS_REPORT.len() as u8, 0, //
    7, 5, 0x81, 3, 8, 0, 7, // interrupt in, every 8 ms
    9, 4, 1, 0, 1, 3, 1, 2, 0, // boot mouse
    9, 0x21, 0x11, 1, 0, 1, 0x22, MOUSE_REPORT.len() as u8, 0, //
    7, 5, 0x82, 3, 4, 0, 7,
];
const KEYS_REPORT: [u8; 63] = [
    0x05, 1, 0x09, 6, 0xA1, 1, // keyboard
    0x05, 7, 0x19, 0xE0, 0x29, 0xE7, 0x15, 0, 0x25, 1, 0x75, 1, 0x95, 8, 0x81, 2, // modifiers
    0x95, 1, 0x75, 8, 0x81, 3, // reserved
    0x95, 5, 0x75, 1, 0x05, 8, 0x19, 1, 0x29, 5, 0x91, 2, 0x95, 1, 0x75, 3, 0x91, 3, // lamps
    0x95, 6, 0x75, 8, 0x15, 0, 0x25, 0x65, 0x05, 7, 0x19, 0, 0x29, 0x65, 0x81, 0, 0xC0, // keys
];
const MOUSE_REPORT: [u8; 52] = [
    0x05, 1, 0x09, 2, 0xA1, 1, 0x09, 1, 0xA1, 0, // mouse, pointer
    0x05, 9, 0x19, 1, 0x29, 3, 0x15, 0, 0x25, 1, 0x95, 3, 0x75, 1, 0x81, 2, // buttons
    0x95, 1, 0x75, 5, 0x81, 3, // padding
    0x05, 1, 0x09, 0x30, 0x09, 0x31, 0x09, 0x38, 0x15, 0x81, 0x25, 0x7F, 0x75, 8, 0x95, 3, 0x81, 6, // x, y, wheel
    0xC0, 0xC0,
];

const DEVICE: [u8; 18] = [18, 1, 0, 2, 0xFF, 0, 0xFF, 64, 0x24, 0x04, 0x00, 0xEC, 0, 2, 0, 0, 0, 1];
const CONFIG: [u8; 32] = [
    9, 2, 32, 0, 1, 1, 0, 0xE0, 1, // configuration, self-powered
    9, 4, 0, 0, 2, 0xFF, 0, 0xFF, 0, // interface
    7, 5, 0x81, 2, 0, 2, 0, // bulk in, 512
    7, 5, 0x02, 2, 0, 2, 0, // bulk out, 512
];

#[derive(Clone, Copy)]
struct Chan {
    chr: u32,
    splt: u32,
    int: u32,
    mask: u32,
    siz: u32,
    dma: u32,
    /// A transfer waits for the device.
    busy: bool,
}

/// Control endpoint of a device.
#[derive(Clone, Copy)]
struct Dev {
    /// Behind a port that was reset.
    on: bool,
    addr: u32,
    setup: [u8; 8],
    reply: [u8; 64],
    reply_len: usize,
    reply_at: usize,
    stall: bool,
    /// What the hub says about the port the device is on, and its changes.
    port: u32,
}

impl Dev {
    const NEW: Dev = Dev { on: false, addr: 0, setup: [0; 8], reply: [0; 64], reply_len: 0, reply_at: 0, stall: false, port: 0 };
}

/// Reports for one interrupt endpoint. One arrives in pieces.
#[derive(Clone, Copy)]
struct Reports {
    q: [[u8; 8]; 64],
    head: usize,
    len: usize,
    part: [u8; 8],
    got: usize,
}

impl Reports {
    const NEW: Reports = Reports { q: [[0; 8]; 64], head: 0, len: 0, part: [0; 8], got: 0 };

    fn feed(&mut self, b: u8, size: usize) {
        self.part[self.got] = b;
        self.got += 1;
        if self.got < size {
            return;
        }
        self.got = 0;
        if self.len == 64 {
            self.head = (self.head + 1) % 64;
            self.len -= 1;
        }
        self.q[(self.head + self.len) % 64] = self.part;
        self.len += 1;
    }

    fn pop(&mut self) -> Option<[u8; 8]> {
        if self.len == 0 {
            return None;
        }
        let r = self.q[self.head];
        self.head = (self.head + 1) % 64;
        self.len -= 1;
        Some(r)
    }
}

pub struct Usb {
    ahb: u32,
    cfg: u32,
    otg: u32,
    int: u32,
    mask: u32,
    fifo: [u32; 4],
    hcfg: u32,
    hfir: u32,
    haint_mask: u32,
    port: u32,
    pcg: u32,
    ch: [Chan; CHANNELS],
    sof_at: u64,
    poll_at: u64,
    dev: [Dev; 3],
    keys: Reports,
    mouse: Reports,
    // The Ethernet chip.
    regs: [u32; 0x50],
    phy: [u16; 32],
    up: bool,
    rx: [u8; 2048],
    rx_len: usize,
    tx: [u8; 4096],
    tx_len: usize,
}

const ID_REV: usize = 0;
const HW_CFG: usize = 5;
const PM_CTRL: usize = 8;
const E2P_CMD: usize = 12;
const E2P_DATA: usize = 13;
const MAC_CR: usize = 64;
const MII_ADDR: usize = 69;
const MII_DATA: usize = 70;
const COE_CR: usize = 76;

impl Usb {
    pub const fn new() -> Usb {
        Usb {
            ahb: 0,
            cfg: 0x1400,
            otg: 0x000C_0000,
            int: 0x1000_0000,
            mask: 0,
            fifo: [0x1000, 0x0100_1000, 0, 0],
            hcfg: 0,
            hfir: 7500,
            haint_mask: 0,
            port: 0,
            pcg: 0,
            ch: [Chan { chr: 0, splt: 0, int: 0, mask: 0, siz: 0, dma: 0, busy: false }; CHANNELS],
            sof_at: NEVER,
            poll_at: NEVER,
            dev: [Dev::NEW; 3],
            keys: Reports::NEW,
            mouse: Reports::NEW,
            regs: [0; 0x50],
            phy: [0; 32],
            up: false,
            rx: [0; 2048],
            rx_len: 0,
            tx: [0; 4096],
            tx_len: 0,
        }
    }

    fn haint(&self) -> u32 {
        let mut r = 0;
        for (i, c) in self.ch.iter().enumerate() {
            r |= ((c.int & c.mask != 0) as u32) << i;
        }
        r
    }

    fn status(&self) -> u32 {
        // Host mode; transmit FIFOs are always empty.
        let mut v = self.int | 1 | 1 << 5 | 1 << 26;
        if self.port & 0x2A != 0 {
            v |= 1 << 24;
        }
        if self.haint() & self.haint_mask != 0 {
            v |= 1 << 25;
        }
        v
    }

    /// GPU interrupt 9.
    pub fn irq(&self) -> bool {
        self.ahb & 1 != 0 && self.status() & self.mask != 0
    }

    /// A device was reset by the port it is on.
    fn device_reset(&mut self, d: usize) {
        self.dev[d] = Dev { on: true, port: self.dev[d].port, ..Dev::NEW };
        match d {
            HUB => {
                self.dev[ETH] = Dev::NEW;
                self.dev[HID] = Dev::NEW;
            }
            ETH => {
                self.regs = [0; 0x50];
                self.regs[ID_REV] = 0xEC00_0002;
                self.phy_reset();
                self.rx_len = 0;
                self.tx_len = 0;
            }
            _ => {}
        }
    }

    /// A byte for the keyboard or the mouse.
    pub fn input(&mut self, port: u8, b: u8) {
        match port {
            KEYS => self.keys.feed(b, 8),
            MOUSE => self.mouse.feed(b, 4),
            _ => {}
        }
    }

    /// What an interrupt endpoint has to say.
    fn interrupt(&mut self, d: usize, ep: u32) -> Option<([u8; 8], usize)> {
        match (d, ep) {
            (HUB, 1) => {
                let mut v = 0;
                for p in 1..=2 {
                    v |= ((self.dev[p].port >> 16 != 0) as u8) << p;
                }
                if v == 0 { None } else { Some(([v, 0, 0, 0, 0, 0, 0, 0], 1)) }
            }
            (HID, 1) => self.keys.pop().map(|r| (r, 8)),
            (HID, 2) => self.mouse.pop().map(|r| (r, 4)),
            _ => None,
        }
    }

    /// The hub's SetPortFeature and ClearPortFeature.
    fn port_feature(&mut self, port: usize, feature: u32, set: bool) {
        if port != ETH && port != HID {
            return;
        }
        let p = self.dev[port].port;
        self.dev[port].port = match (feature, set) {
            (4, true) if p & 1 != 0 => {
                self.device_reset(port);
                p & !4 | 0x402 | 0x10_0000
            }
            (8, true) if p & 0x100 == 0 => 0x101 | 0x1_0000,
            (8, false) => {
                self.dev[port].on = false;
                0
            }
            (1, false) => {
                self.dev[port].on = false;
                p & !2
            }
            (2, true) => p | 4,
            (2, false) => p & !4,
            (16..=20, false) => p & !(1 << feature),
            _ => p,
        };
    }

    fn phy_reset(&mut self) {
        self.phy = [0; 32];
        // 100 Mbit/s full duplex, negotiated, link up.
        (self.phy[0], self.phy[1], self.phy[2], self.phy[3]) = (0x1000, 0x782D, 0x0007, 0xC0F1);
        (self.phy[4], self.phy[5], self.phy[6], self.phy[31]) = (0x01E1, 0x45E1, 1, 0x1058);
    }

    fn reg(&self, a: usize) -> u32 {
        self.regs.get(a / 4).copied().unwrap_or(0)
    }

    fn reg_set(&mut self, a: usize, v: u32) {
        let i = a / 4;
        let v = match i {
            ID_REV => return,
            2 => self.regs[2] & !v,
            HW_CFG => v & !0xB,
            4 => v & !3,
            PM_CTRL => {
                if v & 0x10 != 0 {
                    self.phy_reset();
                }
                v & !0x10 | 0x80
            }
            E2P_CMD => {
                let at = v as usize & 0x1FF;
                self.regs[E2P_DATA] = match at {
                    0 => 0xA5,
                    1..=6 => MAC[at - 1] as u32,
                    _ => 0xFF,
                };
                v & !(1 << 31) | 0x200
            }
            MII_ADDR => {
                let r = v as usize >> 6 & 31;
                if v >> 11 & 31 != 1 {
                    if v & 2 == 0 {
                        self.regs[MII_DATA] = 0xFFFF;
                    }
                } else if v & 2 != 0 {
                    let d = self.regs[MII_DATA] as u16;
                    match r {
                        0 if d & 0x8000 != 0 => self.phy_reset(),
                        0 => self.phy[0] = d & !0x200,
                        1..=3 | 5 | 6 | 31 => {}
                        _ => self.phy[r] = d,
                    }
                } else {
                    self.regs[MII_DATA] = self.phy[r] as u32;
                }
                v & !1
            }
            _ => v,
        };
        if let Some(r) = self.regs.get_mut(i) {
            *r = v;
        }
    }

    /// A control request, after its data (if it goes to the device).
    fn control(&mut self, d: usize, data: &[u8]) {
        let s = self.dev[d].setup;
        let w = |i: usize| u16::from_le_bytes([s[i], s[i + 1]]);
        let (value, index, len) = (w(2), w(4) as usize, w(6) as usize);
        self.dev[d].reply_len = 0;
        self.dev[d].reply_at = 0;
        self.dev[d].stall = false;
        let word;
        let out: &[u8] = match (d, s[0], s[1]) {
            (HUB, 0x80, 6) if value == 0x100 => &HUB_DEVICE,
            (ETH, 0x80, 6) if value == 0x100 => &DEVICE,
            (HID, 0x80, 6) if value == 0x100 => &HID_DEVICE,
            (HUB, 0x80, 6) if value == 0x200 => &HUB_CONFIG,
            (ETH, 0x80, 6) if value == 0x200 => &CONFIG,
            (HID, 0x80, 6) if value == 0x200 => &HID_CONFIG,
            (HID, 0x81, 6) if value == 0x2200 && index < 2 => [&KEYS_REPORT[..], &MOUSE_REPORT[..]][index],
            (_, 0x80 | 0x81, 6) => {
                self.dev[d].stall = true;
                return;
            }
            (_, 0x80, 0) => &[1, 0],
            (_, 0x81 | 0x82, 0) => &[0, 0],
            (_, 0x80, 8) => &[1],
            (_, 0x81, 10) => &[0],
            (_, 0x00, 5) => {
                self.dev[d].addr = value as u32 & 0x7F;
                return;
            }
            (HUB, 0xA0, 6) => &HUB_INFO,
            (HUB, 0xA0, 0) => &[0; 4],
            (HUB, 0xA3, 0) => {
                word = if index == ETH || index == HID { self.dev[index].port } else { 0 }.to_le_bytes();
                &word
            }
            (HUB, 0x23, 1 | 3) => {
                self.port_feature(index, value as u32, s[1] == 3);
                return;
            }
            (HID, 0xA1, 1) => &[0; 8],
            (ETH, 0xC0, 0xA1) => {
                word = self.reg(index).to_le_bytes();
                &word
            }
            (ETH, 0xC0, 0xA2) => &[0; 64],
            (ETH, 0x40, 0xA0) => {
                if let Some(d) = data.get(..4) {
                    self.reg_set(index, u32::from_le_bytes([d[0], d[1], d[2], d[3]]));
                }
                return;
            }
            _ => return,
        };
        let n = out.len().min(len).min(64);
        self.dev[d].reply[..n].copy_from_slice(&out[..n]);
        self.dev[d].reply_len = n;
    }
}

/// Ones' complement sum of 16-bit words as they lie in memory.
fn sum(b: &[u8]) -> u16 {
    let mut s = 0u32;
    for c in b.chunks(2) {
        s += u16::from_le_bytes([c[0], *c.get(1).unwrap_or(&0)]) as u32;
    }
    while s >> 16 != 0 {
        s = (s & 0xFFFF) + (s >> 16);
    }
    s as u16
}

impl Soc {
    pub fn usb_reset(&mut self) {
        if self.usb.up {
            (self.pads.host.net)(NET_LINK, PORT_WIRE, core::ptr::null_mut(), 0);
        }
        self.usb = Usb::new();
    }

    /// Frames from the host and start-of-frame interrupts; the next such event.
    pub fn usb_service(&mut self) -> u64 {
        if self.usb.sof_at != NEVER && self.now >= self.usb.sof_at {
            self.usb.int |= 8;
            self.usb.sof_at = (self.now / SOF + 1) * SOF;
        }
        if self.usb.poll_at != NEVER && self.now >= self.usb.poll_at {
            self.usb.poll_at = self.now + POLL;
            self.usb_receive();
        }
        // Nothing to do at a start of frame that is already pending.
        let sof = if self.usb.int & 8 != 0 { NEVER } else { self.usb.sof_at };
        sof.min(self.usb.poll_at)
    }

    fn usb_receive(&mut self) {
        for _ in 0..8 {
            if self.usb.rx_len > 0 {
                for i in 0..CHANNELS {
                    if self.usb.ch[i].busy {
                        self.usb_transfer(i);
                    }
                }
            }
            if self.usb.rx_len > 0 || !self.usb.up {
                return;
            }
            let off = 4 + (self.usb.regs[HW_CFG] as usize >> 9 & 3);
            let n = (self.pads.host.net)(NET_RECV, PORT_WIRE, self.usb.rx[off..].as_mut_ptr(), 1600) as usize & 0xFFFF;
            if n < 14 {
                return;
            }
            let n = n.min(1600);
            let u = &mut self.usb;
            // Receive status, the frame, a check sequence and maybe a checksum.
            let csum = sum(&u.rx[off + 14..off + n]);
            let mut end = off + n;
            u.rx[end..end + 4].fill(0);
            end += 4;
            if u.regs[COE_CR] & 1 != 0 {
                u.rx[end..end + 2].copy_from_slice(&csum.to_le_bytes());
                end += 2;
            }
            let multicast = if u.rx[off] & 1 != 0 { 0x400 } else { 0 };
            let head = ((end - off) as u32) << 16 | 0x20 | multicast;
            u.rx[..4].copy_from_slice(&head.to_le_bytes());
            u.rx_len = end;
        }
    }

    /// One bulk transfer to the chip: a command, perhaps a checksum, a frame.
    fn usb_send(&mut self) {
        let u = &mut self.usb;
        let n = core::mem::take(&mut u.tx_len);
        if n < 8 + 14 {
            return;
        }
        let cmd = le(&u.tx, 4, 4) as u32;
        let mut at = 8;
        if cmd & 0x4000 != 0 {
            let w = le(&u.tx, 8, 4) as u32;
            at = 12;
            let (start, field) = (at + (w & 0xFFFF) as usize, at + (w >> 16) as usize);
            if start < n && field + 2 <= n {
                let s = !sum(&u.tx[start..n]);
                u.tx[field..field + 2].copy_from_slice(&s.to_le_bytes());
            }
        }
        if u.up && n > at + 14 {
            (self.pads.host.net)(NET_SEND, PORT_WIRE, self.usb.tx[at..].as_mut_ptr(), (n - at) as u32);
            // Answers are often there at once.
            self.usb.poll_at = self.now + POLL / 20;
        }
    }

    fn usb_transfer(&mut self, i: usize) {
        let c = self.usb.ch[i];
        let mps = (c.chr & 0x7FF).max(1) as usize;
        let ep = c.chr >> 11 & 15;
        let dir_in = c.chr & 0x8000 != 0;
        let want = (c.siz & 0x7_FFFF) as usize;
        let mut pid = c.siz >> 29;
        let mem = (c.dma & 0x3FFF_FFFF) as usize;
        let addr = c.chr >> 22 & 0x7F;
        let dev = self.usb.dev.iter().position(|d| d.on && d.addr == addr);
        let mut n = 0;
        let mut bits = 0x23;
        let d = dev.unwrap_or(HUB);
        if dev.is_none() || self.usb.port & 4 == 0 || mem + want.max(8) > RAM_SIZE {
            bits = 0x82; // transaction error
        } else if ep == 0 {
            if pid == 3 {
                let mut s = [0; 8];
                s.copy_from_slice(&self.ram[mem..mem + 8]);
                n = want;
                let u = &mut self.usb;
                u.dev[d].setup = s;
                u.dev[d].reply_len = 0;
                u.dev[d].stall = false;
                if s[0] & 0x80 != 0 || s[6] == 0 && s[7] == 0 {
                    // Nothing more is coming from the host. A new address is
                    // in force only after the status stage.
                    if s[..2] != [0, 5] {
                        u.control(d, &[]);
                    }
                }
            } else if dir_in {
                if self.usb.dev[d].setup[..2] == [0, 5] {
                    self.usb.control(d, &[]);
                }
                let u = &mut self.usb.dev[d];
                if u.stall {
                    bits = 0x0A;
                } else {
                    n = want.min(u.reply_len - u.reply_at.min(u.reply_len));
                    self.ram[mem..mem + n].copy_from_slice(&u.reply[u.reply_at..u.reply_at + n]);
                    u.reply_at += n;
                }
            } else {
                n = want;
                if want > 0 {
                    let mut b = [0; 64];
                    let k = want.min(64);
                    b[..k].copy_from_slice(&self.ram[mem..mem + k]);
                    self.usb.control(d, &b[..k]);
                }
            }
        } else if c.chr >> 18 & 3 == 3 && dir_in {
            match self.usb.interrupt(d, ep) {
                Some((b, len)) => {
                    n = len.min(want);
                    self.ram[mem..mem + n].copy_from_slice(&b[..n]);
                }
                // Nothing to say: the driver asks again at its interval.
                None => bits = 0x12,
            }
        } else if d == ETH && ep == 1 && dir_in {
            let u = &mut self.usb;
            if u.rx_len == 0 {
                // The controller retries by itself while the device has nothing.
                u.ch[i].busy = true;
                return;
            }
            n = u.rx_len.min(want);
            self.ram[mem..mem + n].copy_from_slice(&u.rx[..n]);
            u.rx_len = 0;
        } else if d == ETH && ep == 2 && !dir_in {
            n = want;
            let u = &mut self.usb;
            let k = want.min(u.tx.len() - u.tx_len);
            u.tx[u.tx_len..u.tx_len + k].copy_from_slice(&self.ram[mem..mem + k]);
            u.tx_len += k;
            // The frame ends with a short packet, or where its command says.
            let need = 8 + (le(&u.tx, 0, 4) as usize & 0x7FF);
            if want % mps != 0 || want == 0 || u.tx_len >= need {
                self.usb_send();
            }
        } else {
            bits = 0x0A;
        }
        let u = &mut self.usb;
        let c = &mut u.ch[i];
        if bits == 0x23 {
            let packets = n.div_ceil(mps).max(1) as u32;
            if packets & 1 != 0 {
                pid = if pid == 2 { 0 } else { 2 };
            }
            let left = (c.siz >> 19 & 0x3FF).saturating_sub(packets);
            c.siz = pid << 29 | left << 19 | (want - n) as u32;
            c.dma = c.dma.wrapping_add(n as u32);
        }
        if self.resv_any {
            self.broken = [true; 4];
        }
        c.busy = false;
        c.chr &= !0xC000_0000;
        c.int |= bits;
        u.dev[d].reply_at = u.dev[d].reply_at.min(64);
    }

    pub fn usb_read(&mut self, off: u32) -> u32 {
        let u = &self.usb;
        match off {
            0x000 => u.otg,
            0x008 => u.ahb,
            0x00C => u.cfg,
            0x010 => 1 << 31,
            0x014 => u.status(),
            0x018 => u.mask,
            0x024 => u.fifo[0],
            0x028 => u.fifo[1],
            0x02C => 0x0008_0100,
            0x040 => 0x4F54_280A,
            0x044 => 0,
            0x048 => 0x228D_DD50,
            0x04C => 0x0FF0_00E8,
            0x050 => 0x1FF0_0020,
            0x100 => u.fifo[2],
            0x400 => u.hcfg,
            0x404 => u.hfir,
            0x408 => {
                let left = UFRAME - self.now % UFRAME;
                (self.now / UFRAME) as u32 & 0x3FFF | ((left * 7500 / UFRAME) as u32) << 16
            }
            0x410 => 0x0008_0100,
            0x414 => u.haint(),
            0x418 => u.haint_mask,
            0x440 => u.port,
            0x500..0x600 => {
                let c = &u.ch[(off as usize - 0x500) >> 5];
                match off & 0x1F {
                    0x00 => c.chr,
                    0x04 => c.splt,
                    0x08 => c.int,
                    0x0C => c.mask,
                    0x10 => c.siz,
                    0x14 => c.dma,
                    _ => 0,
                }
            }
            0xE00 => u.pcg,
            _ => 0,
        }
    }

    pub fn usb_write(&mut self, off: u32, v: u32) {
        let now = self.now;
        let u = &mut self.usb;
        match off {
            0x000 => u.otg = u.otg & 0xFFFF_0000 | v & 0xFFFF,
            0x008 => u.ahb = v,
            0x00C => u.cfg = v,
            0x010 => {
                if v & 1 != 0 {
                    let (up, dev) = (u.up, u.dev);
                    let (regs, phy) = (u.regs, u.phy);
                    *u = Usb::new();
                    (u.up, u.dev, u.regs, u.phy) = (up, dev, regs, phy);
                }
            }
            0x014 => u.int &= !(v & 0xF8C0_1C0E),
            0x018 => {
                u.mask = v;
                u.sof_at = if v & 8 != 0 { (now / SOF + 1) * SOF } else { NEVER };
            }
            0x024 => u.fifo[0] = v,
            0x028 => u.fifo[1] = v,
            0x100 => u.fifo[2] = v,
            0x400 => u.hcfg = v,
            0x404 => u.hfir = v,
            0x418 => u.haint_mask = v,
            0x440 => {
                let was = u.port;
                let mut p = was & !(v & 0x2A);
                if v & 4 != 0 {
                    p &= !4;
                }
                p = p & !0x0001_F1C0 | v & 0x0001_F1C0;
                if p & 0x1000 == 0 {
                    p &= !5;
                } else if was & 0x1000 == 0 {
                    p |= 3 | 1 << 10;
                }
                if was & 0x100 != 0 && v & 0x100 == 0 && p & 1 != 0 {
                    // Reset is over: a high-speed device.
                    p |= 0xC;
                    p &= !(3 << 17);
                    u.device_reset(HUB);
                }
                u.port = p;
            }
            0x500..0x600 => {
                let i = (off as usize - 0x500) >> 5;
                let c = &mut u.ch[i];
                match off & 0x1F {
                    0x00 => {
                        c.chr = v;
                        if v & 1 << 30 != 0 {
                            if v & 1 << 31 != 0 {
                                c.int |= 2;
                            }
                            c.chr &= !0xC000_0000;
                            c.busy = false;
                        } else if v & 1 << 31 != 0 {
                            self.usb_transfer(i);
                            // Receiving and sending switched on: the link is up.
                            if !self.usb.up && self.usb.regs[MAC_CR] & 0xC == 0xC {
                                self.usb.up = true;
                                let mut mac = MAC;
                                (self.pads.host.net)(NET_LINK, PORT_WIRE, mac.as_mut_ptr(), 6);
                                self.usb.poll_at = now;
                            }
                        }
                    }
                    0x04 => c.splt = v,
                    0x08 => c.int &= !v,
                    0x0C => c.mask = v,
                    0x10 => c.siz = v,
                    0x14 => c.dma = v,
                    _ => {}
                }
            }
            0xE00 => u.pcg = v,
            _ => {}
        }
    }
}
