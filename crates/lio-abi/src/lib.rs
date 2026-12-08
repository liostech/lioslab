//! Flat C ABI over one SoC family, chosen by cargo feature. Every family is
//! its own wasm module with the same exports and imports.
//!
//! The host (TypeScript) never receives objects. It gets pointers into this
//! module's linear memory and maps typed views over them: guest memories, the
//! pin table, the event ring, the mailbox. `packages/sdk/src/layout.ts` has
//! the matching offsets.
//!
//! All machine state is static, so a snapshot of linear memory is a snapshot
//! of the machine.
#![cfg_attr(target_arch = "wasm32", no_std)]
#![allow(clippy::missing_safety_doc)]

#[cfg(feature = "avr")]
#[path = "avr.rs"]
mod chip;
#[cfg(feature = "bcm")]
#[path = "bcm.rs"]
mod chip;
#[cfg(feature = "esp")]
#[path = "esp.rs"]
mod chip;
#[cfg(feature = "rp2040")]
#[path = "rp2040.rs"]
mod chip;
#[cfg(feature = "stm32")]
#[path = "stm32.rs"]
mod chip;
#[cfg(feature = "nrf52")]
#[path = "nrf52.rs"]
mod chip;

use chip::{build, regions, Soc};
use core::mem::MaybeUninit;
use core::ptr::addr_of_mut;
use lio_core::{Host, Machine, Mailbox, PinState, Ring, ABI_VERSION};

static mut MACHINE: MaybeUninit<Soc> = MaybeUninit::uninit();
static mut READY: bool = false;

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// A guest memory the host may read and fill.
pub struct Region {
    pub ptr: *mut u8,
    pub len: usize,
    /// Guest address of the first byte.
    pub base: u32,
}

#[cfg(target_arch = "wasm32")]
mod host {
    mod env {
        #[link(wasm_import_module = "env")]
        extern "C" {
            pub fn host_pin(pin: u32, state: u32, cycle: f64);
            pub fn host_wake(cycle: f64);
            pub fn host_i2c(bus: u32, op: u32, data: u32, cycle: f64) -> u32;
            pub fn host_spi(bus: u32, mosi: u32, bits: u32, cycle: f64) -> u32;
            pub fn host_uart(uart: u32, byte: u32, cycle: f64);
            pub fn host_block(op: u32, lba: u32, buf: *mut u8, count: u32) -> u32;
            pub fn host_net(op: u32, port: u32, buf: *mut u8, len: u32) -> u32;
            pub fn host_bt(op: u32, buf: *mut u8, len: u32) -> u32;
            pub fn host_audio(op: u32, bus: u32, buf: *mut u8, len: u32) -> u32;
        }
    }
    pub const HOST: lio_core::Host = lio_core::Host {
        pin: |p, l, c| unsafe { env::host_pin(p, l, c as f64) },
        wake: |c| unsafe { env::host_wake(c as f64) },
        i2c: |b, o, d, c| unsafe { env::host_i2c(b, o, d, c as f64) },
        spi: |b, m, n, c| unsafe { env::host_spi(b, m, n, c as f64) },
        uart: |u, b, c| unsafe { env::host_uart(u, b, c as f64) },
        block: |o, l, p, n| unsafe { env::host_block(o, l, p, n) },
        net: |o, t, p, n| unsafe { env::host_net(o, t, p, n) },
        bt: |o, p, n| unsafe { env::host_bt(o, p, n) },
        audio: |o, b, p, n| unsafe { env::host_audio(o, b, p, n) },
    };
}
#[cfg(not(target_arch = "wasm32"))]
mod host {
    pub const HOST: lio_core::Host = lio_core::Host::NONE;
}
const HOST: Host = host::HOST;

#[inline]
fn machine() -> &'static mut Soc {
    // SAFETY: the module is single-threaded; host imports must not call back
    // into exports. The SDK calls `lio_init` first.
    unsafe {
        if !READY {
            lio_init(0);
        }
        &mut *(*addr_of_mut!(MACHINE)).as_mut_ptr()
    }
}

#[no_mangle]
pub extern "C" fn lio_abi_version() -> u32 {
    ABI_VERSION
}

/// Create the machine with erased flash. `variant` picks the chip within the
/// family. Only the first call counts.
#[no_mangle]
pub extern "C" fn lio_init(variant: u32) {
    unsafe {
        if READY {
            return;
        }
        build(variant, (*addr_of_mut!(MACHINE)).as_mut_ptr());
        READY = true;
    }
    machine().pads().host = HOST;
}

#[no_mangle]
pub extern "C" fn lio_region_count() -> u32 {
    regions().len() as u32
}
/// Region 0 is always the program memory.
#[no_mangle]
pub extern "C" fn lio_region_ptr(id: u32) -> *mut u8 {
    regions().get(id as usize).map_or(core::ptr::null_mut(), |r| r.ptr)
}
#[no_mangle]
pub extern "C" fn lio_region_len(id: u32) -> u32 {
    regions().get(id as usize).map_or(0, |r| r.len as u32)
}
#[no_mangle]
pub extern "C" fn lio_region_base(id: u32) -> u32 {
    regions().get(id as usize).map_or(0, |r| r.base)
}

/// Resize emulated program flash at runtime (supported on ESP32 family: 1/2/4/8/16 MB).
/// Returns the active flash size in bytes.
#[no_mangle]
pub extern "C" fn lio_set_flash_size(bytes: u32) -> u32 {
    #[cfg(feature = "esp")]
    unsafe {
        return chip::set_flash_size(bytes, machine());
    }
    #[cfg(not(feature = "esp"))]
    {
        let _ = bytes;
        regions().first().map_or(0, |r| r.len as u32)
    }
}

/// Shared staging buffer for live host camera frames (real webcam / uploaded photo).
#[no_mangle]
pub extern "C" fn lio_cam_buf() -> *mut u8 {
    #[cfg(feature = "esp")]
    unsafe {
        return chip::cam_buf();
    }
    #[cfg(not(feature = "esp"))]
    {
        core::ptr::null_mut()
    }
}

#[no_mangle]
pub extern "C" fn lio_cam_cap() -> u32 {
    #[cfg(feature = "esp")]
    {
        return chip::CAM_FRAME_CAP as u32;
    }
    #[cfg(not(feature = "esp"))]
    {
        0
    }
}

/// Commit `len` bytes written into `lio_cam_buf()` (`len == 0` reverts to built-in test pattern).
#[no_mangle]
pub extern "C" fn lio_cam_commit(len: u32, fmt: u32) {
    #[cfg(feature = "esp")]
    unsafe {
        chip::cam_commit(len, fmt, machine());
    }
    #[cfg(not(feature = "esp"))]
    {
        let _ = (len, fmt);
    }
}

/// Reset and boot whatever is in flash.
#[no_mangle]
pub extern "C" fn lio_reset() {
    machine().reset()
}
/// Run for at most `cycles` of virtual time. Returns a `Stop` code.
#[no_mangle]
pub extern "C" fn lio_run(cycles: f64) -> u32 {
    let m = machine();
    // The host may have written the mailbox since the last call.
    m.pads().attn = true;
    m.run(if cycles > 0.0 { cycles as u64 } else { 0 }) as u32
}
#[no_mangle]
pub extern "C" fn lio_step() -> u32 {
    let m = machine();
    m.pads().attn = true;
    m.step() as u32
}
/// Virtual time since power-on, in CPU cycles. Exact up to 2^53.
#[no_mangle]
pub extern "C" fn lio_cycles() -> f64 {
    machine().cycles() as f64
}
#[no_mangle]
pub extern "C" fn lio_time_us() -> f64 {
    machine().time_us()
}

#[no_mangle]
pub extern "C" fn lio_clock_hz() -> u32 {
    machine().clock_hz()
}

#[no_mangle]
pub extern "C" fn lio_pins_ptr() -> *const PinState {
    machine().pads().pins.as_ptr()
}
#[no_mangle]
pub extern "C" fn lio_pin_count() -> u32 {
    machine().pads().count as u32
}
/// What the chip puts on a pad, encoded as for `host_pin`.
#[no_mangle]
pub extern "C" fn lio_pin_drive(pin: u32) -> u32 {
    let p = machine().pads();
    if (pin as usize) < p.count {
        p.drive_state(pin as usize)
    } else {
        2
    }
}
/// Cycles a pin has spent high since power-on.
#[no_mangle]
pub extern "C" fn lio_pin_high(pin: u32) -> f64 {
    let now = machine().cycles();
    let p = machine().pads();
    p.now = p.now.max(now);
    p.high_cycles(pin as usize) as f64
}
#[no_mangle]
pub extern "C" fn lio_vcc_mv() -> u32 {
    machine().pads().vcc_mv as u32
}
#[no_mangle]
pub extern "C" fn lio_ring_ptr() -> *const Ring {
    &machine().pads().ring
}
#[no_mangle]
pub extern "C" fn lio_mailbox_ptr() -> *mut Mailbox {
    &mut machine().pads().mail
}

/// Queue a byte for a UART. Not for use inside host calls; write the mailbox.
#[no_mangle]
pub extern "C" fn lio_uart_rx(uart: u32, byte: u32) {
    machine().pads().rx_push(uart as u8, byte as u8)
}
/// Drive a pad from outside (`EXT_*`). Not for use inside host calls.
#[no_mangle]
pub extern "C" fn lio_pin_ext(pin: u32, level: u32, millivolts: u32) {
    let now = machine().cycles();
    let p = machine().pads();
    p.now = p.now.max(now);
    p.set_ext(pin as usize, level as u8, millivolts as u16)
}

/// Returns 0 when the breakpoint table is full.
#[no_mangle]
pub extern "C" fn lio_bp_add(addr: u32) -> u32 {
    machine().breakpoints().add(addr) as u32
}
#[no_mangle]
pub extern "C" fn lio_bp_clear() {
    machine().breakpoints().clear()
}

/// Low and high halves of a register.
#[no_mangle]
pub extern "C" fn lio_reg(id: u32) -> u32 {
    machine().reg(id) as u32
}
#[no_mangle]
pub extern "C" fn lio_reg_hi(id: u32) -> u32 {
    (machine().reg(id) >> 32) as u32
}
/// Side-effect-free 32-bit read of any guest address.
#[no_mangle]
pub extern "C" fn lio_peek(addr: u32) -> u32 {
    machine().peek32(addr)
}
/// See `Machine::stat`.
#[no_mangle]
pub extern "C" fn lio_stat(id: u32) -> u32 {
    machine().stat(id)
}
/// Synchronous SPI slave transfer driven by a peer master.
#[no_mangle]
pub extern "C" fn lio_spi_slave_xfer(bus: u32, mosi: u32, bits: u32) -> u32 {
    machine().spi_slave_xfer(bus, mosi, bits)
}

#[no_mangle]
pub extern "C" fn lio_i2c_slave_op(bus: u32, op: u32, arg: u32) -> u32 {
    machine().i2c_slave_op(bus, op, arg)
}
