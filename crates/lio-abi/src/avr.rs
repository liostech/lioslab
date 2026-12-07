//! Arduino Uno (variant 0, ATmega328P) and Mega (1, ATmega2560).
use crate::Region;
use core::ptr::addr_of_mut;
pub use soc_avr::Avr as Soc;
use soc_avr::chip::*;

static mut FLASH: [u8; MAX_FLASH] = [0; MAX_FLASH];
static mut SRAM: [u8; MAX_SRAM] = [0; MAX_SRAM];
static mut EEPROM: [u8; MAX_EEPROM] = [0; MAX_EEPROM];
static mut VARIANT: u32 = 0;

pub unsafe fn build(variant: u32, to: *mut Soc) {
    let flash: &'static mut [u8] = &mut *addr_of_mut!(FLASH);
    let eeprom: &'static mut [u8] = &mut *addr_of_mut!(EEPROM);
    flash.fill(0xFF);
    eeprom.fill(0xFF);
    VARIANT = variant;
    to.write(Soc::new(variant, flash, &mut *addr_of_mut!(SRAM), eeprom));
}

pub fn regions() -> [Region; 3] {
    let (flash, ram_base, ram, ee) = match unsafe { VARIANT } {
        1 => (256 << 10, 0x200, 8192, 4096),
        2 => (8 << 10, 0x60, 512, 512),
        _ => (32 << 10, 0x100, 2048, 1024),
    };
    [
        Region { ptr: addr_of_mut!(FLASH) as *mut u8, len: flash, base: 0 },
        Region { ptr: addr_of_mut!(SRAM) as *mut u8, len: ram, base: 0x80_0000 + ram_base },
        Region { ptr: addr_of_mut!(EEPROM) as *mut u8, len: ee, base: 0x81_0000 },
    ]
}
