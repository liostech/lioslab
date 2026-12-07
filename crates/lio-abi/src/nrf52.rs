//! Nordic nRF52833 (BBC micro:bit V2).
use crate::Region;
use core::ptr::addr_of_mut;
use soc_nrf52::*;

pub type Soc = Nrf52;

static mut FLASH: [u8; FLASH_SIZE] = [0; FLASH_SIZE];
static mut SRAM: [u8; SRAM_SIZE] = [0; SRAM_SIZE];

pub unsafe fn build(_variant: u32, to: *mut Soc) {
    let flash = core::slice::from_raw_parts_mut(addr_of_mut!(FLASH) as *mut u8, FLASH_SIZE);
    flash.fill(0xFF);
    let sram = core::slice::from_raw_parts_mut(addr_of_mut!(SRAM) as *mut u8, SRAM_SIZE);
    to.write(Nrf52::new(flash, sram));
}

pub fn regions() -> [Region; 2] {
    [
        Region { ptr: addr_of_mut!(FLASH) as *mut u8, len: FLASH_SIZE, base: FLASH_BASE },
        Region { ptr: addr_of_mut!(SRAM) as *mut u8, len: SRAM_SIZE, base: SRAM_BASE },
    ]
}
