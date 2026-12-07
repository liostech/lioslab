//! The radio: just enough of the analog parts for the PHY library's
//! calibration to finish, and the Wi-Fi MAC.

use crate::sys::Sys;
use crate::Chip;
use lio_core::air::{Air, FRAME_MAX, PORT_AP};

/// Registers behind the analog I2C masters: host, block, register.
pub struct Analog {
    reg: [[[u8; 32]; 16]; 2],
    /// Last answer per master.
    data: [u32; 16],
}

impl Analog {
    pub const fn new() -> Analog {
        Analog { reg: [[[0; 32]; 16]; 2], data: [0; 16] }
    }

    /// Command: block, register, data, write flag in bit 24. It finishes at once.
    fn command(&mut self, host: usize, v: u32) {
        let (block, reg) = ((v & 0xFF) as usize, (v >> 8 & 0xFF) as usize);
        let r = &mut self.reg[block >> 4 & 1][block & 15][reg & 31];
        if v >> 24 & 1 != 0 {
            *r = (v >> 16) as u8;
        }
        self.data[host & 15] = v & 0xFFFF | (*r as u32) << 16;
    }
}

/// Register offsets of the Wi-Fi MAC from the peripheral base.
struct Map {
    block: usize,
    status: usize,
    clear: usize,
    /// Transmit queue errors and completions, and how to clear them.
    err: usize,
    err_clear: usize,
    ok: usize,
    ok_clear: usize,
    /// First transmit control register; queues count down from here.
    tx: usize,
    len: usize,
    len_step: usize,
    result: usize,
    awake: usize,
    /// Bytes in front of a received frame.
    head: usize,
    int_rx: u32,
}

const C3_S3: Map = Map {
    block: 0x33,
    status: 0x33C3C,
    clear: 0x33C40,
    err: 0x33CA8,
    err_clear: 0x33CA4,
    ok: 0x33CB0,
    ok_clear: 0x33CAC,
    tx: 0x33D08,
    len: 0x342F8,
    len_step: 76,
    result: 0x34320,
    awake: 0x33D14,
    head: 48,
    int_rx: 1 << 14,
};
const ESP32: Map = Map {
    block: 0x33,
    status: 0x33C48,
    clear: 0x33C4C,
    err: 0x33CC0,
    err_clear: 0x33CBC,
    ok: 0x33CC8,
    ok_clear: 0x33CC4,
    tx: 0x33D20,
    len: 0x34258,
    len_step: 60,
    result: 0x34270,
    awake: 0x33D24,
    head: 28,
    int_rx: 1 << 2,
};

const QUEUES: usize = 8;
const RX_RELOAD: usize = 0x84;
const RX_BASE: usize = 0x88;
const RX_NEXT: usize = 0x8C;
const RX_LAST: usize = 0x90;

const INT_TX: u32 = 0x80;


pub struct Mac {
    status: u32,
    ok: u32,
    /// When a queue's frame has been sent, in cycles; `u64::MAX` when idle.
    due: [u64; QUEUES],
    /// Next receive descriptor, and the one used last.
    next: u32,
    last: u32,
    /// When the next frame may arrive, in cycles.
    rx_due: u64,
    on: bool,
    frame: [u8; FRAME_MAX],
    pub air: Air,
}

impl Mac {
    pub const fn new() -> Mac {
        Mac {
            status: 0,
            ok: 0,
            due: [u64::MAX; QUEUES],
            next: 0,
            last: 0,
            rx_due: u64::MAX,
            on: false,
            frame: [0; FRAME_MAX],
            air: Air::new(),
        }
    }
    pub fn irq(&self) -> bool {
        self.status != 0
    }
    pub fn next_event(&self) -> u64 {
        if !self.on {
            return u64::MAX;
        }
        self.due.iter().fold(self.rx_due, |a, b| a.min(*b))
    }
}

impl Sys {
    const fn mac_map(&self) -> &'static Map {
        match self.chip {
            Chip::Esp32 => &ESP32,
            _ => &C3_S3,
        }
    }
    fn us(&self) -> u64 {
        self.now / (self.chip.hz() / 1_000_000)
    }

    pub fn mac_reset(&mut self) {
        let host = self.pads.host;
        self.mac.air.reset(&host);
        self.mac.status = 0;
        self.mac.ok = 0;
        self.mac.due = [u64::MAX; QUEUES];
        self.mac.next = 0;
        self.mac.last = 0;
        self.mac.on = false;
    }

    pub fn mac_read(&self, o: usize) -> Option<u32> {
        let m = self.mac_map();
        let v = self.reg(o >> 12, o & 0xFFF);
        Some(match o {
            _ if o == m.status => self.mac.status,
            _ if o == m.err => 0,
            _ if o == m.ok => self.mac.ok,
            _ if o == m.awake => v | 1,
            _ if o == m.block << 12 | RX_NEXT => self.mac.next,
            _ if o == m.block << 12 | RX_LAST => self.mac.last,
            // Microseconds, and the access point's idea of them.
            0x35000 => self.us() as u32,
            0x33C00 if self.chip == Chip::Esp32 => self.us() as u32,
            0x35014 if self.chip == Chip::Esp32 => self.us() as u32,
            0x35018 if self.chip == Chip::Esp32 => (self.us() >> 32) as u32,
            0x35018 => self.us() as u32,
            0x3501C => (self.us() >> 32) as u32,
            _ => return None,
        })
    }

    pub fn mac_write(&mut self, o: usize, v: u32) {
        let m = self.mac_map();
        if o == m.clear {
            self.mac.status &= !v;
        } else if o == m.ok_clear {
            self.mac.ok &= !v;
            self.set_reg(o >> 12, o & 0xFFF, 0);
        } else if o == m.err_clear {
            self.set_reg(o >> 12, o & 0xFFF, 0);
        } else if o == m.block << 12 | RX_BASE {
            self.mac.next = v;
            self.mac_start();
        } else if o == m.block << 12 | RX_RELOAD {
            if v & 1 != 0 {
                // The list got longer: look again where it ended.
                if self.mac.next == 0 && self.mac.last != 0 {
                    self.mac.next = self.ram_read32(self.mac.last + 8);
                }
                self.set_reg(m.block, RX_RELOAD, v & !1);
            }
            self.mac_start();
        } else if o <= m.tx && o > m.tx - 8 * QUEUES && (m.tx - o) % 8 == 0 && v >> 30 == 3 {
            let q = (m.tx - o) / 8;
            if self.mac.due[q] == u64::MAX {
                let bytes = self.reg((m.len - q * m.len_step) >> 12, (m.len - q * m.len_step) & 0xFFF) & 0xFFF;
                // Preamble, the frame at 11 Mbit/s or so, and the ACK.
                let us = 250 + bytes as u64 * 8 / 11;
                self.mac.due[q] = self.now + us * (self.chip.hz() / 1_000_000);
            }
        }
    }

    fn mac_start(&mut self) {
        if !self.mac.on {
            self.mac.on = true;
            self.mac.rx_due = self.now;
        }
    }

    pub fn mac_service(&mut self) {
        if !self.mac.on {
            return;
        }
        let (now, us) = (self.now, self.us());
        let per_us = self.chip.hz() / 1_000_000;
        let host = self.pads.host;
        for q in 0..QUEUES {
            if self.mac.due[q] <= now {
                self.mac.due[q] = u64::MAX;
                self.mac_transmit(q, us, &host);
            }
        }
        if now >= self.mac.rx_due {
            if us >= self.mac.air.next() {
                self.mac.air.poll(us, &host);
            }
            let mut wait = self.mac.air.next().saturating_sub(us).max(1);
            if !self.mac.air.empty() {
                // Nobody listening: the frame is gone.
                let listening = self.reg(self.mac_map().block, RX_RELOAD) >> 31 != 0;
                if !listening || self.mac_receive() {
                    self.mac.air.pop();
                }
                wait = wait.min(400);
            }
            self.mac.rx_due = now + wait * per_us;
        }
    }

    fn mac_transmit(&mut self, q: usize, us: u64, host: &lio_core::Host) {
        let m = self.mac_map();
        let ctl = m.tx - 8 * q;
        let v = self.reg(ctl >> 12, ctl & 0xFFF);
        let base = if self.chip == Chip::Esp32 { 0x3FF0_0000 } else { 0x3FC0_0000 };
        let mut desc = base | v & 0xF_FFFF;
        let mut n = 0;
        for _ in 0..8 {
            if desc == 0 {
                break;
            }
            let (ctl, buf) = (self.ram_read32(desc), self.ram_read32(desc + 4));
            for i in 0..ctl >> 12 & 0xFFF {
                if n < FRAME_MAX {
                    let a = buf + i;
                    self.mac.frame[n] = (self.ram_read32(a & !3) >> (8 * (a & 3))) as u8;
                    n += 1;
                }
            }
            if ctl >> 30 & 1 != 0 {
                break;
            }
            desc = self.ram_read32(desc + 8);
        }
        let len = m.len - q * m.len_step;
        let total = (self.reg(len >> 12, len & 0xFFF) & 0xFFF) as usize;
        // The length on the air includes the checksum.
        if total > 4 {
            n = n.min(total - 4);
        }
        let mac = &mut self.mac;
        mac.air.sent(&mac.frame[..n], us, host);
        self.set_reg(ctl >> 12, ctl & 0xFFF, v & 0x3FFF_FFFF);
        let res = m.result - q * m.len_step;
        self.set_reg(res >> 12, res & 0xFFF, 0);
        self.mac.ok |= 1 << q;
        self.mac.status |= INT_TX;
        // Answers come quickly.
        self.mac.rx_due = self.mac.rx_due.min(self.now + 200 * (self.chip.hz() / 1_000_000));
    }

    /// Put the frame at the front of the queue into memory.
    fn mac_receive(&mut self) -> bool {
        let m = self.mac_map();
        let d = self.mac.next;
        if d == 0 || self.ram_read32(d) >> 31 == 0 {
            return false;
        }
        let mac = &mut self.mac;
        let Some((port, f)) = mac.air.front() else { return true };
        let n = f.len();
        mac.frame[..n].copy_from_slice(f);
        let ctl = self.ram_read32(d);
        let buf = self.ram_read32(d + 4);
        let size = (ctl & 0xFFF) as usize;
        let total = m.head + n + 4;
        if total > size {
            return true;
        }
        for i in (0..m.head).step_by(4) {
            self.ram_write32(buf + i as u32, 0);
        }
        // -40 dBm (the ESP32 driver subtracts a noise floor of -96 from it), a
        // basic rate, matched by the station or the AP filter.
        let rssi = if self.chip == Chip::Esp32 { 0x38 } else { 0xD8 };
        let iface = if port == PORT_AP { 1u32 << 29 } else { 1 << 28 };
        self.ram_write32(buf, rssi | 0x0B << 8 | iface);
        self.ram_write32(buf + 12, self.us() as u32);
        self.ram_write32(buf + m.head as u32 - 4, (n + 4) as u32);
        for i in 0..n.div_ceil(4) {
            let mut w = [0u8; 4];
            let k = (n - i * 4).min(4);
            w[..k].copy_from_slice(&self.mac.frame[i * 4..i * 4 + k]);
            self.ram_write32(buf + (m.head + i * 4) as u32, u32::from_le_bytes(w));
        }
        self.ram_write32(d, ctl & 0x3F00_0FFF | (total as u32) << 12 | 1 << 30);
        self.mac.last = d;
        self.mac.next = self.ram_read32(d + 8);
        self.mac.status |= m.int_rx;
        true
    }

    /// Radio registers of the C3 and S3 that are more than storage.
    pub fn radio_read(&mut self, blk: usize, off: usize) -> Option<u32> {
        let v = self.reg(blk, off);
        Some(match (blk, off) {
            (0x0E, 0x00..=0x3C) => self.analog.data[off / 4],
            // PLL calibration finished.
            (0x0E, 0x40) => v | 1 << 24,
            // Synthesizer locked.
            (0x0E, 0xC4) if self.chip == Chip::Esp32 => v | (v & 0x100) << 23,
            // Comparison done.
            (0x0E, 0x4C) => v | 1 << 24,
            // Both converters of the SAR ADC are done.
            (0x0E, 0x50) if self.chip == Chip::Esp32 => v & !(7 << 24),
            (0x0E, 0x50) => v | 7 << 24,
            // I/Q estimation done.
            (0x06, 0x7C) if self.chip == Chip::Esp32 => v | (v & 2) << 30,
            (0x06, 0x174) => v | 1 << 16,
            (0x33..=0x35, _) => return self.mac_read(blk << 12 | off),
            _ => return None,
        })
    }

    pub fn ana_write(&mut self, off: usize, v: u32) {
        if off < 0x40 {
            self.analog.command(off / 4, v);
        }
    }
}
