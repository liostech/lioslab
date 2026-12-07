//! USB device controller with a built-in host that enumerates whatever the
//! firmware presents and, when it is a CDC serial device, opens it. The serial
//! stream then looks to the outside like one more UART.

use lio_core::Fifo;

const NEVER: u64 = u64::MAX;

const SIE_SETUP_REC: u32 = 1 << 17;
const SIE_BUS_RESET: u32 = 1 << 19;
const INT_BUFF_STATUS: u32 = 1 << 4;
const INT_BUS_RESET: u32 = 1 << 12;
const INT_SETUP_REQ: u32 = 1 << 16;
const INT_DEV_SOF: u32 = 1 << 17;

const AVAILABLE: u32 = 1 << 10;
const FULL: u32 = 1 << 15;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Host {
    Idle,
    /// Wait, then reset the bus.
    Attach,
    AwaitReset,
    DeviceDescriptor,
    SetAddress,
    ConfigDescriptor,
    ConfigFull,
    SetConfig,
    LineCoding,
    LineState,
    Ready,
}

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    None,
    DataIn,
    DataOut,
    StatusIn,
    StatusOut,
}

pub struct Usb {
    pub dpram: [u8; 4096],
    regs: [u32; 64],
    /// clk_sys cycles per millisecond.
    pub ms: u64,
    sie_status: u32,
    buff_status: u32,
    host: Host,
    stage: Stage,
    pending_go: bool,
    at: u64,
    sof_at: u64,
    frame: u32,
    desc: [u8; 512],
    desc_len: usize,
    want: usize,
    ep_in: u8,
    ep_out: u8,
    cdc_itf: u8,
    addr: u32,
    pub rx: Fifo<4096>,
    /// Bytes the device sent, drained by the bus.
    pub tx: Fifo<4096>,
}

impl Usb {
    pub const fn new() -> Self {
        Usb {
            dpram: [0; 4096],
            regs: [0; 64],
            ms: 125_000,
            sie_status: 0,
            buff_status: 0,
            host: Host::Idle,
            stage: Stage::None,
            pending_go: false,
            at: NEVER,
            sof_at: NEVER,
            frame: 0,
            desc: [0; 512],
            desc_len: 0,
            want: 0,
            ep_in: 0,
            ep_out: 0,
            cdc_itf: 0,
            addr: 0,
            rx: Fifo::new(),
            tx: Fifo::new(),
        }
    }

    fn rd(&self, off: usize) -> u32 {
        let d = &self.dpram;
        u32::from_le_bytes([d[off], d[off + 1], d[off + 2], d[off + 3]])
    }
    fn wr(&mut self, off: usize, v: u32) {
        self.dpram[off..off + 4].copy_from_slice(&v.to_le_bytes());
    }

    pub fn next(&self) -> u64 {
        self.at.min(self.sof_at)
    }

    fn intr(&self) -> u32 {
        let mut v = 0;
        if self.sie_status & SIE_SETUP_REC != 0 {
            v |= INT_SETUP_REQ;
        }
        if self.sie_status & SIE_BUS_RESET != 0 {
            v |= INT_BUS_RESET;
        }
        if self.buff_status != 0 {
            v |= INT_BUFF_STATUS;
        }
        if self.regs[1] != 0 {
            v |= INT_DEV_SOF;
        }
        v
    }

    pub fn irq(&self) -> bool {
        (self.intr() | self.regs[0x94 / 4]) & self.regs[0x90 / 4] != 0
    }

    fn setup(&mut self, pkt: [u8; 8], stage: Stage) {
        self.dpram[..8].copy_from_slice(&pkt);
        self.sie_status |= SIE_SETUP_REC;
        self.stage = stage;
        self.desc_len = 0;
        self.want = u16::from_le_bytes([pkt[6], pkt[7]]) as usize;
    }

    fn go(&mut self, host: Host) {
        self.host = host;
        match host {
            Host::DeviceDescriptor => self.setup([0x80, 6, 0, 1, 0, 0, 18, 0], Stage::DataIn),
            Host::SetAddress => self.setup([0, 5, 1, 0, 0, 0, 0, 0], Stage::StatusIn),
            Host::ConfigDescriptor => self.setup([0x80, 6, 0, 2, 0, 0, 9, 0], Stage::DataIn),
            Host::ConfigFull => {
                let total = u16::from_le_bytes([self.desc[2], self.desc[3]]).min(512);
                let [lo, hi] = total.to_le_bytes();
                self.setup([0x80, 6, 0, 2, 0, 0, lo, hi], Stage::DataIn);
            }
            Host::SetConfig => {
                self.parse_config();
                self.setup([0, 9, self.desc[5], 0, 0, 0, 0, 0], Stage::StatusIn);
            }
            Host::LineCoding => {
                self.setup([0x21, 0x20, 0, 0, self.cdc_itf, 0, 7, 0], Stage::DataOut)
            }
            Host::LineState => self.setup([0x21, 0x22, 3, 0, self.cdc_itf, 0, 0, 0], Stage::StatusIn),
            _ => {}
        }
    }

    fn parse_config(&mut self) {
        let (mut i, mut class) = (0, 0);
        self.ep_in = 0;
        self.ep_out = 0;
        while i + 2 <= self.desc_len {
            let len = self.desc[i] as usize;
            if len < 2 || i + len > self.desc_len {
                break;
            }
            match self.desc[i + 1] {
                4 if len >= 9 => {
                    class = self.desc[i + 5];
                    if class == 2 {
                        self.cdc_itf = self.desc[i + 2];
                    }
                }
                5 if len >= 7 && class == 0x0A && self.desc[i + 3] & 3 == 2 => {
                    let ep = self.desc[i + 2];
                    if ep & 0x80 != 0 {
                        self.ep_in = ep & 0xF;
                    } else {
                        self.ep_out = ep & 0xF;
                    }
                }
                _ => {}
            }
            i += len;
        }
    }

    fn control_done(&mut self, now: u64) {
        self.stage = Stage::None;
        let next = match self.host {
            Host::DeviceDescriptor => Host::SetAddress,
            Host::SetAddress => Host::ConfigDescriptor,
            Host::ConfigDescriptor => Host::ConfigFull,
            Host::ConfigFull => Host::SetConfig,
            Host::SetConfig if self.ep_in != 0 => Host::LineCoding,
            Host::LineCoding => Host::LineState,
            _ => Host::Ready,
        };
        self.host = next;
        if next != Host::Ready {
            self.at = now + self.ms / 4;
            self.pending_go = true;
        }
    }

    pub fn service(&mut self, now: u64) {
        if self.sof_at <= now {
            self.frame = (self.frame + 1) & 0x7FF;
            self.regs[1] = 1;
            self.sof_at = now + self.ms;
        }
        if self.at > now {
            return;
        }
        self.at = NEVER;
        match self.host {
            Host::Attach => {
                self.sie_status |= SIE_BUS_RESET | 1 << 16;
                self.host = Host::AwaitReset;
            }
            h if self.pending_go => {
                self.pending_go = false;
                self.go(h);
            }
            _ => {}
        }
        self.buffers(now);
    }

    /// The firmware armed a buffer (or data for it arrived): move packets.
    fn buffers(&mut self, now: u64) {
        // EP0
        let c = self.rd(0x80);
        if c & (AVAILABLE | FULL) == (AVAILABLE | FULL) && self.sie_status & SIE_SETUP_REC == 0 {
            let len = (c & 0x3FF).min(64) as usize;
            match self.stage {
                Stage::DataIn => {
                    for i in 0..len {
                        if self.desc_len < self.desc.len() {
                            self.desc[self.desc_len] = self.dpram[0x100 + i];
                            self.desc_len += 1;
                        }
                    }
                    if self.desc_len >= self.want || len < 64 {
                        self.stage = Stage::StatusOut;
                    }
                }
                Stage::StatusIn => self.control_done(now),
                _ => {}
            }
            self.wr(0x80, c & !(AVAILABLE | FULL));
            self.buff_status |= 1;
            return;
        }
        let c = self.rd(0x84);
        if c & AVAILABLE != 0 {
            match self.stage {
                Stage::StatusOut => {
                    self.wr(0x84, c & !(AVAILABLE | 0x3FF) | FULL);
                    self.buff_status |= 2;
                    self.control_done(now);
                    return;
                }
                Stage::DataOut => {
                    // 115200 8N1
                    self.dpram[0x100..0x107].copy_from_slice(&[0x00, 0xC2, 0x01, 0x00, 0, 0, 8]);
                    self.wr(0x84, c & !(AVAILABLE | 0x3FF) | FULL | 7);
                    self.buff_status |= 2;
                    self.stage = Stage::StatusIn;
                    return;
                }
                _ => {}
            }
        }
        // Bulk
        for ep in 1..16usize {
            self.bulk_in(ep);
        }
        if self.host == Host::Ready && self.ep_out != 0 && !self.rx.is_empty() {
            let ep = self.ep_out as usize;
            let ctrl = self.rd(0x0C + 8 * (ep - 1));
            let off = 0x84 + 8 * ep;
            let c = self.rd(off);
            if c & AVAILABLE != 0 && ctrl >> 31 != 0 {
                let base = (ctrl & 0xFFC0) as usize & 0xFFF;
                let cap = (c & 0x3FF).min(64) as usize;
                let mut n = 0;
                while n < cap && base + n < 4096 {
                    match self.rx.pop() {
                        Some(b) => self.dpram[base + n] = b,
                        None => break,
                    }
                    n += 1;
                }
                self.wr(off, c & !(AVAILABLE | 0x3FF) | FULL | n as u32);
                self.buff_status |= 2 << (2 * ep);
            }
        }
    }

    fn bulk_in(&mut self, ep: usize) {
        let ctrl = self.rd(0x08 + 8 * (ep - 1));
        if ctrl >> 31 == 0 {
            return;
        }
        let off = 0x80 + 8 * ep;
        let mut c = self.rd(off);
        let base = (ctrl & 0xFFC0) as usize & 0xFFF;
        let double = ctrl & (1 << 30) != 0;
        let mut moved = false;
        for b in 0..1 + double as usize {
            let sh = 16 * b;
            if (c >> sh) & (AVAILABLE | FULL) != (AVAILABLE | FULL) {
                break;
            }
            let len = ((c >> sh) & 0x3FF).min(64) as usize;
            if ep == self.ep_in as usize {
                for i in 0..len {
                    self.tx.push(self.dpram[(base + 64 * b + i) & 0xFFF]);
                }
            }
            c &= !((AVAILABLE | FULL) << sh);
            moved = true;
        }
        if moved {
            self.wr(off, c);
            self.buff_status |= 1 << (2 * ep);
        }
    }

    /// Data for the device was queued.
    pub fn poke(&mut self, now: u64) {
        if self.at == NEVER {
            self.at = now + 2000;
        }
    }

    pub fn dpram_read(&self, off: usize) -> u32 {
        self.rd(off & 0xFFC)
    }

    pub fn dpram_write(&mut self, off: usize, val: u32, now: u64) {
        let off = off & 0xFFC;
        self.wr(off, val);
        if (0x80..0x100).contains(&off) {
            // Leave the firmware a few microseconds, as a real bus would.
            self.at = self.at.min(now + 600);
        }
    }

    pub fn read(&mut self, off: usize, peek: bool) -> u32 {
        match off {
            0x00 => self.addr,
            0x48 => {
                if !peek {
                    self.regs[1] = 0;
                }
                self.frame
            }
            0x50 => self.sie_status | ((self.host != Host::Idle) as u32) << 16 | 1,
            0x58 => self.buff_status,
            0x8C => self.intr(),
            0x98 => (self.intr() | self.regs[0x94 / 4]) & self.regs[0x90 / 4],
            o if o < 256 => self.regs[o / 4],
            _ => 0,
        }
    }

    /// SIE_STATUS and BUFF_STATUS are write-one-to-clear.
    pub fn write(&mut self, off: usize, val: u32, now: u64) {
        match off {
            0x00 => self.addr = val,
            0x4C => {
                let was = self.regs[0x4C / 4];
                self.regs[0x4C / 4] = val;
                let pulled = val & (1 << 16) != 0;
                if pulled && was & (1 << 16) == 0 {
                    self.host = Host::Attach;
                    self.at = now + 5 * self.ms;
                    self.sof_at = now + 6 * self.ms;
                } else if !pulled {
                    self.host = Host::Idle;
                    self.sof_at = NEVER;
                }
            }
            0x50 => {
                let cleared = self.sie_status & val;
                self.sie_status &= !val;
                if cleared & SIE_BUS_RESET != 0 && self.host == Host::AwaitReset {
                    self.host = Host::DeviceDescriptor;
                    self.pending_go = true;
                    self.at = now + self.ms;
                }
                if cleared & SIE_SETUP_REC != 0 {
                    self.at = self.at.min(now + 600);
                }
            }
            0x58 => {
                self.buff_status &= !val;
                self.at = self.at.min(now + 600);
            }
            o if o < 256 => self.regs[o / 4] = val,
            _ => {}
        }
    }
}
