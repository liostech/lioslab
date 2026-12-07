//! Raspberry Pi Pico (variant 0 = RP2040) and Pico 2 (variant 1 = RP2350).
use crate::Region;
use core::ptr::addr_of_mut;
pub use soc_rp2040::Rp2040 as Soc;
use soc_rp2040::*;

static mut FLASH: [u8; FLASH_SIZE_2350] = [0; FLASH_SIZE_2350];
static mut SRAM: [u8; SRAM_SIZE_2350] = [0; SRAM_SIZE_2350];
static mut ROM: [u8; ROM_SIZE] = [0; ROM_SIZE];
static mut VARIANT: u32 = 0;

pub unsafe fn build(variant: u32, to: *mut Soc) {
    VARIANT = variant;
    let (flen, slen) = if variant == 1 { (FLASH_SIZE_2350, SRAM_SIZE_2350) } else { (FLASH_SIZE, SRAM_SIZE) };
    let flash = core::slice::from_raw_parts_mut(addr_of_mut!(FLASH) as *mut u8, flen);
    let sram = core::slice::from_raw_parts_mut(addr_of_mut!(SRAM) as *mut u8, slen);
    flash.fill(0xFF);
    to.write(Rp2040::new_variant(variant, flash, sram, &mut *addr_of_mut!(ROM)));
}

pub fn regions() -> [Region; 3] {
    let (flen, slen) = if unsafe { VARIANT } == 1 { (FLASH_SIZE_2350, SRAM_SIZE_2350) } else { (FLASH_SIZE, SRAM_SIZE) };
    [
        Region { ptr: addr_of_mut!(FLASH) as *mut u8, len: flen, base: FLASH_BASE },
        Region { ptr: addr_of_mut!(SRAM) as *mut u8, len: slen, base: 0x2000_0000 },
        Region { ptr: addr_of_mut!(ROM) as *mut u8, len: ROM_SIZE, base: 0 },
    ]
}
