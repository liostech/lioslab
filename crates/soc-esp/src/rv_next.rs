//! Next-generation RISC-V Espressif SoCs: ESP32-C6, ESP32-H2, and ESP32-P4.
//!
//! Built on `cpu_rv32::Cpu` (with `RV32F` hardware FPU and dual-core SMP on
//! ESP32-P4) with real TRM memory maps, GPIO matrix + IO_MUX, UART0/UART1,
//! I2C0/I2C1, GPSPI2, LEDC PWM, Timer Groups 0/1, 16 MHz Systimer, SAR ADC,
//! Interrupt Matrix, GDMA, PMU/LP_AON Light & Deep Sleep, and hardware RNG.

use crate::i2c::I2c;
use crate::ledc::Ledc;
use crate::spi::Spi;
use crate::timer::{Group, Systimer};
use crate::Chip;
use cpu_rv32::{Cpu, Step};
use lio_core::*;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum NextChip {
    /// ESP32-C6: 160 MHz RV32IMAC, 512 KB HP SRAM, 31 GPIOs, Wi-Fi 6 + BLE + 802.15.4.
    C6,
    /// ESP32-H2: 96 MHz RV32IMAC, 320 KB HP SRAM, 28 GPIOs, BLE + 802.15.4.
    H2,
    /// ESP32-P4: 360 MHz dual-core RV32IMAFC, 768 KB HP SRAM, 55 GPIOs.
    P4,
}

impl NextChip {
    pub const fn hz(self) -> u64 {
        match self {
            NextChip::C6 => 160_000_000,
            NextChip::H2 => 96_000_000,
            NextChip::P4 => 360_000_000,
        }
    }

    pub const fn dual_core(self) -> bool {
        matches!(self, NextChip::P4)
    }

    pub const fn has_fpu(self) -> bool {
        matches!(self, NextChip::P4)
    }

    pub const fn pins(self) -> usize {
        match self {
            NextChip::C6 => 31,
            NextChip::H2 => 28,
            NextChip::P4 => 55,
        }
    }

    pub const fn ram_size(self) -> usize {
        match self {
            NextChip::C6 => 512 << 10,
            NextChip::H2 => 320 << 10,
            NextChip::P4 => 768 << 10,
        }
    }

    pub const fn default_flash_size(self) -> usize {
        match self {
            NextChip::P4 => 16 << 20,
            NextChip::C6 | NextChip::H2 => 4 << 20,
        }
    }

    pub const fn ram_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x4080_0000,
            NextChip::P4 => 0x4FF0_0000,
        }
    }

    pub const fn flash_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x4200_0000,
            NextChip::P4 => 0x4000_0000,
        }
    }

    pub const fn rom_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x4000_0000,
            NextChip::P4 => 0x4FC0_0000,
        }
    }

    pub const fn uart0_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6000_0000,
            NextChip::P4 => 0x500C_A000,
        }
    }

    pub const fn uart1_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6000_1000,
            NextChip::P4 => 0x500C_B000,
        }
    }

    pub const fn i2c0_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6000_4000,
            NextChip::P4 => 0x500C_4000,
        }
    }

    pub const fn i2c1_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6000_5000,
            NextChip::P4 => 0x500C_5000,
        }
    }

    pub const fn ledc_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6000_7000,
            NextChip::P4 => 0x500C_7000,
        }
    }

    pub const fn timg0_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6000_8000,
            NextChip::P4 => 0x500C_2000,
        }
    }

    pub const fn timg1_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6000_9000,
            NextChip::P4 => 0x500C_3000,
        }
    }

    pub const fn systimer_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6000_A000,
            NextChip::P4 => 0x500E_4000,
        }
    }

    pub const fn adc_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6000_E000,
            NextChip::P4 => 0x500E_E000,
        }
    }

    pub const fn intmtx_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6001_0000,
            NextChip::P4 => 0x500D_6000,
        }
    }

    pub const fn gdma_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6008_0000,
            NextChip::P4 => 0x5008_0000,
        }
    }

    pub const fn spi2_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6008_1000,
            NextChip::P4 => 0x5008_1000,
        }
    }

    pub const fn gpio_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6009_1000,
            NextChip::P4 => 0x500E_0000,
        }
    }

    pub const fn iomux_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6009_0000,
            NextChip::P4 => 0x500E_1000,
        }
    }

    pub const fn pmu_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x600B_0000,
            NextChip::P4 => 0x5011_0000,
        }
    }

    pub const fn hp_sys_base(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x6009_5000,
            NextChip::P4 => 0x500E_5000,
        }
    }

    pub const fn rng_addr(self) -> u32 {
        match self {
            NextChip::C6 | NextChip::H2 => 0x600B_2800,
            NextChip::P4 => 0x5011_F000,
        }
    }

    /// ADC1 channel -> GPIO pin number on real silicon.
    pub const fn adc1_pin(self, ch: usize) -> Option<usize> {
        match self {
            NextChip::C6 => if ch <= 6 { Some(ch) } else { None },
            NextChip::H2 => if ch <= 4 { Some(ch + 1) } else { None },
            NextChip::P4 => if ch <= 7 { Some(16 + ch) } else { None },
        }
    }
}

/// Peripheral interrupt source IDs in the interrupt matrix.
const SRC_UART0: usize = 29;
const SRC_UART1: usize = 30;
const SRC_I2C0: usize = 31;
const SRC_I2C1: usize = 32;
const SRC_SPI2: usize = 33;
const SRC_TIMG0_T0: usize = 34;
const SRC_TIMG1_T0: usize = 35;
const SRC_SYSTIMER0: usize = 37;
const SRC_SYSTIMER1: usize = 38;
const SRC_SYSTIMER2: usize = 39;
const SRC_LEDC: usize = 40;

pub struct EspRvNext {
    chip: NextChip,
    cpu: [Cpu; 2],
    core1_on: bool,
    bus: NextBus,
    bps: Breakpoints,
}

struct NextBus {
    chip: NextChip,
    flash: &'static mut [u8],
    rom: &'static [u8],
    ram: &'static mut [u8],
    rtc: &'static mut [u8],
    pads: Pads,
    gpio_out: u64,
    gpio_en: u64,
    gpio_in_sel: [u32; 256],
    gpio_out_sel: [u32; 64],
    iomux: [u32; 64],
    uart_rx_buf: [[u8; 64]; 2],
    uart_rx_head: [usize; 2],
    uart_rx_tail: [usize; 2],
    uart_int_ena: [u32; 2],
    i2c: [I2c; 2],
    spi2: Spi,
    ledc: Ledc,
    timg: [Group; 2],
    systimer: Systimer,
    /// SAR ADC control & last oneshot sample
    adc_regs: [u32; 32],
    adc_last: u32,
    /// Interrupt matrix: map[core][source] -> cpu irq line (1..=31)
    int_map: [[u8; 96]; 2],
    int_ena: [u32; 2],
    /// GDMA registers + mem-to-mem copy support
    gdma_regs: [u32; 64],
    /// PMU / LP_AON / HP_SYS registers + sleep & core1 boot controls
    pmu_regs: [u32; 64],
    hp_sys_regs: [u32; 64],
    core1_entry: u32,
    core1_start_req: bool,
    sleep_req: u8, // 0=none, 1=light, 2=deep
    sleep_wakeup_us: u64,
    rng: u32,
    now: u64,
    unmodelled: u32,
    last_unmodelled: u32,
}

#[inline]
fn le32(m: &[u8], i: usize) -> u32 {
    match m.get(i..i + 4) {
        Some(b) => u32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        None => 0,
    }
}

impl NextBus {
    fn new(
        chip: NextChip,
        flash: &'static mut [u8],
        rom: &'static [u8],
        ram: &'static mut [u8],
        rtc: &'static mut [u8],
    ) -> Self {
        Self {
            chip,
            flash,
            rom,
            ram,
            rtc,
            pads: Pads::new(chip.pins(), 3300, 3600),
            gpio_out: 0,
            gpio_en: 0,
            gpio_in_sel: [0; 256],
            gpio_out_sel: [0x100; 64],
            iomux: [0; 64],
            uart_rx_buf: [[0; 64]; 2],
            uart_rx_head: [0; 2],
            uart_rx_tail: [0; 2],
            uart_int_ena: [0; 2],
            i2c: [I2c::new(), I2c::new()],
            spi2: Spi::new(),
            ledc: Ledc::new(),
            timg: [Group::new(), Group::new()],
            systimer: Systimer::new(),
            adc_regs: [0; 32],
            adc_last: 0,
            int_map: [[0; 96]; 2],
            int_ena: [0xFFFF_FFFF; 2],
            gdma_regs: [0; 64],
            pmu_regs: [0; 64],
            hp_sys_regs: [0; 64],
            core1_entry: 0,
            core1_start_req: false,
            sleep_req: 0,
            sleep_wakeup_us: 0,
            rng: 0xC624_9BDF,
            now: 0,
            unmodelled: 0,
            last_unmodelled: 0,
        }
    }

    fn reset_peripherals(&mut self) {
        self.gpio_out = 0;
        self.gpio_en = 0;
        self.gpio_in_sel = [0; 256];
        self.gpio_out_sel = [0x100; 64];
        self.iomux = [0; 64];
        self.uart_rx_head = [0; 2];
        self.uart_rx_tail = [0; 2];
        self.uart_int_ena = [0; 2];
        self.i2c = [I2c::new(), I2c::new()];
        self.spi2 = Spi::new();
        self.ledc = Ledc::new();
        self.timg = [Group::new(), Group::new()];
        self.systimer = Systimer::new();
        self.adc_regs = [0; 32];
        self.adc_last = 0;
        self.int_map = [[0; 96]; 2];
        self.int_ena = [0xFFFF_FFFF; 2];
        self.gdma_regs = [0; 64];
        self.pmu_regs = [0; 64];
        self.hp_sys_regs = [0; 64];
        self.core1_entry = 0;
        self.core1_start_req = false;
        self.sleep_req = 0;
        self.sleep_wakeup_us = 0;
        self.unmodelled = 0;
        self.last_unmodelled = 0;
    }

    fn pull_rx(&mut self) {
        while let Some((idx, byte)) = self.pads.rx_pop() {
            let u = idx as usize;
            if u < 2 {
                let next = (self.uart_rx_head[u] + 1) & 63;
                if next != self.uart_rx_tail[u] {
                    self.uart_rx_buf[u][self.uart_rx_head[u]] = byte;
                    self.uart_rx_head[u] = next;
                }
            }
        }
    }

    fn rx_count(&self, u: usize) -> u32 {
        (self.uart_rx_head[u].wrapping_sub(self.uart_rx_tail[u]) & 63) as u32
    }

    fn pop_rx(&mut self, u: usize) -> u32 {
        if self.uart_rx_head[u] == self.uart_rx_tail[u] {
            return 0;
        }
        let b = self.uart_rx_buf[u][self.uart_rx_tail[u]];
        self.uart_rx_tail[u] = (self.uart_rx_tail[u] + 1) & 63;
        b as u32
    }

    fn sync_gpio(&mut self) {
        let n = self.chip.pins().min(64);
        for pin in 0..n {
            let bit = 1u64 << pin;
            let sel = self.gpio_out_sel[pin] & 0x1FF;
            // LEDC signals on C6/H2/P4 (45..52) or C3 (73..80)
            let ledc_ch = if (45..=52).contains(&sel) {
                Some((sel - 45) as usize)
            } else if (73..=80).contains(&sel) {
                Some((sel - 73) as usize)
            } else {
                None
            };
            let pull = match (self.iomux[pin] >> 7) & 3 {
                1 => PULL_DOWN,
                2 => PULL_UP,
                _ => PULL_NONE,
            };
            if let Some(ch) = ledc_ch {
                if self.gpio_en & bit != 0 {
                    let lvl = self.ledc.level(ch);
                    let duty = self.ledc.duty(ch, Chip::C3);
                    self.pads.set(
                        pin,
                        PadCfg { mode: MODE_ALT, driven: Some(lvl), pull, func: sel as u8, duty },
                    );
                    continue;
                }
            }
            let func = if sel < 256 { sel as u8 } else { 0 };
            if self.gpio_en & bit != 0 {
                let hi = self.gpio_out & bit != 0;
                self.pads.set(pin, PadCfg { mode: if func != 0 { MODE_ALT } else { MODE_OUTPUT }, driven: Some(hi), pull, func, duty: 0 });
            } else {
                self.pads.set(pin, PadCfg { mode: if func != 0 { MODE_ALT } else { MODE_INPUT }, driven: None, pull, func, duty: 0 });
            }
        }
    }

    fn gpio_in(&self) -> u64 {
        let mut v = 0u64;
        for pin in 0..self.chip.pins().min(64) {
            if self.pads.pins[pin].level == LEVEL_HIGH {
                v |= 1u64 << pin;
            }
        }
        v
    }

    fn ram_slice(&self, a: u32) -> Option<(&[u8], usize)> {
        let rb = self.chip.ram_base();
        if a >= rb && (a - rb) < self.ram.len() as u32 {
            return Some((self.ram, (a - rb) as usize));
        }
        let fb = self.chip.flash_base();
        if a >= fb && (a - fb) < self.flash.len() as u32 {
            return Some((self.flash, (a - fb) as usize));
        }
        let romb = self.chip.rom_base();
        if a >= romb && (a - romb) < self.rom.len() as u32 {
            return Some((self.rom, (a - romb) as usize));
        }
        if (0x5000_0000..0x5000_4000).contains(&a) {
            let off = (a - 0x5000_0000) as usize;
            if off < self.rtc.len() {
                return Some((self.rtc, off));
            }
        }
        None
    }

    fn ram_mut(&mut self, a: u32, size: usize) -> Option<&mut [u8]> {
        let rb = self.chip.ram_base();
        if a >= rb && ((a - rb) as usize) + size <= self.ram.len() {
            let off = (a - rb) as usize;
            return Some(&mut self.ram[off..off + size]);
        }
        if (0x5000_0000..0x5000_4000).contains(&a) {
            let off = (a - 0x5000_0000) as usize;
            if off + size <= self.rtc.len() {
                return Some(&mut self.rtc[off..off + size]);
            }
        }
        None
    }

    fn uart_idx(&self, a: u32) -> Option<(usize, u32)> {
        let u0 = self.chip.uart0_base();
        let u1 = self.chip.uart1_base();
        if a >= u0 && a < u0 + 0x1000 {
            Some((0, a - u0))
        } else if a >= u1 && a < u1 + 0x1000 {
            Some((1, a - u1))
        } else {
            None
        }
    }

    fn next_rng(&mut self) -> u32 {
        let mut x = self.rng;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.rng = x;
        x
    }

    /// Execute a GDMA memory-to-memory descriptor chain when `OUT_LINK_START` is triggered.
    fn gdma_mem2mem(&mut self, in_desc: u32, out_desc: u32) {
        if in_desc == 0 || out_desc == 0 {
            return;
        }
        let mut src_d = out_desc;
        let mut dst_d = in_desc;
        for _ in 0..32 {
            let sh = self.read_word(src_d, true);
            let sbuf = self.read_word(src_d.wrapping_add(4), true);
            let snext = self.read_word(src_d.wrapping_add(8), true);
            let dh = self.read_word(dst_d, true);
            let dbuf = self.read_word(dst_d.wrapping_add(4), true);
            let dnext = self.read_word(dst_d.wrapping_add(8), true);
            let slen = ((sh >> 12) & 0xFFF) as usize;
            let dcap = (dh & 0xFFF) as usize;
            let n = slen.min(dcap);
            for i in 0..n {
                let b = self.read8(sbuf.wrapping_add(i as u32));
                self.write8(dbuf.wrapping_add(i as u32), b);
            }
            // Write actual length & clear owner bit on destination descriptor
            let new_dh = (dh & !0x80FF_F000) | ((n as u32) << 12);
            self.write_word(dst_d, 4, new_dh);
            if snext == 0 || dnext == 0 {
                break;
            }
            src_d = snext;
            dst_d = dnext;
        }
    }

    fn service_peripherals(&mut self) {
        let now = self.now;
        self.i2c[0].service(now);
        self.i2c[1].service(now);
        self.spi2.service(now, Chip::C3);
        self.ledc.service(now, Chip::C3);
        if self.ledc.dirty != 0 {
            self.ledc.dirty = 0;
            self.sync_gpio();
        }
        self.timg[0].service(now, Chip::C3);
        self.timg[1].service(now, Chip::C3);
        self.systimer.service(now, Chip::C3);
    }

    fn next_event(&self) -> u64 {
        self.i2c[0]
            .next_event()
            .min(self.i2c[1].next_event())
            .min(self.spi2.next_event())
            .min(self.ledc.next_event())
            .min(self.timg[0].next_event(Chip::C3))
            .min(self.timg[1].next_event(Chip::C3))
            .min(self.systimer.next_event(Chip::C3))
    }

    /// Compute highest-priority pending interrupt line (1..=31) for `core`.
    fn pending_irq(&mut self, core: usize) -> Option<u32> {
        let mut active = [false; 48];
        active[SRC_UART0] = self.rx_count(0) > 0 && (self.uart_int_ena[0] & 1 != 0);
        active[SRC_UART1] = self.rx_count(1) > 0 && (self.uart_int_ena[1] & 1 != 0);
        active[SRC_I2C0] = self.i2c[0].irq();
        active[SRC_I2C1] = self.i2c[1].irq();
        active[SRC_SPI2] = self.spi2.irq(Chip::C3);
        active[SRC_TIMG0_T0] = self.timg[0].irq(0) || self.timg[0].irq(1);
        active[SRC_TIMG1_T0] = self.timg[1].irq(0) || self.timg[1].irq(1);
        active[SRC_SYSTIMER0] = self.systimer.irq(0);
        active[SRC_SYSTIMER1] = self.systimer.irq(1);
        active[SRC_SYSTIMER2] = self.systimer.irq(2);
        active[SRC_LEDC] = self.ledc.irq(Chip::C3);

        let mut best: Option<u32> = None;
        for (src, &on) in active.iter().enumerate() {
            if on {
                let line = self.int_map[core][src] as u32;
                if (1..=31).contains(&line) && (self.int_ena[core] & (1 << line) != 0) {
                    best = Some(best.map_or(line, |b| b.max(line)));
                }
            }
        }
        best
    }

    fn read_word(&mut self, a: u32, peek: bool) -> u32 {
        if let Some((slice, off)) = self.ram_slice(a) {
            return le32(slice, off);
        }
        if let Some((u, off)) = self.uart_idx(a) {
            return match off {
                0x00 => if peek { 0 } else { self.pop_rx(u) },
                0x04 => (1 << 1) | (1 << 14) | ((self.rx_count(u) > 0) as u32),
                0x08 => ((self.rx_count(u) > 0) as u32) & self.uart_int_ena[u],
                0x0C => self.uart_int_ena[u],
                0x1C => self.rx_count(u),
                _ => 0,
            };
        }
        let i0 = self.chip.i2c0_base();
        if a >= i0 && a < i0 + 0x1000 {
            return self.i2c[0].read((a - i0) as usize, peek);
        }
        let i1 = self.chip.i2c1_base();
        if a >= i1 && a < i1 + 0x1000 {
            return self.i2c[1].read((a - i1) as usize, peek);
        }
        let sb = self.chip.spi2_base();
        if a >= sb && a < sb + 0x1000 {
            return self.spi2.read((a - sb) as usize, Chip::C3);
        }
        let lb = self.chip.ledc_base();
        if a >= lb && a < lb + 0x1000 {
            return self.ledc.read((a - lb) as usize, Chip::C3);
        }
        let t0 = self.chip.timg0_base();
        if a >= t0 && a < t0 + 0x1000 {
            return self.timg[0].read((a - t0) as usize, Chip::C3);
        }
        let t1 = self.chip.timg1_base();
        if a >= t1 && a < t1 + 0x1000 {
            return self.timg[1].read((a - t1) as usize, Chip::C3);
        }
        let tb = self.chip.systimer_base();
        if a >= tb && a < tb + 0x1000 {
            return self.systimer.read((a - tb) as usize);
        }
        let ab = self.chip.adc_base();
        if a >= ab && a < ab + 0x1000 {
            let off = (a - ab) as usize;
            return match off {
                // SAR1DATA_STATUS / ONETIME_SAMPLE result
                0x2C => self.adc_last,
                // INT_RAW: ADC1_DONE always ready after sample
                0x44 => 1 << 31,
                o if o / 4 < self.adc_regs.len() => self.adc_regs[o / 4],
                _ => 0,
            };
        }
        let ib = self.chip.intmtx_base();
        if a >= ib && a < ib + 0x2000 {
            let core = if self.chip.dual_core() && a >= ib + 0x1000 { 1 } else { 0 };
            let off = ((a - ib) & 0xFFF) as usize;
            let src = off / 4;
            return self.int_map[core].get(src).copied().unwrap_or(0) as u32;
        }
        let db = self.chip.gdma_base();
        if a >= db && a < db + 0x1000 {
            let off = (a - db) as usize;
            return self.gdma_regs.get(off / 4).copied().unwrap_or(0);
        }
        let gb = self.chip.gpio_base();
        if a >= gb && a < gb + 0x1000 {
            let off = a - gb;
            return match off {
                0x04 => self.gpio_out as u32,
                0x10 => (self.gpio_out >> 32) as u32,
                0x20 => self.gpio_en as u32,
                0x2C => (self.gpio_en >> 32) as u32,
                0x3C => self.gpio_in() as u32,
                0x40 => (self.gpio_in() >> 32) as u32,
                0x154..=0x550 => self.gpio_in_sel[((off - 0x154) / 4) as usize & 255],
                0x554..=0x650 => self.gpio_out_sel[((off - 0x554) / 4) as usize & 63],
                _ => 0,
            };
        }
        let mb = self.chip.iomux_base();
        if a >= mb && a < mb + 0x1000 {
            let off = (a - mb) as usize;
            return if off >= 4 && (off - 4) / 4 < 64 {
                self.iomux[(off - 4) / 4]
            } else {
                0
            };
        }
        let pb = self.chip.pmu_base();
        if a >= pb && a < pb + 0x1000 {
            let off = (a - pb) as usize;
            return self.pmu_regs.get(off / 4).copied().unwrap_or(0);
        }
        let hb = self.chip.hp_sys_base();
        if a >= hb && a < hb + 0x1000 {
            let off = (a - hb) as usize;
            return self.hp_sys_regs.get(off / 4).copied().unwrap_or(0);
        }
        if a == self.chip.rng_addr() || a == 0x6002_60B0 {
            return if peek { self.rng } else { self.next_rng() };
        }
        // INTPRI / CLIC / PCR clock-reset control windows
        if (0x600C_5000..0x600C_6000).contains(&a) {
            let off = a - 0x600C_5000;
            return if off == 0x00 { self.int_ena[0] } else { 0 };
        }
        if (0x6009_6000..0x6009_8000).contains(&a) || (0x500E_6000..0x500E_8000).contains(&a) {
            return 1; // PCR / clock-ready status
        }
        if !peek {
            self.unmodelled = self.unmodelled.wrapping_add(1);
            self.last_unmodelled = a;
        }
        0
    }

    fn write_word(&mut self, a: u32, size: usize, val: u32) {
        if let Some(slot) = self.ram_mut(a, size) {
            slot.copy_from_slice(&val.to_le_bytes()[..size]);
            return;
        }
        if let Some((u, off)) = self.uart_idx(a) {
            match off {
                0x00 => self.pads.uart_tx(u as u32, (val & 0xFF) as u8),
                0x0C => self.uart_int_ena[u] = val,
                _ => {}
            }
            return;
        }
        let i0 = self.chip.i2c0_base();
        if a >= i0 && a < i0 + 0x1000 {
            self.i2c[0].write((a - i0) as usize, val, 0, self.now, Chip::C3, &mut self.pads);
            return;
        }
        let i1 = self.chip.i2c1_base();
        if a >= i1 && a < i1 + 0x1000 {
            self.i2c[1].write((a - i1) as usize, val, 1, self.now, Chip::C3, &mut self.pads);
            return;
        }
        let sb = self.chip.spi2_base();
        if a >= sb && a < sb + 0x1000 {
            if let Some(rq) = self.spi2.write((a - sb) as usize, val, Chip::C3) {
                let w0 = crate::spi::layout(Chip::C3).w0 / 4;
                let mut tx = [0u8; 64];
                for i in 0..16 {
                    tx[i * 4..i * 4 + 4].copy_from_slice(&self.spi2.regs[w0 + i].to_le_bytes());
                }
                let mut rx = [0u8; 64];
                self.spi2.transfer(
                    0,
                    &rq,
                    self.now,
                    Chip::C3,
                    &mut self.pads,
                    &mut |i| tx.get(i).copied().unwrap_or(0),
                    &mut |i, b| {
                        if let Some(s) = rx.get_mut(i) {
                            *s = b;
                        }
                    },
                );
                for i in 0..16 {
                    self.spi2.regs[w0 + i] = u32::from_le_bytes([
                        rx[i * 4],
                        rx[i * 4 + 1],
                        rx[i * 4 + 2],
                        rx[i * 4 + 3],
                    ]);
                }
            }
            return;
        }
        let lb = self.chip.ledc_base();
        if a >= lb && a < lb + 0x1000 {
            self.ledc.write((a - lb) as usize, val, self.now, Chip::C3);
            if self.ledc.dirty != 0 {
                self.ledc.dirty = 0;
                self.sync_gpio();
            }
            return;
        }
        let t0 = self.chip.timg0_base();
        if a >= t0 && a < t0 + 0x1000 {
            self.timg[0].write((a - t0) as usize, val, self.now, Chip::C3);
            return;
        }
        let t1 = self.chip.timg1_base();
        if a >= t1 && a < t1 + 0x1000 {
            self.timg[1].write((a - t1) as usize, val, self.now, Chip::C3);
            return;
        }
        let tb = self.chip.systimer_base();
        if a >= tb && a < tb + 0x1000 {
            self.systimer.write((a - tb) as usize, val, self.now, Chip::C3);
            return;
        }
        let ab = self.chip.adc_base();
        if a >= ab && a < ab + 0x1000 {
            let off = (a - ab) as usize;
            if off / 4 < self.adc_regs.len() {
                self.adc_regs[off / 4] = val;
            }
            // ONETIME_SAMPLE register (offset 0x20): bit 29 = START, bits [28:25] = channel, [24:23] = atten
            if off == 0x20 && (val & (1 << 29) != 0) {
                let ch = ((val >> 25) & 0xF) as usize;
                let atten = (val >> 23) & 3;
                let full_mv = match atten {
                    0 => 950u32,
                    1 => 1250,
                    2 => 1750,
                    _ => 3300,
                };
                let mv = self.chip.adc1_pin(ch).map_or(0, |p| self.pads.millivolts(p) as u32);
                let code = ((mv * 4095) / full_mv).min(4095);
                self.adc_last = code | ((ch as u32) << 13);
            }
            return;
        }
        let ib = self.chip.intmtx_base();
        if a >= ib && a < ib + 0x2000 {
            let core = if self.chip.dual_core() && a >= ib + 0x1000 { 1 } else { 0 };
            let off = ((a - ib) & 0xFFF) as usize;
            if let Some(slot) = self.int_map[core].get_mut(off / 4) {
                *slot = (val & 0x1F) as u8;
            }
            return;
        }
        let db = self.chip.gdma_base();
        if a >= db && a < db + 0x1000 {
            let off = (a - db) as usize;
            if let Some(r) = self.gdma_regs.get_mut(off / 4) {
                *r = val;
            }
            // OUT_LINK (0x84) bit 29 = START -> execute mem2mem copy if IN_LINK (0x24) has a descriptor
            if off == 0x84 && (val & (1 << 29) != 0) {
                let in_desc = self.gdma_regs[0x24 / 4] & 0x000F_FFFF;
                let out_desc = val & 0x000F_FFFF;
                let base = self.chip.ram_base();
                self.gdma_mem2mem(base | in_desc, base | out_desc);
            }
            return;
        }
        let gb = self.chip.gpio_base();
        if a >= gb && a < gb + 0x1000 {
            let off = a - gb;
            match off {
                0x04 => self.gpio_out = (self.gpio_out & !0xFFFF_FFFF) | (val as u64),
                0x08 => self.gpio_out |= val as u64,
                0x0C => self.gpio_out &= !(val as u64),
                0x10 => self.gpio_out = (self.gpio_out & 0xFFFF_FFFF) | ((val as u64) << 32),
                0x14 => self.gpio_out |= (val as u64) << 32,
                0x18 => self.gpio_out &= !((val as u64) << 32),
                0x20 => self.gpio_en = (self.gpio_en & !0xFFFF_FFFF) | (val as u64),
                0x24 => self.gpio_en |= val as u64,
                0x28 => self.gpio_en &= !(val as u64),
                0x2C => self.gpio_en = (self.gpio_en & 0xFFFF_FFFF) | ((val as u64) << 32),
                0x30 => self.gpio_en |= (val as u64) << 32,
                0x34 => self.gpio_en &= !((val as u64) << 32),
                0x154..=0x550 => self.gpio_in_sel[((off - 0x154) / 4) as usize & 255] = val,
                0x554..=0x650 => self.gpio_out_sel[((off - 0x554) / 4) as usize & 63] = val,
                _ => return,
            }
            self.sync_gpio();
            return;
        }
        let mb = self.chip.iomux_base();
        if a >= mb && a < mb + 0x1000 {
            let off = (a - mb) as usize;
            if off >= 4 && (off - 4) / 4 < 64 {
                self.iomux[(off - 4) / 4] = val;
                self.sync_gpio();
            }
            return;
        }
        let pb = self.chip.pmu_base();
        if a >= pb && a < pb + 0x1000 {
            let off = (a - pb) as usize;
            if let Some(r) = self.pmu_regs.get_mut(off / 4) {
                *r = val;
            }
            // PMU_HP_SLP_LP_DIG_POWER / SLEEP_START trigger (off 0x100 = wakeup_us, off 0x104 = bit0 light / bit1 deep)
            if off == 0x100 {
                self.sleep_wakeup_us = val as u64;
            } else if off == 0x104 && val != 0 {
                self.sleep_req = if val & 2 != 0 { 2 } else { 1 };
            }
            return;
        }
        let hb = self.chip.hp_sys_base();
        if a >= hb && a < hb + 0x1000 {
            let off = (a - hb) as usize;
            if let Some(r) = self.hp_sys_regs.get_mut(off / 4) {
                *r = val;
            }
            // ESP32-P4 dual-core boot control:
            // off 0x20 = core1 entry PC, off 0x24 = core1 start/unstall (bit 0 = 1)
            if self.chip.dual_core() {
                if off == 0x20 {
                    self.core1_entry = val;
                } else if off == 0x24 && (val & 1 != 0) && self.core1_entry != 0 {
                    self.core1_start_req = true;
                }
            }
            return;
        }
        if (0x600C_5000..0x600C_6000).contains(&a) {
            if a == 0x600C_5000 {
                self.int_ena[0] = val;
            }
            return;
        }
        if (0x6009_6000..0x6009_8000).contains(&a) || (0x500E_6000..0x500E_8000).contains(&a) {
            return;
        }
        self.unmodelled = self.unmodelled.wrapping_add(1);
        self.last_unmodelled = a;
    }

    /// Try to load an ESP 0xE9 image (at flash offset `off`) into RAM and return its entry PC.
    fn load_esp_image(&mut self, off: usize) -> Option<u32> {
        let hdr = self.flash.get(off..off + 24)?;
        if hdr[0] != 0xE9 {
            return None;
        }
        let segs = hdr[1] as usize;
        if segs == 0 || segs > 16 {
            return None;
        }
        let entry = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
        let mut cur = off + 24;
        for _ in 0..segs {
            let sh = self.flash.get(cur..cur + 8)?;
            let load_addr = u32::from_le_bytes([sh[0], sh[1], sh[2], sh[3]]);
            let data_len = u32::from_le_bytes([sh[4], sh[5], sh[6], sh[7]]) as usize;
            cur += 8;
            let data = self.flash.get(cur..cur + data_len)?;
            let rb = self.chip.ram_base();
            if load_addr >= rb && ((load_addr - rb) as usize) + data_len <= self.ram.len() {
                let dst = (load_addr - rb) as usize;
                self.ram[dst..dst + data_len].copy_from_slice(data);
            }
            cur += data_len;
        }
        Some(entry)
    }
}

impl Bus for NextBus {
    fn read8(&mut self, addr: u32) -> u8 {
        if let Some((slice, off)) = self.ram_slice(addr) {
            return slice.get(off).copied().unwrap_or(0);
        }
        let w = self.read_word(addr & !3, false);
        (w >> ((addr & 3) * 8)) as u8
    }
    fn read16(&mut self, addr: u32) -> u16 {
        if let Some((slice, off)) = self.ram_slice(addr) {
            if let Some(b) = slice.get(off..off + 2) {
                return u16::from_le_bytes([b[0], b[1]]);
            }
        }
        let w = self.read_word(addr & !3, false);
        (w >> ((addr & 3) * 8)) as u16
    }
    fn read32(&mut self, addr: u32) -> u32 {
        self.read_word(addr, false)
    }
    fn write8(&mut self, addr: u32, val: u8) {
        self.write_word(addr, 1, val as u32);
    }
    fn write16(&mut self, addr: u32, val: u16) {
        self.write_word(addr, 2, val as u32);
    }
    fn write32(&mut self, addr: u32, val: u32) {
        self.write_word(addr, 4, val);
    }
}

impl EspRvNext {
    pub fn new(
        chip: NextChip,
        flash: &'static mut [u8],
        rom: &'static [u8],
        ram: &'static mut [u8],
        rtc: &'static mut [u8],
    ) -> Self {
        let mut c0 = Cpu::new();
        let mut c1 = Cpu::new();
        c0.hartid = 0;
        c1.hartid = 1;
        c0.has_f = chip.has_fpu();
        c1.has_f = chip.has_fpu();
        let mut m = Self {
            chip,
            cpu: [c0, c1],
            core1_on: false,
            bus: NextBus::new(chip, flash, rom, ram, rtc),
            bps: Breakpoints::new(),
        };
        m.reset();
        m.bus.pads.clear_events();
        m
    }

    pub fn set_flash(&mut self, flash: &'static mut [u8]) {
        self.bus.flash = flash;
    }

    fn restart(&mut self, preserve_rtc: bool) {
        self.bus.ram.fill(0);
        if !preserve_rtc {
            self.bus.rtc.fill(0);
        }
        self.bus.reset_peripherals();
        self.bus.now = self.cpu[0].cycles;
        self.core1_on = false;

        let entry = if self.bus.rom.len() >= 4 && self.bus.rom[..4] != [0, 0, 0, 0] {
            self.chip.rom_base()
        } else if let Some(pc) = self.bus.load_esp_image(0x10000).or_else(|| self.bus.load_esp_image(0)) {
            pc
        } else {
            self.chip.flash_base()
        };
        self.cpu[0].reset(entry);
        self.cpu[0].x[2] = self.chip.ram_base() + (self.bus.ram.len() as u32).saturating_sub(16);
        self.cpu[1].cycles = self.cpu[0].cycles;
    }
}

impl Machine for EspRvNext {
    fn reset(&mut self) {
        self.restart(false);
    }

    fn run(&mut self, max_cycles: u64) -> Stop {
        let end = self.cpu[0].cycles.saturating_add(max_cycles);
        self.bus.pads.poll(self.cpu[0].cycles);
        let single = self.bps.any();
        let mut first = true;
        while self.cpu[0].cycles < end {
            let k = (self.core1_on && self.cpu[1].cycles < self.cpu[0].cycles) as usize;
            if k == 0 && single && !first && !self.cpu[0].sleeping && self.bps.hit(self.cpu[0].pc) {
                return Stop::Breakpoint;
            }
            first = false;
            let now = self.cpu[k].cycles;
            self.bus.now = now;
            self.bus.pads.now = now;
            self.bus.pull_rx();
            self.bus.service_peripherals();
            self.cpu[k].irq = self.bus.pending_irq(k);

            match self.cpu[k].step(&mut self.bus) {
                Step::Ok => {}
                Step::Sleeping => {
                    let next_ev = self.bus.next_event().min(end);
                    let to = if self.core1_on && !self.cpu[1 - k].sleeping {
                        next_ev.min(self.cpu[1 - k].cycles.max(now) + 4)
                    } else {
                        next_ev
                    };
                    self.cpu[k].cycles = to.max(now + 1);
                    if k == 0 && self.cpu[0].cycles >= end {
                        break;
                    }
                }
                Step::Bkpt => {
                    if k == 0 {
                        return Stop::Bkpt;
                    }
                    self.core1_on = false;
                }
            }

            if self.bus.core1_start_req && self.chip.dual_core() {
                self.bus.core1_start_req = false;
                let ep = self.bus.core1_entry;
                self.cpu[1].cycles = self.cpu[0].cycles;
                self.cpu[1].reset(ep);
                self.cpu[1].x[2] = self.chip.ram_base() + (self.bus.ram.len() as u32).saturating_sub(0x4010);
                self.core1_on = true;
            }

            if self.bus.sleep_req != 0 {
                let mode = self.bus.sleep_req;
                let us = self.bus.sleep_wakeup_us;
                self.bus.sleep_req = 0;
                let delta = us.saturating_mul(self.chip.hz() / 1_000_000).max(1);
                self.cpu[0].cycles = self.cpu[0].cycles.saturating_add(delta);
                if mode == 2 {
                    // Deep sleep: reboot preserving RTC slow RAM
                    self.restart(true);
                    return Stop::Reset;
                }
            }
        }
        Stop::Budget
    }

    fn step(&mut self) -> Stop {
        self.bus.now = self.cpu[0].cycles;
        self.bus.pads.now = self.cpu[0].cycles;
        self.bus.pull_rx();
        self.bus.service_peripherals();
        self.cpu[0].irq = self.bus.pending_irq(0);
        match self.cpu[0].step(&mut self.bus) {
            Step::Ok | Step::Sleeping => Stop::Budget,
            Step::Bkpt => Stop::Bkpt,
        }
    }

    fn cycles(&self) -> u64 {
        self.cpu[0].cycles
    }

    fn clock_hz(&self) -> u32 {
        self.chip.hz() as u32
    }

    fn pads(&mut self) -> &mut Pads {
        &mut self.bus.pads
    }

    fn breakpoints(&mut self) -> &mut Breakpoints {
        &mut self.bps
    }

    /// 0..=36: Core 0 (x0-x31, pc, mstatus, mcause, mepc, mtvec).
    /// 37..=73: Core 1 (ESP32-P4 SMP).
    /// 74..=105: Core 0 RV32F f0-f31 (IEEE-754 bits), 106: fcsr.
    fn reg(&self, id: u32) -> u64 {
        if id >= 74 {
            return (match id {
                74..=105 => self.cpu[0].f[(id - 74) as usize].to_bits(),
                106 => self.cpu[0].fcsr,
                _ => 0,
            }) as u64;
        }
        let core = if id >= 37 { 1 } else { 0 };
        let c = &self.cpu[core];
        (match id % 37 {
            0..=31 => c.x[(id % 37) as usize],
            32 => c.pc,
            33 => c.mstatus,
            34 => c.mcause,
            35 => c.mepc,
            36 => c.mtvec,
            _ => 0,
        }) as u64
    }

    fn peek32(&mut self, addr: u32) -> u32 {
        self.bus.read_word(addr & !3, true)
    }

    fn stat(&self, id: u32) -> u32 {
        match id {
            0 => self.cpu[0].sleeping as u32,
            2 => self.cpu[0].fault_pc,
            3 => self.bus.unmodelled,
            4 => self.bus.last_unmodelled,
            _ => 0,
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
    fn esp32c6_h2_p4_execute_rv32_uart_and_gpio() {
        for chip in [NextChip::C6, NextChip::H2, NextChip::P4] {
            let flash = leak(1 << 20, 0xFF);
            let u0 = chip.uart0_base() & !0xFFF;
            let gb = chip.gpio_base() & !0xFFF;
            let insns: [u32; 10] = [
                u0 | (5 << 7) | 0x37,
                (('H' as u32) << 20) | (6 << 7) | 0x13,
                (6 << 20) | (5 << 15) | (2 << 12) | 0x23,
                (('i' as u32) << 20) | (6 << 7) | 0x13,
                (6 << 20) | (5 << 15) | (2 << 12) | 0x23,
                gb | (7 << 7) | 0x37,
                (0x100 << 20) | (8 << 7) | 0x13,
                ((0x24 >> 5) << 25) | (8 << 20) | (7 << 15) | (2 << 12) | ((0x24 & 0x1F) << 7) | 0x23,
                ((0x08 >> 5) << 25) | (8 << 20) | (7 << 15) | (2 << 12) | ((0x08 & 0x1F) << 7) | 0x23,
                0x0010_0073,
            ];
            for (i, w) in insns.iter().enumerate() {
                flash[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
            }

            let mut m = EspRvNext::new(chip, flash, leak(64, 0), leak(chip.ram_size(), 0), leak(16384, 0));
            let stop = m.run(1000);
            assert_eq!(stop, Stop::Bkpt, "{chip:?} should hit ebreak");
            assert_eq!(m.pads().pins[8].level, LEVEL_HIGH, "{chip:?} GPIO8 should be HIGH");

            let mut uart = Vec::new();
            let ring = &m.pads().ring;
            for i in 0..ring.head as usize {
                let e = ring.events[i & (RING_CAP - 1)];
                if e.kind == EV_UART_TX && e.a == 0 {
                    uart.push(e.data as u8);
                }
            }
            assert_eq!(uart, b"Hi", "{chip:?} UART0 should transmit Hi");
        }
    }

    #[test]
    fn esp32p4_rv32f_fpu_dual_core_and_peripherals() {
        let chip = NextChip::P4;
        let flash = leak(1 << 20, 0xFF);
        // Core 0 program at flash_base (0x4000_0000):
        //   1. Compute sqrt(3^2 + 4^2) = 5.0f using RV32F -> x12
        //   2. Start Core 1 at 0x4000_0080 via HP_SYS (0x500E_5020 / 0x500E_5024)
        //   3. Spin until Core 1 writes 0xCAFE to 0x4FF0_0000, then ebreak
        let hp = chip.hp_sys_base();
        let rb = chip.ram_base();
        let c0: [u32; 22] = [
            // x10 = 3.0f (0x4040_0000), x11 = 4.0f (0x4080_0000)
            0x4040_0000 | (10 << 7) | 0x37,
            0x4080_0000 | (11 << 7) | 0x37,
            (0x78 << 25) | (10 << 15) | (1 << 7) | 0x53,            // fmv.w.x f1, x10
            (0x78 << 25) | (11 << 15) | (2 << 7) | 0x53,            // fmv.w.x f2, x11
            (0x08 << 25) | (1 << 20) | (1 << 15) | (3 << 7) | 0x53, // fmul.s f3, f1, f1
            (3 << 27) | (2 << 20) | (2 << 15) | (4 << 7) | 0x43,    // fmadd.s f4, f2, f2, f3
            (0x2C << 25) | (4 << 15) | (5 << 7) | 0x53,             // fsqrt.s f5, f4
            (0x70 << 25) | (5 << 15) | (12 << 7) | 0x53,            // fmv.x.w x12, f5
            // Start Core 1 at 0x4000_0080
            hp | (5 << 7) | 0x37,                                   // lui x5, hp
            chip.flash_base() | (6 << 7) | 0x37,                    // lui x6, flash_base
            (0x80 << 20) | (6 << 15) | (6 << 7) | 0x13,             // addi x6, x6, 0x80
            ((0x20 >> 5) << 25) | (6 << 20) | (5 << 15) | (2 << 12) | ((0x20 & 0x1F) << 7) | 0x23, // sw x6, 0x20(x5)
            (1 << 20) | (7 << 7) | 0x13,                            // addi x7, x0, 1
            ((0x24 >> 5) << 25) | (7 << 20) | (5 << 15) | (2 << 12) | ((0x24 & 0x1F) << 7) | 0x23, // sw x7, 0x24(x5)
            // Poll RAM[0] until non-zero
            rb | (8 << 7) | 0x37,                                   // lui x8, rb
            (8 << 15) | (2 << 12) | (9 << 7) | 0x03,                // lw x9, 0(x8)
            // beq x9, x0, -4  (offset -4 = 0x1FFC)
            (1 << 31) | (0x3F << 25) | (0 << 20) | (9 << 15) | (0 << 12) | (0xE << 8) | (1 << 7) | 0x63,
            0x0010_0073,                                            // ebreak
            0x0000_0013, 0x0000_0013, 0x0000_0013, 0x0000_0013,
        ];
        for (i, w) in c0.iter().enumerate() {
            flash[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
        // Core 1 program at 0x4000_0080: read mhartid (0xF14), write (0xCA00 | hartid) to RAM[0], ebreak
        let c1: [u32; 5] = [
            (0xF14 << 20) | (2 << 12) | (10 << 7) | 0x73,           // csrr x10, mhartid
            (0x123 << 20) | (10 << 15) | (10 << 7) | 0x13,          // addi x10, x10, 0x123 -> 0x124
            rb | (8 << 7) | 0x37,                                   // lui x8, rb
            (10 << 20) | (8 << 15) | (2 << 12) | 0x23,              // sw x10, 0(x8)
            0x0010_0073,                                            // ebreak
        ];
        for (i, w) in c1.iter().enumerate() {
            flash[0x80 + i * 4..0x80 + i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }

        let mut m = EspRvNext::new(chip, flash, leak(64, 0), leak(chip.ram_size(), 0), leak(16384, 0));
        // Drive 1650 mV on P4 ADC1 ch0 (GPIO16) -> expect ~2047
        m.pads().set_ext(16, EXT_ANALOG, 1650);
        assert_eq!(m.run(2000), Stop::Bkpt);
        assert_eq!(f32::from_bits(m.reg(12) as u32), 5.0f32, "P4 RV32F sqrt(3^2+4^2) == 5.0");
        assert_eq!(m.peek32(rb), 0x124, "P4 Core 1 (hartid=1) should have written 0x124 to SRAM");

        // Trigger SAR ADC oneshot conversion on channel 0, atten=3 (3300mV)
        m.bus.write32(chip.adc_base() + 0x20, (1 << 29) | (3 << 23));
        let adc = m.bus.read32(chip.adc_base() + 0x2C) & 0xFFF;
        assert!((2040..=2055).contains(&adc), "P4 ADC1 ch0 at 1650mV should read ~2047, got {adc}");

        // Hardware RNG varies across reads
        let r1 = m.bus.read32(chip.rng_addr());
        let r2 = m.bus.read32(chip.rng_addr());
        assert_ne!(r1, r2);

        // GPIO matrix input select (0x154..=0x550) & output func propagation
        for next_chip in [NextChip::C6, NextChip::H2, NextChip::P4] {
            let mut n = EspRvNext::new(
                next_chip,
                leak(next_chip.default_flash_size(), 0),
                leak(64, 0),
                leak(next_chip.ram_size(), 0),
                leak(16384, 0),
            );
            let gb = next_chip.gpio_base();
            // Route UART0 RX signal (6) to pin 10 via GPIO_FUNC6_IN_SEL_CFG
            n.bus.write32(gb + 0x154 + 6 * 4, 0x40 | 10);
            assert_eq!(n.peek32(gb + 0x154 + 6 * 4), 0x40 | 10);
            // Route I2C0 SCL signal (53) to GPIO4 output
            n.bus.write32(gb + 0x554 + 4 * 4, 53);
            assert_eq!(n.pads().cfg(4).func, 53);
            assert_eq!(n.pads().cfg(4).mode, MODE_ALT);
        }
    }
}
