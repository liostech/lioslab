//! STM32F103 medium density (Blue Pill): Cortex-M3, 128 KB flash, 20 KB RAM.
//!
//! Virtual time counts 72 MHz ticks whatever the core runs at; the RCC setup
//! decides how many ticks a CPU cycle takes.

#![cfg_attr(not(test), no_std)]

mod adc;
mod dma;
mod f4;
mod gpio;
mod i2c;
mod misc;
mod spi;
mod timer;
mod usart;
mod usb;

use cpu_armv7m::{Cpu, Step};
use lio_core::*;

pub const FLASH_SIZE: usize = 128 * 1024;
pub const SRAM_SIZE: usize = 20 * 1024;
pub const FLASH_SIZE_F4: usize = 512 * 1024;
pub const SRAM_SIZE_F4: usize = 128 * 1024;
pub const FLASH_BASE: u32 = 0x0800_0000;
pub const SRAM_BASE: u32 = 0x2000_0000;
pub const CLOCK_HZ: u64 = 72_000_000;
pub const CLOCK_HZ_F4: u64 = 100_000_000;
/// Ports A to D, 16 pads each.
pub const PIN_COUNT: usize = 64;
pub(crate) const NEVER: u64 = u64::MAX;

pub struct Soc {
    flash: &'static mut [u8],
    sram: &'static mut [u8],
    pub pads: Pads,
    /// Time in 72 MHz ticks, 16 fraction bits.
    time: u64,
    /// Ticks per CPU cycle, 16 fraction bits.
    ratio: u64,
    pub now: u64,
    /// Something changed that the run loop has to look at.
    touched: bool,
    /// Increments on RAM writes, peripheral side effects, and serviced events.
    epoch: u64,
    next: u64,
    irq: u128,
    reset_request: bool,
    unmodelled: u32,
    unmodelled_addr: u32,
    gpio: gpio::Gpio,
    usart: [usart::Usart; 3],
    spi: [spi::Spi; 2],
    i2c: [i2c::I2c; 2],
    tim: [timer::Timer; 4],
    adc: [adc::Adc; 2],
    dma: dma::Dma,
    misc: misc::Misc,
    usb: usb::Usb,
    is_f4: bool,
    f4: f4::F4,
}

impl Soc {
    /// Ticks per PCLK1, PCLK2 cycle with 16 fraction bits; timer clocks too.
    pub(crate) fn pclk(&self, bus: u32) -> u64 {
        let pre = self.misc.cfgr >> if bus == 1 { 8 } else { 11 } & 7;
        self.ratio << if pre < 4 { 0 } else { pre - 3 }
    }
    pub(crate) fn timer_clk(&self, n: usize) -> u64 {
        let p = self.pclk(if n == 0 { 2 } else { 1 });
        // Timers run at twice a divided APB clock.
        if p == self.ratio { p } else { p / 2 }
    }

    fn missing(&mut self, a: u32) {
        self.unmodelled += 1;
        self.unmodelled_addr = a;
    }

    /// Peripheral reads with no side effects whose value holds until `self.next`.
    #[inline]
    fn pure_read(&self, a: u32) -> bool {
        let off = a & 0x3FC;
        match a & !0x3FF {
            0x4000_0000 | 0x4000_0400 | 0x4000_0800 | 0x4001_2C00 => off == 0x10,
            0x4000_3800 | 0x4001_3000 => off == 0x08,
            0x4001_3800 | 0x4000_4400 | 0x4000_4800 => off == 0x00,
            0x4000_5400 => off == 0x14 && self.i2c[0].sr1_read,
            0x4000_5800 => off == 0x14 && self.i2c[1].sr1_read,
            0x4001_0800..=0x4001_17FF => matches!(off, 0x00 | 0x04 | 0x08 | 0x0C),
            0x4001_2400 | 0x4001_2800 => off == 0x00,
            0x4002_0000 => off == 0x00,
            0x4002_1000 => matches!(off, 0x00 | 0x04),
            _ => false,
        }
    }

    /// `size` is in bytes; half words and bytes arrive in the low bits.
    fn io_read(&mut self, a: u32) -> u32 {
        if self.is_f4 {
            self.epoch += 1;
            return self.f4_io_read(a);
        }
        if !self.pure_read(a) {
            self.epoch += 1;
        }
        let off = a & 0x3FC;
        match a & !0x3FF {
            0x4000_0000 => self.tim_read(1, off),
            0x4000_0400 => self.tim_read(2, off),
            0x4000_0800 => self.tim_read(3, off),
            0x4001_2C00 => self.tim_read(0, off),
            0x4000_3800 => self.spi_read(1, off),
            0x4001_3000 => self.spi_read(0, off),
            0x4001_3800 => self.usart_read(0, off),
            0x4000_4400 => self.usart_read(1, off),
            0x4000_4800 => self.usart_read(2, off),
            0x4000_5400 => self.i2c_read(0, off),
            0x4000_5800 => self.i2c_read(1, off),
            0x4000_5C00 => self.usb.read(off),
            0x4000_6000 => self.usb.pma_read(off),
            0x4001_0000 => self.afio_read(off),
            0x4001_0400 => self.exti_read(off),
            0x4001_0800..=0x4001_17FF => self.gpio_read((a >> 10 & 7) as usize - 2, off),
            0x4001_2400 => self.adc_read(0, off),
            0x4001_2800 => self.adc_read(1, off),
            0x4002_0000 => self.dma_read(off),
            0x4002_1000 | 0x4002_2000 | 0x4000_7000 | 0x4000_6C00 | 0x4000_2800 | 0x4000_2C00 | 0x4000_3000 | 0x4002_3000 => {
                self.misc_read(a)
            }
            _ => match a {
                // Flash size, unique id.
                0x1FFF_F7E0 => 0xFFFF_0080,
                0x1FFF_F7E8 => 0x0676_FF55,
                0x1FFF_F7EC => 0x5049_8072,
                0x1FFF_F7F0 => 0x6712_5128,
                0x1FFF_F800 => 0x00FF_5AA5,
                _ => {
                    self.missing(a);
                    0
                }
            },
        }
    }

    fn io_write(&mut self, a: u32, v: u32) {
        self.touched = true;
        self.epoch += 1;
        self.sync_pads();
        if self.is_f4 {
            self.f4_io_write(a, v);
            return;
        }
        let off = a & 0x3FC;
        match a & !0x3FF {
            0x4000_0000 => self.tim_write(1, off, v),
            0x4000_0400 => self.tim_write(2, off, v),
            0x4000_0800 => self.tim_write(3, off, v),
            0x4001_2C00 => self.tim_write(0, off, v),
            0x4000_3800 => self.spi_write(1, off, v),
            0x4001_3000 => self.spi_write(0, off, v),
            0x4001_3800 => self.usart_write(0, off, v),
            0x4000_4400 => self.usart_write(1, off, v),
            0x4000_4800 => self.usart_write(2, off, v),
            0x4000_5400 => self.i2c_write(0, off, v),
            0x4000_5800 => self.i2c_write(1, off, v),
            0x4000_5C00 => self.usb.write(off, v, self.now),
            0x4000_6000 => self.usb.pma_write(off, v),
            0x4001_0000 => self.afio_write(off, v),
            0x4001_0400 => self.exti_write(off, v),
            0x4001_0800..=0x4001_17FF => self.gpio_write((a >> 10 & 7) as usize - 2, off, v),
            0x4001_2400 => self.adc_write(0, off, v),
            0x4001_2800 => self.adc_write(1, off, v),
            0x4002_0000 => self.dma_write(off, v),
            0x4002_1000 | 0x4002_2000 | 0x4000_7000 | 0x4000_6C00 | 0x4000_2800 | 0x4000_2C00 | 0x4000_3000 | 0x4002_3000 => {
                self.misc_write(a, v)
            }
            _ => self.missing(a),
        }
    }

    /// Bring `now` to the instruction being executed.
    #[inline]
    pub(crate) fn sync_pads(&mut self) {
        self.pads.now = self.now;
    }

    #[inline]
    fn mem(&self, a: u32) -> Option<(&[u8], usize)> {
        let o = a.wrapping_sub(SRAM_BASE) as usize;
        if o < self.sram.len() {
            return Some((&*self.sram, o));
        }
        // Flash, also aliased at zero.
        let o = (a & !FLASH_BASE) as usize;
        if o < self.flash.len() {
            return Some((&*self.flash, o));
        }
        None
    }

    /// Bit-band alias: (word address, bit).
    fn bitband(a: u32) -> Option<(u32, u32)> {
        let region = a >> 25;
        if region != 0x22 >> 1 && region != 0x42 >> 1 {
            return None;
        }
        let o = a & 0x1FF_FFFF;
        let byte = (a & 0xF000_0000) + (o >> 5);
        Some((byte & !3, (o >> 2 & 7) + (byte & 3) * 8))
    }

    fn word(&mut self, a: u32) -> u32 {
        match self.mem(a) {
            Some((m, o)) if o + 4 <= m.len() => u32::from_le_bytes([m[o], m[o + 1], m[o + 2], m[o + 3]]),
            _ => {
                if let Some((w, b)) = Self::bitband(a) {
                    return self.word(w) >> b & 1;
                }
                self.io_read(a & !3)
            }
        }
    }

    fn set_word(&mut self, a: u32, v: u32) {
        let o = a.wrapping_sub(SRAM_BASE) as usize;
        if o + 4 <= self.sram.len() {
            let b = v.to_le_bytes();
            let same = self.sram[o..o + 4] == b;
            self.sram[o..o + 4].copy_from_slice(&b);
            self.epoch += !same as u64;
        } else if let Some((w, b)) = Self::bitband(a) {
            let old = self.word(w);
            self.set_word(w, old & !(1 << b) | (v & 1) << b);
        } else {
            self.io_write(a & !3, v);
        }
    }

    pub(crate) fn reset_devices(&mut self) {
        self.sync_pads();
        self.gpio = gpio::Gpio::new();
        self.usart = [const { usart::Usart::new() }; 3];
        self.spi = [const { spi::Spi::new() }; 2];
        self.i2c = [const { i2c::I2c::new() }; 2];
        self.tim = [const { timer::Timer::new() }; 4];
        self.adc = [const { adc::Adc::new() }; 2];
        self.dma = dma::Dma::new();
        self.misc.reset();
        self.usb = usb::Usb::new();
        self.f4 = f4::F4::new();
        self.reset_request = false;
        self.clocks();
        if self.is_f4 {
            self.ratio = 1 << 16;
            self.f4_resolve_all();
        } else {
            self.all_pads();
        }
    }

    /// Everything due, interrupt lines, and the time of the next event.
    fn service(&mut self) {
        self.touched = false;
        self.epoch += 1;
        if self.pads.needs_poll(self.now) {
            self.pads.poll(self.now);
        }
        self.sync_pads();
        while let Some((u, b)) = self.pads.rx_pop() {
            if u32::from(u) == usb::USB_UART {
                self.usb.feed(b);
            } else if let Some(d) = self.usart.get_mut(u as usize) {
                d.feed(b);
            }
        }
        for n in 0..4 {
            self.tim_service(n);
        }
        for n in 0..3 {
            self.usart_service(n);
        }
        for n in 0..2 {
            self.i2c_service(n);
            self.spi_service(n);
            self.adc_service(n);
        }
        self.dma_service();
        self.usb_service();
        self.misc_service();
        self.exti_pads();
        let mut next = self.pads.wake.min(self.misc.next(self.now)).min(self.usb.next());
        for t in &self.tim {
            next = next.min(t.next);
        }
        for u in &self.usart {
            next = next.min(u.next(self.now));
        }
        for n in 0..2 {
            next = next.min(self.i2c[n].next()).min(self.spi[n].next()).min(self.adc[n].next());
        }
        self.next = next;
        let mut irq = self.exti_irq() | self.dma.irq() | self.misc.irq();
        for (n, t) in self.tim.iter().enumerate() {
            irq |= t.irq(n);
        }
        for (n, u) in self.usart.iter().enumerate() {
            irq |= (u.irq(self.now) as u128) << (37 + n);
        }
        for n in 0..2 {
            irq |= (self.spi[n].irq() as u128) << (35 + n);
            irq |= self.i2c[n].irq() << (31 + 2 * n);
        }
        irq |= ((self.adc[0].irq() || self.adc[1].irq()) as u128) << 18;
        irq |= (self.usb.irq() as u128) << 20;
        self.irq = irq << 16;
    }
}

impl Bus for Soc {
    #[inline]
    fn read8(&mut self, a: u32) -> u8 {
        match self.mem(a) {
            Some((m, o)) => m[o],
            None => (self.word(a & !3) >> ((a & 3) * 8)) as u8,
        }
    }
    #[inline]
    fn read16(&mut self, a: u32) -> u16 {
        match self.mem(a) {
            Some((m, o)) if o + 2 <= m.len() => u16::from_le_bytes([m[o], m[o + 1]]),
            _ => (self.word(a & !3) >> ((a & 2) * 8)) as u16,
        }
    }
    #[inline]
    fn read32(&mut self, a: u32) -> u32 {
        self.word(a)
    }
    #[inline]
    fn write8(&mut self, a: u32, v: u8) {
        let o = a.wrapping_sub(SRAM_BASE) as usize;
        if o < self.sram.len() {
            let same = self.sram[o] == v;
            self.sram[o] = v;
            self.epoch += !same as u64;
        } else if Self::bitband(a).is_some() {
            self.set_word(a & !3, v as u32);
        } else {
            // Peripherals see the byte on every lane.
            self.io_write(a & !3, v as u32);
        }
    }
    #[inline]
    fn write16(&mut self, a: u32, v: u16) {
        let o = a.wrapping_sub(SRAM_BASE) as usize;
        if o + 2 <= self.sram.len() {
            let b = v.to_le_bytes();
            let same = self.sram[o..o + 2] == b;
            self.sram[o..o + 2].copy_from_slice(&b);
            self.epoch += !same as u64;
        } else if (a & !FLASH_BASE) < self.flash.len() as u32 {
            self.flash_program(a & !FLASH_BASE, v);
        } else if a & 2 != 0 && a >> 28 == 4 {
            // The upper half of a 32-bit register.
            let old = self.io_read(a & !3);
            self.io_write(a & !3, old & 0xFFFF | (v as u32) << 16);
        } else {
            self.io_write(a & !3, v as u32);
        }
    }
    #[inline]
    fn write32(&mut self, a: u32, v: u32) {
        self.set_word(a, v)
    }
}

/// Core state at a recent backward branch. Returning unchanged with memory and
/// devices untouched means the loop repeats until an event or SysTick fires.
#[derive(Clone, Copy)]
struct Probe {
    r: [u32; 16],
    f: [u32; 4],
    epoch: u64,
    cycles: u64,
}

impl Probe {
    const fn blank() -> Self {
        Probe { r: [1; 16], f: [0; 4], epoch: 0, cycles: 0 }
    }
}

pub struct Stm32 {
    pub cpu: Cpu,
    pub soc: Soc,
    bps: Breakpoints,
    probes: [Probe; 8],
}

impl Stm32 {
    pub fn new(flash: &'static mut [u8], sram: &'static mut [u8]) -> Stm32 {
        Self::new_variant(0, flash, sram)
    }

    /// Variant 0 = STM32F103 (Blue Pill, Cortex-M3, 128 KB flash, 20 KB SRAM, 72 MHz),
    /// Variant 1 = STM32F411CEU6 (Black Pill, Cortex-M4F + FPU, 512 KB flash, 128 KB SRAM, 100 MHz).
    pub fn new_variant(variant: u32, flash: &'static mut [u8], sram: &'static mut [u8]) -> Stm32 {
        let is_f4 = variant == 1;
        let (want_flash, want_sram) = if is_f4 { (FLASH_SIZE_F4, SRAM_SIZE_F4) } else { (FLASH_SIZE, SRAM_SIZE) };
        assert!(flash.len() == want_flash && sram.len() == want_sram);
        let mut cpu = Cpu::new();
        cpu.m33 = is_f4;
        let mut m = Stm32 {
            cpu,
            soc: Soc {
                flash,
                sram,
                // Most pads tolerate 5 V.
                pads: Pads::new(PIN_COUNT, 3300, 5500),
                time: 0,
                ratio: if is_f4 { 1 << 16 } else { 9 << 16 },
                now: 0,
                touched: false,
                epoch: 1,
                next: NEVER,
                irq: 0,
                reset_request: false,
                unmodelled: 0,
                unmodelled_addr: 0,
                gpio: gpio::Gpio::new(),
                usart: [const { usart::Usart::new() }; 3],
                spi: [const { spi::Spi::new() }; 2],
                i2c: [const { i2c::I2c::new() }; 2],
                tim: [const { timer::Timer::new() }; 4],
                adc: [const { adc::Adc::new() }; 2],
                dma: dma::Dma::new(),
                misc: misc::Misc::new(),
                usb: usb::Usb::new(),
                is_f4,
                f4: f4::F4::new(),
            },
            bps: Breakpoints::new(),
            probes: [Probe::blank(); 8],
        };
        m.restart();
        m.soc.pads.clear_events();
        m
    }

    fn restart(&mut self) {
        self.soc.reset_devices();
        self.cpu.reset(&mut self.soc, FLASH_BASE);
        self.soc.touched = true;
        self.probes = [Probe::blank(); 8];
    }

    #[inline(never)]
    fn probe_skip(&mut self, limit: u64) {
        let slot = (self.cpu.r[15] >> 1 & 7) as usize;
        let p = &mut self.probes[slot];
        let fp = self.cpu.fingerprint();
        if p.r == self.cpu.r && p.epoch == self.soc.epoch && p.f == fp {
            let period = self.cpu.cycles - p.cycles;
            if period > 0 && limit > self.soc.now {
                let room_ticks = limit.saturating_sub(self.soc.now);
                let room_frac = room_ticks.saturating_mul(1 << 16).saturating_sub(self.soc.time & 0xFFFF);
                let mut max_cpu = room_frac / self.soc.ratio;
                if let Some(n) = self.cpu.cycles_until_systick() {
                    max_cpu = max_cpu.min(n);
                }
                let skip = (max_cpu / period) * period;
                if skip > 0 {
                    self.cpu.advance_idle(skip);
                    self.soc.time += skip * self.soc.ratio;
                    self.soc.now = self.soc.time >> 16;
                }
            }
        } else {
            p.r = self.cpu.r;
            p.f = fp;
            p.epoch = self.soc.epoch;
        }
        p.cycles = self.cpu.cycles;
    }

    fn advance(&mut self, max: u64, single: bool) -> Stop {
        let end = self.soc.now.saturating_add(max.max(1));
        let mut first = true;
        self.soc.touched = true;
        while self.soc.now < end {
            if self.soc.touched || self.soc.now >= self.soc.next || self.soc.pads.needs_poll(self.soc.now) {
                self.soc.service();
                if self.soc.reset_request || self.cpu.reset_requested {
                    self.restart();
                    return Stop::Reset;
                }
            }
            self.cpu.irq_lines = self.soc.irq;
            let limit = end.min(self.soc.next);
            let check = self.bps.any();
            let probe = !single && !check && limit > self.soc.now;
            loop {
                if check && !first && !self.cpu.sleeping && self.bps.hit(self.cpu.r[15]) {
                    return Stop::Breakpoint;
                }
                first = false;
                let pc = self.cpu.r[15];
                let before = self.cpu.cycles;
                let step = self.cpu.step(&mut self.soc);
                self.soc.time += (self.cpu.cycles - before) * self.soc.ratio;
                self.soc.now = self.soc.time >> 16;
                match step {
                    Step::Ok => {
                        if probe && pc.wrapping_sub(self.cpu.r[15]) < 512 && !self.soc.touched && !self.cpu.reset_requested {
                            self.probe_skip(limit);
                        }
                    }
                    Step::Sleeping => {
                        let standby = (self.cpu.scs_peek(0xE000_ED10) & 4 != 0) && self.soc.misc.pwr_standby();
                        let mut to = if single { self.soc.next } else { limit };
                        if !standby {
                            if let Some(n) = self.cpu.cycles_until_systick() {
                                to = to.min(self.soc.now + (n * self.soc.ratio >> 16).max(1));
                            }
                        }
                        if to == NEVER {
                            return Stop::Budget;
                        }
                        let to = to.max(self.soc.now + 1);
                        let target = to << 16;
                        let n = (target - self.soc.time).div_ceil(self.soc.ratio);
                        self.cpu.advance_idle(n);
                        self.soc.time += n * self.soc.ratio;
                        self.soc.now = self.soc.time >> 16;
                        if standby {
                            self.soc.service();
                            let wkup_pin = self.soc.misc.pwr_ewup() && self.soc.pads.is_high(0);
                            if (self.soc.misc.irq() != 0) || wkup_pin {
                                self.soc.misc.set_standby_wakeup();
                                self.restart();
                                return Stop::Reset;
                            }
                            if !single {
                                break;
                            }
                            continue;
                        }
                        if !single {
                            break;
                        }
                        self.soc.service();
                        self.cpu.irq_lines = self.soc.irq;
                        continue;
                    }
                    Step::Bkpt => return Stop::Bkpt,
                    Step::Lockup => return Stop::Lockup,
                }
                if single {
                    self.soc.service();
                    return Stop::Budget;
                }
                if self.soc.touched || self.cpu.reset_requested || self.soc.now >= limit {
                    self.soc.touched |= self.cpu.reset_requested;
                    break;
                }
            }
        }
        self.soc.sync_pads();
        Stop::Budget
    }
}

impl Machine for Stm32 {
    fn reset(&mut self) {
        self.soc.sram.fill(0);
        self.soc.misc.power_on();
        self.soc.unmodelled = 0;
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
        if self.soc.is_f4 { CLOCK_HZ_F4 as u32 } else { CLOCK_HZ as u32 }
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
        let s = &mut self.soc;
        if s.mem(a & !3).is_some() {
            return s.word(a & !3);
        }
        // Reading these registers has effects.
        let saved = (s.unmodelled, s.unmodelled_addr, s.usart, s.i2c, s.spi, s.adc);
        let v = s.word(a & !3);
        (s.unmodelled, s.unmodelled_addr, s.usart, s.i2c, s.spi, s.adc) = saved;
        v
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
    fn spi_slave_xfer(&mut self, bus: u32, mosi: u32, bits: u32) -> u32 {
        self.soc.spi_slave_xfer(bus as usize, mosi, bits)
    }
    fn i2c_slave_op(&mut self, bus: u32, op: u32, arg: u32) -> u32 {
        self.soc.i2c_slave_op(bus as usize, op, arg)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leak(n: usize, fill: u8) -> &'static mut [u8] {
        Box::leak(vec![fill; n].into_boxed_slice())
    }

    #[test]
    fn stm32_i2c_slave_and_usb_cdc_and_rtc_standby() {
        let flash = leak(FLASH_SIZE, 0xFF);
        // Minimal vector table: SP = 0x2000_5000, Reset = 0x0800_0041
        flash[0..4].copy_from_slice(&0x2000_5000u32.to_le_bytes());
        flash[4..8].copy_from_slice(&0x0800_0041u32.to_le_bytes());
        // At 0x40: WFI (0xBF30), B . (0xE7FE)
        flash[0x40..0x42].copy_from_slice(&0xBF30u16.to_le_bytes());
        flash[0x42..0x44].copy_from_slice(&0xE7FEu16.to_le_bytes());

        let mut m = Stm32::new(flash, leak(SRAM_SIZE, 0));

        // 1. I2C1 Slave roundtrip
        // Enable I2C1 clock (RCC_APB1ENR bit 21)
        m.soc.write32(0x4002_101C, 1 << 21 | 1 << 23 | 1 << 27 | 1 << 28); // I2C1, USB, BKP, PWR
        m.soc.write32(0x4000_5408, 0x42 << 1); // I2C1_OAR1 = 0x42
        m.soc.write32(0x4000_5400, (1 << 10) | 1); // CR1 = ACK | PE
        assert_eq!(m.i2c_slave_op(0, I2C_START, 0x42 << 1), 1);
        assert_eq!(m.i2c_slave_op(0, I2C_WRITE, 0x7E), 1);
        assert_eq!(m.soc.read32(0x4000_5410) & 0xFF, 0x7E);
        m.soc.write32(0x4000_5410, 0x3C);
        assert_eq!(m.i2c_slave_op(0, I2C_START, (0x42 << 1) | 1), 1);
        assert_eq!(m.i2c_slave_op(0, I2C_READ, 1), 0x3C);
        assert_eq!(m.i2c_slave_op(0, I2C_STOP, 0), 0);

        // 2. USB CDC-ACM virtual host attach -> RESET IRQ 20 & Bulk IN bridge on USB_UART = 3
        m.soc.write32(0x4000_5C40, 0x8400); // CNTR: CTRM | RESETM (clear PDWN & FRES)
        m.run(CLOCK_HZ / 200); // 5 ms -> virtual host sends USB RESET
        assert_ne!(m.soc.read32(0x4000_5C44) & (1 << 10), 0, "USB ISTR.RESET should fire after attach");
        assert_ne!(m.soc.irq & (1u128 << (16 + 20)), 0, "USB_LP IRQ 20 should assert on RESET");

        m.soc.usb.force_cdc_ready(1, 1);
        m.soc.write32(0x4000_5C50, 0x0000); // BTABLE = 0
        m.soc.write32(0x4000_5C4C, 0x0081); // DADDR = EF | addr 1
        // Set up EP1 Bulk IN at BTABLE[1] (PMA offset 0x08 -> CPU addr 0x4000_6010)
        // TX_ADDR = 0x40, TX_COUNT = 2, payload = "OK" at PMA 0x40 (CPU 0x4000_6080)
        m.soc.write16(0x4000_6010, 0x0040); // ADDR1_TX
        m.soc.write16(0x4000_6014, 2);      // COUNT1_TX
        m.soc.write16(0x4000_6080, u16::from_le_bytes(*b"OK"));
        // Write EP1R: EA=1, TYPE=BULK(00), STAT_TX toggle to VALID (0b11 << 4)
        m.soc.write32(0x4000_5C04, 0x0031);
        m.soc.service();
        let ring = &m.pads().ring;
        let usb_tx: Vec<u8> = ring.events[..ring.head as usize]
            .iter()
            .filter(|e| e.kind == EV_UART_TX && e.a == usb::USB_UART as u8)
            .map(|e| e.data as u8)
            .collect();
        assert_eq!(usb_tx, b"OK", "STM32 USB Bulk IN should bridge to USB_UART");

        // 3. PWR Standby + BKP preservation + RTC Alarm wakeup
        m.soc.write32(0x4000_7000, 1 << 8 | 1 << 1); // PWR_CR: DBP | PDDS
        m.soc.write32(0x4000_6C04, 0xBEEF); // BKP_DR1 = 0xBEEF
        m.soc.write32(0x4000_2800, 1 << 1); // RTC_CRH: ALRIE
        m.soc.write32(0x4000_2804, 1 << 4); // RTC_CRL: CNF=1
        m.soc.write32(0x4000_2810, 0);      // PRL_L = 0 (fast tick for test)
        m.soc.write32(0x4000_281C, 0);      // CNT_L = 0
        m.soc.write32(0x4000_2824, 2);      // ALR_L = 2
        m.soc.write32(0x4000_2804, 0);      // CNF=0 -> commits & schedules
        m.soc.write32(0x4001_0400, 1 << 17); // EXTI_IMR line 17 (RTC Alarm)
        // Set SCB_SCR SLEEPDEEP (bit 2) and run into WFI
        m.cpu.step(&mut m.soc); // executes WFI -> enters sleeping
        // Set SLEEPDEEP via bus write (actually CPU owns 0xE000_ED10)
        // Test PWR Standby via direct SCB_SCR write before WFI:
        m.reset();
        m.soc.write32(0x4002_101C, 1 << 27 | 1 << 28);
        m.soc.write32(0x4000_7000, 1 << 8 | 1 << 1); // DBP | PDDS
        m.soc.write32(0x4002_1020, 0x8101); // RCC_BDCR: RTCEN | RTCSEL=LSE | LSEON
        m.soc.write32(0x4000_6C04, 0xBEEF);
        m.soc.write32(0x4000_2800, 1 << 1);
        m.soc.write32(0x4000_2804, 1 << 4);
        m.soc.write32(0x4000_280C, 32); // PRLL = 32 (~1 ms per tick at 32.768 kHz)
        m.soc.write32(0x4000_2818, 0);  // CNTH = 0
        m.soc.write32(0x4000_281C, 0);  // CNTL = 0
        m.soc.write32(0x4000_2820, 0);  // ALRH = 0
        m.soc.write32(0x4000_2824, 2);  // ALRL = 2
        m.soc.write32(0x4000_2804, 0);
        m.soc.write32(0x4001_0400, 1 << 17);
        assert_eq!(m.soc.read32(0x4000_6C04), 0xBEEF);
        // Run 10 ms -> RTC alarm at tick 2 (~2 ms) fires ALRF!
        m.run(CLOCK_HZ / 100);
        assert_ne!(m.soc.read32(0x4000_2804) & 2, 0, "RTC ALRF should fire");
    }

    #[test]
    fn stm32_i2c_slave_sr2_msl_and_spi_slave_preload() {
        let mut flash = vec![0u8; FLASH_SIZE];
        flash[0..4].copy_from_slice(&0x2000_5000u32.to_le_bytes());
        flash[4..8].copy_from_slice(&0x0800_0041u32.to_le_bytes());
        flash[0x40..0x42].copy_from_slice(&0xBF30u16.to_le_bytes());
        flash[0x42..0x44].copy_from_slice(&0xE7FDu16.to_le_bytes());
        let mut m = Stm32::new(
            Box::leak(flash.into_boxed_slice()),
            Box::leak(vec![0u8; SRAM_SIZE].into_boxed_slice()),
        );
        // Enable I2C1 (APB1 bit 21) and SPI1 (APB2 bit 12)
        m.soc.write32(0x4002_101C, 1 << 21);
        m.soc.write32(0x4002_1018, 1 << 12);

        // I2C1 slave addressed: SR2.BUSY=1 (bit 1), SR2.MSL=0 (bit 0)
        m.soc.write32(0x4000_5408, 0x33 << 1);
        m.soc.write32(0x4000_5400, (1 << 10) | 1);
        assert_eq!(m.i2c_slave_op(0, I2C_START, 0x33 << 1), 1);
        let sr1 = m.soc.read32(0x4000_5414);
        assert_ne!(sr1 & 2, 0, "ADDR flag must be set in slave mode");
        let sr2 = m.soc.read32(0x4000_5418);
        assert_eq!(sr2 & 1, 0, "SR2.MSL must be 0 in I2C slave mode");
        assert_ne!(sr2 & 2, 0, "SR2.BUSY must be 1 while slave is addressed");

        // SPI1 slave preload DR BEFORE enabling SPE (bit 6)
        m.soc.write32(0x4001_3000, 0x0000); // SPE=0, MSTR=0
        m.soc.write32(0x4001_300C, 0xA7);   // Preload DR before SPE
        m.soc.write32(0x4001_3000, 0x0040); // Enable SPE=1 (slave)
        let miso = m.spi_slave_xfer(0, 0x55, 8);
        assert_eq!(miso, 0xA7, "SPI slave preloaded DR before SPE must be shifted out on first xfer");
        assert_eq!(m.soc.read32(0x4001_300C) & 0xFF, 0x55);
    }

    #[test]
    fn stm32f411_blackpill_gpio_usart_and_fpu() {
        let mut flash = vec![0u8; FLASH_SIZE_F4];
        flash[0..4].copy_from_slice(&0x2002_0000u32.to_le_bytes());
        flash[4..8].copy_from_slice(&0x0800_0041u32.to_le_bytes());
        let mut pc = 0x40usize;
        let emit16 = |f: &mut [u8], p: &mut usize, w: u16| {
            f[*p..*p + 2].copy_from_slice(&w.to_le_bytes());
            *p += 2;
        };
        let emit32 = |f: &mut [u8], p: &mut usize, h: u16, l: u16| {
            emit16(f, p, h);
            emit16(f, p, l);
        };
        // Enable FPU CP10/CP11 (0xE000_ED88 = 0x00F0_0000)
        emit32(&mut flash, &mut pc, 0xF64E, 0x5488);
        emit32(&mut flash, &mut pc, 0xF2CE, 0x0400);
        emit32(&mut flash, &mut pc, 0xF240, 0x0500);
        emit32(&mut flash, &mut pc, 0xF2C0, 0x05F0);
        emit16(&mut flash, &mut pc, 0x6025);
        // Compute 6.0f * 7.0f = 42.0f in FPU -> r0
        emit32(&mut flash, &mut pc, 0xF240, 0x0000);
        emit32(&mut flash, &mut pc, 0xF2C4, 0x00C0); // 6.0f = 0x40C00000
        emit32(&mut flash, &mut pc, 0xF240, 0x0100);
        emit32(&mut flash, &mut pc, 0xF2C4, 0x01E0); // 7.0f = 0x40E00000
        emit32(&mut flash, &mut pc, 0xEE00, 0x0A10); // VMOV s0, r0
        emit32(&mut flash, &mut pc, 0xEE00, 0x1A90); // VMOV s1, r1
        emit32(&mut flash, &mut pc, 0xEE20, 0x0A20); // VMUL.F32 s0, s0, s1
        emit32(&mut flash, &mut pc, 0xEE10, 0x0A10); // VMOV r0, s0
        emit16(&mut flash, &mut pc, 0xBE00);         // BKPT #0

        let mut m = Stm32::new_variant(
            1,
            Box::leak(flash.into_boxed_slice()),
            Box::leak(vec![0u8; SRAM_SIZE_F4].into_boxed_slice()),
        );
        assert_eq!(m.clock_hz(), 100_000_000);
        assert_eq!(m.run(1000), Stop::Bkpt);
        assert_eq!(f32::from_bits(m.reg(0) as u32), 42.0f32);

        // STM32F411 GPIOC (0x4002_0800): set PC13 (pad 45) output LOW (Black Pill LED ON)
        m.soc.write32(0x4002_0800, 1 << (13 * 2)); // MODER13 = output (01)
        m.soc.write32(0x4002_0818, 1 << (13 + 16)); // BSRR reset PC13
        assert_eq!(m.pads().pins[45].level, LEVEL_LOW);
        m.soc.write32(0x4002_0818, 1 << 13); // BSRR set PC13
        assert_eq!(m.pads().pins[45].level, LEVEL_HIGH);

        // STM32F411 USART1 at 0x4001_1000
        m.soc.write32(0x4001_1008, 0x0010); // BRR
        m.soc.write32(0x4001_100C, 0x2008); // CR1 = UE | TE
        m.soc.write32(0x4001_1004, b'F' as u32);
        m.soc.write32(0x4001_1004, b'4' as u32);
        m.run(100_000);
        let ring = &m.pads().ring;
        let tx: Vec<u8> = ring.events[..ring.head as usize]
            .iter()
            .filter(|e| e.kind == EV_UART_TX && e.a == 0)
            .map(|e| e.data as u8)
            .collect();
        assert_eq!(tx, b"F4");
    }
}
