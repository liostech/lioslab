//! Raspberry Pi 3.
use crate::Region;
use core::ptr::addr_of_mut;
use soc_bcm2837::*;

pub type Soc = Bcm2837;

static mut RAM: [u8; RAM_SIZE] = [0; RAM_SIZE];
static mut KERNEL: [u8; KERNEL_SIZE] = [0; KERNEL_SIZE];

pub unsafe fn build(_variant: u32, to: *mut Soc) {
    Bcm2837::build(to, &mut *addr_of_mut!(RAM), &*addr_of_mut!(KERNEL));
}

// The kernel image is the copy on the SD card; reset loads it into RAM. It has
// no guest address of its own.
pub fn regions() -> [Region; 2] {
    [
        Region { ptr: addr_of_mut!(KERNEL) as *mut u8, len: KERNEL_SIZE, base: 0xFFC0_0000 },
        Region { ptr: addr_of_mut!(RAM) as *mut u8, len: RAM_SIZE, base: 0 },
    ]
}
