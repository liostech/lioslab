//! Shared kernel types: the bus trait every CPU core executes against, the
//! pad model every SoC drives its pins through, the host interface parts are
//! attached to, and the fixed-layout tables the TypeScript side reads directly
//! out of WASM linear memory.
//!
//! Everything `#[repr(C)]` here is ABI. Change a layout and you must bump
//! `ABI_VERSION` and update `packages/sdk/src/layout.ts`.
#![no_std]

use core::ptr::{addr_of, addr_of_mut};

pub mod air;
pub mod gear;
pub mod hci;
pub mod fp;

pub const ABI_VERSION: u32 = 6;

pub const NET_SEND: u32 = 0;
pub const NET_RECV: u32 = 1;
pub const NET_LINK: u32 = 2;
pub const NET_NAME: u32 = 3;
pub const BT_SEND: u32 = 0;
pub const BT_RECV: u32 = 1;
pub const BT_RESET: u32 = 2;
pub const BLOCK_SIZE: u32 = 0;
pub const BLOCK_READ: u32 = 1;
pub const BLOCK_WRITE: u32 = 2;
pub const AUDIO_TX: u32 = 0;
pub const AUDIO_RX: u32 = 1;
pub const AUDIO_CFG: u32 = 2;

/// Memory bus as seen by a 32-bit CPU core. Addresses are guest addresses.
/// Implementations must never panic on any address.
pub trait Bus {
    /// Cycles the accesses since the last call took beyond one per transfer;
    /// negative for a single-cycle port.
    #[inline]
    fn take_wait(&mut self) -> i32 {
        0
    }
    fn read8(&mut self, addr: u32) -> u8;
    fn read16(&mut self, addr: u32) -> u16;
    fn read32(&mut self, addr: u32) -> u32;
    fn write8(&mut self, addr: u32, val: u8);
    fn write16(&mut self, addr: u32, val: u16);
    fn write32(&mut self, addr: u32, val: u32);
    /// Up to four instruction bytes at any alignment.
    #[inline]
    fn fetch32(&mut self, addr: u32) -> u32 {
        self.read16(addr) as u32 | (self.read16(addr.wrapping_add(2)) as u32) << 16
    }
}

#[repr(u32)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Stop {
    /// The cycle budget ran out. The normal case.
    Budget = 0,
    Breakpoint = 1,
    Lockup = 2,
    Bkpt = 3,
    /// Firmware requested a system reset; the machine has been reset.
    Reset = 4,
}

/// What the C ABI needs from a SoC model.
pub trait Machine {
    /// Reset CPU and peripherals and boot. Non-volatile memory, breakpoints,
    /// external pin drives and virtual time are kept.
    fn reset(&mut self);
    /// Run for at most `max_cycles` of virtual time. The first instruction
    /// always executes, so a budget of 1 is a single step and resuming from a
    /// breakpoint steps over it.
    fn run(&mut self, max_cycles: u64) -> Stop;
    /// Execute one instruction; a sleeping core first advances to its wake-up.
    fn step(&mut self) -> Stop;
    fn cycles(&self) -> u64;
    /// May change while the machine runs.
    fn clock_hz(&self) -> u32;
    /// Virtual time.
    fn time_us(&self) -> f64 {
        self.cycles() as f64 * 1e6 / self.clock_hz() as f64
    }
    fn pads(&mut self) -> &mut Pads;
    fn breakpoints(&mut self) -> &mut Breakpoints;
    /// Low 64 bits of register `id`, in the order the SDK's chip table names them.
    fn reg(&self, id: u32) -> u64;
    /// Side-effect-free read of any guest address.
    fn peek32(&mut self, addr: u32) -> u32;
    /// 0 sleeping, 1 locked up, 2 last fault PC, 3 unmodelled access count,
    /// 4 last unmodelled address.
    fn stat(&self, id: u32) -> u32;
    /// Synchronous SPI slave exchange driven by an external master. Returns
    /// `0xFFFF_FFFF` when the peripheral is disabled or not in slave mode.
    fn spi_slave_xfer(&mut self, _bus: u32, _mosi: u32, _bits: u32) -> u32 {
        0xFFFF_FFFF
    }
    /// Synchronous I2C slave transaction step driven by an external master
    /// (`op` = `I2C_START`/`I2C_WRITE`/`I2C_READ`/`I2C_STOP`). Returns
    /// `0xFFFF_FFFF` when the peripheral is disabled, not in slave mode, or
    /// does not match the addressed slave.
    fn i2c_slave_op(&mut self, _bus: u32, _op: u32, _arg: u32) -> u32 {
        0xFFFF_FFFF
    }
}

// ---------------------------------------------------------------- breakpoints

pub const MAX_BREAKPOINTS: usize = 16;

pub struct Breakpoints {
    addrs: [u32; MAX_BREAKPOINTS],
    count: usize,
}

impl Breakpoints {
    pub const fn new() -> Self {
        Breakpoints { addrs: [0; MAX_BREAKPOINTS], count: 0 }
    }

    /// Returns false when the table is full.
    pub fn add(&mut self, addr: u32) -> bool {
        if self.hit(addr) {
            return true;
        }
        if self.count == MAX_BREAKPOINTS {
            return false;
        }
        self.addrs[self.count] = addr;
        self.count += 1;
        true
    }

    pub fn clear(&mut self) {
        self.count = 0;
    }

    #[inline]
    pub fn any(&self) -> bool {
        self.count != 0
    }

    #[inline]
    pub fn hit(&self, addr: u32) -> bool {
        self.addrs[..self.count].contains(&addr)
    }
}

impl Default for Breakpoints {
    fn default() -> Self {
        Self::new()
    }
}

// ----------------------------------------------------------------------- pins

pub const MAX_PINS: usize = 96;
const PIN_WORDS: usize = MAX_PINS / 32;

pub const LEVEL_LOW: u8 = 0;
pub const LEVEL_HIGH: u8 = 1;
/// Nothing drives the pad and no pull is enabled.
pub const LEVEL_Z: u8 = 2;

pub const MODE_INPUT: u8 = 0;
pub const MODE_OUTPUT: u8 = 1;
/// Pad is routed to a peripheral (UART, I2C, ...).
pub const MODE_ALT: u8 = 2;
/// Pad has no function selected.
pub const MODE_DISABLED: u8 = 3;

pub const PULL_NONE: u8 = 0;
pub const PULL_UP: u8 = 1;
pub const PULL_DOWN: u8 = 2;

pub const FAULT_NONE: u8 = 0;
/// The MCU drives the pad one way while something external drives it the other.
pub const FAULT_CONTENTION: u8 = 1;
/// More volts than the pad tolerates (5 V into a 3.3 V part).
pub const FAULT_OVERVOLTAGE: u8 = 2;

pub const EXT_LOW: u8 = 0;
pub const EXT_HIGH: u8 = 1;
/// Outside resistor to ground; loses against any strong drive.
pub const EXT_PULLDOWN: u8 = 2;
/// Outside resistor to the supply; loses against any strong drive.
pub const EXT_PULLUP: u8 = 3;
/// Driven to an arbitrary voltage (`millivolts`), e.g. a potentiometer.
pub const EXT_ANALOG: u8 = 4;
/// Nothing connected.
pub const EXT_NONE: u8 = 0xFF;

/// One entry per pad. 8 bytes, read by the UI once per frame.
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct PinState {
    pub level: u8,
    pub mode: u8,
    pub pull: u8,
    /// Raw function-select value of the SoC (meaning is SoC specific).
    pub func: u8,
    pub millivolts: u16,
    pub fault: u8,
    /// Duty cycle (0..=255) of outputs whose waveform is too fast to be
    /// reported edge by edge; 0 otherwise.
    pub duty: u8,
}

impl PinState {
    pub const ZERO: PinState = PinState {
        level: LEVEL_Z,
        mode: MODE_DISABLED,
        pull: PULL_NONE,
        func: 0,
        millivolts: 0,
        fault: FAULT_NONE,
        duty: 0,
    };
}

pub const EV_PIN: u8 = 1;
pub const EV_UART_TX: u8 = 2;
pub const EV_FAULT: u8 = 3;

/// Cycle-stamped event. 16 bytes.
///
/// | kind        | a        | b     | data |
/// |-------------|----------|-------|------|
/// | EV_PIN      | pin      | level | 0    |
/// | EV_UART_TX  | uart idx | 0     | byte |
/// | EV_FAULT    | pin      | fault | 0    |
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Event {
    pub cycle: u64,
    pub kind: u8,
    pub a: u8,
    pub b: u8,
    pub _pad: u8,
    pub data: u32,
}

impl Event {
    pub const ZERO: Event = Event { cycle: 0, kind: 0, a: 0, b: 0, _pad: 0, data: 0 };
}

pub const RING_CAP: usize = 8192;

/// Single-producer event ring. `head` counts every event ever written; a
/// reader keeps its own cursor and knows it lost events when
/// `head - cursor > cap`.
#[repr(C)]
pub struct Ring {
    pub head: u32,
    pub cap: u32,
    pub events: [Event; RING_CAP],
}

impl Ring {
    pub const fn new() -> Self {
        Ring { head: 0, cap: RING_CAP as u32, events: [Event::ZERO; RING_CAP] }
    }

    #[inline]
    pub fn push(&mut self, ev: Event) {
        let i = (self.head as usize) & (RING_CAP - 1);
        self.events[i] = ev;
        // Written last so a concurrent reader never sees a half-written slot.
        self.head = self.head.wrapping_add(1);
    }
}

impl Default for Ring {
    fn default() -> Self {
        Self::new()
    }
}

// ----------------------------------------------------------------------- host

pub const I2C_START: u32 = 0;
pub const I2C_WRITE: u32 = 1;
pub const I2C_READ: u32 = 2;
pub const I2C_STOP: u32 = 3;

/// Calls out of the engine to whatever is attached to the board. In wasm these
/// are imports; natively they are plain functions.
///
/// A host function must not call back into the machine. It answers through its
/// return value or by writing the `Mailbox`.
#[derive(Clone, Copy)]
pub struct Host {
    /// What the chip puts on a watched pad changed. `state` is
    /// `drive | func << 8 | duty << 16`, see `Pads::drive_state`.
    pub pin: fn(pin: u32, state: u32, cycle: u64),
    /// Virtual time reached `Mailbox::wake`.
    pub wake: fn(cycle: u64),
    /// `I2C_START` (data = address byte with R/W bit) and `I2C_WRITE` return 1
    /// for ACK; `I2C_READ` (data = 1 if the master will ACK) returns the byte.
    pub i2c: fn(bus: u32, op: u32, data: u32, cycle: u64) -> u32,
    /// Full-duplex transfer of one `bits`-wide frame; returns MISO.
    pub spi: fn(bus: u32, mosi: u32, bits: u32, cycle: u64) -> u32,
    /// The firmware transmitted a byte.
    pub uart: fn(uart: u32, byte: u32, cycle: u64),
    /// Block storage in 512-byte sectors. `BLOCK_SIZE` returns the number of
    /// sectors (0: no card); the others move `count` sectors at `buf` and
    /// return how many they moved.
    pub block: fn(op: u32, lba: u32, buf: *mut u8, count: u32) -> u32,
    /// The network behind the radio, in Ethernet frames. `NET_SEND` hands over
    /// `len` bytes at `buf`; `NET_RECV` fills `buf` (`len` bytes of room) and
    /// returns the length, with the port in the upper half, or 0; `NET_LINK`
    /// says that a link came up (at `buf` the chip's address and, if the network is
    /// protected, its name) or went down (`len` 0); `NET_NAME` asks for the name
    /// of the protected network to announce, and returns its length.
    ///
    /// Ethernet type 0x888F in a frame from the host disconnects its receiver.
    pub net: fn(op: u32, port: u32, buf: *mut u8, len: u32) -> u32,
    /// The Bluetooth controller, in HCI packets with their type byte. `BT_SEND`
    /// hands over `len` bytes; `BT_RECV` fills `buf` and returns the length or
    /// 0; `BT_RESET` says that the chip was reset.
    pub bt: fn(op: u32, buf: *mut u8, len: u32) -> u32,
    /// Digital audio (I2S PCM stream). `AUDIO_CFG` delivers 7 little-endian u32
    /// words `[dir, rate_hz, bits, channels, sck_pin, ws_pin, sd_pin]`;
    /// `AUDIO_TX` hands `len` PCM bytes to the host; `AUDIO_RX` fills `buf`
    /// with up to `len` PCM bytes and returns the byte count written.
    pub audio: fn(op: u32, bus: u32, buf: *mut u8, len: u32) -> u32,
}

impl Host {
    pub const NONE: Host = Host {
        pin: |_, _, _| {},
        wake: |_| {},
        i2c: |_, op, _, _| if op == I2C_READ { 0xFF } else { 0 },
        spi: |_, _, bits, _| if bits >= 32 { u32::MAX } else { (1 << bits) - 1 },
        uart: |_, _, _| {},
        block: |_, _, _, _| 0,
        net: |_, _, _, _| 0,
        bt: |_, _, _| 0,
        audio: |_, _, _, _| 0,
    };
}

#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Ext {
    pub level: u8,
    pub _pad: u8,
    pub millivolts: u16,
}

impl Ext {
    pub const NONE: Ext = Ext { level: EXT_NONE, _pad: 0, millivolts: 0 };
}

pub const RX_CAP: usize = 1024;

/// Written by the host, also from inside a host call, and read by the engine.
#[repr(C)]
pub struct Mailbox {
    /// Virtual time at which the engine calls `Host::wake`; `u64::MAX` = never.
    pub wake: u64,
    /// Set a pin's bit after changing its `ext` entry.
    pub dirty: [u32; PIN_WORDS],
    /// Pins reported through `Host::pin`.
    pub watch: [u32; PIN_WORDS],
    pub ext: [Ext; MAX_PINS],
    /// Bytes travelling towards the firmware's UARTs: `uart << 8 | byte`.
    pub rx_head: u32,
    pub rx_tail: u32,
    pub rx: [u16; RX_CAP],
}

impl Mailbox {
    const fn new() -> Self {
        Mailbox {
            wake: u64::MAX,
            dirty: [0; PIN_WORDS],
            watch: [0; PIN_WORDS],
            ext: [Ext::NONE; MAX_PINS],
            rx_head: 0,
            rx_tail: 0,
            rx: [0; RX_CAP],
        }
    }
}

/// How a SoC currently configures one pad.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct PadCfg {
    /// What the chip itself puts on the pad, if anything.
    pub driven: Option<bool>,
    pub pull: u8,
    pub mode: u8,
    pub func: u8,
    pub duty: u8,
}

impl PadCfg {
    pub const OFF: PadCfg =
        PadCfg { driven: None, pull: PULL_NONE, mode: MODE_DISABLED, func: 0, duty: 0 };
}

/// All pads of a chip, plus the event ring and the host connection.
pub struct Pads {
    pub pins: [PinState; MAX_PINS],
    pub ring: Ring,
    pub mail: Mailbox,
    pub host: Host,
    pub count: usize,
    /// Cycle count of the instruction being executed; stamped onto events.
    pub now: u64,
    /// The mailbox may have changed; call `poll` before the next instruction.
    pub attn: bool,
    /// Cached `mail.wake`.
    pub wake: u64,
    /// Pins whose level changed since the SoC last cleared this. SoCs turn it
    /// into pin-change interrupts.
    pub changed: [u32; PIN_WORDS],
    pub any_changed: bool,
    /// Pad input voltage the chip survives.
    pub max_mv: u16,
    pub vcc_mv: u16,
    cfg: [PadCfg; MAX_PINS],
    high_acc: [u64; MAX_PINS],
    edge_at: [u64; MAX_PINS],
}

impl Pads {
    pub const fn new(count: usize, vcc_mv: u16, max_mv: u16) -> Self {
        Pads {
            pins: [PinState::ZERO; MAX_PINS],
            ring: Ring::new(),
            mail: Mailbox::new(),
            host: Host::NONE,
            count,
            now: 0,
            attn: false,
            wake: u64::MAX,
            changed: [0; PIN_WORDS],
            any_changed: false,
            max_mv,
            vcc_mv,
            cfg: [PadCfg::OFF; MAX_PINS],
            high_acc: [0; MAX_PINS],
            edge_at: [0; MAX_PINS],
        }
    }

    #[inline]
    pub fn is_high(&self, pin: usize) -> bool {
        pin < MAX_PINS && self.pins[pin].level == LEVEL_HIGH
    }

    /// Levels of pins `base..base + 32` as a bit mask.
    pub fn mask(&self, base: usize) -> u32 {
        let mut v = 0;
        for i in 0..32 {
            if self.is_high(base + i) {
                v |= 1 << i;
            }
        }
        v
    }

    pub fn cfg(&self, pin: usize) -> PadCfg {
        self.cfg[pin]
    }

    /// Apply the chip side of a pad.
    #[inline]
    pub fn set(&mut self, pin: usize, cfg: PadCfg) {
        if pin < self.count && self.cfg[pin] != cfg {
            let before = self.drive_state(pin);
            self.cfg[pin] = cfg;
            self.resolve(pin);
            let after = self.drive_state(pin);
            let watch = unsafe { addr_of!(self.mail.watch[pin / 32]).read_volatile() };
            if before != after && watch & (1 << (pin % 32)) != 0 {
                (self.host.pin)(pin as u32, after, self.now);
                self.attn = true;
            }
        }
    }

    /// `drive | func << 8 | duty << 16`, where drive is 0 low, 1 high, 2
    /// nothing, 3 pull-up, 4 pull-down.
    pub fn drive_state(&self, pin: usize) -> u32 {
        let c = self.cfg[pin];
        let drive = match (c.driven, c.pull) {
            (Some(v), _) => v as u32,
            (None, PULL_UP) => 3,
            (None, PULL_DOWN) => 4,
            _ => 2,
        };
        drive | (c.func as u32) << 8 | (c.duty as u32) << 16
    }

    pub fn resolve(&mut self, i: usize) {
        let cfg = self.cfg[i];
        // Volatile: the host may have written this from inside a host call.
        let ext = unsafe { addr_of!(self.mail.ext[i]).read_volatile() };
        let vcc = self.vcc_mv;
        let rail = |high: bool| if high { (LEVEL_HIGH, vcc) } else { (LEVEL_LOW, 0) };
        let (level, mv) = match (cfg.driven, ext.level) {
            (Some(v), _) => rail(v),
            (None, EXT_LOW) => (LEVEL_LOW, 0),
            (None, EXT_HIGH) => (LEVEL_HIGH, if ext.millivolts != 0 { ext.millivolts } else { vcc }),
            (None, EXT_ANALOG) => ((ext.millivolts > vcc / 2) as u8, ext.millivolts),
            (None, e) => match (cfg.pull, e) {
                (PULL_UP, EXT_PULLDOWN) | (PULL_DOWN, EXT_PULLUP) => (LEVEL_LOW, vcc / 4),
                (_, EXT_PULLUP) | (PULL_UP, _) => rail(true),
                (_, EXT_PULLDOWN) | (PULL_DOWN, _) => rail(false),
                _ => (LEVEL_Z, 0),
            },
        };
        let fault = match (cfg.driven, ext.level) {
            (Some(v), EXT_LOW | EXT_HIGH) if ext.level != v as u8 => FAULT_CONTENTION,
            (_, EXT_HIGH | EXT_ANALOG) if ext.millivolts > self.max_mv => FAULT_OVERVOLTAGE,
            _ => FAULT_NONE,
        };
        let new = PinState {
            level,
            mode: cfg.mode,
            pull: cfg.pull,
            func: cfg.func,
            millivolts: mv,
            fault,
            duty: cfg.duty,
        };
        let old = self.pins[i];
        if new == old {
            return;
        }
        self.pins[i] = new;
        if new.level != old.level {
            if old.level == LEVEL_HIGH {
                self.high_acc[i] += self.now - self.edge_at[i].min(self.now);
            }
            self.edge_at[i] = self.now;
            self.changed[i / 32] |= 1 << (i % 32);
            self.any_changed = true;
            self.ring.push(Event { cycle: self.now, kind: EV_PIN, a: i as u8, b: level, _pad: 0, data: 0 });
        }
        if fault != old.fault && fault != FAULT_NONE {
            self.ring.push(Event { cycle: self.now, kind: EV_FAULT, a: i as u8, b: fault, _pad: 0, data: 0 });
        }
    }

    /// Cycles `pin` has spent high since power-on. Deltas give brightness.
    pub fn high_cycles(&self, pin: usize) -> u64 {
        if pin >= self.count {
            return 0;
        }
        let live = if self.is_high(pin) { self.now - self.edge_at[pin].min(self.now) } else { 0 };
        self.high_acc[pin] + live
    }

    /// Read the mailbox: deliver a due wake, then apply outside pin changes.
    pub fn poll(&mut self, now: u64) {
        self.now = now;
        self.attn = false;
        if now >= unsafe { addr_of!(self.mail.wake).read_volatile() } {
            unsafe { addr_of_mut!(self.mail.wake).write_volatile(u64::MAX) };
            (self.host.wake)(now);
        }
        for w in 0..PIN_WORDS {
            let mut bits = unsafe { addr_of!(self.mail.dirty[w]).read_volatile() };
            if bits == 0 {
                continue;
            }
            unsafe { addr_of_mut!(self.mail.dirty[w]).write_volatile(0) };
            while bits != 0 {
                let i = w * 32 + bits.trailing_zeros() as usize;
                bits &= bits - 1;
                if i < self.count {
                    self.resolve(i);
                }
            }
        }
        self.wake = unsafe { addr_of!(self.mail.wake).read_volatile() };
    }

    #[inline]
    pub fn needs_poll(&self, now: u64) -> bool {
        self.attn || now >= self.wake
    }

    /// Drive a pad from outside, effective immediately.
    pub fn set_ext(&mut self, pin: usize, level: u8, millivolts: u16) {
        if pin < self.count {
            self.mail.ext[pin] = Ext { level, _pad: 0, millivolts };
            self.resolve(pin);
        }
    }

    pub fn take_changed(&mut self) -> [u32; PIN_WORDS] {
        self.any_changed = false;
        core::mem::replace(&mut self.changed, [0; PIN_WORDS])
    }

    /// Something outside holds the pad low.
    pub fn held_low(&self, pin: usize) -> bool {
        let e = &self.mail.ext[pin];
        e.level == EXT_LOW || e.level == EXT_ANALOG && e.millivolts < self.vcc_mv / 4
    }

    pub fn millivolts(&self, pin: usize) -> u16 {
        if pin < self.count { self.pins[pin].millivolts } else { 0 }
    }

    // ---- buses ----

    pub fn uart_tx(&mut self, uart: u32, byte: u8) {
        self.ring.push(Event { cycle: self.now, kind: EV_UART_TX, a: uart as u8, b: 0, _pad: 0, data: byte as u32 });
        (self.host.uart)(uart, byte as u32, self.now);
        self.attn = true;
    }

    pub fn i2c(&mut self, bus: u32, op: u32, data: u32) -> u32 {
        self.attn = true;
        (self.host.i2c)(bus, op, data, self.now)
    }

    pub fn spi(&mut self, bus: u32, mosi: u32, bits: u32) -> u32 {
        self.attn = true;
        (self.host.spi)(bus, mosi, bits, self.now)
    }

    pub fn rx_push(&mut self, uart: u8, byte: u8) {
        let head = self.mail.rx_head;
        if head.wrapping_sub(self.mail.rx_tail) as usize >= RX_CAP {
            return;
        }
        self.mail.rx[head as usize % RX_CAP] = (uart as u16) << 8 | byte as u16;
        self.mail.rx_head = head.wrapping_add(1);
    }

    #[inline]
    pub fn rx_waiting(&self) -> bool {
        unsafe { addr_of!(self.mail.rx_head).read_volatile() != self.mail.rx_tail }
    }

    /// The next inbound byte, if it is for `uart`. Bytes stay in one queue, so
    /// a UART that never reads must not block others: `accept` says which
    /// UARTs exist and have room; bytes for any other UART are dropped.
    pub fn rx_pop(&mut self) -> Option<(u8, u8)> {
        if !self.rx_waiting() {
            return None;
        }
        let v = unsafe { addr_of!(self.mail.rx[self.mail.rx_tail as usize % RX_CAP]).read_volatile() };
        self.mail.rx_tail = self.mail.rx_tail.wrapping_add(1);
        Some(((v >> 8) as u8, v as u8))
    }

    /// Forget power-on transitions: initial levels are a state, not edges.
    pub fn clear_events(&mut self) {
        self.ring.head = 0;
        self.take_changed();
    }
}

/// Fixed-size byte queue used for UART FIFOs.
pub struct Fifo<const N: usize> {
    buf: [u8; N],
    head: usize,
    len: usize,
}

impl<const N: usize> Fifo<N> {
    pub const fn new() -> Self {
        Fifo { buf: [0; N], head: 0, len: 0 }
    }
    #[inline]
    pub fn len(&self) -> usize {
        self.len
    }
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
    #[inline]
    pub fn is_full(&self) -> bool {
        self.len == N
    }
    pub fn push(&mut self, b: u8) -> bool {
        if self.len == N {
            return false;
        }
        self.buf[(self.head + self.len) % N] = b;
        self.len += 1;
        true
    }
    pub fn peek(&self) -> Option<u8> {
        if self.len == 0 { None } else { Some(self.buf[self.head]) }
    }
    pub fn pop(&mut self) -> Option<u8> {
        let b = self.peek()?;
        self.head = (self.head + 1) % N;
        self.len -= 1;
        Some(b)
    }
    pub fn clear(&mut self) {
        self.len = 0;
    }
}

impl<const N: usize> Default for Fifo<N> {
    fn default() -> Self {
        Self::new()
    }
}
