# Architecture

Status key: **built** is in the repo and tested; **designed** is agreed but
not written.

## Principle

All emulator state lives in WebAssembly linear memory. TypeScript inspects it
by mapping typed views over that memory, not by asking the engine for object
copies. The engine has no host handles and reads no wall clock, so a copy of
its memory is a complete snapshot.

## Layers (built)

| Layer | Crates | Job |
|---|---|---|
| Kernel | `lio-core` | `Bus`, `Machine` and `Host`; pads, event ring, soft float |
| CPU | `cpu-armv6m` `cpu-armv7m` `cpu-avr` `cpu-rv32` `cpu-xtensa` `cpu-aarch64` | Decode and execute, exceptions, private peripherals |
| SoC | `soc-rp2040` `soc-avr` `soc-esp` `soc-stm32f1` `soc-bcm2837` | Memory map, peripherals, run loop |
| ABI | `lio-abi` | `extern "C"` exports over a static machine, one family per wasm |

Rules the Rust side follows:

- No external crates. `no_std` everywhere except tests and the CLI.
- No allocation. Flash, SRAM and the machine are statics.
- No panics reachable from guest-controlled input; every guest address is
  bounds-checked.

### Time

One virtual clock counts CPU cycles. The run loop executes instructions until
the cycle budget is spent. When the core sleeps in WFI, time jumps straight to
the next event (SysTick expiry or timer alarm) instead of spinning. Blink runs
at over 1000× real time natively; in the browser the worker throttles it to
1×.

Cycles are those of one clock per chip, at `lio_clock_hz()`. On RP2040 (PLLs)
and AVR (CLKPR) firmware changes that clock, so the rate may change while it
runs; `lio_time_us()` stays continuous, and `Engine.timeUs(cycle)` converts. On
STM32 and ESP32 the ticks keep the chip's top speed and a slower core takes more
of them per instruction (`ratio` in soc-stm32f1, `lio_core::gear` on ESP), which
keeps peripherals on their own clocks. Cycle costs
approximate each core; nothing is cycle-exact.

### Pins

Each pad is resolved from, in priority order: what the chip drives, what the
outside drives (`ext`), then the pad's pull. The result goes into an 8-byte
`PinState`:

```
level u8 | mode u8 | pull u8 | func u8 | millivolts u16 | fault u8 | pad u8
```

If the chip drives a pad one way and the outside drives it the other,
`fault` is set and a fault event is emitted. The bench supplies the
outside of every wired pad from its circuit solution.

### Events

Pin edges, UART bytes and faults go into a single-producer ring of 16-byte,
cycle-stamped records. `head` counts every event ever written; a reader keeps
its own cursor and detects overflow when `head - cursor > cap`.

```
cycle u64 | kind u8 | a u8 | b u8 | pad u8 | data u32
```

## ABI (built)

Flat functions, no object graphs: regions, run and step, pin table, event
ring, registers, peeks, breakpoints, UART input. Version 2 adds imports the
other way, version 5 the last of them: the module calls `Host` for SD card
blocks, Ethernet frames, HCI packets, pin changes (`drive | func << 8 |
duty << 16`), I2C and SPI transfers, so parts answer in the same cycle.

Layout constants are duplicated in `packages/sdk/src/layout.ts` and guarded by
`ABI_VERSION` on both sides.

## TypeScript (built)

- `Engine`: synchronous wrapper over the exports. No worker, no DOM. Tests run
  it in Node against the real wasm.
- `worker.ts`: owns one `Engine`, paces virtual time against the wall clock,
  posts a frame (pin table, registers, new events) about 60 times a second.
- `Board`: main-thread handle. Commands go over `postMessage`; frames come
  back and are exposed as plain properties plus `uart`, `pin`, `fault`, `stop`
  events.

### Transport

Today frames are copied (snapshot transport). The layout was chosen so the
same tables can be read through a `SharedArrayBuffer` with no copy. That needs
a shared-memory wasm build (nightly `-Zbuild-std` with `+atomics`) and
COOP/COEP headers on the host, so it is deferred. `Board` hides which
transport is in use.

## Bench (built)

- `circuit.ts` solves node voltages (resistive, with diodes and switches)
  whenever a driver changes. Where a capacitor is charging it solves again each
  time the voltage has moved by 1/200 of the supply, until it is within 1 mV. Pad levels and ADC inputs come out of it.
- `bench.ts` places parts, routes buses (an I2C transfer reaches the parts
  whose pins share the nets of the pads the controller uses), schedules part
  timers in virtual time, and reports wiring problems.
- Parts are JavaScript against `PartApi`; custom parts are the same thing with
  their source kept in the project. They run in the worker, with `fetch`,
  sockets, storage and making code from text removed first (`lockdown.ts`).
- A part with a `circuit` is made of others. `expand` flattens it when the bench
  is built: ids are `outer/inner`, and `self.pin` is the outer part's pin.
- `trial.ts` is a bench without a chip for the part editor: a clock and pins held
  by hand. It runs in a worker of its own (`trial-worker.ts`), which `trial-page.ts`
  ends when it stops answering.

## Network (built)

- `lio-core/air.rs` is the radio neighbourhood: access points, and a
  client for the chip's own; protected ones too. 802.11 towards the chip, Ethernet towards `Host`.
- `soc-esp/radio.rs` is the MAC that Espressif's driver programs, enough of the
  PHY for its calibration to finish, and the two layouts of both.
- `soc-bcm2837/usb.rs` is the USB host with a hub, the Ethernet chip, a keyboard and
  a mouse; reports come in as bytes for "UARTs" 16 and 17 (`keys.ts`).
- `net.ts` is the other end: DHCP, DNS, ARP, ping, NTP, TCP and UDP; `wpa.ts`
  does WPA2 for it, as either side. Every name gets
  its own address, so a connection carries the name with it. Connections that
  leave go to `Board.outside`; the web app sends them to `/api/net` on the dev
  server, which accepts this page only and only when the person allowed it.
- A page the board serves is shown in a sandboxed frame without an origin; its
  links, forms and requests go back to the board.
- `lio-core/hci.rs` frames HCI packets for `Host`; `bt.ts` is the Bluetooth
  controller behind it, `gatt.ts` both ends of GATT, `smp.ts` of
  pairing, `classic.ts` the ESP32's serial port over classic Bluetooth. Real devices are GATT
  servers whose answers come from the page.

## Snapshots (built)

`snapshot.ts` keeps linear memory as pages that changed, plus the bench: parts
with state outside their pins name it with `part.keep(get, set)`.

## Deploy (built)

`deploy/` speaks the boot loaders' protocols over a `Port` (serial) or `Usb`:
Espressif's ROM, STK500 v1 and v2, ST's USART loader, PICOBOOT. The page supplies
WebSerial and WebUSB; the tests supply emulated chips running the real ROMs.

## Known limits

- A buggy part can hang the worker. `Board` pings it and reports a `hang`; the web
  app then starts another with the code of custom parts switched off.
- Coils are current sources between steps, capacitors voltage sources; coils step
  first. Resonances too fast for 1 µs steps are slowed down.

## Compiling in the page

`apps/web/src/avr` compiles for AVR boards in a worker. `sketch.ts` joins the .ino
tabs and declares their functions, `build.ts` finds libraries by the headers that
are included and runs cc1plus, as, ld and objcopy (Emscripten modules, a fresh
instance for each call, with files in memory) with the arguments avr-gcc would give
them. The core is linked as an archive compiled beforehand; objects of libraries are
kept until something they depend on changes. `scripts/build-avr.py` makes the files
in `public/avr`. Other boards go to `/api/compile` of the dev server.
