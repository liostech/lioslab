//! Classic AVR chips: ATmega328P (Uno, Nano) and ATmega2560 (Mega).
//!
//! Runs unmodified Arduino sketches. Not modelled: TWI slave mode, USB.
#![cfg_attr(not(test), no_std)]

pub mod chip;
mod timer;

use chip::{Chip, CHIPS, MAX_EEPROM, MAX_FLASH, MAX_SRAM};
use cpu_avr::{AvrBus, Cpu, Step, I};
use lio_core::*;
use timer::{Timer, F_A, F_ICF, F_OVF};

/// The crystal.
pub const CLOCK_HZ: u32 = 16_000_000;
const MAX_TIMERS: usize = 6;
const MAX_USARTS: usize = 4;
const IO_END: usize = 0x200;
const NEVER: u64 = u64::MAX;

struct Usart {
    a: u8,
    b: u8,
    c: u8,
    ubrr: u16,
    tx_shift: Option<u8>,
    tx_buf: Option<u8>,
    tx_done: u64,
    queue: Fifo<1024>,
    rx: Fifo<2>,
    rx_next: u64,
}

impl Usart {
    const fn new() -> Self {
        Usart {
            a: 0x20,
            b: 0,
            c: 6,
            ubrr: 0,
            tx_shift: None,
            tx_buf: None,
            tx_done: NEVER,
            queue: Fifo::new(),
            rx: Fifo::new(),
            rx_next: NEVER,
        }
    }

    /// Master SPI mode.
    fn spi(&self) -> bool {
        self.c & 0xC0 == 0xC0
    }

    fn frame_cycles(&self) -> u64 {
        if self.spi() {
            return 16 * (self.ubrr as u64 + 1);
        }
        let div = if self.a & 2 != 0 { 8 } else { 16 };
        let stop = 1 + ((self.c >> 3) & 1) as u64;
        let parity = (self.c & 0x20 != 0) as u64;
        let data = 5 + ((self.c >> 1) & 3) as u64;
        div * (self.ubrr as u64 + 1) * (1 + data + parity + stop)
    }
}

pub struct AvrBusImpl {
    pub chip: &'static Chip,
    flash: &'static mut [u8],
    sram: &'static mut [u8],
    eeprom: &'static mut [u8],
    pub pads: Pads,
    /// Backing store for registers without behaviour.
    io: [u8; IO_END],
    ddr: [u8; 11],
    port: [u8; 11],
    timers: [Timer; MAX_TIMERS],
    usarts: [Usart; MAX_USARTS],
    eifr: u8,
    pcifr: u8,
    pin_last: [u32; 3],
    spdr_in: u8,
    spdr_out: u8,
    spif: bool,
    spif_read: bool,
    spi_done: u64,
    twi_status: u8,
    twi_int: bool,
    twi_next_status: u8,
    twi_done: u64,
    twi_active: bool,
    twi_slave_addressed: bool,
    acomp_out: bool,
    acomp_int: bool,
    adc_done: u64,
    adc_result: u16,
    adif: bool,
    adc_first: bool,
    ee_done: u64,
    wdt_at: u64,
    /// The system clock, a cycle, and the time it was.
    hz: u32,
    hz_cycle: u64,
    hz_us: f64,
    clkpr_until: u64,
    wdt_reset: bool,
    /// Words waiting to be programmed.
    page: [u16; 128],
    next_event: u64,
    irq_stale: bool,
    pending: u8,
    pub unimpl_count: u32,
    pub unimpl_last: u32,
}

const SPMCSR: u16 = 0x57;
const TWCR: u16 = 0xBC;
const ACSR: u16 = 0x50;
const SMCR: u16 = 0x53;
const ADCSRA: u16 = 0x7A;
const SPCR: u16 = 0x4C;
const WDTCSR: u16 = 0x60;
const CLKPR: u16 = 0x61;
const EECR: u16 = 0x3F;

impl AvrBusImpl {
    fn new(chip: &'static Chip, flash: &'static mut [u8], sram: &'static mut [u8], eeprom: &'static mut [u8]) -> Self {
        let mut b = AvrBusImpl {
            chip,
            flash,
            sram,
            eeprom,
            pads: Pads::new(chip.pads, 5000, 5500),
            io: [0; IO_END],
            ddr: [0; 11],
            port: [0; 11],
            timers: core::array::from_fn(|i| Timer::new(chip.timers.get(i).unwrap_or(&chip.timers[0]))),
            usarts: [const { Usart::new() }; MAX_USARTS],
            eifr: 0,
            pcifr: 0,
            pin_last: [0; 3],
            spdr_in: 0,
            spdr_out: 0,
            spif: false,
            spif_read: false,
            spi_done: NEVER,
            twi_status: 0xF8,
            twi_int: false,
            twi_next_status: 0xF8,
            twi_done: NEVER,
            twi_active: false,
            twi_slave_addressed: false,
            acomp_out: false,
            acomp_int: false,
            adc_done: NEVER,
            adc_result: 0,
            adif: false,
            adc_first: true,
            ee_done: NEVER,
            wdt_at: NEVER,
            hz: CLOCK_HZ,
            hz_cycle: 0,
            hz_us: 0.0,
            clkpr_until: 0,
            wdt_reset: false,
            page: [0xFFFF; 128],
            next_event: NEVER,
            irq_stale: true,
            pending: 0,
            unimpl_count: 0,
            unimpl_last: 0,
        };
        b.reset(0);
        b.pads.clear_events();
        b
    }

    fn reset(&mut self, mcusr: u8) {
        let chip = self.chip;
        self.sram.fill(0);
        self.io = [0; IO_END];
        self.io[0x54] = mcusr;
        self.ddr = [0; 11];
        self.port = [0; 11];
        for (i, t) in self.timers.iter_mut().enumerate() {
            *t = Timer::new(chip.timers.get(i).unwrap_or(&chip.timers[0]));
        }
        for u in &mut self.usarts {
            *u = Usart::new();
        }
        self.eifr = 0;
        self.pcifr = 0;
        self.spdr_in = 0;
        self.spdr_out = 0;
        self.spif = false;
        self.spif_read = false;
        self.spi_done = NEVER;
        self.twi_status = 0xF8;
        self.twi_int = false;
        self.twi_done = NEVER;
        self.twi_active = false;
        self.twi_slave_addressed = false;
        self.acomp_out = false;
        self.acomp_int = false;
        self.adc_done = NEVER;
        self.adif = false;
        self.adc_first = true;
        self.ee_done = NEVER;
        self.wdt_at = NEVER;
        self.wdt_reset = false;
        self.page = [0xFFFF; 128];
        self.set_clock(CLOCK_HZ);
        self.irq_stale = true;
        self.unimpl_count = 0;
        self.unimpl_last = 0;
        for i in 0..chip.pads {
            self.resolve(i);
        }
        self.pads.take_changed();
        self.pin_last = core::array::from_fn(|w| self.pads.mask(w * 32));
        self.update_next();
    }

    fn time_us(&self, cycle: u64) -> f64 {
        self.hz_us + (cycle - self.hz_cycle.min(cycle)) as f64 * 1e6 / self.hz as f64
    }

    fn set_clock(&mut self, hz: u32) {
        let now = self.pads.now;
        if hz == self.hz {
            return;
        }
        // Not derived from the system clock.
        for at in [&mut self.wdt_at, &mut self.ee_done] {
            if *at != NEVER {
                *at = now + at.saturating_sub(now) * hz as u64 / self.hz as u64;
            }
        }
        self.hz_us = self.time_us(now);
        self.hz_cycle = now;
        self.hz = hz;
        self.update_next();
    }

    // ---- pads ----

    fn resolve(&mut self, pad: usize) {
        let chip = self.chip;
        let (p, bit) = (pad / 8, 1u8 << (pad % 8));
        if p >= chip.ports.len() {
            self.pads.set(pad, PadCfg { mode: MODE_INPUT, ..PadCfg::OFF });
            return;
        }
        let out = self.ddr[p] & bit != 0;
        let high = self.port[p] & bit != 0;
        let mut cfg = PadCfg {
            driven: if out { Some(high) } else { None },
            pull: if !out && high && self.io[0x55] & 0x10 == 0 { PULL_UP } else { PULL_NONE },
            mode: if out { MODE_OUTPUT } else { MODE_INPUT },
            func: 0,
            duty: 0,
        };
        for t in &self.timers[..chip.timers.len()] {
            for ch in 0..t.def.channels as usize {
                if t.def.pins[ch] as usize == pad && out && t.connected(ch) {
                    cfg.driven = Some(t.oc[ch]);
                    cfg.func = 1;
                }
            }
        }
        for (u, d) in self.usarts.iter().zip(chip.usarts) {
            if d.tx_pin as usize == pad && u.b & 0x08 != 0 {
                cfg = PadCfg { driven: Some(true), pull: PULL_NONE, mode: MODE_ALT, func: 2, duty: 0 };
            }
            if d.rx_pin as usize == pad && u.b & 0x10 != 0 {
                cfg.driven = None;
                cfg.mode = MODE_ALT;
                cfg.func = 2;
            }
        }
        for (u, d) in self.usarts.iter().zip(chip.usarts) {
            if u.spi() && (d.xck as usize == pad && out || d.tx_pin as usize == pad && u.b & 8 != 0) {
                cfg = PadCfg { driven: Some(false), pull: PULL_NONE, mode: MODE_ALT, func: 5, duty: 0 };
            }
            if u.spi() && d.rx_pin as usize == pad && u.b & 0x10 != 0 {
                cfg.func = 5;
            }
        }
        let spcr = self.io[SPCR as usize];
        if spcr & 0x40 != 0 {
            if spcr & 0x10 != 0 {
                // SPI Master: SCK & MOSI follow DDR; MISO is forced input.
                if chip.spi_pins[1..3].contains(&(pad as u8)) && out {
                    cfg = PadCfg { driven: Some(false), pull: PULL_NONE, mode: MODE_ALT, func: 3, duty: 0 };
                }
                if chip.spi_pins[3] as usize == pad {
                    cfg.driven = None;
                    cfg.mode = MODE_ALT;
                    cfg.func = 3;
                }
            } else {
                // SPI Slave: SS, SCK, MOSI are inputs; MISO follows DDR.
                if chip.spi_pins[0..3].contains(&(pad as u8)) {
                    cfg.driven = None;
                    cfg.mode = MODE_ALT;
                    cfg.func = 3;
                }
                if chip.spi_pins[3] as usize == pad {
                    cfg.mode = MODE_ALT;
                    cfg.func = 3;
                }
            }
        }
        if self.io[TWCR as usize] & 4 != 0 && chip.twi_pins.contains(&(pad as u8)) {
            cfg.driven = None;
            cfg.mode = MODE_ALT;
            cfg.func = 4;
        }
        self.pads.set(pad, cfg);
    }

    fn resolve_port(&mut self, p: usize, mut bits: u8) {
        while bits != 0 {
            self.resolve(p * 8 + bits.trailing_zeros() as usize);
            bits &= bits - 1;
        }
    }

    /// Turn pad level changes into pin interrupts.
    fn pin_changes(&mut self) {
        let changed = self.pads.take_changed();
        let levels: [u32; 3] = core::array::from_fn(|w| self.pads.mask(w * 32));
        let test = |m: &[u32; 3], pad: u8| m[pad as usize / 32] >> (pad % 32) & 1 != 0;
        for (n, &(pad, _)) in self.chip.ext_ints.iter().enumerate() {
            let (was, is) = (test(&self.pin_last, pad), test(&levels, pad));
            if was != is {
                let isc = self.isc(n);
                if isc == 1 || (isc == 2 && !is) || (isc == 3 && is) {
                    self.eifr |= 1 << n;
                }
            }
        }
        for (k, (pads, _)) in self.chip.pcints.iter().enumerate() {
            let mask = self.io[0x6B + k];
            for (b, &pad) in pads.iter().enumerate() {
                if mask & (1 << b) != 0
                    && pad < 96
                    && (test(&self.pin_last, pad) != test(&levels, pad))
                {
                    self.pcifr |= 1 << k;
                }
            }
        }
        for i in 0..self.chip.timers.len() {
            let d = self.timers[i].def;
            let edge = |pad: u8| match pad {
                0xFF => None,
                p if test(&self.pin_last, p) != test(&levels, p) => Some(test(&levels, p)),
                _ => None,
            };
            let (clock, capture) = (edge(d.t), edge(d.icp));
            if let Some(up) = clock {
                self.with_timer(i, |t| t.edge(up));
            }
            if let Some(up) = capture {
                self.sync_timer(i, self.pads.now);
                self.with_timer(i, |t| t.capture(up));
            }
        }
        let _ = changed;
        self.pin_last = levels;
        self.update_acomp();
        self.irq_stale = true;
    }

    /// Evaluate the Analog Comparator (ACSR) output and edge-triggered interrupt.
    fn acomp_level(&self) -> bool {
        let acsr = self.io[ACSR as usize];
        if acsr & 0x80 != 0 {
            return false; // ACD: analog comparator disabled
        }
        let pos_mv = if acsr & 0x40 != 0 {
            1100 // ACBG: 1.1 V internal bandgap reference
        } else {
            let ain0 = if self.chip.id == 0 { 22 } else { 34 }; // PD6 (328P) or PE2 (2560)
            self.pads.millivolts(ain0)
        };
        let acme = self.io[0x7B] & 0x40 != 0 && self.io[ADCSRA as usize] & 0x80 == 0;
        let neg_mv = if acme {
            let admux = self.io[0x7C];
            let ch = (admux & 7) as usize | if self.chip.id != 0 && self.io[0x7B] & 8 != 0 { 8 } else { 0 };
            self.chip.adc_pins.get(ch).map_or(0, |&p| self.pads.millivolts(p as usize))
        } else {
            let ain1 = if self.chip.id == 0 { 23 } else { 35 }; // PD7 (328P) or PE3 (2560)
            self.pads.millivolts(ain1)
        };
        pos_mv > neg_mv
    }

    fn update_acomp(&mut self) {
        let now_out = self.acomp_level();
        if now_out != self.acomp_out {
            let mode = self.io[ACSR as usize] & 3;
            let trig = match mode {
                0 => true,       // toggle
                2 => !now_out,   // falling edge
                3 => now_out,    // rising edge
                _ => false,
            };
            self.acomp_out = now_out;
            if trig && self.io[ACSR as usize] & 0x80 == 0 {
                self.acomp_int = true;
                self.irq_stale = true;
            }
        }
    }

    fn sleep_mode(&self) -> u8 {
        if self.chip.id == 2 {
            (self.io[0x55] >> 3) & 3
        } else {
            (self.io[SMCR as usize] >> 1) & 7
        }
    }

    fn sleep_enabled(&self) -> bool {
        if self.chip.id == 2 {
            self.io[0x55] & 0x20 != 0
        } else {
            self.io[SMCR as usize] & 1 != 0
        }
    }

    fn isc(&self, n: usize) -> u8 {
        if self.chip.id == 2 {
            self.io[0x55] & 3
        } else {
            (self.io[if n < 4 { 0x69 } else { 0x6A }] >> ((n & 3) * 2)) & 3
        }
    }

    // ---- scheduling ----

    fn update_next(&mut self) {
        let mut n = self
            .spi_done
            .min(self.twi_done)
            .min(self.adc_done)
            .min(self.ee_done)
            .min(self.wdt_at);
        for t in &self.timers[..self.chip.timers.len()] {
            n = n.min(t.next_event());
        }
        for u in &self.usarts[..self.chip.usarts.len()] {
            n = n.min(u.tx_done).min(u.rx_next);
        }
        self.next_event = n;
    }

    fn sync_timer(&mut self, i: usize, now: u64) {
        self.with_timer(i, |t| t.advance(now));
    }

    /// Change a timer, and what follows if it says that something came of it.
    fn with_timer(&mut self, i: usize, f: impl FnOnce(&mut Timer) -> bool) {
        let before = self.timers[i].oc;
        if f(&mut self.timers[i]) {
            self.irq_stale = true;
            let t = &self.timers[i];
            let (after, def) = (t.oc, t.def);
            for ch in 0..def.channels as usize {
                if before[ch] != after[ch] && def.pins[ch] != 0xFF {
                    self.resolve(def.pins[ch] as usize);
                }
            }
        }
    }

    /// Fire everything due at or before `now`.
    fn service(&mut self, now: u64) {
        for i in 0..self.chip.timers.len() {
            if self.timers[i].next_event() <= now {
                self.sync_timer(i, now);
            }
        }
        for i in 0..self.chip.usarts.len() {
            self.service_usart(i, now);
        }
        if self.spi_done <= now {
            self.spi_done = NEVER;
            self.spif = true;
            self.spif_read = false;
        }
        if self.twi_done <= now {
            self.twi_done = NEVER;
            self.twi_status = self.twi_next_status;
            self.twi_int = true;
        }
        if self.adc_done <= now {
            self.adc_done = NEVER;
            self.adc_result = self.adc_sample();
            self.adif = true;
            let free_run = self.io[ADCSRA as usize] & 0x20 != 0 && self.io[0x7B] & 7 == 0;
            if free_run {
                self.adc_start(now);
            } else {
                self.io[ADCSRA as usize] &= !0x40;
            }
        }
        if self.ee_done <= now {
            self.ee_done = NEVER;
            self.io[EECR as usize] &= !2;
        }
        if self.wdt_at <= now {
            let c = self.io[WDTCSR as usize];
            if c & 0x40 != 0 && c & 0x80 == 0 {
                self.io[WDTCSR as usize] |= 0x80;
                self.wdt_kick(now);
            } else if c & 0x08 != 0 {
                self.wdt_reset = true;
                self.wdt_at = NEVER;
            } else {
                self.wdt_at = NEVER;
            }
        }
        self.irq_stale = true;
        self.update_next();
    }

    fn service_usart(&mut self, i: usize, now: u64) {
        let u = &mut self.usarts[i];
        if u.tx_done <= now {
            let sent = u.tx_shift.take();
            let done_at = u.tx_done;
            u.tx_done = NEVER;
            if let Some(next) = u.tx_buf.take() {
                u.tx_shift = Some(next);
                u.tx_done = done_at + u.frame_cycles();
                u.a |= 0x20;
            } else {
                u.a |= 0x40;
            }
            if let Some(b) = sent {
                if self.usarts[i].spi() {
                    let lsb_first = self.usarts[i].c & 4 != 0;
                    let turn = |v: u8| if lsb_first { v.reverse_bits() } else { v };
                    let r = turn(self.pads.spi(1 + i as u32, turn(b) as u32, 8) as u8);
                    let u = &mut self.usarts[i];
                    if u.b & 0x10 != 0 && !u.rx.is_full() {
                        u.rx.push(r);
                        u.a |= 0x80;
                    }
                } else {
                    self.pads.uart_tx(i as u32, b);
                }
            }
        }
        let u = &mut self.usarts[i];
        if u.rx_next <= now {
            u.rx_next = NEVER;
            if u.b & 0x10 != 0 {
                if !u.rx.is_full() {
                    if let Some(b) = u.queue.pop() {
                        u.rx.push(b);
                        u.a |= 0x80;
                    }
                }
            } else {
                u.queue.clear();
            }
        }
        if u.rx_next == NEVER && !u.queue.is_empty() && !u.rx.is_full() {
            u.rx_next = now + u.frame_cycles();
        }
    }

    fn pull_rx(&mut self, now: u64) {
        while let Some((idx, byte)) = self.pads.rx_pop() {
            if let Some(u) = self.usarts[..self.chip.usarts.len()].get_mut(idx as usize) {
                u.queue.push(byte);
                if u.rx_next == NEVER {
                    u.rx_next = now + u.frame_cycles();
                }
            }
        }
        self.update_next();
    }

    // ---- ADC ----

    fn adc_start(&mut self, now: u64) {
        let div = 1u64 << (self.io[ADCSRA as usize] & 7).max(1);
        let clocks = if core::mem::take(&mut self.adc_first) { 25 } else { 13 };
        self.adc_done = now + clocks * div;
        self.io[ADCSRA as usize] |= 0x40;
    }

    fn adc_sample(&mut self) -> u16 {
        let admux = self.io[0x7C];
        let big = self.chip.adc_pins.len() > 8;
        let reference: u32 = match (admux >> 6, big) {
            (3, false) | (2, true) => 1100,
            (3, true) => 2560,
            _ => 5000,
        };
        let sel = (admux & 0xF) as usize;
        let mv: u32 = if big && admux & 0x10 == 0 {
            let ch = (sel & 7) | if self.io[0x7B] & 8 != 0 { 8 } else { 0 };
            self.pads.millivolts(self.chip.adc_pins[ch] as usize) as u32
        } else if !big && sel < self.chip.adc_pins.len() {
            self.pads.millivolts(self.chip.adc_pins[sel] as usize) as u32
        } else {
            match (big, admux & 0x1F) {
                (false, 8) => 314,  // temperature sensor at 25 C
                (false, 14) | (true, 0x1E) => 1100,
                _ => 0,
            }
        };
        (mv * 1024 / reference).min(1023) as u16
    }

    // ---- TWI ----

    fn twi_command(&mut self, v: u8, now: u64) {
        // Enable bit off resets the interface.
        if v & 4 == 0 {
            self.twi_int = false;
            self.twi_done = NEVER;
            self.twi_status = 0xF8;
            if core::mem::take(&mut self.twi_active) {
                self.pads.i2c(0, I2C_STOP, 0);
            }
            return;
        }
        if v & 0x80 == 0 {
            return;
        }
        self.twi_int = false;
        let twbr = self.io[0xB8] as u64;
        let ps = 1u64 << (2 * (self.io[0xB9] & 3));
        let bit = 16 + 2 * twbr * ps;
        if v & 0x10 != 0 {
            if core::mem::take(&mut self.twi_active) {
                self.pads.i2c(0, I2C_STOP, 0);
            }
            self.twi_status = 0xF8;
            self.io[TWCR as usize] &= !0x10;
            if v & 0x20 == 0 {
                return;
            }
        }
        if v & 0x20 != 0 {
            self.twi_next_status = if self.twi_active { 0x10 } else { 0x08 };
            self.twi_active = true;
            self.twi_done = now + bit;
            return;
        }
        let data = self.io[0xBB];
        self.twi_next_status = match self.twi_status {
            0x08 | 0x10 => {
                let ack = self.pads.i2c(0, I2C_START, data as u32) != 0;
                match (data & 1, ack) {
                    (0, true) => 0x18,
                    (0, false) => 0x20,
                    (_, true) => 0x40,
                    (_, false) => 0x48,
                }
            }
            0x18 | 0x20 | 0x28 | 0x30 => {
                if self.pads.i2c(0, I2C_WRITE, data as u32) != 0 { 0x28 } else { 0x30 }
            }
            0x40 | 0x50 => {
                let ack = v & 0x40 != 0;
                self.io[0xBB] = self.pads.i2c(0, I2C_READ, ack as u32) as u8;
                if ack { 0x50 } else { 0x58 }
            }
            _ => return,
        };
        self.twi_done = now + 9 * bit;
    }

    // ---- watchdog ----

    fn wdt_kick(&mut self, now: u64) {
        let c = self.io[WDTCSR as usize];
        if c & 0x48 == 0 {
            self.wdt_at = NEVER;
        } else {
            let p = (c & 7) | ((c >> 2) & 8);
            let ms16 = self.hz as u64 * 16 / 1000;
            self.wdt_at = now + (ms16 << p.min(9));
        }
        self.update_next();
    }

    // ---- interrupts ----

    /// Lowest pending, enabled vector; 0 if none.
    fn find_irq(&self) -> u8 {
        let chip = self.chip;
        let mut best = 0xFF;
        let mut add = |v: u8| {
            if v != 0 && v < best {
                best = v
            }
        };
        let eimsk = if chip.id == 2 { (self.io[0x5B] >> 6) & 1 } else { self.io[0x3D] };
        for (n, &(pad, vec)) in chip.ext_ints.iter().enumerate() {
            if eimsk & (1 << n) != 0
                && (self.eifr & (1 << n) != 0 || (self.isc(n) == 0 && !self.pads.is_high(pad as usize)))
            {
                add(vec);
            }
        }
        let pc = self.pcifr & if chip.id == 2 { (self.io[0x5B] >> 5) & 1 } else { self.io[0x68] };
        for (k, &(_, vec)) in chip.pcints.iter().enumerate() {
            if pc & (1 << k) != 0 {
                add(vec);
            }
        }
        for t in &self.timers[..chip.timers.len()] {
            let f = t.tifr & t.timsk;
            if f == 0 {
                continue;
            }
            for (ch, flag) in [F_ICF, F_A, F_A << 1, F_A << 2, F_OVF].iter().enumerate() {
                if f & flag != 0 {
                    add(t.def.vec[ch]);
                }
            }
        }
        for (u, d) in self.usarts.iter().zip(chip.usarts) {
            if u.a & u.b & 0x80 != 0 {
                add(d.vec);
            }
            if u.a & u.b & 0x20 != 0 {
                add(d.vec + 1);
            }
            if u.a & u.b & 0x40 != 0 {
                add(d.vec + 2);
            }
        }
        if self.spif && self.io[SPCR as usize] & 0x80 != 0 {
            add(chip.vec_spi);
        }
        if self.twi_int && self.io[TWCR as usize] & 1 != 0 {
            add(chip.vec_twi);
        }
        if self.adif && self.io[ADCSRA as usize] & 8 != 0 {
            add(chip.vec_adc);
        }
        if self.io[EECR as usize] & 0x0A == 0x08 {
            add(chip.vec_ee);
        }
        if self.io[WDTCSR as usize] & 0xC0 == 0xC0 {
            add(chip.vec_wdt);
        }
        if self.acomp_int && self.io[ACSR as usize] & 0x08 != 0 {
            add(chip.vec_acomp);
        }
        if best == 0xFF { 0 } else { best }
    }

    /// Clear the flag that vector entry clears in hardware.
    fn ack_irq(&mut self, vec: u8) {
        let chip = self.chip;
        self.irq_stale = true;
        for (n, &(_, v)) in chip.ext_ints.iter().enumerate() {
            if v == vec {
                self.eifr &= !(1 << n);
            }
        }
        for (k, &(_, v)) in chip.pcints.iter().enumerate() {
            if v == vec {
                self.pcifr &= !(1 << k);
            }
        }
        for t in &mut self.timers[..chip.timers.len()] {
            for (ch, flag) in [F_ICF, F_A, F_A << 1, F_A << 2, F_OVF].iter().enumerate() {
                if t.def.vec[ch] == vec {
                    t.tifr &= !flag;
                }
            }
        }
        for (u, d) in self.usarts.iter_mut().zip(chip.usarts) {
            if vec == d.vec + 2 {
                u.a &= !0x40;
            }
        }
        if vec == chip.vec_spi {
            self.spif = false;
        }
        if vec == chip.vec_adc {
            self.adif = false;
        }
        if vec == chip.vec_wdt {
            // Interrupt-then-reset mode drops WDIE after the interrupt.
            let keep = if self.io[WDTCSR as usize] & 8 != 0 { !0xC0 } else { !0x80 };
            self.io[WDTCSR as usize] &= keep;
        }
        if vec == chip.vec_acomp {
            self.acomp_int = false;
        }
    }

    // ---- register file ----

    fn io_read(&mut self, a: u16, peek: bool) -> u8 {
        let now = self.pads.now;
        for (p, d) in self.chip.ports.iter().enumerate() {
            if a == d.pin {
                let mut v = 0;
                for b in 0..8 {
                    v |= (self.pads.is_high(p * 8 + b) as u8) << b;
                }
                return v;
            }
            if a == d.pin + 1 {
                return self.ddr[p];
            }
            if a == d.pin + 2 {
                return self.port[p];
            }
        }
        if self.chip.id == 2 {
            match a {
                0x24 | 0x25 => {
                    let r = if self.io[0x7C] & 0x20 != 0 { self.adc_result << 6 } else { self.adc_result };
                    return if a == 0x24 { r as u8 } else { (r >> 8) as u8 };
                }
                0x26 => return self.io[ADCSRA as usize] & !0x10 | (self.adif as u8) << 4,
                0x27 => return self.io[0x7C],
                0x35 => return self.io[0x6B],
                0x41 => return self.io[WDTCSR as usize],
                0x46 => return self.io[CLKPR as usize],
                0x5A => return ((self.eifr & 1) << 6) | ((self.pcifr & 1) << 5),
                _ => {}
            }
        }
        match a {
            0x3B => return self.pcifr,
            0x3C => return self.eifr,
            0x4D => {
                let v = (self.spif as u8) << 7 | self.io[0x4D] & 1;
                if !peek && self.spif {
                    self.spif_read = true;
                }
                return v;
            }
            0x4E => {
                if !peek && self.spif_read {
                    self.spif = false;
                    self.spif_read = false;
                    self.irq_stale = true;
                }
                return self.spdr_in;
            }
            0x78 | 0x79 => {
                let r = if self.io[0x7C] & 0x20 != 0 { self.adc_result << 6 } else { self.adc_result };
                return if a == 0x78 { r as u8 } else { (r >> 8) as u8 };
            }
            ADCSRA => return self.io[a as usize] & !0x10 | (self.adif as u8) << 4,
            0xB9 => return self.twi_status & 0xF8 | self.io[0xB9] & 3,
            TWCR => return self.io[a as usize] & 0x7F | (self.twi_int as u8) << 7,
            // ACSR: ACD(7) ACBG(6) ACO(5) ACI(4) ACIE(3) ACIC(2) ACIS1:0(1:0)
            ACSR => {
                let o = self.acomp_level();
                return (self.io[ACSR as usize] & 0xCF) | ((o as u8) << 5) | ((self.acomp_int as u8) << 4);
            }
            _ => {}
        }
        for i in 0..self.chip.usarts.len() {
            let base = self.chip.usarts[i].base;
            if (base..base + 7).contains(&a) {
                let u = &mut self.usarts[i];
                return match a - base {
                    0 => u.a,
                    1 => u.b,
                    2 => u.c,
                    4 => u.ubrr as u8,
                    5 => (u.ubrr >> 8) as u8,
                    6 => {
                        if peek {
                            return u.rx.peek().unwrap_or(0);
                        }
                        let v = u.rx.pop().unwrap_or(0);
                        if u.rx.is_empty() {
                            u.a &= !0x80;
                        }
                        if !u.queue.is_empty() && u.rx_next == NEVER {
                            u.rx_next = now + u.frame_cycles();
                            self.update_next();
                        }
                        self.irq_stale = true;
                        v
                    }
                    _ => 0,
                };
            }
        }
        for i in 0..self.chip.timers.len() {
            let d = self.timers[i].def;
            if timer_owns(d, a) {
                if !peek {
                    self.sync_timer(i, now);
                }
                if let Some(v) = self.timers[i].read(a, peek) {
                    return v;
                }
            }
        }
        self.io.get(a as usize).copied().unwrap_or(0)
    }

    fn io_write(&mut self, a: u16, v: u8) {
        let now = self.pads.now;
        self.irq_stale = true;
        for (p, d) in self.chip.ports.iter().enumerate() {
            if a == d.pin {
                self.port[p] ^= v;
                self.resolve_port(p, v);
                return;
            }
            if a == d.pin + 1 {
                let diff = self.ddr[p] ^ v;
                self.ddr[p] = v;
                self.resolve_port(p, diff);
                return;
            }
            if a == d.pin + 2 {
                let diff = self.port[p] ^ v;
                self.port[p] = v;
                self.resolve_port(p, diff);
                return;
            }
        }
        for i in 0..self.chip.timers.len() {
            let d = self.timers[i].def;
            if timer_owns(d, a) {
                self.sync_timer(i, now);
                if self.timers[i].write(a, v, now) {
                    for ch in 0..d.channels as usize {
                        if d.pins[ch] != 0xFF {
                            self.resolve(d.pins[ch] as usize);
                        }
                    }
                    self.update_next();
                    return;
                }
            }
        }
        for i in 0..self.chip.usarts.len() {
            let def = &self.chip.usarts[i];
            if (def.base..def.base + 7).contains(&a) {
                self.usart_write(i, a - def.base, v, now);
                return;
            }
        }
        if self.chip.id == 2 {
            match a {
                0x26 => return self.io_write(ADCSRA, v),
                0x27 => {
                    self.io[0x7C] = v;
                    return;
                }
                0x35 => {
                    self.io[0x6B] = v;
                    return;
                }
                0x41 => return self.io_write(WDTCSR, v),
                0x46 => return self.io_write(CLKPR, v),
                0x5A => {
                    if v & 0x40 != 0 {
                        self.eifr &= !1;
                    }
                    if v & 0x20 != 0 {
                        self.pcifr &= !1;
                    }
                    return;
                }
                _ => {}
            }
        }
        match a {
            0x3B => self.pcifr &= !v,
            0x3C => self.eifr &= !v,
            0x3D => self.io[0x3D] = v,
            EECR => {
                let addr = (self.io[0x41] as usize | (self.io[0x42] as usize) << 8) % self.chip.eeprom;
                let old = self.io[EECR as usize];
                self.io[EECR as usize] = v & 0x3C | old & 2;
                if v & 1 != 0 {
                    self.io[0x40] = self.eeprom[addr];
                } else if v & 2 != 0 && (old | v) & 4 != 0 && old & 2 == 0 {
                    self.eeprom[addr] = match (v >> 4) & 3 {
                        1 => 0xFF,
                        2 => self.eeprom[addr] & self.io[0x40],
                        _ => self.io[0x40],
                    };
                    self.io[EECR as usize] = v & 0x38 | 2;
                    self.ee_done = now + self.hz as u64 * 34 / 10_000;
                    self.update_next();
                }
            }
            SPCR => {
                self.io[SPCR as usize] = v;
                for p in self.chip.spi_pins {
                    self.resolve(p as usize);
                }
            }
            0x4D => self.io[0x4D] = v & 1,
            0x4E => {
                let c = self.io[SPCR as usize];
                self.spdr_out = v;
                if self.spif_read {
                    self.spif = false;
                    self.spif_read = false;
                    self.irq_stale = true;
                }
                if c & 0x50 == 0x50 && self.spi_done == NEVER {
                    let div = match (c & 3, self.io[0x4D] & 1) {
                        (0, 1) => 2,
                        (0, _) => 4,
                        (1, 1) => 8,
                        (1, _) => 16,
                        (2, 1) => 32,
                        (2, _) | (3, 1) => 64,
                        _ => 128,
                    };
                    self.spif = false;
                    let lsb_first = c & 0x20 != 0;
                    let out = if lsb_first { v.reverse_bits() } else { v };
                    let r = self.pads.spi(0, out as u32, 8) as u8;
                    self.spdr_in = if lsb_first { r.reverse_bits() } else { r };
                    self.spi_done = now + 8 * div;
                    self.update_next();
                }
            }
            ACSR => {
                if v & 0x10 != 0 {
                    self.acomp_int = false; // ACI is write-1-to-clear
                }
                self.io[ACSR as usize] = v & 0xCF;
                self.update_acomp();
            }
            0x54 => self.io[0x54] &= v,
            0x55 => {
                self.io[0x55] = v;
                for i in 0..self.chip.pads {
                    self.resolve(i);
                }
            }
            CLKPR => {
                if v == 0x80 {
                    self.clkpr_until = now + 4;
                } else if v & 0x80 == 0 && now <= self.clkpr_until {
                    self.clkpr_until = 0;
                    self.io[CLKPR as usize] = v & 15;
                    self.set_clock(CLOCK_HZ >> (v & 15).min(8));
                }
            }
            WDTCSR => {
                if v & 0x80 != 0 {
                    self.io[WDTCSR as usize] &= !0x80;
                }
                // The change-enable handshake is accepted but not enforced.
                let keep = self.io[WDTCSR as usize] & 0x80;
                self.io[WDTCSR as usize] = v & 0x6F | keep;
                self.wdt_kick(now);
            }
            ADCSRA => {
                let started = self.io[ADCSRA as usize] & 0x40 != 0;
                if v & 0x10 != 0 {
                    self.adif = false;
                }
                self.io[ADCSRA as usize] = v & 0xAF | if v & 0x80 != 0 && started { 0x40 } else { 0 };
                if v & 0x80 == 0 {
                    self.adc_done = NEVER;
                    self.adc_first = true;
                } else if v & 0x40 != 0 && !started {
                    self.adc_start(now);
                }
                self.update_next();
            }
            0xBB => self.io[0xBB] = v,
            TWCR => {
                let was_on = self.io[TWCR as usize] & 4;
                self.io[TWCR as usize] = v & 0x7D;
                if was_on != v & 4 {
                    for p in self.chip.twi_pins {
                        self.resolve(p as usize);
                    }
                }
                self.twi_command(v, now);
                self.update_next();
            }
            _ => match self.io.get_mut(a as usize) {
                Some(slot) => *slot = v,
                None => {
                    self.unimpl_count += 1;
                    self.unimpl_last = a as u32;
                }
            },
        }
    }

    fn usart_write(&mut self, i: usize, reg: u16, v: u8, now: u64) {
        let (tx, rx) = (self.chip.usarts[i].tx_pin, self.chip.usarts[i].rx_pin);
        let u = &mut self.usarts[i];
        match reg {
            0 => {
                if v & 0x40 != 0 {
                    u.a &= !0x40;
                }
                u.a = u.a & !3 | v & 3;
            }
            1 => {
                u.b = v;
                self.resolve(tx as usize);
                self.resolve(rx as usize);
            }
            2 => {
                u.c = v;
                for p in [tx, rx, self.chip.usarts[i].xck] {
                    self.resolve(p as usize);
                }
            }
            4 => u.ubrr = u.ubrr & 0xF00 | v as u16,
            5 => u.ubrr = u.ubrr & 0xFF | (v as u16 & 0xF) << 8,
            6 => {
                if u.b & 0x08 == 0 {
                    return;
                }
                if u.tx_shift.is_none() {
                    u.tx_shift = Some(v);
                    u.tx_done = now + u.frame_cycles();
                } else {
                    u.tx_buf = Some(v);
                    u.a &= !0x20;
                }
                self.update_next();
            }
            _ => {}
        }
    }

    fn sram_index(&self, a: u16) -> Option<usize> {
        let i = (a as usize).checked_sub(self.chip.sram_base as usize)?;
        if i < self.chip.sram { Some(i) } else { None }
    }
}

fn timer_owns(d: &chip::TimerDef, a: u16) -> bool {
    if d.wide {
        (d.tccra..d.tccra + 14).contains(&a) || a == d.timsk || a == d.tifr
    } else {
        a == d.tccra
            || a == d.tccrb
            || a == d.tcnt
            || a == d.ocr[0]
            || a == d.ocr[1]
            || a == d.timsk
            || a == d.tifr
    }
}

impl AvrBus for AvrBusImpl {
    #[inline]
    fn fetch(&mut self, word: u32) -> u16 {
        let i = word as usize * 2;
        match self.flash.get(i..i + 2) {
            Some(b) => u16::from_le_bytes([b[0], b[1]]),
            None => 0xFFFF,
        }
    }
    #[inline]
    fn read(&mut self, a: u16) -> u8 {
        match self.sram_index(a) {
            Some(i) => self.sram[i],
            None => self.io_read(a, false),
        }
    }
    #[inline]
    fn write(&mut self, a: u16, v: u8) {
        match self.sram_index(a) {
            Some(i) => self.sram[i] = v,
            None => self.io_write(a, v),
        }
    }
    fn spm(&mut self, z: u32, word: u16) {
        let chip = self.chip;
        let cmd = self.io[SPMCSR as usize];
        let z = z as usize & (chip.flash - 1);
        let page = z & !(chip.page - 1);
        let busy = if page < chip.boot { 0x40 } else { 0 };
        match cmd & 0x3F {
            0x01 => self.page[z % chip.page / 2] = word,
            0x03 => {
                self.flash[page..page + chip.page].fill(0xFF);
                self.io[SPMCSR as usize] |= busy;
            }
            0x05 => {
                for (i, w) in self.page.iter().take(chip.page / 2).enumerate() {
                    // Programming only clears bits.
                    for (k, b) in w.to_le_bytes().iter().enumerate() {
                        self.flash[page + i * 2 + k] &= b;
                    }
                }
                self.page = [0xFFFF; 128];
                self.io[SPMCSR as usize] |= busy;
            }
            0x11 => {
                self.page = [0xFFFF; 128];
                self.io[SPMCSR as usize] &= !0x40;
            }
            _ => {}
        }
        self.io[SPMCSR as usize] &= !0x1F;
    }
    fn wdr(&mut self) {
        let now = self.pads.now;
        self.wdt_kick(now);
    }
}

pub struct Avr {
    pub cpu: Cpu,
    pub bus: AvrBusImpl,
    bps: Breakpoints,
    stop_on_wake: bool,
}

impl Avr {
    /// `flash`, `sram` and `eeprom` must be `MAX_FLASH`, `MAX_SRAM` and
    /// `MAX_EEPROM` bytes. Erased EEPROM is 0xFF; the caller fills it.
    pub fn new(variant: u32, flash: &'static mut [u8], sram: &'static mut [u8], eeprom: &'static mut [u8]) -> Self {
        assert!(flash.len() == MAX_FLASH && sram.len() == MAX_SRAM && eeprom.len() == MAX_EEPROM);
        let chip = CHIPS[(variant as usize).min(CHIPS.len() - 1)];
        let mut m = Avr {
            cpu: Cpu::new(),
            bus: AvrBusImpl::new(chip, flash, sram, eeprom),
            bps: Breakpoints::new(),
            stop_on_wake: false,
        };
        m.cpu.wide_pc = chip.flash > 128 * 1024;
        m.cpu.pc_mask = chip.flash as u32 / 2 - 1;
        m.reset_cause(1);
        m
    }

    pub fn chip(&self) -> &'static Chip {
        self.bus.chip
    }

    fn reset_cause(&mut self, mcusr: u8) {
        self.bus.pads.now = self.cpu.cycles;
        self.bus.reset(mcusr);
        let chip = self.bus.chip;
        self.cpu.reset(chip.sram_base + chip.sram as u16 - 1);
        // With a boot loader in place, that is where it begins.
        if chip.boot < chip.flash && self.bus.flash[chip.boot..chip.boot + 2] != [0xFF, 0xFF] {
            self.cpu.pc = chip.boot as u32 / 2;
        }
    }
}

impl Machine for Avr {
    fn reset(&mut self) {
        self.reset_cause(2);
    }

    fn run(&mut self, max_cycles: u64) -> Stop {
        let end = self.cpu.cycles.saturating_add(max_cycles);
        let mut first = true;
        self.bus.pads.poll(self.cpu.cycles);
        while self.cpu.cycles < end {
            let now = self.cpu.cycles;
            if self.bus.pads.needs_poll(now) {
                self.bus.pads.poll(now);
            }
            if self.bus.pads.rx_waiting() {
                self.bus.pull_rx(now);
            }
            self.bus.pads.now = now;
            if now >= self.bus.next_event {
                self.bus.service(now);
                if self.bus.wdt_reset {
                    self.reset_cause(8);
                    return Stop::Reset;
                }
            }
            if self.bus.pads.any_changed {
                self.bus.pin_changes();
            }
            if self.bus.irq_stale {
                self.bus.irq_stale = false;
                self.bus.pending = self.bus.find_irq();
            }
            if self.bus.pending != 0 && self.cpu.sreg & I != 0 && !self.cpu.int_delay {
                let vec = self.bus.pending;
                self.bus.ack_irq(vec);
                let was_sleeping = self.cpu.sleeping;
                let addr = vec as u32 * self.bus.chip.vec_words;
                self.cpu.interrupt(&mut self.bus, addr);
                first = false;
                if was_sleeping && self.stop_on_wake {
                    return Stop::Budget;
                }
                continue;
            }
            if self.bps.any() && !first && !self.cpu.sleeping && self.bps.hit(self.cpu.pc * 2) {
                return Stop::Breakpoint;
            }
            first = false;
            match self.cpu.step(&mut self.bus) {
                Step::Ok => {}
                Step::Sleeping => {
                    if !self.bus.sleep_enabled() {
                        // SLEEP is a NOP when SMCR.SE == 0.
                        self.cpu.sleeping = false;
                    } else {
                        // In Power-Down (SM=2) and Standby (SM=6), synchronous timers/USART/ADC
                        // are halted; only WDT, external pins, or TWI slave wake the MCU.
                        let sm = self.bus.sleep_mode();
                        let wake = if sm == 2 || sm == 6 {
                            self.bus.wdt_at.min(self.bus.twi_done)
                        } else if sm == 3 {
                            // Power-Save: Timer 2 (async) and WDT remain active.
                            let t2 = self.bus.timers.get(2).map_or(NEVER, |t| t.next_event());
                            self.bus.wdt_at.min(self.bus.twi_done).min(t2)
                        } else {
                            self.bus.next_event
                        };
                        let to = end.min(wake).min(self.bus.pads.wake);
                        self.cpu.cycles = to.max(now + 1);
                    }
                }
                Step::Break => return Stop::Bkpt,
                Step::Illegal => {
                    self.bus.unimpl_count += 1;
                    self.bus.unimpl_last = self.cpu.pc * 2;
                    return Stop::Lockup;
                }
            }
        }
        self.bus.pads.now = self.cpu.cycles;
        Stop::Budget
    }

    fn step(&mut self) -> Stop {
        if !self.cpu.sleeping {
            return self.run(1);
        }
        self.stop_on_wake = true;
        let stop = self.run(CLOCK_HZ as u64);
        self.stop_on_wake = false;
        stop
    }

    fn cycles(&self) -> u64 {
        self.cpu.cycles
    }
    fn clock_hz(&self) -> u32 {
        self.bus.hz
    }
    fn time_us(&self) -> f64 {
        self.bus.time_us(self.cpu.cycles)
    }
    fn pads(&mut self) -> &mut Pads {
        &mut self.bus.pads
    }
    fn breakpoints(&mut self) -> &mut Breakpoints {
        &mut self.bps
    }

    /// 0..=31 r0-r31, 32 pc (byte address), 33 sp, 34 sreg.
    fn reg(&self, id: u32) -> u64 {
        match id {
            0..=31 => self.cpu.r[id as usize] as u64,
            32 => self.cpu.pc as u64 * 2,
            33 => self.cpu.sp as u64,
            34 => self.cpu.sreg as u64,
            _ => 0,
        }
    }

    /// Flash at 0, data space at 0x80_0000, EEPROM at 0x81_0000 (avr-gcc's convention).
    fn peek32(&mut self, addr: u32) -> u32 {
        let byte = |m: &mut Self, a: u32| -> u8 {
            match a >> 16 {
                0x80 => {
                    let a = a as u16;
                    match a {
                        0..=0x1F => m.cpu.r[a as usize],
                        0x5D => m.cpu.sp as u8,
                        0x5E => (m.cpu.sp >> 8) as u8,
                        0x5F => m.cpu.sreg,
                        _ => match m.bus.sram_index(a) {
                            Some(i) => m.bus.sram[i],
                            None => m.bus.io_read(a, true),
                        },
                    }
                }
                0x81 => m.bus.eeprom.get(a as usize & 0xFFFF).copied().unwrap_or(0),
                _ => m.bus.flash.get(a as usize).copied().unwrap_or(0),
            }
        };
        let a = addr & !3;
        u32::from_le_bytes([byte(self, a), byte(self, a + 1), byte(self, a + 2), byte(self, a + 3)])
    }

    fn stat(&self, id: u32) -> u32 {
        match id {
            0 => self.cpu.sleeping as u32,
            3 => self.bus.unimpl_count,
            4 => self.bus.unimpl_last,
            _ => 0,
        }
    }

    fn spi_slave_xfer(&mut self, bus: u32, mosi: u32, _bits: u32) -> u32 {
        if bus != 0 {
            return 0xFFFF_FFFF;
        }
        let c = self.bus.io[SPCR as usize];
        // SPE=1 (0x40) and MSTR=0 (0x10)
        if c & 0x50 != 0x40 {
            return 0xFFFF_FFFF;
        }
        let lsb_first = c & 0x20 != 0;
        let miso = if lsb_first { self.bus.spdr_out.reverse_bits() } else { self.bus.spdr_out };
        let rx = (mosi & 0xFF) as u8;
        self.bus.spdr_in = if lsb_first { rx.reverse_bits() } else { rx };
        self.bus.spif = true;
        self.bus.spif_read = false;
        self.bus.irq_stale = true;
        miso as u32
    }

    fn i2c_slave_op(&mut self, bus: u32, op: u32, arg: u32) -> u32 {
        if bus != 0 {
            return 0xFFFF_FFFF;
        }
        let twcr = self.bus.io[TWCR as usize];
        // TWEN (bit 2) must be set.
        if twcr & 0x04 == 0 {
            return 0xFFFF_FFFF;
        }
        match op {
            I2C_START => {
                // TWEA (bit 6) must be set to acknowledge our own slave address.
                if twcr & 0x40 == 0 {
                    self.bus.twi_slave_addressed = false;
                    return 0xFFFF_FFFF;
                }
                let addr = ((arg >> 1) & 0x7F) as u8;
                let rw = arg & 1 != 0;
                let twar = self.bus.io[0xBA];
                let twamr = self.bus.io[0xBD];
                let own_match = ((addr ^ (twar >> 1)) & !(twamr >> 1) & 0x7F) == 0;
                let gen_call = addr == 0 && !rw && (twar & 1 != 0);
                if !own_match && !gen_call {
                    self.bus.twi_slave_addressed = false;
                    return 0xFFFF_FFFF;
                }
                self.bus.twi_slave_addressed = true;
                self.bus.twi_status = if rw { 0xA8 } else if gen_call && !own_match { 0x70 } else { 0x60 };
                self.bus.twi_int = true;
                self.bus.irq_stale = true;
                1
            }
            I2C_WRITE => {
                if !self.bus.twi_slave_addressed {
                    return 0xFFFF_FFFF;
                }
                self.bus.io[0xBB] = (arg & 0xFF) as u8;
                let ack = twcr & 0x40 != 0;
                self.bus.twi_status = if ack { 0x80 } else { 0x88 };
                self.bus.twi_int = true;
                self.bus.irq_stale = true;
                ack as u32
            }
            I2C_READ => {
                if !self.bus.twi_slave_addressed {
                    return 0xFFFF_FFFF;
                }
                let out = self.bus.io[0xBB];
                let master_ack = arg != 0;
                self.bus.twi_status = if master_ack { 0xB8 } else { 0xC0 };
                self.bus.twi_int = true;
                self.bus.irq_stale = true;
                out as u32
            }
            I2C_STOP => {
                if !self.bus.twi_slave_addressed {
                    return 0xFFFF_FFFF;
                }
                self.bus.twi_slave_addressed = false;
                self.bus.twi_status = 0xA0;
                self.bus.twi_int = true;
                self.bus.irq_stale = true;
                0
            }
            _ => 0xFFFF_FFFF,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leak(n: usize, fill: u8) -> &'static mut [u8] {
        Box::leak(vec![fill; n].into_boxed_slice())
    }

    #[test]
    fn avr_analog_comparator_and_twi_slave() {
        let mut m = Avr::new(0, leak(MAX_FLASH, 0), leak(MAX_SRAM, 0), leak(MAX_EEPROM, 0xFF));
        // Enable Analog Comparator with ACBG (1.1V bandgap on +) and rising-edge ACI
        // Pad 23 is PD7 (AIN1 on ATmega328P: PORTB=0..7, PORTC=8..15, PORTD=16..23)
        m.pads().set_ext(23, EXT_ANALOG, 2000);
        m.bus.io_write(0x50, (1 << 6) | 0x03); // ACBG | ACIS=11 (rising)
        // 1100 mV < 2000 mV => ACO (bit 5) should be 0
        assert_eq!(m.bus.io_read(0x50, true) & (1 << 5), 0);
        // Drop AIN1 below 1.1V -> ACO rises to 1 and sets ACI (bit 4)
        m.pads().set_ext(23, EXT_ANALOG, 500);
        m.bus.update_acomp();
        let acsr = m.bus.io_read(0x50, true);
        assert_ne!(acsr & (1 << 5), 0, "ACO must go high when V+ > V-");
        assert_ne!(acsr & (1 << 4), 0, "ACI must latch on rising ACO");

        // TWI Slave at 0x42
        m.bus.io_write(0xBA, 0x42 << 1); // TWAR
        m.bus.io_write(0xBC, (1 << 6) | (1 << 2)); // TWCR = TWEA | TWEN
        assert_eq!(m.i2c_slave_op(0, I2C_START, 0x42 << 1), 1);
        assert_eq!(m.bus.io_read(0xB9, true) & 0xF8, 0x60);
        assert_eq!(m.i2c_slave_op(0, I2C_WRITE, 0x55), 1);
        assert_eq!(m.bus.io_read(0xB9, true) & 0xF8, 0x80);
        assert_eq!(m.bus.io_read(0xBB, true), 0x55);
        m.bus.io_write(0xBB, 0xA3);
        assert_eq!(m.i2c_slave_op(0, I2C_START, (0x42 << 1) | 1), 1);
        assert_eq!(m.bus.io_read(0xB9, true) & 0xF8, 0xA8);
        assert_eq!(m.i2c_slave_op(0, I2C_READ, 1), 0xA3);
        assert_eq!(m.bus.io_read(0xB9, true) & 0xF8, 0xB8);
        assert_eq!(m.i2c_slave_op(0, I2C_STOP, 0), 0);
        assert_eq!(m.bus.io_read(0xB9, true) & 0xF8, 0xA0);
    }

    #[test]
    fn avr_smcr_power_down_sleep() {
        let flash = leak(MAX_FLASH, 0);
        // LDI r16, 0x05 (Power-Down SM=010, SE=1) -> 0xE005
        // OUT 0x33, r16 (SMCR = 0x53 = IO 0x33)   -> 0xBF03
        // SLEEP                                    -> 0x9588
        // RJMP -1                                  -> 0xCFFF
        let words: [u16; 4] = [0xE005, 0xBF03, 0x9588, 0xCFFF];
        for (i, w) in words.iter().enumerate() {
            flash[i * 2..i * 2 + 2].copy_from_slice(&w.to_le_bytes());
        }
        let mut m = Avr::new(0, flash, leak(MAX_SRAM, 0), leak(MAX_EEPROM, 0xFF));
        m.run(10_000);
        assert_eq!(m.stat(0), 1, "AVR should remain in SMCR Power-Down sleep");
        assert_eq!(m.bus.sleep_mode(), 2);
    }

    #[test]
    fn attiny85_gpio_timer0_and_adc() {
        let flash = leak(MAX_FLASH, 0);
        // ATtiny85: DDRB = IO 0x17 (data 0x37), PORTB = IO 0x18 (data 0x38)
        // LDI r16, 0x01   -> 0xE001
        // OUT 0x17, r16   -> 0xBB07 (DDRB = 1 -> PB0 output)
        // OUT 0x18, r16   -> 0xBB08 (PORTB = 1 -> PB0 HIGH)
        // RJMP -1         -> 0xCFFF
        let words: [u16; 4] = [0xE001, 0xBB07, 0xBB08, 0xCFFF];
        for (i, w) in words.iter().enumerate() {
            flash[i * 2..i * 2 + 2].copy_from_slice(&w.to_le_bytes());
        }
        let mut m = Avr::new(2, flash, leak(MAX_SRAM, 0), leak(MAX_EEPROM, 0xFF));
        m.run(100);
        assert_eq!(m.pads().pins[0].level, LEVEL_HIGH, "ATtiny85 PB0 must be HIGH");

        // ADC2 = PB4 (pad 4): drive 2500 mV -> expect ~512
        m.pads().set_ext(4, EXT_ANALOG, 2500);
        m.bus.io_write(0x27, 2);    // ADMUX = ch 2 (ADC2 = PB4), VCC ref
        m.bus.io_write(0x26, 0xC7); // ADCSRA = ADEN | ADSC | div128
        m.run(5000);
        let lo = m.bus.io_read(0x24, true) as u16;
        let hi = m.bus.io_read(0x25, true) as u16;
        let adc = lo | (hi << 8);
        assert!((505..=520).contains(&adc), "ATtiny85 ADC2 at 2.5V expected ~512, got {adc}");
    }
}
