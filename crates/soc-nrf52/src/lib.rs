//! Nordic nRF52833 SoC (BBC micro:bit V2): ARM Cortex-M4F @ 64 MHz,
//! 512 KB Flash, 128 KB SRAM, 42 GPIOs (P0.00..P0.31, P1.00..P1.09),
//! UARTE0/UART0, TWIM0/1, SPIM2, TIMER0..2, RTC0/1, SAADC, RNG, TEMP, CLOCK, NVMC.

#![cfg_attr(not(test), no_std)]

use cpu_armv7m::{Cpu, Step};
use lio_core::*;

pub const FLASH_BASE: u32 = 0x0000_0000;
pub const FLASH_SIZE: usize = 512 * 1024;
pub const SRAM_BASE: u32 = 0x2000_0000;
pub const SRAM_SIZE: usize = 128 * 1024;
pub const CLOCK_HZ: u64 = 64_000_000;
/// P0.00..P0.31 (0..31) + P1.00..P1.09 (32..41).
pub const PIN_COUNT: usize = 42;

#[derive(Clone, Copy)]
struct TimerState {
    running: bool,
    prescaler: u32,
    shorts: u32,
    inten: u32,
    cc: [u32; 4],
    events: [u32; 4],
    base_cycle: u64,
    base_val: u32,
}

impl TimerState {
    const fn new() -> Self {
        Self {
            running: false,
            prescaler: 4, // default 1 MHz (16 MHz / 2^4)
            shorts: 0,
            inten: 0,
            cc: [0; 4],
            events: [0; 4],
            base_cycle: 0,
            base_val: 0,
        }
    }

    fn div(&self) -> u64 {
        // 64 MHz CPU clock vs 16 MHz peripheral timer clock -> 4 * 2^prescaler
        4u64 << (self.prescaler & 0xF).min(9)
    }

    fn count(&self, now: u64) -> u32 {
        if !self.running {
            return self.base_val;
        }
        let ticks = (now.saturating_sub(self.base_cycle)) / self.div();
        self.base_val.wrapping_add(ticks as u32)
    }

    fn irq(&self) -> bool {
        for i in 0..4 {
            if self.events[i] != 0 && (self.inten & (1 << (16 + i)) != 0) {
                return true;
            }
        }
        false
    }
}

pub struct Soc {
    flash: &'static mut [u8],
    sram: &'static mut [u8],
    pub pads: Pads,
    now: u64,
    irq: u128,
    // GPIO P0 & P1
    out: [u32; 2],
    dir: [u32; 2],
    pin_cnf: [u32; PIN_COUNT],
    // CLOCK
    hfclk_on: bool,
    lfclk_on: bool,
    ev_hfclk: u32,
    ev_lfclk: u32,
    // UARTE0 / UART0
    uart_en: u32,
    uart_psel_txd: u32,
    uart_psel_rxd: u32,
    uart_txd_ptr: u32,
    uart_txd_max: u32,
    uart_txd_amt: u32,
    uart_rxd_ptr: u32,
    uart_rxd_max: u32,
    uart_rxd_amt: u32,
    uart_ev_rxdrdy: u32,
    uart_ev_txdrdy: u32,
    uart_ev_endtx: u32,
    uart_ev_endrx: u32,
    uart_ev_txstarted: u32,
    uart_inten: u32,
    uart_rx_buf: [u8; 64],
    uart_rx_head: usize,
    uart_rx_tail: usize,
    // TWIM0/1
    twim_en: [u32; 2],
    twim_addr: [u32; 2],
    twim_psel_scl: [u32; 2],
    twim_psel_sda: [u32; 2],
    twim_tx_ptr: [u32; 2],
    twim_tx_max: [u32; 2],
    twim_tx_amt: [u32; 2],
    twim_rx_ptr: [u32; 2],
    twim_rx_max: [u32; 2],
    twim_rx_amt: [u32; 2],
    twim_ev_stopped: [u32; 2],
    twim_ev_lasttx: [u32; 2],
    twim_ev_lastrx: [u32; 2],
    twim_ev_error: [u32; 2],
    // SPIM2
    spim_en: u32,
    spim_psel_sck: u32,
    spim_psel_mosi: u32,
    spim_psel_miso: u32,
    spim_tx_ptr: u32,
    spim_tx_max: u32,
    spim_rx_ptr: u32,
    spim_rx_max: u32,
    spim_ev_end: u32,
    // TIMER0..2
    timers: [TimerState; 3],
    // RTC0/1 (32.768 kHz)
    rtc_run: [bool; 2],
    rtc_start: [u64; 2],
    rtc_prescaler: [u32; 2],
    rtc_cc: [[u32; 4]; 2],
    rtc_ev: [[u32; 4]; 2],
    rtc_inten: [u32; 2],
    // SAADC
    saadc_ch_pselp: [u32; 8],
    saadc_res_ptr: u32,
    saadc_res_max: u32,
    saadc_ev_started: u32,
    saadc_ev_done: u32,
    saadc_ev_end: u32,
    // RNG & TEMP
    rng: u32,
    rng_ev: u32,
    temp_ev: u32,
    pub unmodelled: u32,
    pub unmodelled_addr: u32,
}

impl Soc {
    fn new(flash: &'static mut [u8], sram: &'static mut [u8]) -> Self {
        Self {
            flash,
            sram,
            pads: Pads::new(PIN_COUNT, 3300, 3600),
            now: 0,
            irq: 0,
            out: [0; 2],
            dir: [0; 2],
            pin_cnf: [2; PIN_COUNT], // input buffer disconnected by default
            hfclk_on: false,
            lfclk_on: false,
            ev_hfclk: 0,
            ev_lfclk: 0,
            uart_en: 0,
            uart_psel_txd: 0xFFFF_FFFF,
            uart_psel_rxd: 0xFFFF_FFFF,
            uart_txd_ptr: 0,
            uart_txd_max: 0,
            uart_txd_amt: 0,
            uart_rxd_ptr: 0,
            uart_rxd_max: 0,
            uart_rxd_amt: 0,
            uart_ev_rxdrdy: 0,
            uart_ev_txdrdy: 0,
            uart_ev_endtx: 0,
            uart_ev_endrx: 0,
            uart_ev_txstarted: 0,
            uart_inten: 0,
            uart_rx_buf: [0; 64],
            uart_rx_head: 0,
            uart_rx_tail: 0,
            twim_en: [0; 2],
            twim_addr: [0; 2],
            twim_psel_scl: [0xFFFF_FFFF; 2],
            twim_psel_sda: [0xFFFF_FFFF; 2],
            twim_tx_ptr: [0; 2],
            twim_tx_max: [0; 2],
            twim_tx_amt: [0; 2],
            twim_rx_ptr: [0; 2],
            twim_rx_max: [0; 2],
            twim_rx_amt: [0; 2],
            twim_ev_stopped: [0; 2],
            twim_ev_lasttx: [0; 2],
            twim_ev_lastrx: [0; 2],
            twim_ev_error: [0; 2],
            spim_en: 0,
            spim_psel_sck: 0xFFFF_FFFF,
            spim_psel_mosi: 0xFFFF_FFFF,
            spim_psel_miso: 0xFFFF_FFFF,
            spim_tx_ptr: 0,
            spim_tx_max: 0,
            spim_rx_ptr: 0,
            spim_rx_max: 0,
            spim_ev_end: 0,
            timers: [TimerState::new(); 3],
            rtc_run: [false; 2],
            rtc_start: [0; 2],
            rtc_prescaler: [0; 2],
            rtc_cc: [[0; 4]; 2],
            rtc_ev: [[0; 4]; 2],
            rtc_inten: [0; 2],
            saadc_ch_pselp: [0; 8],
            saadc_res_ptr: 0,
            saadc_res_max: 0,
            saadc_ev_started: 0,
            saadc_ev_done: 0,
            saadc_ev_end: 0,
            rng: 0x5283_3A71,
            rng_ev: 0,
            temp_ev: 0,
            unmodelled: 0,
            unmodelled_addr: 0,
        }
    }

    fn reset_peripherals(&mut self) {
        self.out = [0; 2];
        self.dir = [0; 2];
        self.pin_cnf = [2; PIN_COUNT];
        self.hfclk_on = false;
        self.lfclk_on = false;
        self.ev_hfclk = 0;
        self.ev_lfclk = 0;
        self.uart_en = 0;
        self.uart_psel_txd = 0xFFFF_FFFF;
        self.uart_psel_rxd = 0xFFFF_FFFF;
        self.uart_ev_rxdrdy = 0;
        self.uart_ev_txdrdy = 0;
        self.uart_ev_endtx = 0;
        self.uart_ev_endrx = 0;
        self.uart_ev_txstarted = 0;
        self.uart_inten = 0;
        self.uart_rx_head = 0;
        self.uart_rx_tail = 0;
        self.twim_en = [0; 2];
        self.twim_ev_stopped = [0; 2];
        self.twim_ev_lasttx = [0; 2];
        self.twim_ev_lastrx = [0; 2];
        self.twim_ev_error = [0; 2];
        self.spim_en = 0;
        self.spim_ev_end = 0;
        self.timers = [TimerState::new(); 3];
        self.rtc_run = [false; 2];
        self.rtc_start = [0; 2];
        self.rtc_prescaler = [0; 2];
        self.rtc_cc = [[0; 4]; 2];
        self.rtc_ev = [[0; 4]; 2];
        self.rtc_inten = [0; 2];
        self.saadc_ch_pselp = [0; 8];
        self.saadc_ev_started = 0;
        self.saadc_ev_done = 0;
        self.saadc_ev_end = 0;
        self.rng_ev = 0;
        self.temp_ev = 0;
        self.unmodelled = 0;
        self.resolve_all();
    }

    fn resolve_pin(&mut self, pin: usize) {
        if pin >= PIN_COUNT {
            return;
        }
        let port = pin >> 5;
        let bit = pin & 31;
        let cnf = self.pin_cnf[pin];
        let is_out = (self.dir[port] >> bit) & 1 != 0 || (cnf & 1 != 0);
        let pull = match (cnf >> 2) & 3 {
            1 => PULL_DOWN,
            3 => PULL_UP,
            _ => PULL_NONE,
        };
        let mut func = 0u8;
        for b in 0..2 {
            if self.twim_en[b] != 0 {
                if (self.twim_psel_scl[b] & 0x3F) as usize == pin && self.twim_psel_scl[b] >> 31 == 0 {
                    func = (10 + b * 2) as u8; // I2C SCL
                }
                if (self.twim_psel_sda[b] & 0x3F) as usize == pin && self.twim_psel_sda[b] >> 31 == 0 {
                    func = (11 + b * 2) as u8; // I2C SDA
                }
            }
        }
        if self.spim_en != 0 {
            if (self.spim_psel_sck & 0x3F) as usize == pin && self.spim_psel_sck >> 31 == 0 {
                func = 20;
            } else if (self.spim_psel_mosi & 0x3F) as usize == pin && self.spim_psel_mosi >> 31 == 0 {
                func = 21;
            } else if (self.spim_psel_miso & 0x3F) as usize == pin && self.spim_psel_miso >> 31 == 0 {
                func = 22;
            }
        }
        if self.uart_en != 0 {
            if (self.uart_psel_txd & 0x3F) as usize == pin && self.uart_psel_txd >> 31 == 0 {
                func = 1;
            } else if (self.uart_psel_rxd & 0x3F) as usize == pin && self.uart_psel_rxd >> 31 == 0 {
                func = 2;
            }
        }
        if func != 0 {
            let driven = if func == 1 { Some(true) } else { None };
            self.pads.set(pin, PadCfg { driven, pull, mode: MODE_ALT, func, duty: 0 });
        } else if is_out {
            let hi = (self.out[port] >> bit) & 1 != 0;
            self.pads.set(pin, PadCfg { driven: Some(hi), pull, mode: MODE_OUTPUT, func: 0, duty: 0 });
        } else {
            self.pads.set(pin, PadCfg { driven: None, pull, mode: MODE_INPUT, func: 0, duty: 0 });
        }
    }

    fn resolve_all(&mut self) {
        for p in 0..PIN_COUNT {
            self.resolve_pin(p);
        }
    }

    fn gpio_in(&self, port: usize) -> u32 {
        let mut v = 0u32;
        let base = port * 32;
        let count = if port == 0 { 32 } else { PIN_COUNT - 32 };
        for b in 0..count {
            if self.pads.pins[base + b].level == LEVEL_HIGH {
                v |= 1 << b;
            }
        }
        v
    }

    fn pull_rx(&mut self) {
        while let Some((idx, byte)) = self.pads.rx_pop() {
            if idx == 0 {
                let next = (self.uart_rx_head + 1) & 63;
                if next != self.uart_rx_tail {
                    self.uart_rx_buf[self.uart_rx_head] = byte;
                    self.uart_rx_head = next;
                    self.uart_ev_rxdrdy = 1;
                }
            }
        }
    }

    fn pop_rx(&mut self) -> u8 {
        if self.uart_rx_head == self.uart_rx_tail {
            return 0;
        }
        let b = self.uart_rx_buf[self.uart_rx_tail];
        self.uart_rx_tail = (self.uart_rx_tail + 1) & 63;
        if self.uart_rx_head == self.uart_rx_tail {
            self.uart_ev_rxdrdy = 0;
        }
        b
    }

    fn dma_read_byte(&self, addr: u32) -> u8 {
        let s = addr.wrapping_sub(SRAM_BASE) as usize;
        if s < self.sram.len() {
            return self.sram[s];
        }
        let f = addr as usize;
        if f < self.flash.len() {
            return self.flash[f];
        }
        0
    }

    fn dma_write_byte(&mut self, addr: u32, b: u8) {
        let s = addr.wrapping_sub(SRAM_BASE) as usize;
        if s < self.sram.len() {
            self.sram[s] = b;
        }
    }

    fn rtc_counter(&self, idx: usize) -> u32 {
        if !self.rtc_run[idx] {
            return 0;
        }
        // 64 MHz / 32768 Hz = 1953.125 cycles per RTC tick
        let div = 1953u64 * ((self.rtc_prescaler[idx] & 0xFFF) as u64 + 1);
        ((self.now.saturating_sub(self.rtc_start[idx])) / div) as u32 & 0xFF_FFFF
    }

    fn service(&mut self) {
        self.pads.now = self.now;
        if self.pads.needs_poll(self.now) {
            self.pads.poll(self.now);
        }
        self.pull_rx();
        let now = self.now;
        for t in &mut self.timers {
            if !t.running {
                continue;
            }
            let c = t.count(now);
            for i in 0..4 {
                if t.cc[i] != 0 && c >= t.cc[i] {
                    t.events[i] = 1;
                    if t.shorts & (1 << i) != 0 {
                        t.base_cycle = now;
                        t.base_val = 0;
                    }
                    if t.shorts & (1 << (8 + i)) != 0 {
                        t.running = false;
                        t.base_val = c;
                    }
                }
            }
        }
        for r in 0..2 {
            if self.rtc_run[r] {
                let c = self.rtc_counter(r);
                for i in 0..4 {
                    if self.rtc_cc[r][i] != 0 && c >= self.rtc_cc[r][i] {
                        self.rtc_ev[r][i] = 1;
                    }
                }
            }
        }
        let mut irq: u128 = 0;
        if (self.uart_ev_rxdrdy != 0 && self.uart_inten & (1 << 2) != 0)
            || (self.uart_ev_txdrdy != 0 && self.uart_inten & (1 << 7) != 0)
            || (self.uart_ev_endtx != 0 && self.uart_inten & (1 << 8) != 0)
        {
            irq |= 1 << 2; // UARTE0 IRQ 2
        }
        for (i, t) in self.timers.iter().enumerate() {
            if t.irq() {
                irq |= 1 << (8 + i); // TIMER0=8, TIMER1=9, TIMER2=10
            }
        }
        for (r, irq_n) in [11u32, 17u32].into_iter().enumerate() {
            for i in 0..4 {
                if self.rtc_ev[r][i] != 0 && (self.rtc_inten[r] & (1 << (16 + i)) != 0) {
                    irq |= 1 << irq_n;
                }
            }
        }
        self.irq = irq << 16;
    }

    fn mem(&self, a: u32) -> Option<(&[u8], usize)> {
        let s = a.wrapping_sub(SRAM_BASE) as usize;
        if s < self.sram.len() {
            return Some((&*self.sram, s));
        }
        let f = a as usize;
        if f < self.flash.len() {
            return Some((&*self.flash, f));
        }
        None
    }

    fn io_read(&mut self, a: u32) -> u32 {
        // GPIO P0 (0x5000_0000, regs 0x504..0x77C) and P1 (0x5000_0300, regs 0x804..0xA7C)
        if (0x5000_0000..0x5000_1000).contains(&a) {
            let (port, off) = if a >= 0x5000_0800 { (1, a - 0x5000_0300) } else { (0, a - 0x5000_0000) };
            return match off {
                0x504 | 0x508 | 0x50C => self.out[port],
                0x510 => self.gpio_in(port),
                0x514 | 0x518 | 0x51C => self.dir[port],
                0x700..=0x77C => {
                    let pin = port * 32 + ((off - 0x700) / 4) as usize;
                    self.pin_cnf.get(pin).copied().unwrap_or(0)
                }
                _ => 0,
            };
        }
        // FICR (0x1000_0000)
        if (0x1000_0000..0x1000_1000).contains(&a) {
            return match a - 0x1000_0000 {
                0x010 => 4096,       // CODEPAGESIZE
                0x014 => 128,        // CODESIZE (512 KB)
                0x060 => 0x1234_5678,// DEVICEID[0]
                0x064 => 0x5283_3001,// DEVICEID[1]
                0x100 => 0x0005_2833,// INFO.PART = nRF52833
                0x104 => 0x4141_4141,// INFO.VARIANT
                0x10C => 128,        // INFO.RAM (128 KB)
                0x110 => 512,        // INFO.FLASH (512 KB)
                _ => 0xFFFF_FFFF,
            };
        }
        let base = a & !0xFFF;
        let off = a & 0xFFF;
        match base {
            // CLOCK / POWER
            0x4000_0000 => match off {
                0x100 => self.ev_hfclk,
                0x104 => self.ev_lfclk,
                0x408 => self.hfclk_on as u32,
                0x40C => if self.hfclk_on { 0x0001_0001 } else { 0 },
                0x414 => self.lfclk_on as u32,
                0x418 => if self.lfclk_on { 0x0001_0001 } else { 0 },
                _ => 0,
            },
            // UARTE0 / UART0
            0x4000_2000 => match off {
                0x108 => self.uart_ev_rxdrdy,
                0x110 => self.uart_ev_endrx,
                0x11C => self.uart_ev_txdrdy,
                0x120 => self.uart_ev_endtx,
                0x150 => self.uart_ev_txstarted,
                0x300 | 0x304 => self.uart_inten,
                0x500 => self.uart_en,
                0x50C => self.uart_psel_txd,
                0x514 => self.uart_psel_rxd,
                0x518 => self.pop_rx() as u32,
                0x534 => self.uart_rxd_ptr,
                0x538 => self.uart_rxd_max,
                0x53C => self.uart_rxd_amt,
                0x544 => self.uart_txd_ptr,
                0x548 => self.uart_txd_max,
                0x54C => self.uart_txd_amt,
                _ => 0,
            },
            // TWIM0 / TWIM1
            0x4000_3000 | 0x4000_4000 => {
                let b = if base == 0x4000_4000 { 1 } else { 0 };
                match off {
                    0x104 => self.twim_ev_stopped[b],
                    0x124 => self.twim_ev_error[b],
                    0x15C => self.twim_ev_lastrx[b],
                    0x160 => self.twim_ev_lasttx[b],
                    0x500 => self.twim_en[b],
                    0x508 => self.twim_psel_scl[b],
                    0x50C => self.twim_psel_sda[b],
                    0x534 => self.twim_rx_ptr[b],
                    0x538 => self.twim_rx_max[b],
                    0x53C => self.twim_rx_amt[b],
                    0x544 => self.twim_tx_ptr[b],
                    0x548 => self.twim_tx_max[b],
                    0x54C => self.twim_tx_amt[b],
                    0x588 => self.twim_addr[b],
                    _ => 0,
                }
            }
            // SAADC
            0x4000_7000 => match off {
                0x100 => self.saadc_ev_started,
                0x104 => self.saadc_ev_end,
                0x108 => self.saadc_ev_done,
                0x62C => self.saadc_res_ptr,
                0x630 => self.saadc_res_max,
                _ => 0,
            },
            // TIMER0..2
            0x4000_8000 | 0x4000_9000 | 0x4000_A000 => {
                let i = ((base - 0x4000_8000) >> 12) as usize;
                let t = &self.timers[i];
                match off {
                    0x140..=0x14C => t.events[((off - 0x140) / 4) as usize],
                    0x200 => t.shorts,
                    0x304 => t.inten,
                    0x510 => t.prescaler,
                    0x540..=0x54C => t.cc[((off - 0x540) / 4) as usize],
                    _ => 0,
                }
            }
            // RTC0 / RTC1
            0x4000_B000 | 0x4001_1000 => {
                let r = if base == 0x4001_1000 { 1 } else { 0 };
                match off {
                    0x140..=0x14C => self.rtc_ev[r][((off - 0x140) / 4) as usize],
                    0x304 => self.rtc_inten[r],
                    0x504 => self.rtc_counter(r),
                    0x508 => self.rtc_prescaler[r],
                    0x540..=0x54C => self.rtc_cc[r][((off - 0x540) / 4) as usize],
                    _ => 0,
                }
            }
            // TEMP
            0x4000_C000 => match off {
                0x100 => self.temp_ev,
                0x508 => 100, // 25.0 °C in 0.25 °C steps
                _ => 0,
            },
            // RNG
            0x4000_D000 => match off {
                0x100 => self.rng_ev,
                0x508 => {
                    self.rng ^= self.rng << 13;
                    self.rng ^= self.rng >> 17;
                    self.rng ^= self.rng << 5;
                    self.rng & 0xFF
                }
                _ => 0,
            },
            // NVMC
            0x4001_E000 => match off {
                0x400 | 0x408 => 1, // READY / READYNEXT
                _ => 0,
            },
            // SPIM2
            0x4002_3000 => match off {
                0x118 => self.spim_ev_end,
                0x500 => self.spim_en,
                0x508 => self.spim_psel_sck,
                0x50C => self.spim_psel_mosi,
                0x510 => self.spim_psel_miso,
                _ => 0,
            },
            _ => {
                self.unmodelled = self.unmodelled.wrapping_add(1);
                self.unmodelled_addr = a;
                0
            }
        }
    }

    fn io_write(&mut self, a: u32, v: u32) {
        // GPIO P0 (regs 0x504..0x77C) & P1 (regs 0x804..0xA7C)
        if (0x5000_0000..0x5000_1000).contains(&a) {
            let (port, off) = if a >= 0x5000_0800 { (1, a - 0x5000_0300) } else { (0, a - 0x5000_0000) };
            match off {
                0x504 => self.out[port] = v,
                0x508 => self.out[port] |= v,
                0x50C => self.out[port] &= !v,
                0x514 => self.dir[port] = v,
                0x518 => self.dir[port] |= v,
                0x51C => self.dir[port] &= !v,
                0x700..=0x77C => {
                    let pin = port * 32 + ((off - 0x700) / 4) as usize;
                    if pin < PIN_COUNT {
                        self.pin_cnf[pin] = v;
                        if v & 1 != 0 {
                            self.dir[port] |= 1 << (pin & 31);
                        } else {
                            self.dir[port] &= !(1 << (pin & 31));
                        }
                        self.resolve_pin(pin);
                    }
                    return;
                }
                _ => return,
            }
            self.resolve_all();
            return;
        }
        let base = a & !0xFFF;
        let off = a & 0xFFF;
        match base {
            // CLOCK
            0x4000_0000 => match off {
                0x000 if v != 0 => { self.hfclk_on = true; self.ev_hfclk = 1; }
                0x004 if v != 0 => { self.hfclk_on = false; }
                0x008 if v != 0 => { self.lfclk_on = true; self.ev_lfclk = 1; }
                0x00C if v != 0 => { self.lfclk_on = false; }
                0x100 => self.ev_hfclk = v,
                0x104 => self.ev_lfclk = v,
                _ => {}
            },
            // UARTE0 / UART0
            0x4000_2000 => match off {
                0x000 if v != 0 => {
                    // TASKS_STARTRX (EasyDMA)
                    let mut n = 0u32;
                    while n < self.uart_rxd_max && self.uart_rx_head != self.uart_rx_tail {
                        let b = self.pop_rx();
                        self.dma_write_byte(self.uart_rxd_ptr.wrapping_add(n), b);
                        n += 1;
                    }
                    self.uart_rxd_amt = n;
                    if n > 0 {
                        self.uart_ev_endrx = 1;
                    }
                }
                0x008 if v != 0 => {
                    // TASKS_STARTTX: if EasyDMA maxcnt > 0, transmit buffer immediately
                    self.uart_ev_txstarted = 1;
                    if self.uart_txd_max > 0 {
                        let len = self.uart_txd_max.min(4096);
                        for i in 0..len {
                            let b = self.dma_read_byte(self.uart_txd_ptr.wrapping_add(i));
                            self.pads.uart_tx(0, b);
                        }
                        self.uart_txd_amt = len;
                        self.uart_ev_endtx = 1;
                        self.uart_ev_txdrdy = 1;
                    }
                }
                0x108 => self.uart_ev_rxdrdy = v,
                0x110 => self.uart_ev_endrx = v,
                0x11C => self.uart_ev_txdrdy = v,
                0x120 => self.uart_ev_endtx = v,
                0x150 => self.uart_ev_txstarted = v,
                0x304 => self.uart_inten |= v,
                0x308 => self.uart_inten &= !v,
                0x500 => { self.uart_en = v; self.resolve_all(); }
                0x50C => { self.uart_psel_txd = v; self.resolve_all(); }
                0x514 => { self.uart_psel_rxd = v; self.resolve_all(); }
                0x51C => {
                    // Legacy UART0 TXD register
                    self.pads.uart_tx(0, (v & 0xFF) as u8);
                    self.uart_ev_txdrdy = 1;
                }
                0x534 => self.uart_rxd_ptr = v,
                0x538 => self.uart_rxd_max = v,
                0x544 => self.uart_txd_ptr = v,
                0x548 => self.uart_txd_max = v,
                _ => {}
            },
            // TWIM0 / TWIM1
            0x4000_3000 | 0x4000_4000 => {
                let b = if base == 0x4000_4000 { 1 } else { 0 };
                match off {
                    0x008 if v != 0 => {
                        // TASKS_STARTTX
                        let addr = (self.twim_addr[b] & 0x7F) << 1;
                        let ack = self.pads.i2c(b as u32, I2C_START, addr) != 0;
                        let mut sent = 0u32;
                        if ack {
                            for i in 0..self.twim_tx_max[b].min(256) {
                                let byte = self.dma_read_byte(self.twim_tx_ptr[b].wrapping_add(i));
                                if self.pads.i2c(b as u32, I2C_WRITE, byte as u32) == 0 {
                                    self.twim_ev_error[b] = 1;
                                    break;
                                }
                                sent += 1;
                            }
                            self.twim_ev_lasttx[b] = 1;
                        } else {
                            self.twim_ev_error[b] = 1;
                        }
                        self.twim_tx_amt[b] = sent;
                    }
                    0x000 if v != 0 => {
                        // TASKS_STARTRX
                        let addr = ((self.twim_addr[b] & 0x7F) << 1) | 1;
                        let ack = self.pads.i2c(b as u32, I2C_START, addr) != 0;
                        let mut got = 0u32;
                        if ack {
                            let len = self.twim_rx_max[b].min(256);
                            for i in 0..len {
                                let byte = self.pads.i2c(b as u32, I2C_READ, (i + 1 < len) as u32) as u8;
                                self.dma_write_byte(self.twim_rx_ptr[b].wrapping_add(i), byte);
                                got += 1;
                            }
                            self.twim_ev_lastrx[b] = 1;
                        } else {
                            self.twim_ev_error[b] = 1;
                        }
                        self.twim_rx_amt[b] = got;
                    }
                    0x014 if v != 0 => {
                        self.pads.i2c(b as u32, I2C_STOP, 0);
                        self.twim_ev_stopped[b] = 1;
                    }
                    0x104 => self.twim_ev_stopped[b] = v,
                    0x124 => self.twim_ev_error[b] = v,
                    0x15C => self.twim_ev_lastrx[b] = v,
                    0x160 => self.twim_ev_lasttx[b] = v,
                    0x500 => { self.twim_en[b] = v; self.resolve_all(); }
                    0x508 => { self.twim_psel_scl[b] = v; self.resolve_all(); }
                    0x50C => { self.twim_psel_sda[b] = v; self.resolve_all(); }
                    0x534 => self.twim_rx_ptr[b] = v,
                    0x538 => self.twim_rx_max[b] = v,
                    0x544 => self.twim_tx_ptr[b] = v,
                    0x548 => self.twim_tx_max[b] = v,
                    0x588 => self.twim_addr[b] = v & 0x7F,
                    _ => {}
                }
            }
            // SAADC
            0x4000_7000 => match off {
                0x000 if v != 0 => self.saadc_ev_started = 1,
                0x004 if v != 0 => {
                    // TASKS_SAMPLE: AIN0..7 -> P0.02, P0.03, P0.04, P0.05, P0.28, P0.29, P0.30, P0.31
                    const AIN_PADS: [usize; 8] = [2, 3, 4, 5, 28, 29, 30, 31];
                    let pselp = self.saadc_ch_pselp[0];
                    let mv = if (1..=8).contains(&pselp) {
                        self.pads.millivolts(AIN_PADS[(pselp - 1) as usize]) as u32
                    } else {
                        0
                    };
                    let sample = ((mv * 1024) / 3300).min(1023) as i16;
                    let bytes = sample.to_le_bytes();
                    self.dma_write_byte(self.saadc_res_ptr, bytes[0]);
                    self.dma_write_byte(self.saadc_res_ptr.wrapping_add(1), bytes[1]);
                    self.saadc_ev_done = 1;
                    self.saadc_ev_end = 1;
                }
                0x100 => self.saadc_ev_started = v,
                0x104 => self.saadc_ev_end = v,
                0x108 => self.saadc_ev_done = v,
                0x510 => self.saadc_ch_pselp[0] = v,
                0x62C => self.saadc_res_ptr = v,
                0x630 => self.saadc_res_max = v,
                _ => {}
            },
            // TIMER0..2
            0x4000_8000 | 0x4000_9000 | 0x4000_A000 => {
                let i = ((base - 0x4000_8000) >> 12) as usize;
                let now = self.now;
                let t = &mut self.timers[i];
                match off {
                    0x000 if v != 0 => { t.running = true; t.base_cycle = now; }
                    0x004 if v != 0 => { t.base_val = t.count(now); t.running = false; }
                    0x00C if v != 0 => { t.base_val = 0; t.base_cycle = now; }
                    0x040..=0x04C if v != 0 => {
                        let ch = ((off - 0x040) / 4) as usize;
                        t.cc[ch] = t.count(now);
                    }
                    0x140..=0x14C => t.events[((off - 0x140) / 4) as usize] = v,
                    0x200 => t.shorts = v,
                    0x304 => t.inten |= v,
                    0x308 => t.inten &= !v,
                    0x510 => t.prescaler = v & 0xF,
                    0x540..=0x54C => t.cc[((off - 0x540) / 4) as usize] = v,
                    _ => {}
                }
            }
            // RTC0 / RTC1
            0x4000_B000 | 0x4001_1000 => {
                let r = if base == 0x4001_1000 { 1 } else { 0 };
                match off {
                    0x000 if v != 0 => { self.rtc_run[r] = true; self.rtc_start[r] = self.now; }
                    0x004 if v != 0 => { self.rtc_run[r] = false; }
                    0x008 if v != 0 => { self.rtc_start[r] = self.now; }
                    0x140..=0x14C => self.rtc_ev[r][((off - 0x140) / 4) as usize] = v,
                    0x304 => self.rtc_inten[r] |= v,
                    0x308 => self.rtc_inten[r] &= !v,
                    0x508 => self.rtc_prescaler[r] = v & 0xFFF,
                    0x540..=0x54C => self.rtc_cc[r][((off - 0x540) / 4) as usize] = v & 0xFF_FFFF,
                    _ => {}
                }
            }
            // TEMP
            0x4000_C000 => match off {
                0x000 if v != 0 => self.temp_ev = 1,
                0x100 => self.temp_ev = v,
                _ => {}
            },
            // RNG
            0x4000_D000 => match off {
                0x000 if v != 0 => self.rng_ev = 1,
                0x100 => self.rng_ev = v,
                _ => {}
            },
            // SPIM2
            0x4002_3000 => match off {
                0x010 if v != 0 => {
                    let len = self.spim_tx_max.max(self.spim_rx_max).min(256);
                    for i in 0..len {
                        let tx = if i < self.spim_tx_max { self.dma_read_byte(self.spim_tx_ptr.wrapping_add(i)) } else { 0xFF };
                        let rx = self.pads.spi(0, tx as u32, 8) as u8;
                        if i < self.spim_rx_max {
                            self.dma_write_byte(self.spim_rx_ptr.wrapping_add(i), rx);
                        }
                    }
                    self.spim_ev_end = 1;
                }
                0x118 => self.spim_ev_end = v,
                0x500 => { self.spim_en = v; self.resolve_all(); }
                0x508 => { self.spim_psel_sck = v; self.resolve_all(); }
                0x50C => { self.spim_psel_mosi = v; self.resolve_all(); }
                0x510 => { self.spim_psel_miso = v; self.resolve_all(); }
                0x534 => self.spim_rx_ptr = v,
                0x538 => self.spim_rx_max = v,
                0x544 => self.spim_tx_ptr = v,
                0x548 => self.spim_tx_max = v,
                _ => {}
            },
            _ => {
                self.unmodelled = self.unmodelled.wrapping_add(1);
                self.unmodelled_addr = a;
            }
        }
    }
}

impl Bus for Soc {
    #[inline]
    fn read8(&mut self, a: u32) -> u8 {
        match self.mem(a) {
            Some((m, o)) => m[o],
            None => (self.io_read(a & !3) >> ((a & 3) * 8)) as u8,
        }
    }
    #[inline]
    fn read16(&mut self, a: u32) -> u16 {
        match self.mem(a) {
            Some((m, o)) if o + 2 <= m.len() => u16::from_le_bytes([m[o], m[o + 1]]),
            _ => (self.io_read(a & !3) >> ((a & 2) * 8)) as u16,
        }
    }
    #[inline]
    fn read32(&mut self, a: u32) -> u32 {
        match self.mem(a) {
            Some((m, o)) if o + 4 <= m.len() => u32::from_le_bytes([m[o], m[o + 1], m[o + 2], m[o + 3]]),
            _ => self.io_read(a & !3),
        }
    }
    #[inline]
    fn write8(&mut self, a: u32, v: u8) {
        let s = a.wrapping_sub(SRAM_BASE) as usize;
        if s < self.sram.len() {
            self.sram[s] = v;
        } else {
            self.io_write(a & !3, v as u32);
        }
    }
    #[inline]
    fn write16(&mut self, a: u32, v: u16) {
        let s = a.wrapping_sub(SRAM_BASE) as usize;
        if s + 2 <= self.sram.len() {
            self.sram[s..s + 2].copy_from_slice(&v.to_le_bytes());
        } else {
            self.io_write(a & !3, v as u32);
        }
    }
    #[inline]
    fn write32(&mut self, a: u32, v: u32) {
        let s = a.wrapping_sub(SRAM_BASE) as usize;
        if s + 4 <= self.sram.len() {
            self.sram[s..s + 4].copy_from_slice(&v.to_le_bytes());
        } else {
            self.io_write(a & !3, v);
        }
    }
}

pub struct Nrf52 {
    pub cpu: Cpu,
    pub soc: Soc,
    bps: Breakpoints,
}

impl Nrf52 {
    pub fn new(flash: &'static mut [u8], sram: &'static mut [u8]) -> Self {
        assert!(flash.len() == FLASH_SIZE && sram.len() == SRAM_SIZE);
        let mut cpu = Cpu::new();
        cpu.m33 = true; // Enable FPv5-SP / Cortex-M4F FPU & DSP opcodes
        let mut m = Self {
            cpu,
            soc: Soc::new(flash, sram),
            bps: Breakpoints::new(),
        };
        m.restart();
        m.soc.pads.clear_events();
        m
    }

    fn restart(&mut self) {
        self.soc.reset_peripherals();
        self.cpu.reset(&mut self.soc, FLASH_BASE);
    }

    fn advance(&mut self, max: u64, single: bool) -> Stop {
        let end = self.soc.now.saturating_add(max.max(1));
        let mut first = true;
        let check = self.bps.any();
        while self.soc.now < end {
            self.soc.service();
            self.cpu.irq_lines = self.soc.irq;
            let slice_end = end.min(self.soc.now.saturating_add(2048));
            while self.soc.now < slice_end {
                if check && !first && !self.cpu.sleeping && self.bps.hit(self.cpu.r[15]) {
                    return Stop::Breakpoint;
                }
                first = false;
                let before = self.cpu.cycles;
                let step = self.cpu.step(&mut self.soc);
                self.soc.now += (self.cpu.cycles - before).max(1);
                match step {
                    Step::Ok => {}
                    Step::Sleeping => {
                        let next = self.soc.pads.wake.min(end);
                        let skip = next.saturating_sub(self.soc.now).max(1);
                        self.cpu.advance_idle(skip);
                        self.soc.now += skip;
                        self.soc.service();
                        self.cpu.irq_lines = self.soc.irq;
                        break;
                    }
                    Step::Bkpt => return Stop::Bkpt,
                    Step::Lockup => return Stop::Lockup,
                }
                if single {
                    self.soc.service();
                    return Stop::Budget;
                }
                if self.cpu.reset_requested {
                    self.restart();
                    return Stop::Reset;
                }
            }
        }
        self.soc.service();
        Stop::Budget
    }
}

impl Machine for Nrf52 {
    fn reset(&mut self) {
        self.soc.sram.fill(0);
        self.restart();
    }
    fn run(&mut self, max: u64) -> Stop {
        self.advance(max, false)
    }
    fn step(&mut self) -> Stop {
        self.advance(1, true)
    }
    fn cycles(&self) -> u64 {
        self.soc.now
    }
    fn clock_hz(&self) -> u32 {
        CLOCK_HZ as u32
    }
    fn pads(&mut self) -> &mut Pads {
        &mut self.soc.pads
    }
    fn breakpoints(&mut self) -> &mut Breakpoints {
        &mut self.bps
    }
    fn reg(&self, id: u32) -> u64 {
        let c = &self.cpu;
        (match id {
            0..=15 => c.r[id as usize],
            16 => c.xpsr(),
            17 => c.primask as u32,
            18 => c.msp(),
            19 => c.psp(),
            20 => c.control,
            21..=52 => c.s[(id - 21) as usize].to_bits(),
            53 => c.fpscr,
            _ => 0,
        }) as u64
    }
    fn peek32(&mut self, a: u32) -> u32 {
        if a >> 20 == 0xE00 {
            return self.cpu.scs_peek(a & !3);
        }
        if let Some((m, o)) = self.soc.mem(a & !3) {
            if o + 4 <= m.len() {
                return u32::from_le_bytes([m[o], m[o + 1], m[o + 2], m[o + 3]]);
            }
        }
        self.soc.io_read(a & !3)
    }
    fn stat(&self, id: u32) -> u32 {
        match id {
            0 => self.cpu.sleeping as u32,
            1 => self.cpu.locked() as u32,
            2 => self.cpu.fault_pc,
            3 => self.soc.unmodelled,
            4 => self.soc.unmodelled_addr,
            _ => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nrf52833_microbit_gpio_matrix_uarte_timer_and_saadc() {
        let mut flash = vec![0u8; FLASH_SIZE];
        flash[0..4].copy_from_slice(&0x2002_0000u32.to_le_bytes());
        flash[4..8].copy_from_slice(&0x0000_0041u32.to_le_bytes());
        // WFI loop at 0x40
        flash[0x40..0x42].copy_from_slice(&0xBF30u16.to_le_bytes());
        flash[0x42..0x44].copy_from_slice(&0xE7FDu16.to_le_bytes());

        let mut m = Nrf52::new(
            Box::leak(flash.into_boxed_slice()),
            Box::leak(vec![0u8; SRAM_SIZE].into_boxed_slice()),
        );
        assert_eq!(m.clock_hz(), 64_000_000);
        assert_eq!(m.peek32(0x1000_0100), 0x0005_2833, "FICR INFO.PART must identify nRF52833");

        // micro:bit V2 LED matrix pixel (0,0): Row0=P0.21 HIGH, Col0=P0.28 LOW
        m.soc.write32(0x5000_0518, (1 << 21) | (1 << 28)); // P0 DIRSET
        m.soc.write32(0x5000_0508, 1 << 21);               // P0 OUTSET (Row0 HIGH)
        m.soc.write32(0x5000_050C, 1 << 28);               // P0 OUTCLR (Col0 LOW)
        assert_eq!(m.pads().pins[21].level, LEVEL_HIGH);
        assert_eq!(m.pads().pins[28].level, LEVEL_LOW);

        // P1.05 (Col3 = pad 37) via P1 base 0x5000_0300
        m.soc.write32(0x5000_0300 + 0x518, 1 << 5);
        m.soc.write32(0x5000_0300 + 0x508, 1 << 5);
        assert_eq!(m.pads().pins[37].level, LEVEL_HIGH);

        // UARTE0 EasyDMA transmit "MB" from SRAM 0x2000_0100
        m.soc.write8(0x2000_0100, b'M');
        m.soc.write8(0x2000_0101, b'B');
        m.soc.write32(0x4000_2500, 8); // ENABLE UARTE
        m.soc.write32(0x4000_2544, 0x2000_0100); // TXD.PTR
        m.soc.write32(0x4000_2548, 2);           // TXD.MAXCNT
        m.soc.write32(0x4000_2008, 1);           // TASKS_STARTTX
        assert_eq!(m.soc.read32(0x4000_2120), 1, "EVENTS_ENDTX must be set");
        let ring = &m.pads().ring;
        let tx: Vec<u8> = ring.events[..ring.head as usize]
            .iter()
            .filter(|e| e.kind == EV_UART_TX && e.a == 0)
            .map(|e| e.data as u8)
            .collect();
        assert_eq!(tx, b"MB");

        // SAADC on AIN0 (P0.02 = micro:bit Edge Pin 0): drive 1650 mV -> expect ~512
        m.pads().set_ext(2, EXT_ANALOG, 1650);
        m.soc.write32(0x4000_7510, 1);           // CH[0].PSELP = AIN0
        m.soc.write32(0x4000_762C, 0x2000_0200); // RESULT.PTR
        m.soc.write32(0x4000_7630, 1);           // RESULT.MAXCNT
        m.soc.write32(0x4000_7000, 1);           // TASKS_START
        m.soc.write32(0x4000_7004, 1);           // TASKS_SAMPLE
        let sample = m.soc.read16(0x2000_0200);
        assert!((505..=520).contains(&sample), "SAADC at 1.65V expected ~512, got {sample}");
    }
}
