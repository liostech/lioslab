//! RP2040 (Raspberry Pi Pico): both cores, and every block firmware built with
//! the Pico SDK, Arduino or MicroPython normally touches.
//!
//! The real boot ROM image is used for its library functions and for core 1's
//! start-up; core 0 skips the ROM's flash search and the second-stage
//! bootloader, since XIP is always on here.
//!
//! Not modelled: USB host mode, PWM input gating, I2C/SPI slave mode, XIP
//! streaming, cycle-exact bus contention. Accesses to anything unmodelled read
//! as zero and are counted in `unimpl_count` so gaps are visible.
#![cfg_attr(not(test), no_std)]

mod adc;
mod cpu_core;
mod dma;
mod flash;
mod pio;
mod pwm;
mod serial;
mod sio;
mod usb;

use adc::Adc;
use cpu_core::{Core, CoreStep};
use dma::Dma;
use flash::Ssi;
pub use lio_core::Stop;
use lio_core::*;
use pio::Pio;
use pwm::{Pwm, EDGE_MIN};
use serial::{I2c, Spi, Uart};
use sio::Sio;
use usb::Usb;

pub const FLASH_BASE: u32 = 0x1000_0000;
pub const FLASH_SIZE: usize = 2 * 1024 * 1024;
pub const FLASH_SIZE_2350: usize = 4 * 1024 * 1024;
pub const SRAM_BASE: u32 = 0x2000_0000;
pub const SRAM_SIZE: usize = 264 * 1024;
pub const SRAM_SIZE_2350: usize = 520 * 1024;
pub const ROM_SIZE: usize = 16 * 1024;
pub const NUM_PINS: usize = 30;
/// clk_sys until firmware sets up the PLL.
pub const CLK_SYS_HZ: u64 = 125_000_000;
pub const CLK_SYS_HZ_2350: u64 = 150_000_000;
/// Cycles an access through the APB bridge takes beyond one (datasheet 2.1.4:
/// three for a read, four for a write).
const APB_READ: i32 = 2;
const APB_WRITE: i32 = 3;
const DEFAULT_MHZ: u64 = CLK_SYS_HZ / 1_000_000;
const DEFAULT_MHZ_2350: u64 = CLK_SYS_HZ_2350 / 1_000_000;
const XOSC_MHZ: u64 = 12;
const ROSC_MHZ: u64 = 6;
const NEVER: u64 = u64::MAX;
/// The USB serial port appears as this UART.
pub const USB_UART: u8 = 2;

const FUNC_SPI: u32 = 1;
const FUNC_UART: u32 = 2;
const FUNC_I2C: u32 = 3;
const FUNC_PWM: u32 = 4;
const FUNC_SIO: u32 = 5;
const FUNC_PIO0: u32 = 6;
const FUNC_PIO1: u32 = 7;
const FUNC_PIO2: u32 = 8;
const FUNC_NULL: u32 = 0x1F;
const PAD_PDE: u32 = 1 << 2;
const PAD_PUE: u32 = 1 << 3;
const PAD_RESET: u32 = 0x56;

const RESET_ALL: u32 = 0x01FF_FFFF;

pub struct Rp2040Bus {
    flash: &'static mut [u8],
    sram: &'static mut [u8],
    rom: &'static mut [u8],
    pub pads: Pads,
    /// Core executing right now.
    core: usize,

    gpio_out: u32,
    gpio_oe: u32,
    gpio_ctrl: [u32; NUM_PINS],
    pad_ctrl: [u32; NUM_PINS],
    qspi_ctrl: [u32; 6],
    io_edges: [u32; 4],
    io_inte: [[u32; 4]; 2],
    io_intf: [[u32; 4]; 2],
    levels: u32,

    sio: Sio,
    resets: u32,
    clocks: [u32; 64],
    pll: [[u32; 4]; 2],
    /// clk_sys, to a whole megahertz, and the cycle and time it is from.
    default_mhz: u64,
    mhz: u64,
    mhz_cycle: u64,
    mhz_us: u64,
    pll_used: bool,
    psm_off: u32,
    syscfg: [u32; 8],
    vreg: u32,
    lfsr: u32,
    uart: [Uart; 2],
    spi: [Spi; 2],
    i2c: [I2c; 2],
    adc: Adc,
    pwm: Pwm,
    pio: [Pio; 3],
    dma: Dma,
    usb: Usb,
    ssi: Ssi,
    xip_ctrl: u32,
    is_rp2350: bool,
    rp2350_map: bool,
    ticks: [u32; 32],
    powman: [u32; 64],
    bootram: [u32; 256],
    qmi: [u32; 16],
    timer1_latch_hi: u32,
    timer1_alarm: [u32; 4],
    timer1_alarm_cycle: [u64; 4],
    timer1_armed: u32,
    timer1_intr: u32,
    timer1_inte: u32,
    timer1_intf: u32,

    time_offset_us: u64,
    time_latch_hi: u32,
    time_write_lo: u32,
    alarm: [u32; 4],
    alarm_cycle: [u64; 4],
    armed: u32,
    timer_intr: u32,
    timer_inte: u32,
    timer_intf: u32,

    wd_ctrl: u32,
    wd_load: u32,
    wd_at: u64,
    wd_scratch: [u32; 8],
    wd_reason: u32,
    wd_tick: u32,
    reset_request: bool,

    rtc_setup: [u32; 2],
    rtc_ctrl: u32,
    rtc_at: u64,

    irq: [u32; 2],
    stale: bool,
    /// Counts everything that may make a repeated loop behave differently.
    /// See `Bus::take_wait`.
    wait: i32,
    epoch: u64,
    /// Until when the timer reads since the last probe keep their values.
    until: u64,
    /// Latest cycle within the current iteration when `until` was constrained.
    until_at: u64,
    /// A device register was written. Reads with effects set `stale`.
    touched: bool,
    next_event: u64,
    pub unimpl_count: u32,
    pub unimpl_last: u32,
}

impl Rp2040Bus {
    fn new(flash: &'static mut [u8], sram: &'static mut [u8], rom: &'static mut [u8]) -> Self {
        let mut bus = Rp2040Bus {
            flash,
            sram,
            rom,
            pads: Pads::new(NUM_PINS, 3300, 3600),
            core: 0,
            gpio_out: 0,
            gpio_oe: 0,
            gpio_ctrl: [FUNC_NULL; NUM_PINS],
            pad_ctrl: [PAD_RESET; NUM_PINS],
            qspi_ctrl: [0x1F; 6],
            io_edges: [0; 4],
            io_inte: [[0; 4]; 2],
            io_intf: [[0; 4]; 2],
            levels: 0,
            sio: Sio::new(),
            resets: RESET_ALL,
            clocks: [0; 64],
            pll: [[0; 4]; 2],
            default_mhz: DEFAULT_MHZ,
            mhz: DEFAULT_MHZ,
            mhz_cycle: 0,
            mhz_us: 0,
            pll_used: false,
            psm_off: 0,
            syscfg: [0; 8],
            vreg: 0xB1,
            lfsr: 0xACE1_2B5D,
            uart: [const { Uart::new() }; 2],
            spi: [const { Spi::new() }; 2],
            i2c: [const { I2c::new() }; 2],
            adc: Adc::new(),
            pwm: Pwm::new(),
            pio: [const { Pio::new() }; 3],
            dma: Dma::new(),
            usb: Usb::new(),
            ssi: Ssi::new(),
            xip_ctrl: 3,
            is_rp2350: false,
            rp2350_map: false,
            ticks: [0; 32],
            powman: [0; 64],
            bootram: [0; 256],
            qmi: [0; 16],
            timer1_latch_hi: 0,
            timer1_alarm: [0; 4],
            timer1_alarm_cycle: [NEVER; 4],
            timer1_armed: 0,
            timer1_intr: 0,
            timer1_inte: 0,
            timer1_intf: 0,
            time_offset_us: 0,
            time_latch_hi: 0,
            time_write_lo: 0,
            alarm: [0; 4],
            alarm_cycle: [NEVER; 4],
            armed: 0,
            timer_intr: 0,
            timer_inte: 0,
            timer_intf: 0,
            wd_ctrl: 0,
            wd_load: 0,
            wd_at: NEVER,
            wd_scratch: [0; 8],
            wd_reason: 0,
            wd_tick: 0,
            reset_request: false,
            rtc_setup: [0; 2],
            rtc_ctrl: 0,
            rtc_at: 0,
            irq: [0; 2],
            wait: 0,
            epoch: 1,
            until: NEVER,
            until_at: 0,
            stale: true,
            touched: false,
            next_event: NEVER,
            unimpl_count: 0,
            unimpl_last: 0,
        };
        bus.resolve_all();
        // Power-on levels are the starting state, not edges.
        bus.pads.clear_events();
        bus
    }

    /// `bits` in RESETS numbering.
    fn reset_blocks(&mut self, bits: u32) {
        let on = |n: u32| bits & (1 << n) != 0;
        if on(0) {
            self.adc = Adc::new();
            self.adc.mhz = self.mhz;
        }
        if on(2) {
            self.dma = Dma::new();
        }
        for i in 0..2 {
            if on(3 + i as u32) {
                self.i2c[i] = I2c::new();
            }
            if on(10 + i as u32) {
                self.pio[i] = Pio::new();
            }
            if on(16 + i as u32) {
                self.spi[i] = Spi::new();
            }
            if on(22 + i as u32) {
                self.uart[i] = Uart::new();
            }
        }
        if on(12) && self.is_rp2350 {
            self.pio[2] = Pio::new();
        }
        if on(5) {
            self.gpio_ctrl = [FUNC_NULL; NUM_PINS];
            self.io_edges = [0; 4];
            self.io_inte = [[0; 4]; 2];
            self.io_intf = [[0; 4]; 2];
        }
        if on(8) {
            self.pad_ctrl = [PAD_RESET; NUM_PINS];
        }
        if on(14) {
            self.pwm = Pwm::new();
        }
        if on(15) {
            self.rtc_setup = [0; 2];
            self.rtc_ctrl = 0;
            self.rtc_at = 0;
        }
        if on(21) {
            self.time_offset_us = 0u64.wrapping_sub(self.us_at(self.pads.now));
            self.time_latch_hi = 0;
            self.time_write_lo = 0;
            self.alarm = [0; 4];
            self.alarm_cycle = [NEVER; 4];
            self.armed = 0;
            self.timer_intr = 0;
            self.timer_inte = 0;
            self.timer_intf = 0;
        }
        if on(24) {
            self.usb = Usb::new();
            self.usb.ms = self.mhz * 1000;
        }
        self.stale = true;
    }

    fn reset_peripherals(&mut self) {
        self.reset_blocks(RESET_ALL);
        self.pio[2] = Pio::new();
        self.rp2350_map = self.is_rp2350 && self.is_rp2350_image();
        self.ticks = [0; 32];
        self.powman = [0; 64];
        self.qmi = [0; 16];
        self.timer1_latch_hi = 0;
        self.timer1_alarm = [0; 4];
        self.timer1_armed = 0;
        self.timer1_intr = 0;
        self.timer1_inte = 0;
        self.timer1_intf = 0;
        self.sio = Sio::new();
        self.gpio_out = 0;
        self.gpio_oe = 0;
        self.resets = RESET_ALL;
        self.clocks = [0; 64];
        self.pll = [[0; 4]; 2];
        self.pll_used = false;
        self.set_clock(self.default_mhz);
        self.psm_off = 0;
        self.syscfg = [0; 8];
        self.ssi = Ssi::new();
        self.xip_ctrl = 3;
        self.qspi_ctrl = [0x1F; 6];
        self.wd_ctrl = 0;
        self.wd_load = 0;
        self.wd_at = NEVER;
        self.wd_tick = 0;
        self.reset_request = false;
        self.irq = [0; 2];
        self.wait = 0;
        self.epoch = self.epoch.wrapping_add(1);
        self.until = NEVER;
        self.until_at = 0;
        self.touched = false;
        self.next_event = NEVER;
        self.unimpl_count = 0;
        self.unimpl_last = 0;
        self.resolve_all();
        self.pads.take_changed();
        self.levels = self.pads.mask(0);
        self.io_edges = [0; 4];
    }

    /// Images built with the Pico SDK start with a 256-byte second-stage
    /// bootloader, so their vector table is at +0x100. Bare images put it first.
    fn boot_vector_base(&self) -> u32 {
        let word = |off: usize| {
            u32::from_le_bytes([self.flash[off], self.flash[off + 1], self.flash[off + 2], self.flash[off + 3]])
        };
        let looks_like_table = |off: usize| {
            let sp = word(off);
            let pc = word(off + 4);
            (SRAM_BASE..=SRAM_BASE + self.sram.len() as u32).contains(&sp)
                && pc & 1 == 1
                && (FLASH_BASE..FLASH_BASE + self.flash.len() as u32).contains(&pc)
        };
        if !looks_like_table(0) && looks_like_table(0x100) { FLASH_BASE + 0x100 } else { FLASH_BASE }
    }

    /// Detect native RP2350 firmware vs legacy RP2040 compatibility images:
    /// true when the image uses RP2350 SRAM (> 264 KB) or contains a PICOBIN
    /// `IMAGE_DEF` block marker (`0xFFFF_DED3`) in the first 4 KB of flash.
    fn is_rp2350_image(&self) -> bool {
        let base = (self.boot_vector_base() - FLASH_BASE) as usize;
        if base + 4 <= self.flash.len() {
            let sp = u32::from_le_bytes([
                self.flash[base],
                self.flash[base + 1],
                self.flash[base + 2],
                self.flash[base + 3],
            ]);
            if sp > SRAM_BASE + SRAM_SIZE as u32 && sp <= SRAM_BASE + SRAM_SIZE_2350 as u32 {
                return true;
            }
        }
        let scan = self.flash.len().min(4096);
        let mut i = 0;
        while i + 4 <= scan {
            if self.flash[i..i + 4] == 0xFFFF_DED3u32.to_le_bytes() {
                return true;
            }
            i += 4;
        }
        false
    }

    // ---- pads ----

    fn resolve_pin(&mut self, i: usize) {
        let ctrl = self.gpio_ctrl[i];
        let func = ctrl & 0x1F;
        let pad = self.pad_ctrl[i];
        let bit = 1u32 << i;
        let mut duty = 0;
        // (output enable, output) as the selected function wants them.
        let (oe, out) = match func {
            FUNC_SIO => (self.gpio_oe & bit != 0, self.gpio_out & bit != 0),
            // Idle levels: bytes are reported as bus transactions, not waveforms.
            FUNC_UART => (i % 4 == 0, true),
            FUNC_SPI => (i % 4 != 0, i % 4 == 1),
            FUNC_PWM => {
                let s = &self.pwm.s[(i / 2) % 8];
                let ch = i & 1;
                if s.div_mode() != 0 && ch == 1 {
                    // The slice listens on its B pin.
                    (false, false)
                } else if s.csr & 1 != 0 && s.div_mode() == 0 && s.period() < EDGE_MIN {
                    duty = s.duty(ch);
                    (true, duty >= 128)
                } else {
                    (true, s.level[ch])
                }
            }
            FUNC_PIO0 | FUNC_PIO1 | FUNC_PIO2 => {
                let p = &self.pio[(func - FUNC_PIO0) as usize];
                (p.oe & bit != 0, p.out & bit != 0)
            }
            _ => (false, false),
        };
        let over = |sel: u32, v: bool| match sel & 3 {
            1 => !v,
            2 => false,
            3 => true,
            _ => v,
        };
        let oe = over(ctrl >> 12, oe) && pad & 0x80 == 0;
        let out = over(ctrl >> 8, out);
        let pull = if pad & PAD_PUE != 0 {
            PULL_UP
        } else if pad & PAD_PDE != 0 {
            PULL_DOWN
        } else {
            PULL_NONE
        };
        let mode = match (oe, func) {
            (true, FUNC_SIO) => MODE_OUTPUT,
            (_, FUNC_NULL) => MODE_DISABLED,
            (_, FUNC_SIO) => MODE_INPUT,
            _ => MODE_ALT,
        };
        let pull = if func == FUNC_I2C && pull == PULL_DOWN { PULL_NONE } else { pull };
        self.pads.set(i, PadCfg { driven: if oe { Some(out) } else { None }, pull, mode, func: func as u8, duty });
    }

    fn resolve_all(&mut self) {
        for i in 0..NUM_PINS {
            self.resolve_pin(i);
        }
    }

    fn resolve_mask(&mut self, mut mask: u32) {
        mask &= (1 << NUM_PINS) - 1;
        while mask != 0 {
            let i = mask.trailing_zeros() as usize;
            self.resolve_pin(i);
            mask &= mask - 1;
        }
    }

    fn resolve_slices(&mut self, slices: u32) {
        for i in 0..NUM_PINS {
            if self.gpio_ctrl[i] & 0x1F == FUNC_PWM && slices & (1 << ((i / 2) % 8)) != 0 {
                self.resolve_pin(i);
            }
        }
    }

    fn pwm_slices_used(&self) -> u32 {
        let mut m = 0;
        for i in 0..NUM_PINS {
            if self.gpio_ctrl[i] & 0x1F == FUNC_PWM {
                m |= 1 << ((i / 2) % 8);
            }
        }
        m
    }

    fn pin_changes(&mut self) {
        self.pads.take_changed();
        let now = self.pads.mask(0);
        let mut diff = now ^ self.levels;
        self.levels = now;
        while diff != 0 {
            let i = diff.trailing_zeros() as usize;
            diff &= diff - 1;
            let edge = if now & (1 << i) != 0 { 8 } else { 4 };
            self.io_edges[i / 8] |= edge << (4 * (i % 8));
        }
        self.stale = true;
        self.pwm_inputs(false);
    }

    /// Slices that listen on their B pin. `set`: without counting an edge.
    fn pwm_inputs(&mut self, set: bool) {
        for i in 0..8 {
            if self.pwm.s[i].div_mode() == 0 {
                continue;
            }
            let high = [2 * i + 1, 2 * i + 17]
                .iter()
                .any(|&p| p < NUM_PINS && self.gpio_ctrl[p] & 0x1F == FUNC_PWM && self.levels & (1 << p) != 0);
            let now = self.pads.now;
            if set {
                self.pwm.set_input(i, high, now);
            } else if self.pwm.input(i, high, now) {
                self.resolve_slices(1 << i);
            }
            self.next_event = 0;
        }
    }

    fn io_intr(&self, w: usize) -> u32 {
        let mut v = self.io_edges[w];
        for k in 0..8 {
            let pin = w * 8 + k;
            if pin < NUM_PINS {
                v |= (if self.levels & (1 << pin) != 0 { 2 } else { 1 }) << (4 * k);
            }
        }
        v
    }

    fn io_irq(&self, core: usize) -> bool {
        (0..4).any(|w| {
            let en = self.io_inte[core][w];
            self.io_intf[core][w] != 0 || (en != 0 && self.io_intr(w) & en != 0)
        })
    }

    // ---- time, interrupts, scheduling ----

    /// Microseconds since power-up.
    fn us_at(&self, cycle: u64) -> u64 {
        self.mhz_us + (cycle - self.mhz_cycle.min(cycle)) / self.mhz
    }

    fn cycle_at(&self, us: u64) -> u64 {
        self.mhz_cycle.saturating_add(us.saturating_sub(self.mhz_us).saturating_mul(self.mhz))
    }

    fn time_us(&self) -> u64 {
        self.us_at(self.pads.now).wrapping_add(self.time_offset_us)
    }

    fn set_clock(&mut self, mhz: u64) {
        self.usb.ms = mhz * 1000;
        self.adc.mhz = mhz;
        if mhz == self.mhz {
            return;
        }
        let now = self.pads.now;
        let us = self.us_at(now);
        let alarms = self.alarm_cycle.map(|c| if c == NEVER { NEVER } else { self.us_at(c) });
        let alarms1 = self.timer1_alarm_cycle.map(|c| if c == NEVER { NEVER } else { self.us_at(c) });
        let wd = if self.wd_at == NEVER { NEVER } else { self.us_at(self.wd_at) };
        // Part of a microsecond is lost, not gained.
        self.mhz_cycle = now;
        self.mhz_us = us;
        self.mhz = mhz;
        self.alarm_cycle = alarms.map(|u| if u == NEVER { NEVER } else { self.cycle_at(u) });
        self.timer1_alarm_cycle = alarms1.map(|u| if u == NEVER { NEVER } else { self.cycle_at(u) });
        self.wd_at = if wd == NEVER { NEVER } else { self.cycle_at(wd) };
        self.stale = true;
    }

    /// Follow the clock tree to clk_sys. Until a PLL has been used the default
    /// stays, for firmware that never sets up the clocks.
    fn update_clock(&mut self) {
        let pll = |n: usize| {
            let r = &self.pll[n];
            let (refdiv, fb) = ((r[0] & 63).max(1) as u64, (r[2] & 0xFFF) as u64);
            let post = ((r[3] >> 16 & 7).max(1) * (r[3] >> 12 & 7).max(1)) as u64;
            XOSC_MHZ * fb / refdiv / post
        };
        let clk_ref = match self.clocks[0x30 / 4] & 3 {
            2 => XOSC_MHZ,
            _ => ROSC_MHZ,
        };
        let ctrl = self.clocks[0x3C / 4];
        let src = if ctrl & 1 == 0 {
            clk_ref
        } else {
            match ctrl >> 5 & 7 {
                0 => pll(0),
                1 => pll(1),
                2 => ROSC_MHZ,
                _ => XOSC_MHZ,
            }
        };
        self.pll_used |= ctrl & 1 != 0 && ctrl >> 5 & 7 < 2 && src != 0;
        if self.pll_used && src != 0 {
            let div = (self.clocks[0x40 / 4] >> 8).max(1) as u64;
            self.set_clock((src / div).max(1));
        }
    }

    /// Recompute interrupt lines and the next event time.
    fn refresh(&mut self) {
        self.stale = false;
        let now = self.pads.now;
        let mut l = (self.timer_intr | self.timer_intf) & self.timer_inte & 0xF;
        let mut set = |n: u32, on: bool| l |= (on as u32) << n;
        set(4, self.pwm.irq());
        set(5, self.usb.irq());
        for p in 0..2 {
            for n in 0..2 {
                set((7 + p * 2 + n) as u32, self.pio[p].irq_line(n));
            }
            set(11 + p as u32, self.dma.irq(p));
            set(18 + p as u32, self.spi[p].irq());
            set(20 + p as u32, self.uart[p].irq());
            set(23 + p as u32, self.i2c[p].irq());
        }
        set(22, self.adc.irq());
        for core in 0..2 {
            self.irq[core] =
                l | (self.io_irq(core) as u32) << 13 | (self.sio.irq(core) as u32) << (15 + core);
        }

        let mut n = self.wd_at.min(self.adc.next()).min(self.usb.next()).min(self.dma.next());
        for i in 0..4 {
            if self.armed & (1 << i) != 0 {
                n = n.min(self.alarm_cycle[i]);
            }
            if self.timer1_armed & (1 << i) != 0 {
                n = n.min(self.timer1_alarm_cycle[i]);
            }
        }
        for i in 0..2 {
            n = n.min(self.uart[i].next()).min(self.spi[i].next()).min(self.i2c[i].next());
        }
        n = n.min(self.pwm.next(now, self.pwm_slices_used()));
        self.next_event = n;
    }

    /// Fire everything due at or before `now`.
    fn service(&mut self, now: u64) {
        self.pads.now = now;
        for i in 0..4 {
            if self.armed & (1 << i) != 0 && self.alarm_cycle[i] <= now {
                self.armed &= !(1 << i);
                self.timer_intr |= 1 << i;
            }
            if self.timer1_armed & (1 << i) != 0 && self.timer1_alarm_cycle[i] <= now {
                self.timer1_armed &= !(1 << i);
                self.timer1_intr |= 1 << i;
            }
        }
        for i in 0..2 {
            self.uart[i].service(i as u32, now, &mut self.pads);
            self.spi[i].service(i as u32, now, &mut self.pads);
            self.i2c[i].service(i as u32, now, &mut self.pads);
        }
        self.adc.service(now, &self.pads);
        let slices = self.pwm.service(now);
        if slices != 0 {
            self.resolve_slices(slices);
        }
        if self.usb.next() <= now {
            self.usb.service(now);
            while let Some(b) = self.usb.tx.pop() {
                self.pads.uart_tx(USB_UART as u32, b);
            }
        }
        if self.wd_at <= now {
            self.wd_reason = 1;
            self.reset_request = true;
            self.wd_at = NEVER;
        }
        self.dma.poked |= self.dma.any_busy();
        self.stale = true;
    }

    fn pull_rx(&mut self, now: u64) {
        while let Some((idx, byte)) = self.pads.rx_pop() {
            match idx {
                0 | 1 => self.uart[idx as usize].feed(byte, now),
                USB_UART => {
                    self.usb.rx.push(byte);
                    self.usb.poke(now);
                }
                _ => {}
            }
        }
        self.stale = true;
    }

    fn pio_tick(&mut self, now: u64) {
        let count = if self.is_rp2350 { 3 } else { 2 };
        for p in 0..count {
            if !self.pio[p].active() {
                continue;
            }
            let func = FUNC_PIO0 + p as u32;
            let Rp2040Bus { pio, pads, gpio_ctrl, pad_ctrl, .. } = self;
            let mut resolve = |pads: &mut Pads, mut mask: u32, out: u32, oe: u32| {
                while mask != 0 {
                    let i = mask.trailing_zeros() as usize;
                    mask &= mask - 1;
                    if i >= NUM_PINS || gpio_ctrl[i] & 0x1F != func {
                        continue;
                    }
                    let mut cfg = pads.cfg(i);
                    let bit = 1 << i;
                    let on = oe & bit != 0 && pad_ctrl[i] & 0x80 == 0;
                    let invert = (gpio_ctrl[i] >> 8) & 3 == 1;
                    cfg.driven = if on { Some((out & bit != 0) != invert) } else { None };
                    pads.set(i, cfg);
                }
            };
            pio[p].tick(now, pads, &mut resolve);
            if self.pio[p].poked {
                self.pio[p].poked = false;
                self.dma.poked = true;
            }
            self.stale = true;
        }
    }

    // ---- DMA ----

    fn dreq(&mut self, t: usize, now: u64) -> bool {
        match t {
            0..=7 => self.pio[0].dreq(t),
            8..=15 => self.pio[1].dreq(t - 8),
            16 => self.spi[0].dreq_tx(),
            17 => self.spi[0].dreq_rx(),
            18 => self.spi[1].dreq_tx(),
            19 => self.spi[1].dreq_rx(),
            20 => self.uart[0].dreq_tx(),
            21 => self.uart[0].dreq_rx(),
            22 => self.uart[1].dreq_tx(),
            23 => self.uart[1].dreq_rx(),
            24..=31 => {
                let bit = 1 << (t - 24);
                let hit = self.pwm.wrapped & bit != 0;
                self.pwm.wrapped &= !bit;
                hit
            }
            32 => self.i2c[0].dreq_tx(),
            33 => self.i2c[0].dreq_rx(),
            34 => self.i2c[1].dreq_tx(),
            35 => self.i2c[1].dreq_rx(),
            36 => self.adc.dreq(),
            0x3B..=0x3E => {
                let i = t - 0x3B;
                if self.dma.timer_at[i] > now {
                    return false;
                }
                self.dma.timer_at[i] += self.dma.timer_period(i).max(1);
                true
            }
            _ => true,
        }
    }

    fn dma_run(&mut self, now: u64) {
        // Chained control blocks can go on for a long time; bound one pass.
        let mut budget = 200_000u32;
        loop {
            self.dma.poked = false;
            let trig = core::mem::take(&mut self.dma.trigger);
            for i in 0..12 {
                if trig & (1 << i) != 0 {
                    self.dma_start(i);
                }
            }
            let mut progress = false;
            for i in 0..12 {
                while self.dma.ch[i].busy && budget > 0 {
                    if self.dma.ch[i].count > 0 {
                        let t = self.dma.ch[i].treq();
                        if !self.dreq(t, now) {
                            break;
                        }
                        self.dma_transfer(i);
                        budget -= 1;
                        progress = true;
                    }
                    if self.dma.ch[i].count == 0 {
                        self.dma_finish(i);
                    }
                }
            }
            if budget == 0 || !(progress || self.dma.trigger != 0) {
                break;
            }
        }
        self.dma.poked = self.dma.trigger != 0 || budget == 0;
        let mut dreqs = 0;
        for c in &self.dma.ch {
            if c.busy && (24..32).contains(&c.treq()) {
                dreqs |= 1 << (c.treq() - 24);
            }
        }
        self.pwm.dreq_want = dreqs;
        self.stale = true;
    }

    fn dma_start(&mut self, i: usize) {
        let c = &mut self.dma.ch[i];
        if c.ctrl & 1 == 0 || c.busy {
            return;
        }
        c.count = c.reload;
        c.busy = true;
        if let t @ 0x3B..=0x3E = c.treq() {
            let n = t - 0x3B;
            let p = self.dma.timer_period(n);
            if p != 0 {
                self.dma.timer_at[n] = self.pads.now + p;
            }
        }
    }

    fn dma_finish(&mut self, i: usize) {
        let c = &mut self.dma.ch[i];
        c.busy = false;
        if c.ctrl & (1 << 21) == 0 {
            self.dma.intr |= 1 << i;
        }
        let chain = ((c.ctrl >> 11) & 0xF) as usize;
        if chain != i && chain < 12 {
            self.dma.trigger |= 1 << chain;
        }
    }

    fn dma_transfer(&mut self, i: usize) {
        let c = self.dma.ch[i];
        let size = 1u32 << ((c.ctrl >> 2) & 3).min(2);
        let mut v = match size {
            1 => self.read8(c.read) as u32,
            2 => self.read16(c.read) as u32,
            _ => self.read32(c.read),
        };
        if c.ctrl & (1 << 22) != 0 {
            v = match size {
                1 => v,
                2 => (v as u16).swap_bytes() as u32,
                _ => v.swap_bytes(),
            };
        }
        if c.ctrl & (1 << 23) != 0 && self.dma.sniff_ctrl & 1 != 0 && (self.dma.sniff_ctrl >> 1) & 0xF == i as u32 {
            self.dma.sniff_word(v, size);
        }
        match size {
            1 => self.write8(c.write, v as u8),
            2 => self.write16(c.write, v as u16),
            _ => self.write32(c.write, v),
        }
        let ring = (c.ctrl >> 6) & 0xF;
        let step = |addr: u32, on: bool, wrap: bool| {
            if !on {
                return addr;
            }
            let next = addr.wrapping_add(size);
            if wrap && ring != 0 {
                let m = (1u32 << ring) - 1;
                (addr & !m) | (next & m)
            } else {
                next
            }
        };
        let ring_write = c.ctrl & (1 << 10) != 0;
        let d = &mut self.dma.ch[i];
        d.read = step(d.read, c.ctrl & (1 << 4) != 0, !ring_write);
        d.write = step(d.write, c.ctrl & (1 << 5) != 0, ring_write);
        d.count = d.count.saturating_sub(1);
    }

    // ---- peripheral registers ----

    fn unimpl(&mut self, addr: u32) -> u32 {
        self.unimpl_count = self.unimpl_count.wrapping_add(1);
        self.unimpl_last = addr;
        0
    }

    fn apb_slot(&self, addr: u32) -> u32 {
        if self.is_rp2350 {
            let b = (addr >> 15) & 0xFF;
            match b {
                0x16 => return 21,  // TIMER0 (0x400B_0000)
                0x17 => return 100, // TIMER1 (0x400B_8000)
                0x1A => return 101, // QMI (0x400D_0000)
                0x1B => return 22,  // WATCHDOG (0x400D_8000)
                0x1C => return 102, // BOOTRAM (0x400E_0000)
                0x1D => return 24,  // ROSC (0x400E_8000)
                0x1E => return 103, // TRNG (0x400F_0000)
                0x1F => return 104, // SHA256 (0x400F_8000)
                0x20 => return 105, // POWMAN (0x4010_0000)
                0x21 => return 106, // TICKS (0x4010_8000)
                _ => {}
            }
            if self.rp2350_map {
                return match b {
                    0x00 => 0,  // SYSINFO
                    0x01 => 1,  // SYSCFG
                    0x02 => 2,  // CLOCKS
                    0x03 => 4,  // PSM
                    0x04 => 3,  // RESETS
                    0x05 => 5,  // IO_BANK0
                    0x06 => 6,  // IO_QSPI
                    0x07 => 7,  // PADS_BANK0
                    0x08 => 8,  // PADS_QSPI
                    0x09 => 9,  // XOSC
                    0x0A => 10, // PLL_SYS
                    0x0B => 11, // PLL_USB
                    0x0D => 12, // BUSCTRL
                    0x0E => 13, // UART0
                    0x0F => 14, // UART1
                    0x10 => 15, // SPI0
                    0x11 => 16, // SPI1
                    0x12 => 17, // I2C0
                    0x13 => 18, // I2C1
                    0x14 => 19, // ADC
                    0x15 => 20, // PWM
                    _ => 255,
                };
            }
        }
        (addr >> 14) & 0xFF
    }

    /// `peek` suppresses read side effects (used by the inspector and by the
    /// atomic SET/CLR/XOR register aliases).
    fn periph_read(&mut self, addr: u32, peek: bool) -> u32 {
        let off = (addr & 0xFFC) as usize;
        let now = self.pads.now;
        match self.apb_slot(addr) {
            // SYSINFO: RP2040 B2 or RP2350 A2, ASIC
            0 => match off {
                0x00 => if self.is_rp2350 { 0x0004_0927 } else { 0x2000_2927 },
                0x04 => 2,
                _ => 0,
            },
            1 => self.syscfg.get(off / 4).copied().unwrap_or(0),
            // CLOCKS
            2 => match off {
                0x38 => 1 << (self.clocks[0x30 / 4] & 3),
                0x44 => 1 << (self.clocks[0x3C / 4] & 1),
                0x78 => self.clocks[0x78 / 4] & !(1 << 16),
                // Frequency counter: always done, reports the nominal rates.
                0x98 => 1 << 4 | 1 << 8,
                0x9C => {
                    let khz: u32 = match self.clocks[0x94 / 4] & 0xFF {
                        1 | 9 | 10 => self.mhz as u32 * 1000,
                        2 | 11 | 12 => 48_000,
                        3 => 6_500,
                        5 | 8 => 12_000,
                        _ => 46,
                    };
                    khz << 5
                }
                0xBC | 0xC0 => 0xFFFF_FFFF,
                o if o < 0x78 && o % 12 == 8 => 1,
                o if o / 4 < 64 => self.clocks[o / 4],
                _ => 0,
            },
            // RESETS
            3 => match off {
                0x0 => self.resets,
                0x8 => !self.resets & if self.is_rp2350 { 0x1FFF_FFFF } else { RESET_ALL },
                _ => 0,
            },
            // PSM
            4 => match off {
                0x4 => self.psm_off,
                0xC => 0x1_FFFF & !self.psm_off,
                _ => 0,
            },
            // IO_BANK0
            5 => match off {
                0x000..=0x0EC => {
                    let pin = off / 8;
                    if off % 8 == 4 {
                        self.gpio_ctrl[pin]
                    } else {
                        let p = self.pads.pins[pin];
                        let hi = (p.level == LEVEL_HIGH) as u32;
                        let oe = self.pads.cfg(pin).driven.is_some() as u32;
                        hi << 17 | hi << 19 | hi << 9 | hi << 8 | oe << 13 | oe << 12
                    }
                }
                0x0F0..=0x0FC => self.io_intr((off - 0xF0) / 4),
                0x100..=0x15C => {
                    let (core, off) = if off >= 0x130 { (1, off - 0x130) } else { (0, off - 0x100) };
                    let w = (off / 4) % 4;
                    match off / 16 {
                        0 => self.io_inte[core][w],
                        1 => self.io_intf[core][w],
                        _ => self.io_intr(w) & self.io_inte[core][w] | self.io_intf[core][w],
                    }
                }
                _ => 0,
            },
            // IO_QSPI: pads read high (BOOTSEL not pressed)
            6 => match off {
                o if o < 0x30 && o % 8 == 4 => self.qspi_ctrl[o / 8],
                o if o < 0x30 => 0x000A_0000,
                _ => 0,
            },
            // PADS_BANK0
            7 => match off {
                0 => 0,
                o if (o - 4) / 4 < NUM_PINS => self.pad_ctrl[(o - 4) / 4],
                _ => 0,
            },
            8 => 0x56,
            // XOSC: report stable and enabled
            9 => match off {
                0x4 => (1 << 31) | (1 << 12),
                _ => 0,
            },
            // PLL_SYS, PLL_USB: report locked
            n @ (10 | 11) => {
                let regs = &self.pll[(n - 10) as usize];
                match off {
                    0x0 => regs[0] | (1 << 31),
                    o if o < 0x10 => regs[o / 4],
                    _ => 0,
                }
            }
            12 => 0,
            n @ (13 | 14) => {
                self.stale |= !peek;
                self.uart[(n - 13) as usize].read(off, peek, now)
            }
            n @ (15 | 16) => {
                self.stale |= !peek;
                self.spi[(n - 15) as usize].read(off, peek)
            }
            n @ (17 | 18) => {
                self.stale |= !peek;
                self.i2c[(n - 17) as usize].read(off, peek)
            }
            19 => {
                self.stale |= !peek;
                self.adc.read(off, peek)
            }
            20 => self.pwm.read(off, now),
            // TIMER
            21 => {
                let t = self.time_us();
                match off {
                    0x08 => self.time_latch_hi,
                    0x0C => {
                        if !peek {
                            self.time_latch_hi = (t >> 32) as u32;
                        }
                        t as u32
                    }
                    0x10..=0x1C => self.alarm[(off - 0x10) / 4],
                    0x20 => self.armed,
                    0x24 => (t >> 32) as u32,
                    0x28 => t as u32,
                    0x34 => self.timer_intr,
                    0x38 => self.timer_inte,
                    0x3C => self.timer_intf,
                    0x40 => (self.timer_intr | self.timer_intf) & self.timer_inte,
                    _ => 0,
                }
            }
            // WATCHDOG
            22 => match off {
                0x00 => {
                    let left = if self.wd_at == NEVER {
                        self.wd_load
                    } else {
                        ((self.wd_at - now.min(self.wd_at)) / self.mhz * 2) as u32
                    };
                    self.wd_ctrl & 0x4700_0000 | left & 0xFF_FFFF
                }
                0x08 => self.wd_reason,
                0x0C..=0x28 => self.wd_scratch[(off - 0x0C) / 4],
                0x2C => self.wd_tick | (1 << 10),
                _ => 0,
            },
            // RTC
            23 => {
                let on = self.rtc_ctrl & 1;
                let secs = if on != 0 { (self.us_at(now) - self.rtc_at.min(self.us_at(now))) / 1_000_000 } else { 0 };
                let s = self.rtc_setup[1];
                let (h, m, sec) = ((s >> 16) & 31, (s >> 8) & 63, s & 63);
                let t = ((h * 3600 + m * 60 + sec) as u64 + secs) % 86_400;
                match off {
                    0x00 => 46874,
                    0x04 => self.rtc_setup[0],
                    0x08 => self.rtc_setup[1],
                    0x0C => self.rtc_ctrl | on << 1,
                    0x18 => self.rtc_setup[0] & 0xFF_FFFF,
                    0x1C => {
                        let t = t as u32;
                        s & 0x700_0000 | (t / 3600) << 16 | (t / 60 % 60) << 8 | t % 60
                    }
                    _ => 0,
                }
            }
            // ROSC
            24 => match off {
                0x00 => 0xFAB << 12 | 0xFA4,
                0x18 => (1 << 31) | (1 << 12),
                0x1C => {
                    if !peek {
                        let b = self.lfsr & 1;
                        self.lfsr = (self.lfsr >> 1) ^ (0u32.wrapping_sub(b) & 0xA300_0000);
                    }
                    self.lfsr & 1
                }
                _ => 0,
            },
            // VREG_AND_CHIP_RESET
            25 => match off {
                0x0 => self.vreg | 1 << 12,
                0x8 => 1 << 8,
                _ => 0,
            },
            27 => 1,
            100 => {
                let t = self.time_us();
                match off {
                    0x08 => self.timer1_latch_hi,
                    0x0C => {
                        if !peek {
                            self.timer1_latch_hi = (t >> 32) as u32;
                        }
                        t as u32
                    }
                    0x10..=0x1C => self.timer1_alarm[(off - 0x10) / 4],
                    0x20 => self.timer1_armed,
                    0x24 => (t >> 32) as u32,
                    0x28 => t as u32,
                    0x34 => self.timer1_intr,
                    0x38 => self.timer1_inte,
                    0x3C => self.timer1_intf,
                    0x40 => (self.timer1_intr | self.timer1_intf) & self.timer1_inte,
                    _ => 0,
                }
            }
            101 => self.qmi.get(off / 4).copied().unwrap_or(0),
            102 => self.bootram.get(off / 4).copied().unwrap_or(0),
            103 => {
                if !peek {
                    self.lfsr ^= self.lfsr << 13;
                    self.lfsr ^= self.lfsr >> 17;
                    self.lfsr ^= self.lfsr << 5;
                }
                match off {
                    0x100 => 1,
                    0x114..=0x128 => self.lfsr,
                    _ => 0,
                }
            }
            104 => if off == 0 { 1 << 1 } else { 0 },
            105 => {
                let ms = self.time_us() / 1000;
                match off {
                    0x70 => ms as u32,
                    0x74 => (ms >> 32) as u32,
                    0x78 => self.powman[0x78 / 4] | 1,
                    o if o / 4 < self.powman.len() => self.powman[o / 4],
                    _ => 0,
                }
            }
            106 => {
                let v = self.ticks.get(off / 4).copied().unwrap_or(0);
                if (off % 12) == 0 { v | ((v & 1) << 1) } else { v }
            }
            _ => self.unimpl(addr),
        }
    }

    fn periph_write(&mut self, addr: u32, raw: u32) {
        let base = addr & !0x3000;
        let val = match (addr >> 12) & 3 {
            0 => raw,
            1 => self.periph_read(base, true) ^ raw,
            2 => self.periph_read(base, true) | raw,
            _ => self.periph_read(base, true) & !raw,
        };
        let off = (addr & 0xFFC) as usize;
        let now = self.pads.now;
        self.stale = true;
        match self.apb_slot(base) {
            1 => {
                if let Some(r) = self.syscfg.get_mut(off / 4) {
                    *r = val;
                }
            }
            2 => {
                if off / 4 < 64 {
                    self.clocks[off / 4] = val;
                    self.update_clock();
                }
            }
            3 => {
                if off == 0 {
                    let newly = val & !self.resets;
                    self.resets = val & RESET_ALL;
                    if newly != 0 {
                        self.reset_blocks(newly);
                        self.resolve_all();
                    }
                }
            }
            4 => {
                if off == 4 {
                    self.psm_off = val & 0x1_FFFF;
                }
            }
            5 => match off {
                0x000..=0x0EC => {
                    if off % 8 == 4 {
                        self.gpio_ctrl[off / 8] = val;
                        self.resolve_pin(off / 8);
                    }
                }
                0x0F0..=0x0FC => self.io_edges[(off - 0xF0) / 4] &= !raw,
                0x100..=0x15C => {
                    let (core, off) = if off >= 0x130 { (1, off - 0x130) } else { (0, off - 0x100) };
                    let w = (off / 4) % 4;
                    match off / 16 {
                        0 => self.io_inte[core][w] = val,
                        1 => self.io_intf[core][w] = val,
                        _ => {}
                    }
                }
                _ => {}
            },
            6 => {
                if off < 0x30 && off % 8 == 4 {
                    self.qspi_ctrl[off / 8] = val;
                    if off / 8 == 1 {
                        match (val >> 8) & 3 {
                            2 => self.ssi.set_cs(true, self.flash),
                            3 => self.ssi.set_cs(false, self.flash),
                            _ => self.ssi.set_cs(false, self.flash),
                        }
                    }
                }
            }
            7 => {
                if off >= 4 && (off - 4) / 4 < NUM_PINS {
                    let pin = (off - 4) / 4;
                    self.pad_ctrl[pin] = val & 0xFF;
                    self.resolve_pin(pin);
                }
            }
            n @ (10 | 11) => {
                if off < 0x10 {
                    self.pll[(n - 10) as usize][off / 4] = val;
                    self.update_clock();
                }
            }
            n @ (13 | 14) => {
                let v = if off == 0x44 { raw } else { val };
                self.uart[(n - 13) as usize].write(off, v, now);
                self.dma.poked |= self.dma.any_busy();
            }
            n @ (15 | 16) => {
                let i = (n - 15) as usize;
                let v = if off == 0x20 { raw } else { val };
                self.spi[i].write(i as u32, off, v, now, &mut self.pads);
                self.dma.poked |= self.dma.any_busy();
            }
            n @ (17 | 18) => {
                let i = (n - 17) as usize;
                self.i2c[i].write(i as u32, off, val, now, &mut self.pads);
                self.dma.poked |= self.dma.any_busy();
            }
            19 => self.adc.write(off, val, now),
            20 => {
                let v = if off == 0xA4 { raw } else { val };
                self.pwm.write(off, v, now);
                self.pwm_inputs(true);
                let t = core::mem::take(&mut self.pwm.touched) | self.pwm.service(now);
                self.resolve_slices(t);
            }
            21 => match off {
                0x00 => {
                    let t = ((val as u64) << 32) | self.time_write_lo as u64;
                    self.time_offset_us = t.wrapping_sub(self.us_at(now));
                }
                0x04 => self.time_write_lo = val,
                0x10..=0x1C => {
                    let i = (off - 0x10) / 4;
                    let now_us = self.time_us();
                    let delta = val.wrapping_sub(now_us as u32) as u64;
                    let target_us = now_us.wrapping_add(delta);
                    self.alarm[i] = val;
                    self.alarm_cycle[i] = self.cycle_at(target_us.wrapping_sub(self.time_offset_us));
                    self.armed |= 1 << i;
                }
                0x20 => self.armed &= !raw,
                0x34 => self.timer_intr &= !raw,
                0x38 => self.timer_inte = val & 0xF,
                0x3C => self.timer_intf = val & 0xF,
                _ => {}
            },
            22 => match off {
                0x00 => {
                    self.wd_ctrl = val & 0x4700_0000;
                    if val >> 31 != 0 {
                        self.wd_reason = 2;
                        self.reset_request = true;
                    }
                    self.wd_rearm(now);
                }
                0x04 => {
                    self.wd_load = val & 0xFF_FFFF;
                    self.wd_rearm(now);
                }
                0x0C..=0x28 => self.wd_scratch[(off - 0x0C) / 4] = val,
                0x2C => self.wd_tick = val & 0x3FF,
                _ => {}
            },
            23 => match off {
                0x04 => self.rtc_setup[0] = val,
                0x08 => self.rtc_setup[1] = val,
                0x0C => {
                    if val & 1 != 0 && (val & 0x10 != 0 || self.rtc_ctrl & 1 == 0) {
                        self.rtc_at = self.us_at(now);
                    }
                    self.rtc_ctrl = val & 1;
                }
                _ => {}
            },
            25 => {
                if off == 0 {
                    self.vreg = val & 0xFF;
                }
            }
            0 | 8 | 9 | 12 | 24 | 27 => {}
            100 => match off {
                0x10..=0x1C => {
                    let i = (off - 0x10) / 4;
                    let now_us = self.time_us();
                    let delta = val.wrapping_sub(now_us as u32) as u64;
                    let target_us = now_us.wrapping_add(delta);
                    self.timer1_alarm[i] = val;
                    self.timer1_alarm_cycle[i] = self.cycle_at(target_us.wrapping_sub(self.time_offset_us));
                    self.timer1_armed |= 1 << i;
                }
                0x20 => self.timer1_armed &= !raw,
                0x34 => self.timer1_intr &= !raw,
                0x38 => self.timer1_inte = val & 0xF,
                0x3C => self.timer1_intf = val & 0xF,
                _ => {}
            },
            101 => {
                if let Some(slot) = self.qmi.get_mut(off / 4) {
                    *slot = val;
                }
            }
            102 => {
                if let Some(slot) = self.bootram.get_mut(off / 4) {
                    *slot = val;
                }
            }
            103 | 104 => {}
            105 => {
                if let Some(slot) = self.powman.get_mut(off / 4) {
                    *slot = val;
                }
            }
            106 => {
                if let Some(slot) = self.ticks.get_mut(off / 4) {
                    *slot = val;
                }
            }
            _ => {
                self.unimpl(addr);
            }
        }
    }

    fn wd_rearm(&mut self, now: u64) {
        // The counter decrements twice per tick (erratum RP2040-E1).
        self.wd_at = if self.wd_ctrl & (1 << 30) != 0 {
            now + self.wd_load as u64 * self.mhz / 2
        } else {
            NEVER
        };
    }

    fn ahb_read(&mut self, addr: u32, peek: bool) -> u32 {
        let off = (addr & 0xFFC) as usize;
        match (addr >> 20) & 0xFF {
            0 => self.dma.read(off),
            1 if addr & 0x1_0000 == 0 => self.usb.dpram_read(off),
            1 => {
                self.stale |= !peek;
                self.usb.read(off & 0xFF, peek)
            }
            n @ (2 | 3) => {
                self.stale |= !peek;
                self.dma.poked |= !peek;
                self.pio[(n - 2) as usize].read(off, peek)
            }
            4 if self.is_rp2350 => {
                self.stale |= !peek;
                self.dma.poked |= !peek;
                self.pio[2].read(off, peek)
            }
            4 => 0,
            _ => self.unimpl(addr),
        }
    }

    fn ahb_write(&mut self, addr: u32, raw: u32) {
        self.touched = true;
        self.epoch += 1;
        let now = self.pads.now;
        self.stale = true;
        // USB DPRAM is plain memory, without atomic aliases.
        if (addr >> 16) & 0xFFF == 0x010 {
            return self.usb.dpram_write((addr & 0xFFC) as usize, raw, now);
        }
        let base = addr & !0x3000;
        let val = match (addr >> 12) & 3 {
            0 => raw,
            1 => self.ahb_read(base, true) ^ raw,
            2 => self.ahb_read(base, true) | raw,
            _ => self.ahb_read(base, true) & !raw,
        };
        let off = (addr & 0xFFC) as usize;
        match (addr >> 20) & 0xFF {
            0 => {
                let v = if matches!(off, 0x400 | 0x40C | 0x41C) { raw } else { val };
                self.dma.write(off, v, now);
            }
            1 => {
                let off = off & 0xFF;
                let v = if matches!(off, 0x50 | 0x58) { raw } else { val };
                self.usb.write(off, v, now);
            }
            n @ (2 | 3) => {
                let p = (n - 2) as usize;
                // Bring the block up to the present before changing it.
                self.pio_tick(now);
                let v = if matches!(off, 0x008 | 0x030) { raw } else { val };
                self.pio[p].write(off, v, &mut self.pads);
                let t = core::mem::take(&mut self.pio[p].touched);
                self.resolve_mask(t);
                self.dma.poked = true;
            }
            4 if self.is_rp2350 => {
                self.pio_tick(now);
                let v = if matches!(off, 0x008 | 0x030) { raw } else { val };
                self.pio[2].write(off, v, &mut self.pads);
                let t = core::mem::take(&mut self.pio[2].touched);
                self.resolve_mask(t);
                self.dma.poked = true;
            }
            4 => {}
            _ => {
                self.unimpl(addr);
            }
        }
    }

    fn sio_read(&mut self, addr: u32, peek: bool) -> u32 {
        let off = (addr & 0xFFC) as usize;
        match off {
            0x000 => self.core as u32,
            0x004 => self.pads.mask(0),
            0x008 => 0x3E, // QSPI pads; BOOTSEL (SS) not pressed
            0x010 => self.gpio_out,
            0x020 => self.gpio_oe,
            0x030..=0x04C => 0,
            _ => {
                self.stale |= !peek;
                match self.sio.read(self.core, off, peek) {
                    Some(v) => v,
                    None => self.unimpl(addr),
                }
            }
        }
    }

    fn sio_write(&mut self, addr: u32, val: u32) {
        let (old_out, old_oe) = (self.gpio_out, self.gpio_oe);
        match addr & 0xFFC {
            0x010 => self.gpio_out = val,
            0x014 => self.gpio_out |= val,
            0x018 => self.gpio_out &= !val,
            0x01C => self.gpio_out ^= val,
            0x020 => self.gpio_oe = val,
            0x024 => self.gpio_oe |= val,
            0x028 => self.gpio_oe &= !val,
            0x02C => self.gpio_oe ^= val,
            0x030..=0x04C => return,
            off => {
                self.stale = true;
                if !self.sio.write(self.core, off as usize, val) {
                    self.unimpl(addr);
                }
                return;
            }
        }
        self.resolve_mask((old_out ^ self.gpio_out) | (old_oe ^ self.gpio_oe));
    }

    /// Reads that only show state: they change nothing, and their result holds
    /// until the next device event, or for the timer until the next microsecond.
    #[inline]
    fn pure_read(&mut self, addr: u32) -> bool {
        let off = addr & 0xFFC;
        match addr >> 24 {
            0x40 => match self.apb_slot(addr & !0x3000) {
                13 | 14 => matches!(off, 0x18 | 0x30 | 0x3C | 0x40),
                15 | 16 => off == 0x0C,
                17 | 18 => matches!(off, 0x2C | 0x30 | 0x34 | 0x70 | 0x74 | 0x78),
                19 => matches!(off, 0 | 4),
                21 | 100 => {
                    if matches!(off, 0x08 | 0x0C | 0x24 | 0x28) {
                        let now = self.pads.now;
                        self.until = self.until.min(now + self.mhz - (now - self.mhz_cycle) % self.mhz);
                        self.until_at = self.until_at.max(now);
                    }
                    true
                }
                2..=5 | 7 => true,
                _ => false,
            },
            0xD0 => matches!(off, 0 | 4 | 8 | 0x10 | 0x20),
            _ => false,
        }
    }

    fn io_read32(&mut self, addr: u32, peek: bool) -> u32 {
        if !peek {
            match addr >> 24 {
                0x40 => self.wait += APB_READ,
                0xD0 => self.wait -= 1,
                _ => {}
            }
            let stale = self.stale;
            if self.pure_read(addr) {
                let v = self.io_read32(addr, true);
                let a = addr & 0xFFFF_CFFF;
                if a == 0x4005_400C || a == 0x400B_000C {
                    self.time_latch_hi = (self.time_us() >> 32) as u32;
                } else if a == 0x400B_800C {
                    self.timer1_latch_hi = (self.time_us() >> 32) as u32;
                }
                self.stale = stale;
                return v;
            }
            self.epoch += 1;
        }
        match addr >> 24 {
            0x40 => self.periph_read(addr & !0x3000, peek),
            0x50 => {
                let a = if (addr >> 16) & 0xFFF == 0x010 { addr } else { addr & !0x3000 };
                self.ahb_read(a, peek)
            }
            0xD0 => self.sio_read(addr, peek),
            0x14 => match addr & 0xFF {
                0x0 => self.xip_ctrl,
                0x8 => 3,
                _ => 0,
            },
            0x18 => self.ssi.read((addr & 0xFC) as usize, peek),
            _ => self.unimpl(addr),
        }
    }

    /// Side-effect-free read of any guest address.
    pub fn peek32(&mut self, addr: u32) -> u32 {
        let saved = (self.unimpl_count, self.unimpl_last, self.stale);
        let v = match self.mem_read32(addr & !3) {
            Some(v) => v,
            None => self.io_read32(addr & !3, true),
        };
        (self.unimpl_count, self.unimpl_last, self.stale) = saved;
        v
    }

    #[inline]
    fn mem_read32(&self, addr: u32) -> Option<u32> {
        let (mem, off) = self.region(addr)?;
        let b = mem.get(off..off + 4)?;
        Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    #[inline]
    fn region(&self, addr: u32) -> Option<(&[u8], usize)> {
        let s = addr.wrapping_sub(SRAM_BASE) as usize;
        if s < self.sram.len() {
            return Some((&*self.sram, s));
        }
        // Four cached/uncached XIP aliases.
        if addr >> 26 == FLASH_BASE >> 26 {
            return Some((&*self.flash, addr as usize & (self.flash.len() - 1)));
        }
        if (addr as usize) < ROM_SIZE {
            return Some((&*self.rom, addr as usize));
        }
        let s = addr.wrapping_sub(0x2100_0000) as usize;
        if s < 256 * 1024 {
            return Some((&*self.sram, s));
        }
        None
    }

    #[inline]
    fn sram_mut(&mut self, addr: u32, len: usize) -> Option<&mut [u8]> {
        let mut s = addr.wrapping_sub(SRAM_BASE) as usize;
        if s >= self.sram.len() {
            s = addr.wrapping_sub(0x2100_0000) as usize;
            if s >= 256 * 1024 {
                return None;
            }
        }
        self.sram.get_mut(s..s + len)
    }

    fn io_write32(&mut self, addr: u32, val: u32) {
        match addr >> 24 {
            0x40 => self.wait += APB_WRITE,
            0xD0 => self.wait -= 1,
            _ => {}
        }
        self.touched = true;
        self.epoch += 1;
        match addr >> 24 {
            0x40 => self.periph_write(addr, val),
            0x50 => self.ahb_write(addr, val),
            0xD0 => self.sio_write(addr, val),
            0x10..=0x13 => {} // flash is read-only to the guest
            0x14 => {
                if addr & 0xFF == 0 {
                    self.xip_ctrl = val;
                }
            }
            0x18 => self.ssi.write((addr & 0xFC) as usize, val, self.flash),
            _ => {
                self.unimpl(addr);
            }
        }
    }
}

impl Bus for Rp2040Bus {
    #[inline]
    fn take_wait(&mut self) -> i32 {
        core::mem::take(&mut self.wait)
    }

    #[inline]
    fn read8(&mut self, addr: u32) -> u8 {
        match self.region(addr) {
            Some((mem, off)) => mem[off],
            None => (self.io_read32(addr & !3, false) >> ((addr & 3) * 8)) as u8,
        }
    }
    #[inline]
    fn read16(&mut self, addr: u32) -> u16 {
        if let Some((mem, off)) = self.region(addr) {
            if let Some(b) = mem.get(off..off + 2) {
                return u16::from_le_bytes([b[0], b[1]]);
            }
        }
        (self.io_read32(addr & !3, false) >> ((addr & 2) * 8)) as u16
    }
    #[inline]
    fn read32(&mut self, addr: u32) -> u32 {
        match self.mem_read32(addr) {
            Some(v) => v,
            None => self.io_read32(addr & !3, false),
        }
    }
    // Narrow writes to peripherals replicate the value across the bus word.
    #[inline]
    fn write8(&mut self, addr: u32, val: u8) {
        if let Some(m) = self.sram_mut(addr, 1) {
            let same = m[0] == val;
            m[0] = val;
            self.epoch += !same as u64;
        } else if (addr >> 16) == 0x5010 {
            let old = self.usb.dpram_read((addr & 0xFFC) as usize);
            let sh = (addr & 3) * 8;
            self.ahb_write(addr & !3, old & !(0xFF << sh) | (val as u32) << sh);
        } else {
            self.io_write32(addr & !3, val as u32 * 0x0101_0101);
        }
    }
    #[inline]
    fn write16(&mut self, addr: u32, val: u16) {
        if let Some(m) = self.sram_mut(addr, 2) {
            let b = val.to_le_bytes();
            let same = m == b;
            m.copy_from_slice(&b);
            self.epoch += !same as u64;
        } else if (addr >> 16) == 0x5010 {
            let old = self.usb.dpram_read((addr & 0xFFC) as usize);
            let sh = (addr & 2) * 8;
            self.ahb_write(addr & !3, old & !(0xFFFF << sh) | (val as u32) << sh);
        } else {
            self.io_write32(addr & !3, val as u32 * 0x0001_0001);
        }
    }
    #[inline]
    fn write32(&mut self, addr: u32, val: u32) {
        if let Some(m) = self.sram_mut(addr, 4) {
            let b = val.to_le_bytes();
            let same = m == b;
            m.copy_from_slice(&b);
            self.epoch += !same as u64;
        } else {
            self.io_write32(addr, val);
        }
    }
}

pub struct Rp2040 {
    pub cpu: [Core; 2],
    pub bus: Rp2040Bus,
    bps: Breakpoints,
    core1_on: bool,
    /// Core 1 is held in reset through the PSM.
    core1_held: bool,
    stop_on_wake: bool,
    probe: Probe,
}

/// Core 0 at the last backward branch. Coming back in the same state, with
/// memory and devices unchanged, means the loop repeats until something
/// happens, so whole iterations can be skipped.
struct Probe {
    r: [u32; 16],
    f: [u32; 4],
    epoch: u64,
    cycles: u64,
}

impl Rp2040 {
    /// `flash`, `sram` and `rom` must be `FLASH_SIZE`, `SRAM_SIZE` and
    /// `ROM_SIZE` bytes. An all-zero ROM leaves core 1 off.
    pub fn new(flash: &'static mut [u8], sram: &'static mut [u8], rom: &'static mut [u8]) -> Self {
        Self::new_variant(0, flash, sram, rom)
    }

    /// Variant 0 = RP2040 (Dual Cortex-M0+, 2 MB flash, 264 KB SRAM, 125 MHz),
    /// Variant 1 = RP2350 / Pico 2 (Dual Cortex-M33 + FPv5-SP FPU, 4 MB flash, 520 KB SRAM, 150 MHz).
    pub fn new_variant(variant: u32, flash: &'static mut [u8], sram: &'static mut [u8], rom: &'static mut [u8]) -> Self {
        let is_2350 = variant == 1;
        let (want_flash, want_sram, default_mhz) = if is_2350 {
            (FLASH_SIZE_2350, SRAM_SIZE_2350, DEFAULT_MHZ_2350)
        } else {
            (FLASH_SIZE, SRAM_SIZE, DEFAULT_MHZ)
        };
        assert!(flash.len() == want_flash && sram.len() == want_sram && rom.len() == ROM_SIZE);
        let mut bus = Rp2040Bus::new(flash, sram, rom);
        bus.is_rp2350 = is_2350;
        bus.default_mhz = default_mhz;
        bus.mhz = default_mhz;
        let cpu = if is_2350 {
            [Core::new_m33(), Core::new_m33()]
        } else {
            [Core::new_m0(), Core::new_m0()]
        };
        let mut m = Rp2040 {
            cpu,
            bus,
            bps: Breakpoints::new(),
            core1_on: false,
            core1_held: false,
            stop_on_wake: false,
            probe: Probe { r: [1; 16], f: [0; 4], epoch: 0, cycles: 0 },
        };
        m.power_on();
        m
    }

    fn power_on(&mut self) {
        self.bus.sram.fill(0);
        self.bus.wd_scratch = [0; 8];
        self.bus.wd_reason = 0;
        self.restart();
    }

    fn restart(&mut self) {
        self.bus.pads.now = self.cpu[0].cycles();
        self.bus.reset_peripherals();
        self.bus.core = 0;
        let s = self.bus.wd_scratch;
        let base = self.bus.boot_vector_base();
        self.cpu[0].reset(&mut self.bus, base);
        // watchdog_reboot(pc, sp, ..) leaves a start address in the scratch registers.
        if s[4] == 0xB007_C0D3 && s[5] ^ s[7] == 0u32.wrapping_sub(0xB007_C0D3) && s[7] != 0 {
            self.bus.wd_scratch[4] = 0;
            self.cpu[0].r_mut()[13] = s[6];
            self.cpu[0].r_mut()[15] = s[7] & !1;
        }
        self.core1_held = false;
        self.stop_on_wake = false;
        self.probe = Probe { r: [1; 16], f: [0; 4], epoch: 0, cycles: 0 };
        self.start_core1();
    }

    fn start_core1(&mut self) {
        self.core1_on = self.bus.rom[..4] != [0; 4] && self.bus.psm_off & (1 << 16) == 0;
        let cycles = self.cpu[0].cycles();
        self.cpu[1].set_cycles(cycles);
        if self.core1_on {
            self.bus.core = 1;
            self.cpu[1].reset(&mut self.bus, 0);
            self.bus.core = 0;
        }
    }

    /// Where a sleeping core `k` may jump to.
    fn idle_target(&self, k: usize, now: u64, end: u64) -> u64 {
        let mut to = end.min(self.bus.next_event).min(self.bus.pads.wake);
        if let Some(n) = self.cpu[k].cycles_until_systick() {
            to = to.min(now + n);
        }
        for p in &self.bus.pio {
            to = to.min(p.next_cycle());
        }
        if self.core1_on {
            let other = &self.cpu[1 - k];
            if !other.sleeping() {
                to = to.min(other.cycles().max(now) + 2);
            } else if let Some(n) = other.cycles_until_systick() {
                to = to.min(other.cycles() + n);
            }
        }
        to.max(now + 1)
    }
}

impl Machine for Rp2040 {
    fn reset(&mut self) {
        self.power_on();
    }

    fn run(&mut self, max_cycles: u64) -> Stop {
        let start = self.cpu[0].cycles();
        let end = start.saturating_add(max_cycles);
        self.bus.pads.poll(start);
        self.bus.stale = true;
        let mut first = true;
        while self.cpu[0].cycles() < end {
            // A core 1 asleep with nothing to wake it just follows core 0.
            let c1 = &self.cpu[1];
            let parked = self.core1_on
                && !self.bus.stale
                && c1.parked(self.bus.irq[1])
                && !self.cpu[0].sleeping();
            if parked {
                let behind = self.cpu[0].cycles().saturating_sub(self.cpu[1].cycles());
                self.cpu[1].advance_idle(behind);
            }
            let k = (self.core1_on && self.cpu[1].cycles() < self.cpu[0].cycles()) as usize;
            let now = self.cpu[k].cycles();
            if self.bus.pads.needs_poll(now) {
                self.bus.pads.poll(now);
                self.bus.epoch += 1;
            }
            if self.bus.pads.rx_waiting() {
                self.bus.pull_rx(now);
                self.bus.epoch += 1;
            }
            self.bus.pads.now = now;
            self.bus.core = k;
            let any_pio = self.bus.pio[0].active() || self.bus.pio[1].active() || self.bus.pio[2].active();
            if any_pio {
                self.bus.pio_tick(now);
            }
            if self.bus.stale {
                self.bus.refresh();
            }
            if now >= self.bus.next_event {
                self.bus.service(now);
                self.bus.epoch += 1;
            }
            if self.bus.dma.poked {
                self.bus.dma_run(now);
                self.bus.epoch += 1;
            }
            if self.bus.pads.any_changed {
                self.bus.pin_changes();
                self.bus.epoch += 1;
            }
            if self.bus.stale {
                self.bus.refresh();
            }
            let cpu = &mut self.cpu[k];
            cpu.set_irq_lines(self.bus.irq[k]);
            if self.bps.any() && !first && !cpu.sleeping() && self.bps.hit(cpu.r()[15]) {
                return Stop::Breakpoint;
            }
            first = false;
            let was_sleeping = cpu.sleeping();
            // Until a device is accessed nothing outside the core can change.
            let mut limit = now;
            if k == 0 && !self.bps.any() && !self.stop_on_wake && !any_pio {
                limit = end.min(self.bus.next_event).min(self.bus.pads.wake);
                if self.core1_on && !parked {
                    limit = limit.min(self.cpu[1].cycles());
                }
            }
            let cpu = &mut self.cpu[k];
            self.bus.touched = false;
            self.bus.until = NEVER;
            self.bus.until_at = 0;
            let probe = limit > now && (!self.core1_on || parked);
            let step = loop {
                let pc = cpu.r()[15];
                let r = cpu.step(&mut self.bus);
                let c_now = cpu.cycles();
                if probe && pc.wrapping_sub(cpu.r()[15]) < 512 && r == CoreStep::Ok {
                    let p = &mut self.probe;
                    if p.r == *cpu.r() && p.epoch == self.bus.epoch && p.f == cpu.fingerprint() {
                        let period = c_now - p.cycles;
                        let timer_to = if self.bus.until != NEVER && self.bus.until_at >= p.cycles && self.bus.until_at < c_now {
                            self.bus.until.saturating_add(c_now - 1 - self.bus.until_at)
                        } else {
                            self.bus.until
                        };
                        let mut to = limit.min(timer_to);
                        if let Some(n) = cpu.cycles_until_systick() {
                            to = to.min(c_now + n);
                        }
                        if to > c_now && period > 0 {
                            cpu.advance_idle((to - c_now) / period * period);
                        }
                    } else {
                        p.r = *cpu.r();
                        p.f = cpu.fingerprint();
                        p.epoch = self.bus.epoch;
                    }
                    p.cycles = cpu.cycles();
                    self.bus.until = NEVER;
                    self.bus.until_at = 0;
                }
                if r != CoreStep::Ok || self.bus.touched || self.bus.stale || self.bus.dma.poked || cpu.cycles() >= limit || cpu.sev() || cpu.reset_requested() {
                    break r;
                }
                self.bus.pads.now = cpu.cycles();
            };
            match step {
                CoreStep::Ok => {
                    if was_sleeping && k == 0 && self.stop_on_wake {
                        return Stop::Budget;
                    }
                }
                CoreStep::Sleeping => {
                    let now = self.cpu[k].cycles();
                    let to = self.idle_target(k, now, end);
                    self.cpu[k].advance_idle(to - now);
                }
                CoreStep::Bkpt => return Stop::Bkpt,
                CoreStep::Lockup => {
                    if k == 0 {
                        return Stop::Lockup;
                    }
                    self.core1_on = false;
                }
            }
            if self.cpu[k].sev() || self.bus.sio.sev {
                self.cpu[k].clear_sev();
                self.bus.sio.sev = false;
                self.cpu[0].set_event();
                self.cpu[1].set_event();
            }
            let off = self.bus.psm_off & (1 << 16) != 0;
            if off != self.core1_held {
                self.core1_held = off;
                self.start_core1();
            }
            if self.cpu[k].reset_requested() || self.bus.reset_request {
                if self.cpu[k].reset_requested() {
                    self.bus.wd_reason = 0;
                }
                self.restart();
                return Stop::Reset;
            }
        }
        self.bus.pads.now = self.cpu[0].cycles();
        Stop::Budget
    }

    fn step(&mut self) -> Stop {
        if !self.cpu[0].sleeping() {
            return self.run(1);
        }
        self.stop_on_wake = true;
        let stop = self.run(self.bus.mhz * 1_000_000);
        self.stop_on_wake = false;
        stop
    }

    fn cycles(&self) -> u64 {
        self.cpu[0].cycles()
    }
    fn clock_hz(&self) -> u32 {
        self.bus.mhz as u32 * 1_000_000
    }
    fn time_us(&self) -> f64 {
        let b = &self.bus;
        let c = self.cpu[0].cycles();
        b.mhz_us as f64 + (c - b.mhz_cycle.min(c)) as f64 / b.mhz as f64
    }
    fn pads(&mut self) -> &mut Pads {
        &mut self.bus.pads
    }
    fn breakpoints(&mut self) -> &mut Breakpoints {
        &mut self.bps
    }

    /// 0..=12 r0-r12, 13 sp, 14 lr, 15 pc, 16 xpsr, 17 primask, 18 msp, 19 psp,
    /// 20 control, then the same for core 1 (21..=41), then RP2350 FPv5-SP
    /// s0..s31 (42..=73) and fpscr (74).
    fn reg(&self, id: u32) -> u64 {
        if id >= 42 {
            return (match id {
                42..=73 => self.cpu[0].fpu_s((id - 42) as usize),
                74 => self.cpu[0].fpscr(),
                _ => 0,
            }) as u64;
        }
        let cpu = &self.cpu[(id >= 21) as usize];
        (match id % 21 {
            r @ 0..=15 => cpu.r()[r as usize],
            16 => cpu.xpsr(),
            17 => cpu.primask() as u32,
            18 => cpu.msp(),
            19 => cpu.psp(),
            _ => cpu.control(),
        }) as u64
    }

    fn peek32(&mut self, addr: u32) -> u32 {
        if addr >= 0xE000_0000 { self.cpu[0].scs_peek(addr & !3) } else { self.bus.peek32(addr) }
    }

    fn stat(&self, id: u32) -> u32 {
        match id {
            0 => self.cpu[0].sleeping() as u32,
            1 => self.cpu[0].locked() as u32,
            2 => self.cpu[0].fault_pc(),
            3 => self.bus.unimpl_count,
            4 => self.bus.unimpl_last,
            _ => 0,
        }
    }

    fn spi_slave_xfer(&mut self, bus: u32, mosi: u32, bits: u32) -> u32 {
        let Some(s) = self.bus.spi.get_mut(bus as usize) else { return 0xFFFF_FFFF };
        let r = s.slave_xfer(mosi, bits);
        self.bus.stale = true;
        self.bus.epoch += 1;
        r
    }

    fn i2c_slave_op(&mut self, bus: u32, op: u32, arg: u32) -> u32 {
        let Some(i2c) = self.bus.i2c.get_mut(bus as usize) else { return 0xFFFF_FFFF };
        let r = i2c.slave_op(op, arg);
        self.bus.stale = true;
        self.bus.epoch += 1;
        r
    }
}

#[cfg(test)]
mod tests;
