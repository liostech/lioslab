use crate::{Soc, NEVER};

#[derive(Clone, Copy)]
pub struct Usart {
    brr: u32,
    cr1: u32,
    cr2: u32,
    cr3: u32,
    gtpr: u32,
    /// The receive register is one byte deep; arrivals wait outside.
    dr: u8,
    rxne: bool,
    queue: [u8; 256],
    q_head: u8,
    q_tail: u8,
    rx_at: u64,
    /// The shift register is busy until then; the data register until `txe_at`.
    tc_at: u64,
    txe_at: u64,
    tc: bool,
    byte: u64,
}


impl Usart {
    pub const fn new() -> Usart {
        Usart {
            brr: 0,
            cr1: 0,
            cr2: 0,
            cr3: 0,
            gtpr: 0,
            dr: 0,
            rxne: false,
            queue: [0; 256],
            q_head: 0,
            q_tail: 0,
            rx_at: 0,
            tc_at: 0,
            txe_at: 0,
            tc: true,
            byte: 6250,
        }
    }

    pub fn enabled(&self) -> bool {
        self.cr1 & 0x2000 != 0
    }

    pub fn feed(&mut self, b: u8) {
        if self.cr1 & 0x2004 == 0x2004 && self.q_head.wrapping_add(1) != self.q_tail {
            self.queue[self.q_head as usize] = b;
            self.q_head = self.q_head.wrapping_add(1);
        }
    }

    fn sr(&self, now: u64) -> u32 {
        (self.rxne as u32) << 5 | ((self.tc && now >= self.tc_at) as u32) << 6 | ((now >= self.txe_at) as u32) << 7
    }

    pub fn irq(&self, now: u64) -> bool {
        self.enabled() && self.sr(now) & self.cr1 & 0xE0 != 0
    }

    pub fn next(&self, now: u64) -> u64 {
        let mut n = NEVER;
        if now < self.txe_at {
            n = n.min(self.txe_at);
        }
        if now < self.tc_at {
            n = n.min(self.tc_at);
        }
        if self.q_head != self.q_tail && !self.rxne {
            n = n.min(self.rx_at.max(now + 1));
        }
        n
    }

    pub fn dma_tx(&self, now: u64) -> bool {
        self.cr3 & 0x80 != 0 && self.cr1 & 0x2008 == 0x2008 && now >= self.txe_at
    }
    pub fn dma_rx(&self) -> bool {
        self.cr3 & 0x40 != 0 && self.rxne
    }
}

impl Soc {
    pub fn usart_service(&mut self, n: usize) {
        let now = self.now;
        let u = &mut self.usart[n];
        if !u.rxne && u.q_head != u.q_tail && now >= u.rx_at {
            u.dr = u.queue[u.q_tail as usize];
            u.q_tail = u.q_tail.wrapping_add(1);
            u.rxne = true;
            u.rx_at = now + u.byte;
        }
    }

    pub fn usart_read(&mut self, n: usize, off: u32) -> u32 {
        let now = self.now;
        let u = &mut self.usart[n];
        match off {
            0x00 => u.sr(now),
            0x04 => {
                u.rxne = false;
                self.touched = true;
                u.dr as u32
            }
            0x08 => u.brr,
            0x0C => u.cr1,
            0x10 => u.cr2,
            0x14 => u.cr3,
            0x18 => u.gtpr,
            _ => 0,
        }
    }

    pub fn usart_write(&mut self, n: usize, off: u32, v: u32) {
        let now = self.now;
        let pclk = self.pclk(if n == 0 { 2 } else { 1 });
        let u = &mut self.usart[n];
        match off {
            0x00 => {
                u.tc &= v & 0x40 != 0;
                u.rxne &= v & 0x20 != 0;
            }
            0x04 => {
                if u.cr1 & 0x2008 == 0x2008 {
                    // Into the shift register if that is free.
                    u.txe_at = u.tc_at.max(now + 1);
                    u.tc_at = u.tc_at.max(now) + u.byte;
                    u.tc = true;
                    self.pads.uart_tx(n as u32, v as u8);
                }
            }
            0x08 => {
                u.brr = v & 0xFFFF;
                u.byte = (10 * u.brr as u64 * pclk >> 16).max(1);
            }
            0x0C => {
                u.cr1 = v & 0x3FFF;
                self.all_pads();
            }
            0x10 => u.cr2 = v,
            0x14 => u.cr3 = v,
            0x18 => u.gtpr = v,
            _ => {}
        }
    }
}
