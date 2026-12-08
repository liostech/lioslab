//! Espressif SoCs: ESP32-C3 (RISC-V) and ESP32 / ESP32-S3 (Xtensa). The
//! peripherals are one family and live in shared modules; each chip adds its
//! memory map, interrupt routing and CPU.
//!
//! The real mask ROM boots the real second-stage boot loader out of flash.
//! Crypto accelerators other than SHA, sleep modes and the Bluetooth controller
//! are not modelled; firmware/lib/lioslab_bt.c goes around the latter.
#![cfg_attr(not(test), no_std)]

mod aes;
pub mod c3;
mod cam;
mod flash;
mod gpio;
mod i2c;
mod i2s;
mod ledc;
mod radio;
mod rmt;
mod rsa;
pub mod rv_next;
mod sha;
mod spi;
pub mod sys;
mod timer;
mod uart;
pub mod xtensa;

pub const MIN_FLASH_SIZE: usize = 1 << 20;
pub const FLASH_SIZE: usize = 4 << 20;
pub const MAX_FLASH_SIZE: usize = 16 << 20;

/// Snap any requested SPI flash size (bytes) to the smallest valid power-of-two
/// NOR flash size in `[1 MB, 16 MB]` that fits `bytes`.
pub const fn clamp_flash_size(bytes: usize) -> usize {
    if bytes <= MIN_FLASH_SIZE {
        return MIN_FLASH_SIZE;
    }
    if bytes >= MAX_FLASH_SIZE {
        return MAX_FLASH_SIZE;
    }
    let mut size = MIN_FLASH_SIZE;
    while size < bytes && size < MAX_FLASH_SIZE {
        size <<= 1;
    }
    size
}
/// Words of register storage a machine needs.
pub const REG_WORDS: usize = sys::BLOCKS * 1024;
/// UART number of the USB serial/JTAG port.
pub const USB_UART: usize = 3;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Chip {
    Esp32,
    C3,
    S3,
}

impl Chip {
    pub const fn hz(self) -> u64 {
        match self {
            Chip::C3 => 160_000_000,
            _ => 240_000_000,
        }
    }
    /// RTC slow clock.
    pub const fn slow_hz(self) -> u64 {
        match self {
            Chip::Esp32 => 150_000,
            _ => 136_000,
        }
    }
    pub const fn pins(self) -> usize {
        match self {
            Chip::Esp32 => 40,
            Chip::C3 => 22,
            Chip::S3 => 49,
        }
    }
    pub const fn uarts(self) -> usize {
        match self {
            Chip::C3 => 2,
            _ => 3,
        }
    }
    /// IO-mux function that selects the GPIO matrix.
    pub const fn gpio_func(self) -> u32 {
        match self {
            Chip::Esp32 => 2,
            _ => 1,
        }
    }
    /// Matrix signal meaning "plain GPIO output".
    pub const fn gpio_sig(self) -> u32 {
        match self {
            Chip::C3 => 128,
            _ => 256,
        }
    }
    const fn sig_mask(self) -> u32 {
        match self {
            Chip::C3 => 0xFF,
            _ => 0x1FF,
        }
    }
    const fn inv_bit(self) -> u32 {
        match self {
            Chip::C3 => 1 << 8,
            _ => 1 << 9,
        }
    }
    /// The pin that asks for the serial boot loader when low, and its strap bit.
    const fn boot_pin(self) -> (usize, u32) {
        match self {
            Chip::Esp32 => (0, 1 << 4),
            Chip::C3 => (9, 1 << 3),
            Chip::S3 => (0, 1 << 3),
        }
    }
    /// Strapping pins as sampled for a normal flash boot.
    const fn strap(self) -> u32 {
        match self {
            Chip::Esp32 => 0x13,
            Chip::C3 => 0x0D,
            Chip::S3 => 0x08,
        }
    }
    const fn mmu_invalid(self) -> u32 {
        match self {
            Chip::S3 => 1 << 14,
            _ => 1 << 8,
        }
    }
    pub const fn ram_size(self) -> usize {
        match self {
            Chip::Esp32 => 520 << 10,
            Chip::C3 => 400 << 10,
            Chip::S3 => 576 << 10,
        }
    }
    pub const fn default_flash_size(self) -> usize {
        match self {
            Chip::S3 => 8 << 20,
            Chip::Esp32 | Chip::C3 => 4 << 20,
        }
    }
    /// Offset into internal RAM of a data-bus address.
    fn ram_index(self, a: u32) -> Option<usize> {
        match self {
            Chip::C3 => match a {
                0x3FC8_0000..=0x3FCD_FFFF => Some((a - 0x3FC8_0000) as usize + 0x4000),
                0x4037_C000..=0x403D_FFFF => Some((a - 0x4037_C000) as usize),
                _ => None,
            },
            Chip::S3 => match a {
                0x3FC8_8000..=0x3FCF_FFFF => Some((a - 0x3FC8_8000) as usize + 0x18000),
                0x4037_0000..=0x403D_FFFF => Some((a - 0x4037_0000) as usize),
                _ => None,
            },
            Chip::Esp32 => match a {
                0x3FFA_E000..=0x3FFF_FFFF => Some((a - 0x3FFA_E000) as usize + 0x30000),
                0x4007_0000..=0x4009_FFFF => Some((a - 0x4007_0000) as usize),
                _ => None,
            },
        }
    }
}
