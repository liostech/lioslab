//! STM32F103 (variant 0, Blue Pill) and STM32F411 (variant 1, Black Pill).
use crate::Region;
use core::ptr::addr_of_mut;
use soc_stm32f1::*;

pub type Soc = Stm32;

static mut FLASH: [u8; FLASH_SIZE_F4] = [0; FLASH_SIZE_F4];
static mut SRAM: [u8; SRAM_SIZE_F4] = [0; SRAM_SIZE_F4];
static mut VARIANT: u32 = 0;

pub unsafe fn build(variant: u32, to: *mut Soc) {
    VARIANT = variant;
    let (flen, slen) = if variant == 1 { (FLASH_SIZE_F4, SRAM_SIZE_F4) } else { (FLASH_SIZE, SRAM_SIZE) };
    let flash = core::slice::from_raw_parts_mut(addr_of_mut!(FLASH) as *mut u8, flen);
    flash.fill(0xFF);
    let sram = core::slice::from_raw_parts_mut(addr_of_mut!(SRAM) as *mut u8, slen);
    to.write(Stm32::new_variant(variant, flash, sram));
}

pub fn regions() -> [Region; 2] {
    let (flen, slen) = if unsafe { VARIANT } == 1 { (FLASH_SIZE_F4, SRAM_SIZE_F4) } else { (FLASH_SIZE, SRAM_SIZE) };
    [
        Region { ptr: addr_of_mut!(FLASH) as *mut u8, len: flen, base: FLASH_BASE },
        Region { ptr: addr_of_mut!(SRAM) as *mut u8, len: slen, base: SRAM_BASE },
    ]
}
