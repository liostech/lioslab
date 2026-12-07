//! STM32F103 USB Full-Speed Device controller (`0x4000_5C00`) + 512-byte Packet
//! Memory Area (`0x4000_6000..0x4000_63FF`) with a built-in CDC-ACM virtual host.
//!
//! Enumerates standard STM32duino / ST HAL / Maple / MicroPython USB CDC firmware
//! and bridges its bulk IN/OUT endpoints onto `USB_UART` (`3`).

use crate::{Soc, CLOCK_HZ, NEVER};
use lio_core::Fifo;

/// Virtual UART index used for STM32 USB CDC serial (after USART1/2/3 = 0/1/2).
pub const USB_UART: u32 = 3;

const MS_TICKS: u64 = CLOCK_HZ / 1000;

// USB_CNTR bits
const CNTR_FRES: u32 = 1 << 0;
const CNTR_PDWN: u32 = 1 << 1;
const CNTR_SOFM: u32 = 1 << 9;
const CNTR_RESETM: u32 = 1 << 10;
const CNTR_CTRM: u32 = 1 << 15;

// USB_ISTR bits
const ISTR_DIR: u32 = 1 << 4;
const ISTR_SOF: u32 = 1 << 9;
const ISTR_RESET: u32 = 1 << 10;
const ISTR_CTR: u32 = 1 << 15;

// USB_EPnR bits
const EP_STAT_TX: u32 = 3 << 4;
const EP_DTOG_TX: u32 = 1 << 6;
const EP_CTR_TX: u32 = 1 << 7;
const EP_SETUP: u32 = 1 << 11;
const EP_STAT_RX: u32 = 3 << 12;
const EP_DTOG_RX: u32 = 1 << 14;
const EP_CTR_RX: u32 = 1 << 15;
const EP_RW_MASK: u32 = 0x070F;
const EP_TOGGLE_MASK: u32 = EP_STAT_TX | EP_DTOG_TX | EP_STAT_RX | EP_DTOG_RX;

const STAT_NAK: u32 = 2;
const STAT_VALID: u32 = 3;

#[derive(Clone, Copy, PartialEq)]
enum Host {
    Idle,
    Attach,
    ResetSent,
    GetDevDesc,
    SetAddress,
    GetCfgShort,
    GetCfgFull,
    SetConfig,
    SetLineCoding,
    SetLineState,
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
    ep: [u32; 8],
    cntr: u32,
    istr: u32,
    daddr: u32,
    btable: u32,
    frame: u32,
    /// 512 bytes of PMA (addressed as 256 halfwords at 32-bit strides).
    pma: [u8; 512],
    host: Host,
    stage: Stage,
    at: u64,
    sof_at: u64,
    desc: [u8; 512],
    desc_len: usize,
    want: usize,
    ep_in: usize,
    ep_out: usize,
    cdc_itf: u8,
    pending_addr: u8,
    pub rx: Fifo<1024>,
    pub tx: Fifo<1024>,
}

impl Usb {
    pub const fn new() -> Self {
        Usb {
            ep: [0; 8],
            cntr: 3, // FRES | PDWN
            istr: 0,
            daddr: 0,
            btable: 0,
            frame: 0,
            pma: [0; 512],
            host: Host::Idle,
            stage: Stage::None,
            at: NEVER,
            sof_at: NEVER,
            desc: [0; 512],
            desc_len: 0,
            want: 0,
            ep_in: 0,
            ep_out: 0,
            cdc_itf: 0,
            pending_addr: 0,
            rx: Fifo::new(),
            tx: Fifo::new(),
        }
    }

    pub fn next(&self) -> u64 {
        self.at.min(self.sof_at)
    }

    pub fn feed(&mut self, b: u8) {
        self.rx.push(b);
    }

    pub fn irq(&self) -> bool {
        let mut flags = self.istr & 0x7F00;
        if self.ep.iter().any(|&e| e & (EP_CTR_TX | EP_CTR_RX) != 0) {
            flags |= ISTR_CTR;
        }
        flags & self.cntr & 0xFF00 != 0
    }

    fn pma_r16(&self, off: usize) -> u16 {
        let o = off & 0x1FE;
        u16::from_le_bytes([self.pma[o], self.pma[o + 1]])
    }

    fn pma_w16(&mut self, off: usize, v: u16) {
        let o = off & 0x1FE;
        self.pma[o..o + 2].copy_from_slice(&v.to_le_bytes());
    }

    /// BDT entry offsets for endpoint `n`: (addr_tx, count_tx, addr_rx, count_rx) in PMA bytes.
    fn bdt(&self, n: usize) -> (usize, usize, usize, usize) {
        let base = (self.btable as usize & 0x1F8) + n * 8;
        let addr_tx = self.pma_r16(base) as usize & 0x1FE;
        let count_tx = (self.pma_r16(base + 2) & 0x3FF) as usize;
        let addr_rx = self.pma_r16(base + 4) as usize & 0x1FE;
        let count_rx_reg = self.pma_r16(base + 6);
        let bl = (count_rx_reg >> 15) & 1;
        let nb = ((count_rx_reg >> 10) & 0x1F) as usize;
        let max_rx = if bl == 0 { nb * 2 } else { (nb + 1) * 32 };
        (addr_tx, count_tx, addr_rx, max_rx)
    }

    fn set_rx_count(&mut self, n: usize, len: usize) {
        let base = (self.btable as usize & 0x1F8) + n * 8;
        let old = self.pma_r16(base + 6);
        self.pma_w16(base + 6, (old & 0xFC00) | (len as u16 & 0x3FF));
    }

    fn stat_tx(&self, n: usize) -> u32 {
        (self.ep[n] >> 4) & 3
    }

    fn stat_rx(&self, n: usize) -> u32 {
        (self.ep[n] >> 12) & 3
    }

    fn set_stat_tx(&mut self, n: usize, s: u32) {
        self.ep[n] = (self.ep[n] & !EP_STAT_TX) | ((s & 3) << 4);
    }

    fn set_stat_rx(&mut self, n: usize, s: u32) {
        self.ep[n] = (self.ep[n] & !EP_STAT_RX) | ((s & 3) << 12);
    }

    fn deliver_rx(&mut self, n: usize, data: &[u8], setup: bool) -> bool {
        if self.stat_rx(n) != STAT_VALID || self.ep[n] & EP_CTR_RX != 0 {
            return false;
        }
        let (_, _, addr_rx, max_rx) = self.bdt(n);
        let len = data.len().min(max_rx).min(512 - addr_rx);
        for (i, &b) in data[..len].iter().enumerate() {
            self.pma[(addr_rx + i) & 0x1FF] = b;
        }
        self.set_rx_count(n, len);
        self.set_stat_rx(n, STAT_NAK);
        self.ep[n] |= EP_CTR_RX;
        if setup {
            self.ep[n] |= EP_SETUP;
        } else {
            self.ep[n] &= !EP_SETUP;
        }
        self.ep[n] ^= EP_DTOG_RX;
        true
    }

    fn take_tx(&mut self, n: usize, dst: &mut [u8]) -> Option<usize> {
        if self.stat_tx(n) != STAT_VALID || self.ep[n] & EP_CTR_TX != 0 {
            return None;
        }
        let (addr_tx, count_tx, _, _) = self.bdt(n);
        let len = count_tx.min(dst.len()).min(512 - addr_tx);
        for i in 0..len {
            dst[i] = self.pma[(addr_tx + i) & 0x1FF];
        }
        self.set_stat_tx(n, STAT_NAK);
        self.ep[n] |= EP_CTR_TX;
        self.ep[n] ^= EP_DTOG_TX;
        Some(len)
    }

    fn parse_config(&mut self) {
        let mut i = 0;
        let mut itf_class = 0u8;
        while i + 2 <= self.desc_len {
            let len = self.desc[i] as usize;
            let kind = self.desc[i + 1];
            if len < 2 || i + len > self.desc_len {
                break;
            }
            if kind == 4 && len >= 9 {
                let itf = self.desc[i + 2];
                itf_class = self.desc[i + 5];
                if itf_class == 0x02 {
                    self.cdc_itf = itf;
                }
            } else if kind == 5 && len >= 7 && (itf_class == 0x0A || (self.ep_in == 0 && self.desc[i + 3] & 3 == 2)) {
                let addr = self.desc[i + 2];
                let num = (addr & 7) as usize;
                if addr & 0x80 != 0 {
                    self.ep_in = num;
                } else {
                    self.ep_out = num;
                }
            }
            i += len;
        }
    }

    fn send_setup(&mut self, req: [u8; 8], stage: Stage, want: usize) -> bool {
        if self.deliver_rx(0, &req, true) {
            self.stage = stage;
            self.want = want;
            self.desc_len = 0;
            true
        } else {
            false
        }
    }

    fn step_host(&mut self, now: u64) {
        if self.cntr & (CNTR_FRES | CNTR_PDWN) != 0 {
            return;
        }
        match self.host {
            Host::Idle => {
                self.host = Host::Attach;
                self.at = now + 2 * MS_TICKS;
            }
            Host::Attach => {
                if now < self.at {
                    return;
                }
                self.istr |= ISTR_RESET;
                self.daddr = 0;
                self.ep = [0; 8];
                self.host = Host::ResetSent;
                self.at = now + 2 * MS_TICKS;
                self.sof_at = now + MS_TICKS;
            }
            Host::ResetSent => {
                if now < self.at || self.istr & ISTR_RESET != 0 || self.daddr & 0x80 == 0 {
                    return;
                }
                if self.send_setup([0x80, 6, 0, 1, 0, 0, 18, 0], Stage::DataIn, 18) {
                    self.host = Host::GetDevDesc;
                }
            }
            Host::GetDevDesc | Host::GetCfgShort | Host::GetCfgFull => {
                if self.stage == Stage::DataIn {
                    let mut buf = [0u8; 64];
                    if let Some(n) = self.take_tx(0, &mut buf) {
                        let copy = n.min(self.desc.len() - self.desc_len);
                        self.desc[self.desc_len..self.desc_len + copy].copy_from_slice(&buf[..copy]);
                        self.desc_len += copy;
                        if self.desc_len >= self.want || n < 64 {
                            self.stage = Stage::StatusOut;
                        }
                    }
                }
                if self.stage == Stage::StatusOut && self.deliver_rx(0, &[], false) {
                    self.stage = Stage::None;
                    match self.host {
                        Host::GetDevDesc => {
                            self.pending_addr = 1;
                            self.host = Host::SetAddress;
                            self.at = now + MS_TICKS / 2;
                        }
                        Host::GetCfgShort => {
                            let total = u16::from_le_bytes([self.desc[2], self.desc[3]]) as usize;
                            self.want = total.clamp(9, self.desc.len());
                            self.host = Host::GetCfgFull;
                            self.at = now + MS_TICKS / 2;
                        }
                        Host::GetCfgFull => {
                            self.parse_config();
                            self.host = Host::SetConfig;
                            self.at = now + MS_TICKS / 2;
                        }
                        _ => {}
                    }
                }
            }
            Host::SetAddress => {
                if self.stage == Stage::None && now >= self.at {
                    let a = self.pending_addr;
                    self.send_setup([0x00, 5, a, 0, 0, 0, 0, 0], Stage::StatusIn, 0);
                } else if self.stage == Stage::StatusIn {
                    let mut z = [0u8; 8];
                    if self.take_tx(0, &mut z).is_some() {
                        self.stage = Stage::None;
                        self.host = Host::GetCfgShort;
                        self.at = now + MS_TICKS / 2;
                    }
                }
            }
            Host::SetConfig => {
                if self.stage == Stage::None && now >= self.at {
                    self.send_setup([0x00, 9, 1, 0, 0, 0, 0, 0], Stage::StatusIn, 0);
                } else if self.stage == Stage::StatusIn {
                    let mut z = [0u8; 8];
                    if self.take_tx(0, &mut z).is_some() {
                        self.stage = Stage::None;
                        self.host = if self.ep_in != 0 { Host::SetLineCoding } else { Host::Ready };
                        self.at = now + MS_TICKS / 2;
                    }
                }
            }
            Host::SetLineCoding => {
                if self.stage == Stage::None && now >= self.at {
                    self.send_setup([0x21, 0x20, 0, 0, self.cdc_itf, 0, 7, 0], Stage::DataOut, 7);
                } else if self.stage == Stage::DataOut {
                    // 115200 8N1
                    let lc = [0x00, 0xC2, 0x01, 0x00, 0x00, 0x00, 0x08];
                    if self.deliver_rx(0, &lc, false) {
                        self.stage = Stage::StatusIn;
                    }
                } else if self.stage == Stage::StatusIn {
                    let mut z = [0u8; 8];
                    if self.take_tx(0, &mut z).is_some() {
                        self.stage = Stage::None;
                        self.host = Host::SetLineState;
                        self.at = now + MS_TICKS / 2;
                    }
                }
            }
            Host::SetLineState => {
                if self.stage == Stage::None && now >= self.at {
                    // DTR | RTS = 3
                    self.send_setup([0x21, 0x22, 3, 0, self.cdc_itf, 0, 0, 0], Stage::StatusIn, 0);
                } else if self.stage == Stage::StatusIn {
                    let mut z = [0u8; 8];
                    if self.take_tx(0, &mut z).is_some() {
                        self.stage = Stage::None;
                        self.host = Host::Ready;
                        self.at = NEVER;
                    }
                }
            }
            Host::Ready => {
                // Drain Bulk IN -> host TX queue
                if self.ep_in > 0 && self.ep_in < 8 {
                    let mut buf = [0u8; 64];
                    if let Some(n) = self.take_tx(self.ep_in, &mut buf) {
                        for &b in &buf[..n] {
                            self.tx.push(b);
                        }
                    }
                }
                // Deliver host RX queue -> Bulk OUT
                if self.ep_out > 0 && self.ep_out < 8 && !self.rx.is_empty() && self.stat_rx(self.ep_out) == STAT_VALID && self.ep[self.ep_out] & EP_CTR_RX == 0 {
                    let mut buf = [0u8; 64];
                    let mut n = 0;
                    while n < 64 {
                        if let Some(b) = self.rx.pop() {
                            buf[n] = b;
                            n += 1;
                        } else {
                            break;
                        }
                    }
                    if n > 0 {
                        self.deliver_rx(self.ep_out, &buf[..n], false);
                    }
                }
            }
        }
        // Kick follow-up GET_CONFIGURATION(full) when ready
        if self.host == Host::GetCfgShort && self.stage == Stage::None && now >= self.at {
            self.send_setup([0x80, 6, 0, 2, 0, 0, 9, 0], Stage::DataIn, 9);
        } else if self.host == Host::GetCfgFull && self.stage == Stage::None && now >= self.at {
            let w = self.want as u16;
            self.send_setup([0x80, 6, 0, 2, 0, 0, w as u8, (w >> 8) as u8], Stage::DataIn, self.want);
        }
    }

    pub fn service(&mut self, now: u64) {
        if self.cntr & (CNTR_FRES | CNTR_PDWN) != 0 {
            self.sof_at = NEVER;
            self.at = NEVER;
            return;
        }
        if now >= self.sof_at {
            self.frame = (self.frame + 1) & 0x7FF;
            self.sof_at = now + MS_TICKS;
            if self.cntr & CNTR_SOFM != 0 {
                self.istr |= ISTR_SOF;
            }
        }
        self.step_host(now);
    }

    pub fn read(&self, off: u32) -> u32 {
        match off {
            0x00..=0x1C => self.ep[(off / 4) as usize],
            0x40 => self.cntr,
            0x44 => {
                let mut v = self.istr & 0x7F00;
                for (i, &e) in self.ep.iter().enumerate() {
                    if e & EP_CTR_RX != 0 {
                        return v | ISTR_CTR | ISTR_DIR | (i as u32);
                    }
                    if e & EP_CTR_TX != 0 {
                        return v | ISTR_CTR | (i as u32);
                    }
                }
                v &= !ISTR_CTR;
                v
            }
            0x48 => self.frame | (1 << 14), // RXDP=0, RXDM=0/1 idle
            0x4C => self.daddr,
            0x50 => self.btable,
            _ => 0,
        }
    }

    pub fn write(&mut self, off: u32, v: u32, now: u64) {
        match off {
            0x00..=0x1C => {
                let n = (off / 4) as usize;
                let cur = self.ep[n];
                // W0C for CTR_TX/CTR_RX, toggle on 1 for STAT/DTOG, normal RW for EA/TYPE/KIND
                let ctr = cur & v & (EP_CTR_TX | EP_CTR_RX);
                let toggled = (cur ^ (v & EP_TOGGLE_MASK)) & EP_TOGGLE_MASK;
                let rw = v & EP_RW_MASK;
                let setup = cur & EP_SETUP;
                self.ep[n] = ctr | toggled | rw | setup;
                self.step_host(now);
            }
            0x40 => {
                let was_off = self.cntr & (CNTR_FRES | CNTR_PDWN) != 0;
                self.cntr = v & 0xFF1F;
                let now_off = self.cntr & (CNTR_FRES | CNTR_PDWN) != 0;
                if now_off {
                    self.host = Host::Idle;
                    self.stage = Stage::None;
                    self.at = NEVER;
                    self.sof_at = NEVER;
                } else if was_off {
                    self.host = Host::Attach;
                    self.at = now + 2 * MS_TICKS;
                }
            }
            0x44 => {
                // Write 0 to clear bits 14:8
                self.istr &= (v & 0x7F00) | !0x7F00;
                let _ = CNTR_RESETM | CNTR_CTRM;
            }
            0x4C => self.daddr = v & 0xFF,
            0x50 => self.btable = v & 0xFFF8,
            _ => {}
        }
    }

    pub fn pma_read(&self, off: u32) -> u32 {
        self.pma_r16(((off / 4) * 2) as usize) as u32
    }

    pub fn pma_write(&mut self, off: u32, v: u32) {
        self.pma_w16(((off / 4) * 2) as usize, v as u16);
    }

    #[cfg(test)]
    pub fn force_cdc_ready(&mut self, ep_in: usize, ep_out: usize) {
        self.host = Host::Ready;
        self.ep_in = ep_in;
        self.ep_out = ep_out;
    }
}

impl Soc {
    pub fn usb_service(&mut self) {
        self.usb.service(self.now);
        while let Some(b) = self.usb.tx.pop() {
            self.pads.uart_tx(USB_UART, b);
        }
    }
}
