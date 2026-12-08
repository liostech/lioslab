//! ESP32 (variant 0), ESP32-C3 (1), ESP32-S3 (2), ESP32-C6 (3), ESP32-H2 (4), ESP32-P4 (5).
use crate::Region;
use core::ptr::addr_of_mut;
use lio_core::*;
use soc_esp::{
    c3::Esp32C3,
    clamp_flash_size,
    rv_next::{EspRvNext, NextChip},
    sys::Mem,
    xtensa::EspXtensa,
    Chip, FLASH_SIZE, MAX_FLASH_SIZE, REG_WORDS,
};

const ROM_SIZE: usize = 0x70000;
const RAM_SIZE: usize = NextChip::P4.ram_size();
const PSRAM_SIZE: usize = 8 << 20;
pub const CAM_FRAME_CAP: usize = 65536;

static mut FLASH: [u8; MAX_FLASH_SIZE] = [0; MAX_FLASH_SIZE];
static mut FLASH_LEN: usize = FLASH_SIZE;
static mut RAM: [u8; RAM_SIZE] = [0; RAM_SIZE];
static mut PSRAM: [u8; PSRAM_SIZE] = [0; PSRAM_SIZE];
static mut CAM_FRAME: [u8; CAM_FRAME_CAP] = [0; CAM_FRAME_CAP];
static mut ROM: [u8; ROM_SIZE] = [0; ROM_SIZE];
static mut RTC: [u8; 16384] = [0; 16384];
static mut REGS: [u32; REG_WORDS] = [0; REG_WORDS];
static mut VARIANT: u32 = 0;

#[allow(clippy::large_enum_variant)]
pub enum Soc {
    C3(Esp32C3),
    Xtensa(EspXtensa),
    Next(EspRvNext),
}

pub unsafe fn build(variant: u32, to: *mut Soc) {
    VARIANT = variant;
    let ram: &'static mut [u8] = &mut *addr_of_mut!(RAM);
    let rom: &'static [u8] = &*addr_of_mut!(ROM);
    let rtc: &'static mut [u8] = &mut *addr_of_mut!(RTC);
    match variant {
        3 | 4 | 5 => {
            let chip = match variant {
                3 => NextChip::C6,
                4 => NextChip::H2,
                _ => NextChip::P4,
            };
            FLASH_LEN = chip.default_flash_size();
            let flash: &'static mut [u8] = core::slice::from_raw_parts_mut(addr_of_mut!(FLASH) as *mut u8, FLASH_LEN);
            flash.fill(0xFF);
            to.write(Soc::Next(EspRvNext::new(chip, flash, rom, &mut ram[..chip.ram_size()], rtc)));
        }
        _ => {
            let chip = match variant {
                0 => Chip::Esp32,
                1 => Chip::C3,
                _ => Chip::S3,
            };
            FLASH_LEN = chip.default_flash_size();
            let flash: &'static mut [u8] = core::slice::from_raw_parts_mut(addr_of_mut!(FLASH) as *mut u8, FLASH_LEN);
            flash.fill(0xFF);
            let psram: &'static mut [u8] = if chip == Chip::S3 {
                &mut *addr_of_mut!(PSRAM)
            } else {
                &mut []
            };
            let mem = Mem { flash, rom, ram: &mut ram[..chip.ram_size()], rtc, psram };
            let regs: &'static mut [u32] = &mut *addr_of_mut!(REGS);
            to.write(match chip {
                Chip::C3 => Soc::C3(Esp32C3::new(mem, regs)),
                c => Soc::Xtensa(EspXtensa::new(c, mem, regs)),
            });
        }
    }
}

/// Resize the emulated SPI NOR flash (snapped to 1/2/4/8/16 MB) at runtime.
pub unsafe fn set_flash_size(bytes: u32, soc: &mut Soc) -> u32 {
    let next = clamp_flash_size(bytes as usize);
    let prev = FLASH_LEN;
    if next != prev {
        let base = addr_of_mut!(FLASH) as *mut u8;
        if next > prev {
            core::slice::from_raw_parts_mut(base.add(prev), next - prev).fill(0xFF);
        }
        FLASH_LEN = next;
        let slice: &'static mut [u8] = core::slice::from_raw_parts_mut(base, next);
        match soc {
            Soc::C3(m) => m.set_flash(slice),
            Soc::Xtensa(m) => m.set_flash(slice),
            Soc::Next(m) => m.set_flash(slice),
        }
    }
    FLASH_LEN as u32
}

pub unsafe fn cam_buf() -> *mut u8 {
    addr_of_mut!(CAM_FRAME) as *mut u8
}

pub unsafe fn cam_commit(len: u32, fmt: u32, soc: &mut Soc) {
    let slice: &'static [u8] = &*addr_of_mut!(CAM_FRAME);
    if let Soc::Xtensa(m) = soc {
        m.set_cam_frame(slice, len as usize, fmt);
    }
}

// Raw flash and ROM images have no single guest address (the cache maps pages
// of one, two buses see the other), so they get unused ones at the top.
pub fn regions() -> [Region; 3] {
    let v = unsafe { VARIANT };
    let (skip, base, total) = match v {
        0 => (0x30000, 0x3FFA_E000, Chip::Esp32.ram_size()),
        1 => (0x4000, 0x3FC8_0000, Chip::C3.ram_size()),
        2 => (0x18000, 0x3FC8_8000, Chip::S3.ram_size()),
        3 => (0, NextChip::C6.ram_base(), NextChip::C6.ram_size()),
        4 => (0, NextChip::H2.ram_base(), NextChip::H2.ram_size()),
        _ => (0, NextChip::P4.ram_base(), NextChip::P4.ram_size()),
    };
    let flash_base = match v {
        3 => NextChip::C6.flash_base(),
        4 => NextChip::H2.flash_base(),
        5 => NextChip::P4.flash_base(),
        _ => 0xFFC0_0000,
    };
    [
        Region { ptr: addr_of_mut!(FLASH) as *mut u8, len: unsafe { FLASH_LEN }, base: flash_base },
        Region {
            ptr: unsafe { (addr_of_mut!(RAM) as *mut u8).add(skip) },
            len: total - skip,
            base,
        },
        Region { ptr: addr_of_mut!(ROM) as *mut u8, len: ROM_SIZE, base: 0xFFB0_0000 },
    ]
}

macro_rules! each {
    ($s:expr, $m:ident => $e:expr) => {
        match $s {
            Soc::C3($m) => $e,
            Soc::Xtensa($m) => $e,
            Soc::Next($m) => $e,
        }
    };
}

impl Machine for Soc {
    fn reset(&mut self) {
        each!(self, m => m.reset())
    }
    fn run(&mut self, n: u64) -> Stop {
        each!(self, m => m.run(n))
    }
    fn step(&mut self) -> Stop {
        each!(self, m => m.step())
    }
    fn cycles(&self) -> u64 {
        each!(self, m => m.cycles())
    }
    fn time_us(&self) -> f64 {
        each!(self, m => m.time_us())
    }
    fn clock_hz(&self) -> u32 {
        each!(self, m => m.clock_hz())
    }
    fn pads(&mut self) -> &mut Pads {
        each!(self, m => m.pads())
    }
    fn breakpoints(&mut self) -> &mut Breakpoints {
        each!(self, m => m.breakpoints())
    }
    fn reg(&self, id: u32) -> u64 {
        each!(self, m => m.reg(id))
    }
    fn peek32(&mut self, addr: u32) -> u32 {
        each!(self, m => m.peek32(addr))
    }
    fn stat(&self, id: u32) -> u32 {
        each!(self, m => m.stat(id))
    }
}
