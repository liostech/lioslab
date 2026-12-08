//! Memories, peripheral dispatch and interrupt sources: everything around the
//! CPU cores.

use crate::cam::{Cam, CAM_GDMA_PERI, CAM_INTR_SRC, DMA_CHUNK_CYCLES};
use crate::flash::Flash;
use crate::gpio::{Gpio, Signal};
use crate::i2c::I2c;
use crate::i2s::{I2s, MAX_DMA_BUF};
use crate::ledc::Ledc;
use crate::rmt::Rmt;
use crate::aes::{self, Aes};
use crate::rsa;
use crate::sha::Sha;
use crate::spi::{self, Spi};
use crate::timer::{Group, Systimer};
use crate::uart::{Uart, UsbSerial};
use crate::{Chip, USB_UART};
use lio_core::*;

/// 4 KB peripheral blocks, numbered from the start of the peripheral region.
pub const BLOCKS: usize = 0xE0;

pub struct Mem {
    pub flash: &'static mut [u8],
    pub rom: &'static [u8],
    pub ram: &'static mut [u8],
    /// RTC fast and slow memory.
    pub rtc: &'static mut [u8],
    /// External PSRAM (may be empty).
    pub psram: &'static mut [u8],
}

/// Interrupt source numbers that differ per chip.
struct Src {
    gpio: usize,
    spi2: usize,
    uart0: usize,
    ledc: usize,
    rmt: usize,
    i2c0: usize,
    tg0: usize,
    tg1: usize,
    systimer: usize,
    from_cpu: usize,
    usb: usize,
    adc: usize,
    rsa: usize,
    aes: usize,
    i2s0: usize,
    dma_in: usize,
    dma_out: usize,
}

const fn src(chip: Chip) -> Src {
    match chip {
        Chip::Esp32 => Src {
            gpio: 22, spi2: 30, uart0: 34, ledc: 43, rmt: 47, i2c0: 49, tg0: 14, tg1: 18,
            systimer: 0, from_cpu: 24, usb: 0, adc: 0, rsa: 51, aes: 0,
            i2s0: 32, dma_in: 0, dma_out: 0,
        },
        Chip::C3 => Src {
            gpio: 16, spi2: 19, uart0: 21, ledc: 23, rmt: 28, i2c0: 29, tg0: 32, tg1: 34,
            systimer: 37, from_cpu: 50, usb: 26, adc: 43, rsa: 47, aes: 48,
            i2s0: 20, dma_in: 44, dma_out: 44,
        },
        Chip::S3 => Src {
            gpio: 16, spi2: 21, uart0: 27, ledc: 35, rmt: 40, i2c0: 42, tg0: 50, tg1: 53,
            systimer: 57, from_cpu: 79, usb: 96, adc: 65, rsa: 76, aes: 77,
            i2s0: 44, dma_in: 66, dma_out: 71,
        },
    }
}

pub struct Sys {
    pub chip: Chip,
    pub mem: Mem,
    pub pads: Pads,
    /// Plain storage for every register without behaviour.
    regs: &'static mut [u32],
    pub gpio: Gpio,
    uart: [Uart; 3],
    usb: UsbSerial,
    tg: [Group; 2],
    systimer: Systimer,
    i2c: [I2c; 2],
    i2s: [I2s; 2],
    cam: Cam,
    spi: [Spi; 2],
    flash_ctl: Flash,
    ledc: Ledc,
    rmt: Rmt,
    sha: Sha,
    /// The ESP32 has an engine each for SHA-1, SHA-256 and the long ones.
    sha_state: [[u32; 16]; 3],
    sha_mem: bool,
    aes_state: u32,
    aes_int: bool,
    rsa_int: bool,
    pub analog: crate::radio::Analog,
    pub mac: crate::radio::Mac,
    /// See firmware/lib/lioslab_bt.c.
    bt: lio_core::hci::Hci,
    adc_raw: u32,
    adc_val: u32,
    rng: u32,
    rtc_latch: u64,
    rtc_base: u64,
    pub sleep_active: bool,
    pub sleep_deep: bool,
    pub sleep_until: u64,
    sleep_pin_levels: u64,
    sleep_wakeup_cause: u32,
    sleep_int_raw: u32,
    pub now: u64,
    /// Core issuing the current access.
    pub core: usize,
    next_event: u64,
    stale: bool,
    /// Interrupt source levels, per core (only GPIO differs between cores).
    pub sources: [[u32; 4]; 2],
    pub sources_changed: bool,
    pub reset: Option<u32>,
    pub reset_cause: u32,
    /// The second core of ESP32/S3 may run.
    pub core1_on: bool,
    pub core1_entry: u32,
    /// Clock of the cores, see `Gear`.
    pub ratio: u32,
    pub unmodelled: u32,
    pub last_unmodelled: u32,
    /// Data of the cache MMU tables, one entry per 64 KB page.
    pub mmu: [u32; 512],
    pub mmu1: [u32; 512],
    /// Host address of the 64 KB page instructions are being fetched from,
    /// per core, and the guest page it belongs to.
    pub ipage: [u32; 2],
    pub iptr: [*const u8; 2],
}

impl Sys {
    pub fn new(chip: Chip, mem: Mem, regs: &'static mut [u32]) -> Self {
        const UART: Uart = Uart::new();
        Sys {
            chip,
            mem,
            pads: Pads::new(chip.pins(), 3300, 3600),
            regs,
            gpio: Gpio::new(),
            uart: [UART; 3],
            usb: UsbSerial::new(),
            tg: [const { Group::new() }; 2],
            systimer: Systimer::new(),
            i2c: [const { I2c::new() }; 2],
            i2s: [const { I2s::new() }; 2],
            cam: Cam::new(),
            spi: [const { Spi::new() }; 2],
            flash_ctl: Flash::new(),
            ledc: Ledc::new(),
            rmt: Rmt::new(),
            sha: Sha::new(),
            sha_state: [[0; 16]; 3],
            sha_mem: false,
            aes_state: 0,
            aes_int: false,
            rsa_int: false,
            analog: crate::radio::Analog::new(),
            mac: crate::radio::Mac::new(),
            bt: lio_core::hci::Hci::new(),
            adc_raw: 0,
            adc_val: 0,
            rng: 0x1234_5678,
            rtc_latch: 0,
            rtc_base: 0,
            sleep_active: false,
            sleep_deep: false,
            sleep_until: u64::MAX,
            sleep_pin_levels: 0,
            sleep_wakeup_cause: 0,
            sleep_int_raw: 0,
            now: 0,
            core: 0,
            next_event: 0,
            stale: true,
            sources: [[0; 4]; 2],
            sources_changed: true,
            reset: None,
            reset_cause: 1,
            core1_on: false,
            core1_entry: 0,
            ratio: 1 << 16,
            unmodelled: 0,
            last_unmodelled: 0,
            mmu: [0; 512],
            mmu1: [0; 512],
            ipage: [u32::MAX; 2],
            iptr: [core::ptr::null(); 2],
        }
    }

    /// Reset the peripherals. `cause` is what the firmware will read back.
    pub fn reset_periph(&mut self, cause: u32) {
        let keep: [u32; 8] = core::array::from_fn(|i| self.rtc_store(i));
        self.regs.fill(0);
        self.reset_cause = cause;
        let (pin, bit) = self.chip.boot_pin();
        let strap_low = match cause {
            1 if self.pads.held_low(pin) => bit,
            1 => 0,
            _ => self.gpio.strap_low,
        };
        self.gpio.reset(self.chip);
        self.gpio.strap_low = strap_low;
        self.uart = [const { Uart::new() }; 3];
        self.usb = UsbSerial::new();
        self.tg = [const { Group::new() }; 2];
        self.systimer = Systimer::new();
        self.i2c = [const { I2c::new() }; 2];
        self.i2s = [const { I2s::new() }; 2];
        self.cam.reset_keep_frame();
        self.spi = [const { Spi::new() }; 2];
        self.flash_ctl = Flash::new();
        self.ledc = Ledc::new();
        self.rmt = Rmt::new();
        self.sha = Sha::new();
        (self.aes_state, self.aes_int, self.rsa_int) = (0, false, false);
        self.adc_raw = 0;
        self.mmu = [self.chip.mmu_invalid(); 512];
        self.mmu1 = [self.chip.mmu_invalid(); 512];
        self.ipage = [u32::MAX; 2];
        self.mac_reset();
        let host = self.pads.host;
        self.bt.reset(&host);
        let keep_cause = if cause == 5 { self.sleep_wakeup_cause } else { 0 };
        self.sleep_active = false;
        self.sleep_deep = false;
        self.sleep_until = u64::MAX;
        self.sleep_wakeup_cause = keep_cause;
        self.sleep_int_raw = 0;
        self.reset = None;
        self.core1_on = false;
        self.sources_changed = true;
        self.stale = true;
        self.defaults();
        if cause != 1 {
            for (i, v) in keep.iter().enumerate() {
                *self.rtc_store_mut(i) = *v;
            }
        } else {
            self.mem.rtc.fill(0);
            self.mem.psram.fill(0);
        }
        self.sync();
    }

    fn rtc_store_word(&self, i: usize) -> usize {
        // STORE0-3, then STORE4-7, in the RTC controller block.
        let off = match (self.chip, i < 4) {
            (Chip::Esp32, true) => 0x4C + i * 4,
            (Chip::Esp32, false) => 0xB0 + (i - 4) * 4,
            (Chip::C3, true) => 0x50 + i * 4,
            (Chip::C3, false) => 0xB8 + (i - 4) * 4,
            (Chip::S3, true) => 0x50 + i * 4,
            (Chip::S3, false) => 0xC0 + (i - 4) * 4,
        };
        (0x8000 + off) / 4
    }
    fn rtc_store(&self, i: usize) -> u32 {
        self.regs[self.rtc_store_word(i)]
    }
    fn rtc_store_mut(&mut self, i: usize) -> &mut u32 {
        let w = self.rtc_store_word(i);
        &mut self.regs[w]
    }

    /// Reset values of registers the boot code looks at.
    fn defaults(&mut self) {
        let mac: [u8; 6] = [0x24, 0x0A, 0xC4, 0x00, 0x01, 0x10];
        let lo = u32::from_be_bytes([mac[2], mac[3], mac[4], mac[5]]);
        let hi = (mac[0] as u32) << 8 | mac[1] as u32;
        match self.chip {
            Chip::Esp32 => {
                let crc = crc8(&mac);
                let e = 0x1A000 / 4;
                self.regs[e + 1] = lo;
                self.regs[e + 2] = hi | (crc as u32) << 16;
                // Revision 3 silicon with two cores.
                self.regs[e + 3] = 1 << 15;
                self.regs[e + 5] = 1 << 20;
                self.regs[0x2607C / 4] = 1 << 31;
                // DPORT: both CPU cache blocks idle.
                self.regs[0xC0000 / 4 + 0x3C / 4] = 0x8E6;
            }
            Chip::C3 | Chip::S3 => {
                let e = if self.chip == Chip::C3 { 0x8800 / 4 } else { 0x7000 / 4 };
                self.regs[e + 0x44 / 4] = lo;
                self.regs[e + 0x48 / 4] = hi;
                // Wafer revision v0.4 (C3) or v0.2 (S3).
                self.regs[e + 0x50 / 4] = if self.chip == Chip::C3 { 4 } else { 2 } << 18;
            }
        }
        // PSRAM/flash clocks etc. read back as written; RTC runs from XTAL.
        // SPI_USER of the flash controllers: commands have an opcode, until
        // told otherwise.
        let user = if self.chip == Chip::Esp32 { 0x1C } else { 0x18 };
        for n in [0x2000, 0x3000] {
            self.regs[(n + user) / 4] = 1 << 31;
        }
        if self.chip == Chip::C3 {
            // SYSTEM_SYSCLK_CONF: XTAL 40 MHz.
            self.regs[0xC0058 / 4] = 40 << 12 | 1;
            self.regs[0xC0008 / 4] = 1 << 2;
        }
        if self.chip == Chip::S3 {
            self.regs[0xC0060 / 4] = 40 << 12 | 1;
            self.regs[0xC0010 / 4] = 1 << 2;
        }
    }

    // ------------------------------------------------------------ time

    /// RTC slow clock ticks since power-on.
    fn rtc_time(&self) -> u64 {
        self.rtc_base + (self.now as u128 * self.chip.slow_hz() as u128 / self.chip.hz() as u128) as u64
    }

    /// What the cores run at.
    fn core_hz(&self) -> u64 {
        let reg = |a: usize| self.regs[a / 4];
        let (select, divide, period) = match self.chip {
            Chip::Esp32 => (reg(0x8070) >> 27, reg(0x66000), reg(0xC003C)),
            Chip::C3 => (reg(0xC0058) >> 10, reg(0xC0058), reg(0xC0008)),
            Chip::S3 => (reg(0xC0060) >> 10, reg(0xC0060), reg(0xC0010)),
        };
        let divide = (divide & 0x3FF) as u64 + 1;
        match select & 3 {
            0 => 40_000_000 / divide,
            1 => [80_000_000, 160_000_000, 240_000_000, 240_000_000][(period & 3) as usize],
            2 => if self.chip == Chip::Esp32 { 8_000_000 } else { 17_500_000 / divide },
            _ => self.chip.hz(),
        }
    }

    pub fn next_event(&self) -> u64 {
        self.next_event
    }

    /// Does anything outside the CPU need attention before the next instruction?
    #[inline]
    pub fn due(&self, now: u64) -> bool {
        self.stale || now >= self.next_event
    }

    #[inline]
    pub fn attention(&self) -> bool {
        self.stale
    }

    pub fn touch(&mut self) {
        self.stale = true;
    }

    /// Deliver host input and bring the peripherals up to `now`.
    pub fn prepare(&mut self, now: u64) {
        self.now = now;
        if self.pads.needs_poll(now) {
            self.pads.poll(now);
        }
        self.pads.now = now;
        self.sync();
        if self.pads.any_changed {
            self.pin_changes();
            self.sync();
        }
        if self.pads.rx_waiting() {
            self.pull_rx();
        }
        self.next_event = self.next_event.min(self.pads.wake);
    }

    /// Bring peripherals up to `self.now` and recompute pads and interrupts.
    pub fn sync(&mut self) {
        let (now, chip) = (self.now, self.chip);
        self.stale = false;
        self.ratio = lio_core::gear::Gear::ratio_of(chip.hz(), self.core_hz().min(chip.hz()));
        for n in 0..chip.uarts() {
            self.uart[n].service(n as u32, now, chip, &mut self.pads);
        }
        self.tg[0].service(now, chip);
        self.tg[1].service(now, chip);
        if chip != Chip::Esp32 {
            self.systimer.service(now, chip);
        }
        for i in 0..2 {
            self.i2c[i].service(now);
            self.spi[i].service(now, chip);
        }
        self.ledc.service(now, chip);
        self.rmt.service(now, chip);
        self.i2s_service();
        self.cam_service();
        self.mac_service();
        self.refresh_pads();
        let mut next = u64::MAX;
        for n in 0..chip.uarts() {
            next = next.min(self.uart[n].next_event());
        }
        next = next.min(self.tg[0].next_event(chip)).min(self.tg[1].next_event(chip));
        if chip != Chip::Esp32 {
            next = next.min(self.systimer.next_event(chip));
        }
        for i in 0..2 {
            next = next.min(self.i2c[i].next_event()).min(self.spi[i].next_event()).min(self.i2s[i].next_event());
        }
        self.next_event = next
            .min(self.cam.next_event())
            .min(self.ledc.next_event())
            .min(self.rmt.next_event())
            .min(self.mac.next_event())
            .min(self.sleep_until);
        self.refresh_sources();
    }

    fn signal_state(&self, sig: u32) -> Signal {
        let chip = self.chip;
        if sig == chip.gpio_sig() {
            return Signal::Gpio;
        }
        let led = |n: u32| {
            let d = if self.ledc.fast(n as usize, chip) { self.ledc.duty(n as usize, chip) } else { 0 };
            Signal::Level(self.ledc.level(n as usize), d)
        };
        match chip {
            Chip::C3 => match sig {
                6 | 7 | 9 | 10 => Signal::Level(true, 0),
                13..=17 => Signal::Level(false, 0),
                45..=50 => led(sig - 45),
                51 | 52 => Signal::Level(self.rmt.level(sig as usize - 51), 0),
                53 | 54 => Signal::OpenDrain,
                63..=67 => Signal::Level(false, 0),
                68..=73 => Signal::Level(true, 0),
                _ => Signal::Unknown,
            },
            Chip::S3 => match sig {
                12..=20 => Signal::Level(true, 0),
                22..=34 => Signal::Level(false, 0),
                73..=80 => led(sig - 73),
                81..=84 => Signal::Level(self.rmt.level(sig as usize - 81), 0),
                89..=92 => Signal::OpenDrain,
                101..=109 | 66..=68 => Signal::Level(false, 0),
                110..=115 | 71 | 72 => Signal::Level(true, 0),
                _ => Signal::Unknown,
            },
            Chip::Esp32 => match sig {
                14 | 15 | 17 | 18 | 198 | 199 => Signal::Level(true, 0),
                23..=26 | 110..=113 | 140 | 163..=168 | 189 => Signal::Level(false, 0),
                71..=86 => led(sig - 71),
                87..=94 => Signal::Level(self.rmt.level(sig as usize - 87), 0),
                29 | 30 | 95 | 96 => Signal::OpenDrain,
                8..=10 | 63..=65 => Signal::Level(false, 0),
                11 | 61 | 62 | 68..=70 => Signal::Level(true, 0),
                _ => Signal::Unknown,
            },
        }
    }

    fn refresh_pads(&mut self) {
        let chip = self.chip;
        if self.ledc.dirty | self.rmt.dirty != 0 {
            for n in 0..chip.pins() {
                let (base_l, count_l, base_r, count_r) = match chip {
                    Chip::C3 => (45, 6, 51, 2),
                    Chip::S3 => (73, 8, 81, 4),
                    Chip::Esp32 => (71, 16, 87, 8),
                };
                if let Some(s) = self.gpio.signal(n, chip) {
                    let hit = |base: u32, count: u32, bits: u32| {
                        s >= base && s < base + count && bits >> (s - base) & 1 != 0
                    };
                    if hit(base_l, count_l, self.ledc.dirty) || hit(base_r, count_r, self.rmt.dirty) {
                        self.gpio.dirty |= 1 << n;
                    }
                }
            }
            self.ledc.dirty = 0;
            self.rmt.dirty = 0;
        }
        self.pads.now = self.now;
        let mut d = core::mem::take(&mut self.gpio.dirty);
        while d != 0 {
            let n = d.trailing_zeros() as usize;
            d &= d - 1;
            if n >= chip.pins() {
                break;
            }
            let sig = self.gpio.signal(n, chip).map(|s| (s, self.signal_state(s)));
            let mut cfg = self.gpio.cfg(n, chip, sig);
            if chip == Chip::Esp32 {
                if let Some(p) = self.rtc_pull(n) {
                    cfg.pull = p;
                }
            }
            self.pads.set(n, cfg);
        }
    }

    /// ESP32 RTC-capable pads take their pulls from the RTC IO block.
    fn rtc_pull(&self, n: usize) -> Option<u8> {
        let (off, up) = match n {
            4 => (0x94, 27),
            0 => (0x98, 27),
            2 => (0x9C, 27),
            15 => (0xA0, 27),
            13 => (0xA4, 27),
            12 => (0xA8, 27),
            14 => (0xAC, 27),
            27 => (0xB0, 27),
            25 => (0x84, 27),
            26 => (0x88, 27),
            33 => (0x8C, 27),
            32 => (0x8C, 22),
            _ => return None,
        };
        let v = self.regs[(0x8400 + off) / 4];
        Some(if v >> up & 1 != 0 {
            PULL_UP
        } else if v >> (up + 1) & 1 != 0 {
            PULL_DOWN
        } else {
            match self.gpio.mux[n] >> 7 & 3 {
                0 => PULL_NONE,
                1 => PULL_DOWN,
                _ => PULL_UP,
            }
        })
    }

    pub fn inputs(&self) -> u64 {
        self.pads.mask(0) as u64 | (self.pads.mask(32) as u64) << 32
    }

    /// Pads changed level: latch GPIO interrupts.
    pub fn pin_changes(&mut self) {
        let c = self.pads.take_changed();
        let changed = c[0] as u64 | (c[1] as u64) << 32;
        let levels = self.inputs();
        self.gpio.inputs(changed, levels, self.chip.pins());
        self.stale = true;
    }

    fn refresh_sources(&mut self) {
        let chip = self.chip;
        let s = src(chip);
        let mut b = [0u32; 4];
        let mut put = |n: usize, on: bool| {
            if on {
                b[n / 32] |= 1 << (n % 32);
            }
        };
        for n in 0..chip.uarts() {
            put(s.uart0 + n, self.uart[n].irq(chip));
        }
        put(s.tg0, self.tg[0].irq(0));
        put(s.tg1, self.tg[1].irq(0));
        if chip != Chip::C3 {
            put(s.tg0 + 1, self.tg[0].irq(1));
            put(s.tg1 + 1, self.tg[1].irq(1));
        }
        if chip == Chip::Esp32 {
            put(s.tg0 + 3, self.tg[0].irq(2));
            put(s.tg1 + 3, self.tg[1].irq(2));
        } else {
            for i in 0..3 {
                put(s.systimer + i, self.systimer.irq(i));
            }
            put(s.usb, self.usb.irq());
            put(s.adc, self.adc_raw & self.regs[0x40040 / 4] != 0);
            put(s.aes, self.aes_int && self.regs[0x3A0B0 / 4] & 1 != 0);
        }
        for i in 0..if chip == Chip::C3 { 1 } else { 2 } {
            put(s.i2c0 + i, self.i2c[i].irq());
            put(s.spi2 + i, self.spi[i].irq(chip));
            put(s.i2s0 + i, self.i2s[i].irq());
        }
        if chip == Chip::S3 {
            put(CAM_INTR_SRC, self.cam.irq());
            for ch in 0..5 {
                let b = 0xC0 * ch;
                put(s.dma_in + ch, self.regs[(0x3F008 + b) / 4] & self.regs[(0x3F010 + b) / 4] != 0);
                put(s.dma_out + ch, self.regs[(0x3F068 + b) / 4] & self.regs[(0x3F070 + b) / 4] != 0);
            }
        } else if chip == Chip::C3 {
            for ch in 0..3 {
                let b = 0x10 * ch;
                put(s.dma_in + ch, self.regs[(0x3F000 + b) / 4] & self.regs[(0x3F008 + b) / 4] != 0);
            }
        }
        put(s.rsa, self.rsa_int && (chip == Chip::Esp32 || self.regs[0x3C82C / 4] & 1 != 0));
        put(0, self.mac.irq());
        put(s.ledc, self.ledc.irq(chip));
        put(s.rmt, self.rmt.irq(chip));
        let cpu_reg = match chip {
            Chip::Esp32 => 0xC00DC,
            Chip::C3 => 0xC0028,
            Chip::S3 => 0xC0030,
        } / 4;
        for i in 0..4 {
            put(s.from_cpu + i, self.regs[cpu_reg + i] & 1 != 0);
        }
        let mut out = [b, b];
        for (core, o) in out.iter_mut().enumerate() {
            if self.gpio.pending(core, chip) != 0 {
                o[s.gpio / 32] |= 1 << (s.gpio % 32);
            }
        }
        if out != self.sources {
            self.sources = out;
            self.sources_changed = true;
        }
    }

    /// Raw storage of a register (interrupt matrix and the like).
    pub fn reg(&self, blk: usize, off: usize) -> u32 {
        self.regs[(blk << 12 | off) / 4]
    }
    pub fn set_reg(&mut self, blk: usize, off: usize, v: u32) {
        self.regs[(blk << 12 | off) / 4] = v;
    }

    /// Inbound serial bytes: the mailbox is one queue for all UARTs.
    pub fn pull_rx(&mut self) {
        let tail = self.pads.mail.rx_tail as usize % RX_CAP;
        let n = (self.pads.mail.rx[tail] >> 8) as usize;
        if n < self.chip.uarts() {
            if !self.uart[n].rx_ready(self.now) {
                // Come back when the line is free again.
                if self.uart[n].can_rx() {
                    self.next_event = self.next_event.min(self.uart[n].rx_time());
                }
                return;
            }
            if let Some((_, b)) = self.pads.rx_pop() {
                self.uart[n].push_rx(b, self.now, self.chip);
            }
        } else if n == USB_UART && self.chip != Chip::Esp32 {
            if !self.usb.can_rx() {
                return;
            }
            if let Some((_, b)) = self.pads.rx_pop() {
                self.usb.push_rx(b);
            }
        } else {
            self.pads.rx_pop();
        }
        self.stale = true;
    }

    // ------------------------------------------------------------ registers

    fn adc_sample(&mut self, pin: Option<usize>) -> u32 {
        let mv = pin.map_or(0, |p| self.pads.millivolts(p)) as u32;
        (mv * 4095 / 3300).min(4095)
    }

    pub fn io_read(&mut self, addr: u32, blk: usize, off: usize, peek: bool) -> u32 {
        let chip = self.chip;
        let w = (blk << 12 | off) / 4;
        match (blk, chip) {
            (0x00, _) => self.uart[0].read(off, chip, peek),
            (0x10, _) => self.uart[1].read(off, chip, peek),
            (0x2E, Chip::Esp32 | Chip::S3) => self.uart[2].read(off, chip, peek),
            (0x04, _) if off < 0xF00 => {
                let inp = self.inputs();
                self.gpio.read(off, chip, inp).unwrap_or(self.regs[w])
            }
            (0x09, _) => match Gpio::mux_pin(chip, off) {
                Some(n) => self.gpio.mux[n],
                None => self.regs[w],
            },
            (0x13, _) => self.i2c[0].read(off, peek),
            (0x27, Chip::Esp32 | Chip::S3) => self.i2c[1].read(off, peek),
            (0x0F, _) => self.i2s[0].read(off, chip),
            (0x2D, Chip::Esp32 | Chip::S3) => self.i2s[1].read(off, chip),
            (0x16, _) => self.rmt.read(off, chip),
            (0x19, _) => self.ledc.read(off, chip),
            (0x1F, _) => self.tg[0].read(off, chip),
            (0x20, _) => self.tg[1].read(off, chip),
            (0x23, Chip::C3 | Chip::S3) => self.systimer.read(off),
            // SDIO slave, which the boot loader listens on too: its queues are parked.
            (0x18, Chip::Esp32) if off == 0x3C || off == 0x40 => self.regs[w] | 1 << 31,
            (0x24, _) => self.spi[0].read(off, chip),
            (0x25, Chip::Esp32 | Chip::S3) => self.spi[1].read(off, chip),
            (0x02 | 0x03, _) if off == 0 => 0,
            (0x08, _) if off < 0x400 => self.rtc_read(off),
            (0x08, Chip::Esp32 | Chip::S3) if off >= 0x800 && off < 0xC00 => self.sens_read(off - 0x800),
            (0x38, Chip::S3) | (0x43, Chip::C3) => {
                self.stale |= !peek && off == 0;
                self.usb.read(off, peek)
            }
            (0x40, Chip::C3 | Chip::S3) => match off {
                0x2C => self.adc_val,
                0x30 => self.adc_val,
                0x44 => self.adc_raw,
                0x48 => self.adc_raw & self.regs[0x40040 / 4],
                _ => self.regs[w],
            },
            (0x3B, Chip::C3 | Chip::S3) | (0xC3, Chip::Esp32) => self.sha_read(off),
            (0x3A, Chip::C3 | Chip::S3) | (0xC1, Chip::Esp32) => self.aes_read(w, off),
            (0x3C, Chip::C3 | Chip::S3) | (0xC2, Chip::Esp32) => self.rsa_read(w, off),
            (0x3F, Chip::C3 | Chip::S3) => self.gdma_read(off),
            (0x41, Chip::S3) => self.cam.read(off),
            // eFuse controller: commands finish at once.
            // (the ESP32 ROM wants to see one being busy first).
            (0x1A, Chip::Esp32) if off == 0x104 => {
                if peek { self.regs[w] } else { core::mem::take(&mut self.regs[w]) }
            }
            (0x07, Chip::S3) if off == 0x1D4 => 0,
            (0x08, Chip::C3) if off == 0x9D4 => 0,
            // Hardware random number generators.
            (0x26, Chip::C3) if off == 0xB0 => self.random(),
            (0x35, Chip::S3) if off == 0x7C => self.random(),
            (0x35, Chip::Esp32) if off == 0x144 => self.random(),
            // Not on the chip: the way to the emulated Bluetooth controller.
            (0x32, _) => match off {
                0 => 0x4C49_4F42,
                4 if !peek => {
                    let host = self.pads.host;
                    self.bt.pull(&host).map_or(0, |b| b as u32 | 0x100)
                }
                _ => 0,
            },
            (0x06 | 0x0E | 0x33..=0x35, _) => {
                self.radio_read(blk, off).unwrap_or(self.regs[w])
            }
            (0xC4, Chip::C3 | Chip::S3) => self.extmem_read(off),
            (0xC5, Chip::C3 | Chip::S3) => self.mmu[(off / 4) & 511],
            (0xD0, Chip::Esp32) => self.mmu[(off / 4) & 511],
            (0xD2, Chip::Esp32) => self.mmu1[(off / 4) & 511],
            (0xC0, Chip::Esp32) => self.dport_read(off),
            // RTC fast memory CRC finishes immediately.
            (0xC0, Chip::C3) if off == 0x48 => self.regs[w] | 1 << 31,
            (0xC0, Chip::S3) if off == 0x50 => self.regs[w] | 1 << 31,
            _ => {
                if w < self.regs.len() {
                    self.regs[w]
                } else {
                    self.unmodelled += 1;
                    self.last_unmodelled = addr;
                    0
                }
            }
        }
    }

    pub fn io_write(&mut self, addr: u32, blk: usize, off: usize, val: u32) {
        let (chip, now) = (self.chip, self.now);
        self.pads.now = now;
        // The busiest registers of all need no general update.
        match (blk, off) {
            (0x23, 0x04 | 0x08) if chip != Chip::Esp32 => return self.systimer.write(off, val, now, chip),
            (0x04, 0x04..=0x34) => {
                self.gpio.write(off, val, chip);
                self.refresh_pads();
                self.stale |= self.pads.any_changed || self.pads.attn;
                return;
            }
            (0x1F | 0x20, 0x0C | 0x30 | 0x80) => {
                return self.tg[blk - 0x1F].write(off, val, now, chip);
            }
            _ => {}
        }
        self.stale = true;
        let w = (blk << 12 | off) / 4;
        if w >= self.regs.len() {
            self.unmodelled += 1;
            self.last_unmodelled = addr;
            return;
        }
        match (blk, chip) {
            (0x00, _) => self.uart[0].write(off, val, now, chip),
            (0x10, _) => self.uart[1].write(off, val, now, chip),
            (0x2E, Chip::Esp32 | Chip::S3) => self.uart[2].write(off, val, now, chip),
            (0x04, _) if off < 0xF00 => {
                self.regs[w] = val;
                self.gpio.write(off, val, chip);
                // Output edges must not be batched together.
                self.refresh_pads();
            }
            (0x09, _) => match Gpio::mux_pin(chip, off) {
                Some(n) => {
                    self.gpio.mux[n] = val;
                    self.gpio.dirty |= 1 << n;
                }
                None => self.regs[w] = val,
            },
            (0x13, _) => self.i2c[0].write(off, val, 0, now, chip, &mut self.pads),
            (0x27, Chip::Esp32 | Chip::S3) => self.i2c[1].write(off, val, 1, now, chip, &mut self.pads),
            (0x0F, _) => self.i2s_write(0, off, val),
            (0x2D, Chip::Esp32 | Chip::S3) => self.i2s_write(1, off, val),
            (0x16, _) => self.rmt.write(off, val, now, chip),
            (0x19, _) => self.ledc.write(off, val, now, chip),
            (0x1F, _) => self.tg[0].write(off, val, now, chip),
            (0x20, _) => self.tg[1].write(off, val, now, chip),
            (0x23, Chip::C3 | Chip::S3) => self.systimer.write(off, val, now, chip),
            (0x24, _) => self.spi_write(0, off, val),
            (0x25, Chip::Esp32 | Chip::S3) => self.spi_write(1, off, val),
            (0x02 | 0x03, _) if off == 0 => {
                let base = (blk << 12) / 4;
                self.flash_ctl.start(&mut self.regs[base..base + 256], val, chip, self.mem.flash, self.mem.psram);
            }
            (0x08, _) if off < 0x400 => self.rtc_write(off, val),
            (0x08, Chip::Esp32 | Chip::S3) if off >= 0x800 && off < 0xC00 => {
                self.regs[w] = val;
                self.sens_write(off - 0x800, val);
            }
            (0x08, Chip::Esp32) if off >= 0x400 => {
                self.regs[w] = val;
                self.gpio.dirty = u64::MAX;
            }
            (0x38, Chip::S3) | (0x43, Chip::C3) => self.usb.write(off, val, &mut self.pads),
            (0x40, Chip::C3 | Chip::S3) => {
                self.regs[w] = val;
                match off {
                    0x20 if val & 1 << 29 != 0 => {
                        let ch = (val >> 25 & 7) as usize;
                        let pin = if val >> 31 != 0 { (ch < 5).then_some(ch) } else { Some(5) };
                        self.adc_val = self.adc_sample(pin);
                        self.adc_raw |= if val >> 31 != 0 { 1 << 31 } else { 1 << 30 };
                    }
                    0x4C => self.adc_raw &= !val,
                    _ => {}
                }
            }
            (0x32, _) => {
                if off == 4 {
                    let host = self.pads.host;
                    self.bt.put(val as u8, 0, &host);
                }
            }
            (0x33..=0x35, _) => {
                self.regs[w] = val;
                self.mac_write(blk << 12 | off, val);
            }
            (0x0E, _) => {
                self.regs[w] = val;
                self.ana_write(off, val);
            }
            (0x3B, Chip::C3 | Chip::S3) | (0xC3, Chip::Esp32) => self.sha_write(off, val),
            (0x3A, Chip::C3 | Chip::S3) | (0xC1, Chip::Esp32) => self.aes_write(w, off, val),
            (0x3C, Chip::C3 | Chip::S3) | (0xC2, Chip::Esp32) => self.rsa_write(w, off, val),
            (0x3F, Chip::C3 | Chip::S3) => self.gdma_write(off, val),
            (0x41, Chip::S3) => self.cam.write(off, val, now),
            (0xC5, Chip::C3 | Chip::S3) => {
                self.mmu[(off / 4) & 511] = val;
                self.ipage = [u32::MAX; 2];
            }
            (0xD0, Chip::Esp32) => {
                self.mmu[(off / 4) & 511] = val;
                self.ipage = [u32::MAX; 2];
            }
            (0xD2, Chip::Esp32) => {
                self.mmu1[(off / 4) & 511] = val;
                self.ipage = [u32::MAX; 2];
            }
            (0xC0, Chip::Esp32) => {
                self.regs[w] = val;
                self.dport_write(off, val);
            }
            (0xC0, Chip::S3) => {
                self.regs[w] = val;
                if off == 0 || off == 4 {
                    self.core1_control();
                }
            }
            (0xC2, Chip::C3 | Chip::S3) => {
                self.regs[w] = val;
                self.sources_changed = true;
            }
            _ => self.regs[w] = val,
        }
    }

    fn random(&mut self) -> u32 {
        // xorshift32
        self.rng ^= self.rng << 13;
        self.rng ^= self.rng >> 17;
        self.rng ^= self.rng << 5;
        self.rng
    }

    /// While in RTC light/deep sleep, returns `Some(wake_cycle)` until a timer or GPIO wakeup occurs.
    pub fn check_sleep(&mut self, now: u64) -> Option<u64> {
        if !self.sleep_active {
            return None;
        }
        let chip = self.chip;
        let wakeup_ena = match chip {
            Chip::Esp32 => (self.regs[0x8038 / 4] >> 11) & 0x7FF,
            _ => (self.regs[0x803C / 4] >> 15) & 0x1_FFFF,
        };
        let mut cause = 0u32;
        if now >= self.sleep_until {
            cause |= 1 << 3; // ESP_SLEEP_WAKEUP_TIMER (RTC timer bit 3)
        }
        let changed = self.inputs() ^ self.sleep_pin_levels;
        if changed != 0 && (wakeup_ena & 0x07) != 0 {
            cause |= if wakeup_ena & 1 != 0 {
                1 << 0 // EXT0
            } else if wakeup_ena & 2 != 0 {
                1 << 1 // EXT1
            } else {
                1 << 2 // GPIO
            };
        }
        if cause == 0 {
            return Some(self.sleep_until);
        }
        self.sleep_active = false;
        self.sleep_until = u64::MAX;
        self.sleep_wakeup_cause = cause;
        self.sleep_int_raw |= 1; // SLP_WAKEUP_INT_RAW
        self.regs[0x8018 / 4] = (self.regs[0x8018 / 4] & !(1 << 31)) | (1 << 29);
        if self.sleep_deep {
            self.sleep_deep = false;
            self.reset = Some(5); // DEEPSLEEP_RESET
        }
        self.stale = true;
        None
    }

    fn rtc_read(&self, off: usize) -> u32 {
        let v = self.regs[(0x8000 + off) / 4];
        match (off, self.chip) {
            (0x0C, Chip::Esp32) => 1 << 30,
            (0x10, _) => self.rtc_latch as u32,
            (0x14, _) => (self.rtc_latch >> 32) as u32,
            (0x34, Chip::Esp32) => self.reset_cause | self.reset_cause << 6,
            (0x38, Chip::Esp32) => (v & !0x7FF) | (self.sleep_wakeup_cause & 0x7FF),
            (0x38, Chip::C3 | Chip::S3) => self.reset_cause | self.reset_cause << 6,
            (0x40, Chip::Esp32) | (0x44, Chip::C3 | Chip::S3) => v | self.sleep_int_raw,
            (0xF8, Chip::C3) | (0x130, Chip::S3) => self.sleep_wakeup_cause,
            // ESP32 RTC fast memory CRC finishes immediately.
            (0x100, Chip::Esp32) => v | 1 << 31,
            _ => v,
        }
    }

    fn rtc_write(&mut self, off: usize, val: u32) {
        self.regs[(0x8000 + off) / 4] = val;
        match (off, self.chip) {
            (0x00, _) => {
                if val >> 31 != 0 {
                    self.reset = Some(3);
                } else if val & 1 << 5 != 0 {
                    self.reset = Some(12);
                }
            }
            (0x0C, _) if val >> 31 != 0 => self.rtc_latch = self.rtc_time(),
            (0x18, chip) if val >> 31 != 0 => {
                // RTC_CNTL_STATE0_REG bit 31 = SLEEP_EN
                let dig_pwc_off = match chip {
                    Chip::Esp32 => 0x84,
                    Chip::C3 => 0x88,
                    Chip::S3 => 0x90,
                };
                let deep = self.regs[(0x8000 + dig_pwc_off) / 4] >> 31 != 0;
                let t0 = self.regs[0x8004 / 4] as u64;
                let t1 = self.regs[0x8008 / 4] as u64;
                let target_rtc = t0 | ((t1 & 0xFFFF) << 32);
                let timer_en = (t1 >> 16) & 1 != 0;
                let wakeup_ena = match chip {
                    Chip::Esp32 => (self.regs[0x8038 / 4] >> 11) & 0x7FF,
                    _ => (self.regs[0x803C / 4] >> 15) & 0x1_FFFF,
                };
                let until = if timer_en || (wakeup_ena & (1 << 3)) != 0 {
                    let delta_rtc = target_rtc.saturating_sub(self.rtc_time());
                    let delta_cyc = (delta_rtc as u128 * chip.hz() as u128 / chip.slow_hz() as u128) as u64;
                    self.now.saturating_add(delta_cyc.max(chip.hz() / 1000))
                } else {
                    u64::MAX
                };
                self.sleep_active = true;
                self.sleep_deep = deep;
                self.sleep_until = until;
                self.sleep_pin_levels = self.inputs();
                self.sleep_int_raw &= !1;
                self.stale = true;
            }
            (0x48, Chip::Esp32) | (0x4C, Chip::C3 | Chip::S3) => {
                self.sleep_int_raw &= !val;
            }
            _ => {}
        }
    }

    // S3 and ESP32 one-shot ADC through the SENS block.
    fn sens_regs(&self) -> [(usize, usize, bool); 2] {
        match self.chip {
            Chip::S3 => [(0x0C, 0x0C, false), (0x30, 0x30, true)],
            _ => [(0x54, 0x54, false), (0x94, 0x94, true)],
        }
    }
    fn sens_read(&self, off: usize) -> u32 {
        let v = self.regs[(0x8800 + off) / 4];
        // The S3 temperature sensor is always ready: about 25 degrees.
        if off == 0x50 && self.chip == Chip::S3 { v & !0xFF | 0x100 | 0x74 } else { v }
    }
    fn sens_write(&mut self, off: usize, val: u32) {
        for (reg, _, second) in self.sens_regs() {
            if off != reg {
                continue;
            }
            let w = (0x8800 + off) / 4;
            if val & 1 << 17 != 0 {
                let ch = (val >> 19 & 0xFFF).trailing_zeros() as usize;
                let pin = match (self.chip, second) {
                    (Chip::S3, false) => Some(ch + 1),
                    (Chip::S3, true) => Some(ch + 11),
                    (_, false) => [36, 37, 38, 39, 32, 33, 34, 35].get(ch).copied(),
                    (_, true) => [4, 0, 2, 15, 13, 12, 14, 27, 25, 26].get(ch).copied(),
                };
                let v = self.adc_sample(pin);
                self.regs[w] = val & !0x1_FFFF | 1 << 16 | v;
            } else {
                self.regs[w] = val & !0x1_FFFF | self.regs[w] & 0xFFFF;
            }
        }
    }

    fn extmem_read(&self, off: usize) -> u32 {
        let v = self.regs[(0xC4000 + off) / 4];
        match (self.chip, off) {
            // "done" follows "enable" immediately.
            (Chip::C3, 0x28) => v | 2,
            (Chip::C3, 0x34) => v | 2,
            (Chip::C3, 0x1C) => v | 4,
            (Chip::C3, 0x40) => v | 8,
            (Chip::C3, 0xB0) => 1,
            (Chip::S3, 0x28) => v | 1 << 3,
            (Chip::S3, 0x34 | 0x40 | 0x88 | 0x94) => v | 2,
            (Chip::S3, 0x1C | 0x7C) => v | 4,
            (Chip::S3, 0x4C | 0xA0) => v | 8,
            // Both cache state machines idle.
            (Chip::S3, 0x130) => 1 | 1 << 12,
            (Chip::S3, 0x150 | 0x154) => v & !4 | (v & 1) << 2,
            (Chip::C3, 0xCC) => v & !4 | (v & 1) << 2,
            _ => v,
        }
    }

    // ------------------------------------------------------------ SHA

    fn sha_read(&self, off: usize) -> u32 {
        if self.chip == Chip::Esp32 {
            return match off {
                0x00..=0x7C => match self.sha_mem {
                    true if off < 0x40 => self.sha.h[off / 4],
                    _ => self.sha.m[off / 4],
                },
                _ => 0,
            };
        }
        match off {
            0x00 => self.sha.mode,
            0x18 => 0,
            0x40..=0x7C => self.sha.h[(off - 0x40) / 4].swap_bytes(),
            0x80..=0xFC => self.sha.m[(off - 0x80) / 4].swap_bytes(),
            _ => self.regs[(0x3B000 + off) / 4],
        }
    }

    fn sha_write(&mut self, off: usize, val: u32) {
        if self.chip == Chip::Esp32 {
            match off {
                0x00..=0x7C => {
                    self.sha_mem = false;
                    self.sha.m[off / 4] = val;
                }
                // START, CONTINUE, LOAD for SHA-1, 256, 384 and 512.
                0x80 | 0x84 | 0x90 | 0x94 | 0xA0 | 0xA4 | 0xB0 | 0xB4 => {
                    let kind = (off - 0x80) / 16;
                    self.sha.mode = [0, 2, 3, 4][kind];
                    self.sha.h = self.sha_state[kind.min(2)];
                    self.sha.block(off & 4 == 0);
                    self.sha_state[kind.min(2)] = self.sha.h;
                }
                0x88 | 0x98 | 0xA8 | 0xB8 => {
                    self.sha_mem = true;
                    self.sha.h = self.sha_state[((off - 0x80) / 16).min(2)];
                }
                _ => {}
            }
            return;
        }
        self.regs[(0x3B000 + off) / 4] = val;
        match off {
            0x00 => self.sha.mode = val & 7,
            0x10 | 0x14 => self.sha.block(off == 0x10),
            0x1C | 0x20 => {
                // DMA mode: blocks come from the GDMA channel bound to SHA.
                let blocks = self.regs[0x3B00C / 4];
                let mut cur = self.gdma_out(7);
                for i in 0..blocks {
                    for k in 0..self.sha.block_words() {
                        let mut b = [0u8; 4];
                        for x in b.iter_mut() {
                            *x = self.gdma_next(&mut cur);
                        }
                        self.sha.m[k] = u32::from_be_bytes(b);
                    }
                    self.sha.block(i == 0 && off == 0x1C);
                }
                self.gdma_out_done(&cur);
            }
            0x40..=0x7C => self.sha.h[(off - 0x40) / 4] = val.swap_bytes(),
            0x80..=0xFC => self.sha.m[(off - 0x80) / 4] = val.swap_bytes(),
            _ => {}
        }
    }

    // ------------------------------------------------------------ AES

    fn aes_read(&self, w: usize, off: usize) -> u32 {
        match (self.chip, off) {
            (Chip::Esp32, 0x04) => 1,
            (Chip::Esp32, _) => self.regs[w],
            (_, 0x4C) => self.aes_state,
            _ => self.regs[w],
        }
    }

    fn reg_bytes<const N: usize>(&self, at: usize) -> [u8; N] {
        core::array::from_fn(|i| (self.regs[at + i / 4] >> (8 * (i % 4))) as u8)
    }

    fn set_reg_bytes(&mut self, at: usize, b: &[u8; 16]) {
        for (i, c) in b.chunks_exact(4).enumerate() {
            self.regs[at + i] = u32::from_le_bytes([c[0], c[1], c[2], c[3]]);
        }
    }

    fn aes_write(&mut self, w: usize, off: usize, val: u32) {
        self.regs[w] = val;
        let old = self.chip == Chip::Esp32;
        let base = w - off / 4;
        match (old, off) {
            (true, 0) | (false, 0x48) => {
                let mode = self.regs[base + if old { 2 } else { 16 }];
                let key: [u8; 32] = self.reg_bytes(base + if old { 4 } else { 0 });
                let aes = Aes::new(&key[..16 + 8 * (mode as usize & 3).min(2)]);
                let dec = mode & 4 != 0;
                if !old && self.regs[base + 0x90 / 4] & 1 != 0 {
                    return self.aes_dma(base, &aes, dec);
                }
                let (from, to) = if old { (12, 12) } else { (8, 12) };
                let b = self.reg_bytes(base + from);
                self.set_reg_bytes(base + to, &if dec { aes.decrypt(&b) } else { aes.encrypt(&b) });
            }
            (false, 0xAC) => {
                self.aes_int = false;
                self.stale = true;
            }
            (false, 0xB0) => self.stale = true,
            (false, 0xB8) => self.aes_state = 0,
            _ => {}
        }
    }

    fn aes_dma(&mut self, base: usize, aes: &Aes, dec: bool) {
        let mode = self.regs[base + 0x94 / 4] & 7;
        let inc = self.regs[base + 0x9C / 4] & 1 != 0;
        let mut iv = self.reg_bytes(base + 0x50 / 4);
        let mut from = self.gdma_out(6);
        let mut to = self.gdma_in(6);
        for _ in 0..self.regs[base + 0x98 / 4].min(1 << 16) {
            let b = core::array::from_fn(|_| self.gdma_next(&mut from));
            for x in aes::chain(aes, mode, dec, inc, &mut iv, &b) {
                self.gdma_store(&mut to, x);
            }
        }
        self.gdma_out_done(&from);
        self.gdma_in_done(&to);
        self.set_reg_bytes(base + 0x50 / 4, &iv);
        self.aes_state = 2;
        self.aes_int = true;
        self.stale = true;
    }

    // ------------------------------------------------------------ RSA

    fn rsa_read(&self, w: usize, off: usize) -> u32 {
        match (self.chip, off) {
            // Memory is ready; nothing takes time.
            (Chip::Esp32, 0x814) => self.rsa_int as u32,
            (Chip::Esp32, 0x818) => 1,
            (Chip::Esp32, _) => self.regs[w],
            (_, 0x808) => 1,
            (_, 0x818) => 1,
            _ => self.regs[w],
        }
    }

    fn rsa_write(&mut self, w: usize, off: usize, val: u32) {
        self.regs[w] = val;
        let base = w - off / 4;
        let op = |s: &Self, n: u32| {
            let num = |o: usize| -> rsa::Num { core::array::from_fn(|i| s.regs[base + o / 4 + i]) };
            let dash = s.regs[base + 0x800 / 4];
            rsa::Op { x: num(0x600), y: num(0x400), m: num(0), z: num(0x200), dash, n: (n as usize).clamp(1, rsa::WORDS) }
        };
        let len = self.regs[base + 0x804 / 4];
        let z = match (self.chip == Chip::Esp32, off) {
            (true, 0x808) => op(self, (len & 7) * 16 + 16).modexp(),
            (true, 0x810) => match self.regs[base + 0x80C / 4] {
                mode @ 8.. => {
                    let n = ((mode as usize - 7) * 16 / 2).min(rsa::WORDS / 2);
                    let o = op(self, 0);
                    rsa::mul(&o.x, &o.z[n..], n)
                }
                mode => op(self, mode * 16 + 16).step(),
            },
            (false, 0x80C) => op(self, (len & 127) + 1).modexp(),
            (false, 0x810) => op(self, (len & 127) + 1).modmul(),
            (false, 0x814) => {
                let n = ((len as usize & 127) + 1) / 2;
                let o = op(self, 0);
                rsa::mul(&o.x, &o.z[n..], n)
            }
            (true, 0x814) | (false, 0x81C) => {
                self.rsa_int = false;
                self.stale = true;
                return;
            }
            (false, 0x82C) => {
                self.stale = true;
                return;
            }
            _ => return,
        };
        self.regs[base + 0x200 / 4..][..rsa::WORDS].copy_from_slice(&z);
        self.rsa_int = true;
        self.stale = true;
    }

    // ------------------------------------------------------------ SPI

    fn spi_write(&mut self, i: usize, off: usize, val: u32) {
        let (chip, now) = (self.chip, self.now);
        let Some(rq) = self.spi[i].write(off, val, chip) else { return };
        let w0 = spi::layout(chip).w0 / 4;
        let mut fifo = [0u8; 64];
        for k in 0..16 {
            fifo[k * 4..k * 4 + 4].copy_from_slice(&self.spi[i].regs[w0 + k].to_le_bytes());
        }
        let user = self.spi[i].regs[if chip == Chip::Esp32 { 0x1C } else { 0x10 } / 4];
        let dma = match chip {
            Chip::Esp32 => {
                let out = self.spi[i].regs[0x104 / 4];
                let inp = self.spi[i].regs[0x108 / 4];
                (out & 1 << 29 != 0, inp & 1 << 29 != 0)
            }
            _ => {
                let c = self.spi[i].regs[0x30 / 4];
                (c & 1 << 28 != 0, c & 1 << 27 != 0)
            }
        };
        // Gather everything first: the transfer itself only needs the pads.
        let n_out = rq.mosi_bits.div_ceil(8) as usize;
        let n_in = rq.miso_bits.div_ceil(8) as usize;
        let mut out_cur = if dma.0 { Some(self.spi_out_chain(i)) } else { None };
        let mut in_cur = if dma.1 { Some(self.spi_in_chain(i)) } else { None };
        let hi_out = if user & 1 << 25 != 0 { 32 } else { 0 };
        let mut ctl = core::mem::replace(&mut self.spi[i], Spi::new());
        let mut pads = core::mem::replace(&mut self.pads, Pads::new(0, 0, 0));
        {
            let this = core::cell::RefCell::new(&mut *self);
            let fifo_in = core::cell::RefCell::new(&mut fifo);
            let copy = **fifo_in.borrow();
            ctl.transfer(
                i as u32,
                &rq,
                now,
                chip,
                &mut pads,
                &mut |k| match &mut out_cur {
                    Some(c) if k < n_out => this.borrow_mut().gdma_next(c),
                    _ => copy[(k + hi_out) & 63],
                },
                &mut |k, b| match &mut in_cur {
                    Some(c) if k < n_in => this.borrow_mut().gdma_store(c, b),
                    _ => fifo_in.borrow_mut()[k & 63] = b,
                },
            );
        }
        self.pads = pads;
        if !dma.1 && n_in > 0 {
            for k in 0..16 {
                let w = u32::from_le_bytes(fifo[k * 4..k * 4 + 4].try_into().unwrap_or([0; 4]));
                ctl.regs[w0 + k] = w;
            }
        }
        if chip == Chip::Esp32 {
            ctl.regs[0x104 / 4] &= !(1 << 29);
            ctl.regs[0x108 / 4] &= !(1 << 29);
        }
        self.spi[i] = ctl;
        if chip != Chip::Esp32 {
            if let Some(c) = out_cur {
                self.gdma_out_done(&c);
            }
            if let Some(c) = in_cur {
                self.gdma_in_done(&c);
            }
        }
    }

    fn spi_out_chain(&mut self, i: usize) -> Chain {
        if self.chip == Chip::Esp32 {
            Chain::new(0x3FF0_0000 | self.spi[i].regs[0x104 / 4] & 0xF_FFFF, usize::MAX)
        } else {
            self.gdma_out(i as u32)
        }
    }
    fn spi_in_chain(&mut self, i: usize) -> Chain {
        if self.chip == Chip::Esp32 {
            Chain::new(0x3FF0_0000 | self.spi[i].regs[0x108 / 4] & 0xF_FFFF, usize::MAX)
        } else {
            self.gdma_in(i as u32)
        }
    }

    // ------------------------------------------------------------ GDMA (C3, S3)

    fn gdma_channels(&self) -> usize {
        if self.chip == Chip::C3 { 3 } else { 5 }
    }
    /// (register offsets of IN_LINK, IN_PERI_SEL, OUT_LINK, OUT_PERI_SEL)
    fn gdma_regs(&self, ch: usize) -> [usize; 4] {
        match self.chip {
            Chip::C3 => {
                let b = 0xC0 * ch;
                [0x80 + b, 0xA0 + b, 0xE0 + b, 0x100 + b]
            }
            _ => {
                let b = 0xC0 * ch;
                [0x20 + b, 0x48 + b, 0x80 + b, 0xA8 + b]
            }
        }
    }
    fn gdma_find(&self, peri: u32, out: bool) -> Option<usize> {
        (0..self.gdma_channels()).find(|&c| {
            let r = self.gdma_regs(c);
            let sel = self.regs[(0x3F000 + if out { r[3] } else { r[1] }) / 4] & 0x3F;
            let link = self.regs[(0x3F000 + if out { r[2] } else { r[0] }) / 4];
            sel == peri && link & 0xF_FFFF != 0
        })
    }
    fn gdma_out(&self, peri: u32) -> Chain {
        match self.gdma_find(peri, true) {
            Some(c) => {
                let link = self.regs[(0x3F000 + self.gdma_regs(c)[2]) / 4];
                Chain::new(0x3FC0_0000 | link & 0xF_FFFF, c)
            }
            None => Chain::new(0, usize::MAX),
        }
    }
    fn gdma_in(&self, peri: u32) -> Chain {
        match self.gdma_find(peri, false) {
            Some(c) => {
                let link = self.regs[(0x3F000 + self.gdma_regs(c)[0]) / 4];
                Chain::new(0x3FC0_0000 | link & 0xF_FFFF, c)
            }
            None => Chain::new(0, usize::MAX),
        }
    }
    fn chain_load(&mut self, c: &mut Chain) -> bool {
        if c.desc == 0 {
            return false;
        }
        if !c.loaded {
            let d = c.desc;
            c.ctl = self.ram_read32(d);
            c.buf = self.ram_read32(d + 4);
            c.next = self.ram_read32(d + 8);
            c.pos = 0;
            c.loaded = true;
        }
        true
    }
    fn gdma_next(&mut self, c: &mut Chain) -> u8 {
        for _ in 0..64 {
            if !self.chain_load(c) {
                return 0;
            }
            if c.pos < c.ctl >> 12 & 0xFFF {
                let a = c.buf + c.pos;
                c.pos += 1;
                return (self.ram_read32(a & !3) >> (8 * (a & 3))) as u8;
            }
            c.desc = c.next;
            c.loaded = false;
        }
        0
    }
    fn gdma_store(&mut self, c: &mut Chain, b: u8) {
        if !self.chain_load(c) {
            return;
        }
        if c.pos >= c.ctl & 0xFFF {
            self.chain_flush(c, false);
            c.desc = c.next;
            c.loaded = false;
            if !self.chain_load(c) {
                return;
            }
        }
        let a = c.buf + c.pos;
        c.pos += 1;
        let old = self.ram_read32(a & !3);
        let sh = 8 * (a & 3);
        self.ram_write32(a & !3, old & !(0xFF << sh) | (b as u32) << sh);
    }
    fn chain_flush(&mut self, c: &Chain, eof: bool) {
        if c.desc != 0 && c.loaded {
            let v = c.ctl & 0xFFF | c.pos << 12 | (eof as u32) << 30;
            self.ram_write32(c.desc, v);
        }
    }
    fn gdma_int(&mut self, ch: usize, out: bool, bits: u32) {
        if ch >= 5 {
            return;
        }
        let off = match (self.chip, out) {
            (Chip::C3, _) => 0x10 * ch,
            (_, false) => 0x08 + 0xC0 * ch,
            (_, true) => 0x68 + 0xC0 * ch,
        };
        self.regs[(0x3F000 + off) / 4] |= bits;
    }
    fn gdma_out_done(&mut self, c: &Chain) {
        // OUT_DONE, OUT_EOF, OUT_TOTAL_EOF
        let bits = if self.chip == Chip::C3 { 1 << 3 | 1 << 4 | 1 << 6 } else { 1 | 2 | 8 };
        self.gdma_int(c.ch, true, bits);
    }
    fn gdma_in_done(&mut self, c: &Chain) {
        self.chain_flush(c, true);
        if c.ch < 5 {
            // IN_SUC_EOF_DES_ADDR sits two words after IN_LINK.
            let r = self.gdma_regs(c.ch)[0] + 8;
            self.regs[(0x3F000 + r) / 4] = c.desc;
        }
        self.gdma_int(c.ch, false, 1 | 2);
    }
    fn gdma_read(&self, off: usize) -> u32 {
        let reg = |o: usize| self.regs[(0x3F000 + o) / 4];
        for ch in 0..self.gdma_channels() {
            let bases: &[usize] = match self.chip {
                Chip::C3 => &[0x10 * ch],
                _ => &[0x08 + 0xC0 * ch, 0x68 + 0xC0 * ch],
            };
            for &b in bases {
                // RAW, ST, ENA, CLR
                if off == b + 4 {
                    return reg(b) & reg(b + 8);
                }
            }
            let r = self.gdma_regs(ch);
            // LINK: "park" bit, idle unless an active I2S DMA stream is running on this channel.
            if off == r[0] {
                let busy = self.gdma_i2s_bus(ch, false).is_some_and(|b| self.i2s[b].rx_on)
                    || (self.gdma_cam_rx(ch) && self.cam.capturing && self.cam.dma_active);
                return reg(off) | if busy { 0 } else { 1 << 24 };
            }
            if off == r[2] {
                let busy = self.gdma_i2s_bus(ch, true).is_some_and(|b| self.i2s[b].tx_on);
                return reg(off) | if busy { 0 } else { 1 << 23 };
            }
        }
        reg(off)
    }
    fn gdma_write(&mut self, off: usize, val: u32) {
        for ch in 0..self.gdma_channels() {
            let bases: [usize; 2] = match self.chip {
                Chip::C3 => [0x10 * ch, 0x10 * ch],
                _ => [0x08 + 0xC0 * ch, 0x68 + 0xC0 * ch],
            };
            for b in bases {
                if off == b + 12 {
                    self.regs[(0x3F000 + b) / 4] &= !val;
                    return;
                }
                if off == b || off == b + 4 {
                    return;
                }
            }
        }
        self.regs[(0x3F000 + off) / 4] = val;
        // Hook GDMA IN_LINK / OUT_LINK start/stop for I2S & LCD_CAM channels on S3/C3.
        for ch in 0..self.gdma_channels() {
            let r = self.gdma_regs(ch);
            if off == r[0] {
                // IN_LINK trigger bits (21=STOP, 22=START, 23=RESTART) self-clear on hardware.
                self.regs[(0x3F000 + off) / 4] = val & !(7 << 21);
                if let Some(bus) = self.gdma_i2s_bus(ch, false) {
                    if val & (1 << 21) != 0 {
                        self.i2s[bus].rx_on = false;
                        self.i2s[bus].rx_desc = 0;
                        self.i2s[bus].rx_next_at = u64::MAX;
                    } else if val & (1 << 22) != 0 {
                        self.i2s[bus].rx_desc = 0x3FC0_0000 | (val & 0xF_FFFF);
                        if self.i2s[bus].regs[0x20 / 4] & (1 << 2) != 0 {
                            self.i2s[bus].rx_on = true;
                            self.i2s[bus].rx_next_at = self.now;
                        }
                    } else if val & (1 << 23) != 0 && self.i2s[bus].rx_desc != 0 {
                        if self.i2s[bus].regs[0x20 / 4] & (1 << 2) != 0 {
                            self.i2s[bus].rx_on = true;
                            self.i2s[bus].rx_next_at = self.now;
                        }
                    }
                } else if self.gdma_cam_rx(ch) {
                    if val & (1 << 21) != 0 {
                        self.cam.dma_active = false;
                        self.cam.dma_desc = 0;
                        self.cam.dma_next_at = u64::MAX;
                    } else if val & (1 << 22) != 0 {
                        self.cam.dma_desc = 0x3FC0_0000 | (val & 0xF_FFFF);
                        self.cam.dma_active = true;
                        self.cam.frame_offset = 0;
                        if self.cam.capturing {
                            self.cam.dma_next_at = self.now.saturating_add(DMA_CHUNK_CYCLES);
                        }
                    } else if val & (1 << 23) != 0 && self.cam.dma_desc != 0 {
                        self.cam.dma_active = true;
                        if self.cam.capturing {
                            self.cam.dma_next_at = self.now.saturating_add(DMA_CHUNK_CYCLES);
                        }
                    }
                }
            } else if off == r[2] {
                // OUT_LINK trigger bits (20=STOP, 21=START, 22=RESTART) self-clear on hardware.
                self.regs[(0x3F000 + off) / 4] = val & !(7 << 20);
                if let Some(bus) = self.gdma_i2s_bus(ch, true) {
                    // OUT_LINK: bit 20 = STOP, bit 21 = START, bit 22 = RESTART (S3/C3 TRM).
                    if val & (1 << 20) != 0 {
                        self.i2s[bus].tx_on = false;
                        self.i2s[bus].tx_desc = 0;
                        self.i2s[bus].tx_next_at = u64::MAX;
                    } else if val & (1 << 21) != 0 {
                        self.i2s[bus].tx_desc = 0x3FC0_0000 | (val & 0xF_FFFF);
                        if self.i2s[bus].regs[0x24 / 4] & (1 << 2) != 0 {
                            self.i2s[bus].tx_on = true;
                            self.i2s[bus].tx_next_at = self.now;
                        }
                    } else if val & (1 << 22) != 0 && self.i2s[bus].tx_desc != 0 {
                        if self.i2s[bus].regs[0x24 / 4] & (1 << 2) != 0 {
                            self.i2s[bus].tx_on = true;
                            self.i2s[bus].tx_next_at = self.now;
                        }
                    }
                }
            }
        }
    }

    pub fn set_cam_frame(&mut self, data: &'static [u8], len: usize, fmt: u32) {
        self.cam.set_frame(data, len, fmt);
    }

    fn gdma_cam_rx(&self, ch: usize) -> bool {
        if self.chip != Chip::S3 {
            return false;
        }
        let r = self.gdma_regs(ch);
        (self.regs[(0x3F000 + r[1]) / 4] & 0x3F) == CAM_GDMA_PERI
    }

    fn cam_service(&mut self) {
        if self.chip != Chip::S3 {
            return;
        }
        let now = self.now;
        let mut tmp = [0u8; MAX_DMA_BUF];
        let mut guard = 0;
        while self.cam.capturing && self.cam.dma_active && now >= self.cam.dma_next_at && guard < 4 {
            guard += 1;
            let target = self.cam.rec_data_bytelen().clamp(64, 65536);
            let mut written = 0usize;
            let mut last_desc = 0u32;
            let mut steps = 0;
            while written < target && self.cam.dma_desc != 0 && steps < 32 {
                steps += 1;
                let desc = self.cam.dma_desc;
                let ctl = self.ram_read32(desc);
                let buf_addr = self.ram_read32(desc + 4);
                let next_desc = self.ram_read32(desc + 8);
                let size = (ctl & 0xFFF) as usize;
                let n = size.min(target - written).min(MAX_DMA_BUF);
                if n == 0 || buf_addr == 0 {
                    self.cam.dma_active = false;
                    self.cam.dma_next_at = u64::MAX;
                    break;
                }
                self.cam.fill_bytes(self.cam.frame_offset, &mut tmp[..n]);
                self.dma_write_bytes(buf_addr, &tmp[..n]);
                written += n;
                self.cam.frame_offset += n;
                let is_eof = written >= target || next_desc == 0;
                let new_ctl = (ctl & 0xFFF) | ((n as u32) << 12) | if is_eof { 1 << 30 } else { 0 };
                self.ram_write32(desc, new_ctl);
                last_desc = desc;
                self.cam.dma_desc = next_desc;
                if is_eof {
                    break;
                }
            }
            if last_desc != 0 {
                if let Some(ch) = self.gdma_find(CAM_GDMA_PERI, false) {
                    let in_link = self.gdma_regs(ch)[0];
                    self.regs[(0x3F000 + in_link + 8) / 4] = last_desc;
                    self.gdma_int(ch, false, 1 | 2);
                }
            }
            if self.cam.dma_desc == 0
                || (self.cam.is_8bit_mode() && self.cam.frame_offset >= self.cam.jpeg_len())
            {
                self.cam.dma_active = false;
                self.cam.dma_next_at = u64::MAX;
            } else {
                self.cam.dma_next_at = now.saturating_add(DMA_CHUNK_CYCLES);
            }
        }
        if now >= self.cam.vsync_next_at {
            self.cam.on_vsync(now);
        }
    }

    // ------------------------------------------------------------ I2S

    fn i2s_gdma_peri(&self, bus: usize) -> Option<u32> {
        match (self.chip, bus) {
            (Chip::S3, 0) => Some(3),
            (Chip::S3, 1) => Some(4),
            (Chip::C3, 0) => Some(3),
            _ => None,
        }
    }

    fn gdma_i2s_bus(&self, ch: usize, out: bool) -> Option<usize> {
        let r = self.gdma_regs(ch);
        let sel = self.regs[(0x3F000 + if out { r[3] } else { r[1] }) / 4] & 0x3F;
        match (self.chip, sel) {
            (Chip::S3, 3) => Some(0),
            (Chip::S3, 4) => Some(1),
            (Chip::C3, 3) => Some(0),
            _ => None,
        }
    }

    fn i2s_write(&mut self, bus: usize, off: usize, val: u32) {
        let (chip, now) = (self.chip, self.now);
        // On S3/C3, if TX_START/RX_START is enabled after GDMA link was already set, pick up the descriptor.
        if chip != Chip::Esp32 {
            if let Some(peri) = self.i2s_gdma_peri(bus) {
                if off == 0x20 && val & (1 << 2) != 0 && self.i2s[bus].rx_desc == 0 {
                    if let Some(ch) = self.gdma_find(peri, false) {
                        let link = self.regs[(0x3F000 + self.gdma_regs(ch)[0]) / 4];
                        if link & 0xF_FFFF != 0 {
                            self.i2s[bus].rx_desc = 0x3FC0_0000 | (link & 0xF_FFFF);
                        }
                    }
                } else if off == 0x24 && val & (1 << 2) != 0 && self.i2s[bus].tx_desc == 0 {
                    if let Some(ch) = self.gdma_find(peri, true) {
                        let link = self.regs[(0x3F000 + self.gdma_regs(ch)[2]) / 4];
                        if link & 0xF_FFFF != 0 {
                            self.i2s[bus].tx_desc = 0x3FC0_0000 | (link & 0xF_FFFF);
                        }
                    }
                }
            }
        }
        self.i2s[bus].write(off, val, now, chip);
    }

    fn find_out_pin(&self, sigs: &[u32]) -> u32 {
        let chip = self.chip;
        for &sig in sigs {
            for pin in 0..chip.pins() {
                if self.gpio.signal(pin, chip) == Some(sig) {
                    return pin as u32;
                }
            }
        }
        u32::MAX
    }

    fn find_in_pin(&self, sig: u32) -> u32 {
        let v = self.gpio.in_sel.get(sig as usize).copied().unwrap_or(0);
        let pin = v & 0x3F;
        if (pin as usize) < self.chip.pins() { pin } else { u32::MAX }
    }

    fn i2s_pins(&self, bus: usize, rx: bool) -> (u32, u32, u32) {
        match (self.chip, bus, rx) {
            (Chip::Esp32, 0, false) => (self.find_out_pin(&[23, 24, 110]), self.find_out_pin(&[25, 26, 111]), self.find_out_pin(&[163, 140])),
            (Chip::Esp32, 0, true) => (self.find_out_pin(&[24, 23, 112]), self.find_out_pin(&[26, 25, 113]), self.find_in_pin(155)),
            (Chip::Esp32, 1, false) => (self.find_out_pin(&[164, 167]), self.find_out_pin(&[165, 168]), self.find_out_pin(&[189, 166])),
            (Chip::Esp32, 1, true) => (self.find_out_pin(&[164, 167]), self.find_out_pin(&[165, 168]), self.find_in_pin(181)),
            (Chip::S3, 0, false) => (self.find_out_pin(&[22, 23]), self.find_out_pin(&[24, 25]), self.find_out_pin(&[25, 27])),
            (Chip::S3, 0, true) => (self.find_out_pin(&[23, 22]), self.find_out_pin(&[25, 24]), self.find_in_pin(23)),
            (Chip::S3, 1, false) => (self.find_out_pin(&[28, 31]), self.find_out_pin(&[29, 32]), self.find_out_pin(&[30, 32])),
            (Chip::S3, 1, true) => (self.find_out_pin(&[31, 28]), self.find_out_pin(&[32, 29]), self.find_in_pin(30)),
            (Chip::C3, 0, false) => (self.find_out_pin(&[13, 14]), self.find_out_pin(&[15, 16]), self.find_out_pin(&[17])),
            (Chip::C3, 0, true) => (self.find_out_pin(&[14, 13]), self.find_out_pin(&[16, 15]), self.find_in_pin(15)),
            _ => (u32::MAX, u32::MAX, u32::MAX),
        }
    }

    fn i2s_emit_cfg(&mut self, bus: usize, rx: bool) {
        let (rate, bits, ch) = self.i2s[bus].format(self.chip, rx);
        let (sck, ws, sd) = self.i2s_pins(bus, rx);
        let cfg = [rx as u32, rate, bits, ch, sck, ws, sd];
        let prev = if rx { &mut self.i2s[bus].rx_cfg } else { &mut self.i2s[bus].tx_cfg };
        if *prev == cfg {
            return;
        }
        *prev = cfg;
        let mut raw = [0u8; 28];
        for (i, w) in cfg.iter().enumerate() {
            raw[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
        (self.pads.host.audio)(AUDIO_CFG, bus as u32, raw.as_mut_ptr(), raw.len() as u32);
    }

    fn i2s_service(&mut self) {
        let (chip, now) = (self.chip, self.now);
        let mut tmp = [0u8; MAX_DMA_BUF];
        for bus in 0..2 {
            // --- TX DMA ---
            let mut guard = 0;
            while self.i2s[bus].tx_on && now >= self.i2s[bus].tx_next_at && guard < 8 {
                guard += 1;
                let desc = self.i2s[bus].tx_desc;
                if desc == 0 {
                    self.i2s[bus].tx_on = false;
                    self.i2s[bus].tx_next_at = u64::MAX;
                    break;
                }
                let ctl = self.ram_read32(desc);
                let buf_addr = self.ram_read32(desc + 4);
                let next_desc = self.ram_read32(desc + 8);
                let mut len = ((ctl >> 12) & 0xFFF) as usize;
                if len == 0 {
                    len = (ctl & 0xFFF) as usize;
                }
                let n = len.min(MAX_DMA_BUF);
                if n == 0 || buf_addr == 0 {
                    self.i2s[bus].tx_on = false;
                    self.i2s[bus].tx_next_at = u64::MAX;
                    break;
                }
                self.i2s_emit_cfg(bus, false);
                if let Some(idx) = self.ram_index(buf_addr) {
                    let avail = n.min(self.mem.ram.len().saturating_sub(idx));
                    tmp[..avail].copy_from_slice(&self.mem.ram[idx..idx + avail]);
                    if avail < n {
                        tmp[avail..n].fill(0);
                    }
                } else {
                    tmp[..n].fill(0);
                }
                (self.pads.host.audio)(AUDIO_TX, bus as u32, tmp.as_mut_ptr(), n as u32);
                self.ram_write32(desc, ctl & !(1 << 31));
                self.i2s[bus].tx_eof_desc = desc;
                self.i2s[bus].tx_eof_buf = buf_addr;
                if chip == Chip::Esp32 {
                    self.i2s[bus].int_raw |= (1 << 11) | (1 << 12);
                } else if let Some(peri) = self.i2s_gdma_peri(bus) {
                    if let Some(ch) = self.gdma_find(peri, true) {
                        let out_link = self.gdma_regs(ch)[2];
                        self.regs[(0x3F000 + out_link + 8) / 4] = desc;
                        self.regs[(0x3F000 + out_link + 12) / 4] = buf_addr;
                        let bits = if chip == Chip::C3 { (1 << 3) | (1 << 4) } else { 1 | 2 };
                        self.gdma_int(ch, true, bits);
                    }
                }
                self.i2s[bus].tx_desc = next_desc;
                if next_desc == 0 {
                    self.i2s[bus].tx_on = false;
                    self.i2s[bus].tx_next_at = u64::MAX;
                } else {
                    let dt = self.i2s[bus].duration_cycles(chip, false, n);
                    self.i2s[bus].tx_next_at = now.saturating_add(dt);
                }
            }
            // --- RX DMA ---
            let mut guard = 0;
            while self.i2s[bus].rx_on && now >= self.i2s[bus].rx_next_at && guard < 8 {
                guard += 1;
                let desc = self.i2s[bus].rx_desc;
                if desc == 0 {
                    self.i2s[bus].rx_on = false;
                    self.i2s[bus].rx_next_at = u64::MAX;
                    break;
                }
                let ctl = self.ram_read32(desc);
                let buf_addr = self.ram_read32(desc + 4);
                let next_desc = self.ram_read32(desc + 8);
                let size = (ctl & 0xFFF) as usize;
                let eof = self.i2s[bus].rx_eof_bytes(chip);
                let n = (if eof > 0 { size.min(eof) } else { size }).min(MAX_DMA_BUF);
                if n == 0 || buf_addr == 0 {
                    self.i2s[bus].rx_on = false;
                    self.i2s[bus].rx_next_at = u64::MAX;
                    break;
                }
                self.i2s_emit_cfg(bus, true);
                tmp[..n].fill(0);
                (self.pads.host.audio)(AUDIO_RX, bus as u32, tmp.as_mut_ptr(), n as u32);
                if let Some(idx) = self.ram_index(buf_addr) {
                    let avail = n.min(self.mem.ram.len().saturating_sub(idx));
                    self.mem.ram[idx..idx + avail].copy_from_slice(&tmp[..avail]);
                }
                let new_ctl = (ctl & 0xFFF) | ((n as u32) << 12) | (1 << 30);
                self.ram_write32(desc, new_ctl);
                self.i2s[bus].rx_eof_desc = desc;
                if chip == Chip::Esp32 {
                    self.i2s[bus].int_raw |= (1 << 9) | (1 << 10);
                } else if let Some(peri) = self.i2s_gdma_peri(bus) {
                    if let Some(ch) = self.gdma_find(peri, false) {
                        let in_link = self.gdma_regs(ch)[0];
                        self.regs[(0x3F000 + in_link + 8) / 4] = desc;
                        self.gdma_int(ch, false, 1 | 2);
                    }
                }
                self.i2s[bus].rx_desc = next_desc;
                if next_desc == 0 {
                    self.i2s[bus].rx_on = false;
                    self.i2s[bus].rx_next_at = u64::MAX;
                } else {
                    let dt = self.i2s[bus].duration_cycles(chip, true, n);
                    self.i2s[bus].rx_next_at = now.saturating_add(dt);
                }
            }
        }
    }

    // ------------------------------------------------------------ ESP32 DPORT

    fn dport_read(&self, off: usize) -> u32 {
        let v = self.regs[(0xC0000 + off) / 4];
        match off {
            // Cache flush done.
            0x40 | 0x58 => v | 1 << 5,
            // Cache state machines idle (PRO/APP_DCACHE_DBUG0).
            0x3F0 | 0x418 => v & !(0xFFF << 7) | 1 << 7,
            _ => v,
        }
    }

    fn dport_write(&mut self, off: usize, val: u32) {
        match off {
            0x2C | 0x30 | 0x34 | 0x38 => self.core1_control(),
            0xDC..=0xE8 | 0x104..=0x318 => self.sources_changed = true,
            _ => {}
        }
        let _ = val;
    }

    fn core1_control(&mut self) {
        match self.chip {
            Chip::Esp32 => {
                let r = |o: usize| self.regs[(0xC0000 + o) / 4];
                // Reset, clock gate, run-stall, boot address.
                self.core1_on = r(0x2C) & 1 == 0 && r(0x30) & 1 != 0 && r(0x34) & 1 == 0;
                self.core1_entry = r(0x38);
            }
            Chip::S3 => {
                let v = self.regs[0xC0000 / 4];
                self.core1_on = v & 4 == 0 && v & 2 != 0 && v & 1 == 0;
                self.core1_entry = self.regs[0xC0004 / 4];
            }
            Chip::C3 => {}
        }
    }

    // ------------------------------------------------------------ RAM for DMA

    fn ram_index(&self, a: u32) -> Option<usize> {
        self.chip.ram_index(a)
    }
    pub fn ram_read32(&mut self, a: u32) -> u32 {
        match self.ram_index(a) {
            Some(i) if i + 4 <= self.mem.ram.len() => {
                u32::from_le_bytes([self.mem.ram[i], self.mem.ram[i + 1], self.mem.ram[i + 2], self.mem.ram[i + 3]])
            }
            _ => self.cached_word(a),
        }
    }
    pub fn ram_write32(&mut self, a: u32, v: u32) {
        if let Some(i) = self.ram_index(a) {
            if let Some(s) = self.mem.ram.get_mut(i..i + 4) {
                s.copy_from_slice(&v.to_le_bytes());
            }
        }
    }
    /// Write DMA bytes into either internal SRAM or ESP32-S3 MMU-mapped PSRAM.
    fn dma_write_bytes(&mut self, addr: u32, data: &[u8]) {
        if let Some(idx) = self.ram_index(addr) {
            let avail = data.len().min(self.mem.ram.len().saturating_sub(idx));
            self.mem.ram[idx..idx + avail].copy_from_slice(&data[..avail]);
            return;
        }
        if self.chip == Chip::S3 && (0x3C00_0000..0x3E00_0000).contains(&addr) {
            let mut pos = 0usize;
            while pos < data.len() {
                let a = addr.wrapping_add(pos as u32);
                if !(0x3C00_0000..0x3E00_0000).contains(&a) {
                    break;
                }
                let e = self.mmu[(a >> 16 & 0x1FF) as usize];
                if e & 0x4000 != 0 || e & 0x8000 == 0 {
                    break;
                }
                let page_off = (a as usize) & 0xFFFF;
                let off = ((e as usize & 0x3FFF) << 16) | page_off;
                let chunk = (data.len() - pos)
                    .min(0x10000 - page_off)
                    .min(self.mem.psram.len().saturating_sub(off));
                if chunk == 0 {
                    break;
                }
                self.mem.psram[off..off + chunk].copy_from_slice(&data[pos..pos + chunk]);
                pos += chunk;
            }
        }
    }
    /// DMA out of memory-mapped flash (constant data).
    fn cached_word(&self, a: u32) -> u32 {
        let off = match self.chip {
            Chip::C3 if (0x3C00_0000..0x3C80_0000).contains(&a) => {
                let e = self.mmu[(a >> 16 & 0x7F) as usize];
                if e & 0x100 != 0 {
                    return 0;
                }
                (e as usize) << 16 | (a as usize & 0xFFFF)
            }
            Chip::S3 if (0x3C00_0000..0x3E00_0000).contains(&a) => {
                let e = self.mmu[(a >> 16 & 0x1FF) as usize];
                if e & 0x4000 != 0 {
                    return 0;
                }
                let off = (e as usize & 0x3FFF) << 16 | (a as usize & 0xFFFF);
                if e & 0x8000 != 0 {
                    return self.mem.psram.get(off..off + 4).map_or(0, |b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
                }
                off
            }
            _ => return 0,
        };
        self.mem.flash.get(off..off + 4).map_or(0, |b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
}

/// A DMA descriptor list being walked.
pub struct Chain {
    desc: u32,
    ctl: u32,
    buf: u32,
    next: u32,
    pos: u32,
    loaded: bool,
    ch: usize,
}

impl Chain {
    fn new(desc: u32, ch: usize) -> Self {
        Chain { desc, ctl: 0, buf: 0, next: 0, pos: 0, loaded: false, ch }
    }
}

fn crc8(data: &[u8]) -> u8 {
    let mut crc = 0u8;
    for b in data {
        crc ^= b;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { crc >> 1 ^ 0x8C } else { crc >> 1 };
        }
    }
    crc
}
