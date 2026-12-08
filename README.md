<p align="left">
  <img src="docs/assets/logo.svg" alt="Lioslab Logo" width="44" height="44" align="left" />
</p>

# Lioslab

**An open-source, browser-native microcontroller & electronics simulator.**  
Pick from **31 boards** across **6 CPU architectures**, wire **122 real-physics components**, compile Arduino C++ or MicroPython in the browser, debug with time-travel & source breakpoints, and flash directly to real hardware — all with zero backend required.

- **Try online (hosted):** [lioslab.dev](https://lioslab.dev)
- **Interactive courses:** [learn.liostech.id](https://learn.liostech.id)
- **Source code:** [github.com/liostech/lioslab](https://github.com/liostech/lioslab)
- **License:** Dual-licensed under [GNU AGPL-3.0](LICENSE) and Commercial License (see [License](#license))

![Lioslab — Two ESP32-S3 boards running live in multi-board lockstep with SSD1306 OLED, BME280, virtual Wi-Fi TCP traffic, and LEDs](docs/assets/hero.png)

---

## Highlights

- **6 Zero-Dependency Rust → WebAssembly Engines (66–271 KB each):** Pure Rust CPU + SoC emulators (`avr.wasm`, `rp2040.wasm`, `stm32.wasm`, `esp.wasm`, `nrf52.wasm`, `bcm.wasm`) with a flat C ABI — no external Rust crates, no cloud server needed to simulate.
- **31 Realistic Boards (to scale, 10 units = 2.54 mm):** Arduino Uno/Nano/Mega, ATtiny85, ESP32/C3/S3/C6/H2/P4, ESP32-CAM, ESP32 CYD 2.8", M5Stack Core & Cardputer, Seeed XIAO (C3/S3/C6/RP2040/S3 Sense), Raspberry Pi Pico / Pico W / Pico 2, Pimoroni Badger 2350 & Galactic Unicorn, STM32 Blue Pill & Black Pill (F411), BBC micro:bit V2 (nRF52833), and Raspberry Pi 3 B (boots real 64-bit Linux).
- **122 Components on a Live Analog Circuit Solver:** Voltages, currents, LED overcurrent warnings, RC/LC transients, BJTs, MOSFETs, LM358 op-amps, 7805 regulators, Zener diodes, multimeter, breadboard, I2S mic/speaker, TFT/OLED/E-Paper/LVGL 9.4 displays, OV2640 camera, plus virtual-air **LoRa (SX1278)**, **2.4 GHz radio (nRF24L01+)**, and **CAN bus (MCP2515)**.
- **Multi-Board Lockstep Cluster:** Wire UART, SPI, GPIO, or virtual Wi-Fi LAN between up to 4 emulated MCUs running side-by-side in lockstep.
- **Customizable 3D Robot Simulation & ROS URDF:** Closed-loop Three.js 3D arenas (Obstacle-Avoiding 2WD Rover, Line-Follower Track, 4-DOF Pick-and-Place Arm, and custom **ROS URDF XML** import/editor) wired live to bench DC motors, L298N/DRV8833 drivers, servos, steppers, HC-SR04 ultrasonic, VL53L0X ToF, IR line sensors, MPU-6050 IMU, compass, and LEDs — with interactive floor editing, device remapping, and JSON scene persistence.
- **In-Browser Compilers & MicroPython:** Built-in AVR-GCC WASM (Uno/Nano/Mega), PlatformIO-in-WASM via [unkernel](https://github.com/pithings/unkernel), MicroPython + LVGL 9.4 runtimes, Arduino Library Manager, and offline PWA support.
- **Time-Travel, Debugging & Real Hardware:** Step backward by instruction or time (`Back`), DWARF source-line breakpoints, native GDB RSP + VCD logic analyzer via `lio-cli`, and direct **Write to board** over WebSerial (ESP32, Arduino, STM32) and WebUSB (RP2040).
- **Custom Parts & Custom CPUs:** Build reusable SVG + JS custom parts in the browser (`PartApi`), or plug in custom chips/boards via the SDK (`registerPart`, `registerChip`, `registerBoard`).

---

## Quickstart

Prebuilt WASM engines, demos, and the AVR-GCC browser compiler are included — only Node.js 22+ is required to run locally:

```sh
git clone https://github.com/liostech/lioslab.git
cd lioslab
npm install
npm run dev
```

Open the printed local URL (typically `http://localhost:5173`).

---

## Self-Hosting

Lioslab is a pure static WebAssembly app — no database or backend server required.

### Docker (Prebuilt Image — 1 command)
Multi-arch (`linux/amd64`, `linux/arm64`) images are built automatically on every push to `main` and published to GitHub Container Registry:

```sh
# Lightweight (~49 MB): Arduino AVR C++, MicroPython + LVGL, all 31 boards & firmware loading
docker run -d -p 8080:80 --name lioslab ghcr.io/liostech/lioslab:latest

# With in-browser 32-bit C++ compilers (auto-downloads selected targets from GitHub Releases into a persistent volume):
docker run -d -p 8080:80 \
  -e PIO_BOARDS="esp32,esp32c3,esp32s3,pico,bluepill" \
  -v lioslab-pio:/usr/share/nginx/html/pio \
  --name lioslab ghcr.io/liostech/lioslab:latest
```

Or with Docker Compose:
```sh
PIO_BOARDS="esp32,pico" docker compose up -d
```

### Static Build (Cloudflare Pages, Vercel, Netlify, Nginx, Caddy)
```sh
npm install
npm run build
# Serve apps/web/dist/ with COOP/COEP headers:
#   Cross-Origin-Opener-Policy: same-origin
#   Cross-Origin-Embedder-Policy: require-corp
```

See the full **[Self-Hosting Guide](docs/self-hosting.md)** for Cloudflare Pages, Vercel, Netlify, Caddy, Nginx, HTTPS (for WebSerial/WebUSB & PWA), and optional 32-bit PlatformIO-in-WASM compiler images.

---

## Supported Boards (31)

| Family | WASM Engine | Boards | Architecture & Specs |
|---|---|---|---|
| **Arduino / AVR** | `avr.wasm` (66 KB) | Arduino Uno R3, Arduino Nano, Arduino Mega 2560, ATtiny85 (DIP-8) | AVR 8-bit · 16/8 MHz · in-browser AVR-GCC |
| **ESP32 (Xtensa)** | `esp.wasm` (271 KB) | ESP32 DevKitC, ESP32 CYD 2.8" (ILI9341+Touch), ESP32-CAM (OV2640), M5Stack Core, ESP32-S3 DevKitC, Arduino Nano ESP32, Seeed XIAO ESP32-S3 & S3 Sense, M5Stack Cardputer | Dual Xtensa LX6 / LX7 + PIE SIMD · Wi-Fi + BLE + Classic BT · MicroPython + LVGL |
| **ESP32 (RISC-V)** | `esp.wasm` (271 KB) | ESP32-C3 DevKitM, ESP32-C3 SuperMini, Seeed XIAO ESP32-C3, ESP32-C6 DevKitC, Seeed XIAO ESP32-C6, ESP32-H2 DevKitM, ESP32-P4 Function EV | RV32IMC / IMAC / IMAFC + FPU · ESP-IDF, Arduino, Rust `esp-hal`, MicroPython |
| **RP2040 / RP2350** | `rp2040.wasm` (157 KB) | Raspberry Pi Pico, Raspberry Pi Pico W (Wi-Fi), Seeed XIAO RP2040, Raspberry Pi Pico 2, Pimoroni Badger 2350 (2.9" E-Paper), Pimoroni Galactic Unicorn (53×11 RGB) | Dual Cortex-M0+ / Dual Cortex-M33 + FPU · PIO · Arduino, Pico SDK UF2, MicroPython |
| **STM32** | `stm32.wasm` (117 KB) | STM32 Blue Pill (F103C8), STM32 Black Pill (F411CE) | Cortex-M3 (72 MHz) / Cortex-M4F + FPU (100 MHz) · USB CDC, CAN/I2C/SPI/TIM |
| **Nordic nRF52** | `nrf52.wasm` (76 KB) | BBC micro:bit V2 (nRF52833) | Cortex-M4F + FPU (64 MHz) · 5×5 LED matrix, Buttons A/B, Speaker, UARTE/TWIM/SAADC |
| **Raspberry Pi** | `bcm.wasm` (244 KB) | Raspberry Pi 3 Model B | Quad Cortex-A53 (AArch64) · boots Alpine Linux from SD image with HDMI, USB, Ethernet, BLE |
| **Circuit-Only** | — | No board (analog/digital sandbox) | Batteries, passive & active components, logic gates, custom ICs, multimeter |

---

## Network, Bluetooth & Linux

- **Wi-Fi (ESP32, C3, S3, Pico W):** Runs Espressif's real Wi-Fi driver against the emulated MAC. Default virtual networks are `lioslab` (open) and `lioslab-wpa` (WPA2, password `lioslab123`). Supports DHCP, DNS, ping, NTP, TCP/UDP, TLS/HTTPS (with emulated AES/SHA/RSA), SoftAP, and multi-board virtual LAN. In local dev mode, optional TCP/UDP bridging reaches the real internet.
- **Bluetooth LE & Classic Serial (ESP32, C3, S3, RPi 3):** Real host stacks (Bluedroid, NimBLE, Linux BlueZ) talk HCI to the emulated controller, with an interactive virtual phone GATT browser and optional Web Bluetooth device bridging.
- **Raspberry Pi 3 Linux:** Boots 64-bit Alpine Linux on all 4 cores with HDMI framebuffer, USB keyboard/mouse/Ethernet, SD DMA, and serial console. Build an SD image with:
  ```sh
  python3 -I scripts/make-sd.py alpine-rpi-*-aarch64.tar.gz alpine.img
  ```

---

## Rebuild WASM Engines & Run Tests

To rebuild the Rust WASM engines or run the full verification suite:

```sh
rustup target add wasm32-unknown-unknown   # one-time setup
npm run build:wasm                         # builds all 6 engines → apps/web/public/engines/
cargo test --release                       # all Rust CPU & SoC unit + QEMU ISA parity tests
npm run typecheck                          # TypeScript checks across workspaces
npm test                                   # Rust + SDK + Web verification suites
npm run build                              # production static bundle → apps/web/dist/
```

Run firmware headlessly from the CLI (supports GDB RSP server & VCD waveform capture):

```sh
cargo run --release -p lio-cli -- stm32f103 out/parts-stm32.bin 2000 --pins
```

Optional PlatformIO-in-WASM board compiler images (for in-browser C++ compilation of ESP32/RP2040/STM32):

```sh
node --experimental-strip-types scripts/build-pio.mjs esp32
```

---

## Repository Layout

```text
crates/
  lio-core/          Bus & Machine traits, pads, event ring, soft-float, HCI
  cpu-*/             Zero-dep CPU cores: avr, armv6m, armv7m, rv32, xtensa, aarch64
  soc-*/             SoC peripherals: avr, rp2040, stm32f1 (+F411), esp, nrf52, bcm2837
  lio-abi/           Flat C ABI exports compiled to 6 standalone WASM modules
  lio-cli/           Native headless runner, GDB Remote Serial Protocol, VCD dumper
packages/
  sdk/               Engine, Board worker, Cluster, analog circuit solver, 31 boards, 122 parts
  ui/                Shared UI controls & Lucide icon registry
apps/
  web/               Standalone browser workbench (Vite + TypeScript + CodeMirror 6)
firmware/            Demo sketches, bare-metal tests & QEMU ISA test generators
docs/                Architecture, Custom Parts API, Custom CPU/Board API, Debugger & Frameworks
scripts/             WASM build, demo builders, SD image builder, AVR/PIO packagers
```

See the detailed guides in [`docs/`](docs/):
- [Self-Hosting Guide](docs/self-hosting.md) (Docker, Cloudflare Pages, Vercel, Netlify, Caddy, Nginx)
- [Architecture](docs/architecture.md)
- [Custom Parts API](docs/custom-parts-api.md)
- [Custom CPU & Board API](docs/custom-cpu-api.md)
- [Debugger & Frameworks](docs/debugger-and-frameworks.md)

---

## Contributing

Contributions are welcome — especially **new components (sensors/displays/ICs)**, **new boards**, **SoC peripheral fixes**, and **ISA/test coverage**!  
Read [CONTRIBUTING.md](CONTRIBUTING.md) for the step-by-step guide and automated test checklists.

---

## License

Lioslab is **open-core and dual-licensed**:

1. **GNU Affero General Public License v3.0 (AGPL-3.0)** — Free & Open Source.  
   You may use, modify, redistribute, and self-host Lioslab under the terms of the [GNU AGPL-3.0](LICENSE). If you modify Lioslab and run it as a network service for others, you must make the corresponding source code of your modifications available under AGPL-3.0.
2. **Commercial License** — Available from **Liostech** for organizations, schools, or hardware vendors who want to embed, white-label, or host Lioslab without AGPL-3.0 copyleft obligations. Contact us via [lioslab.dev](https://lioslab.dev) or [github.com/liostech/lioslab](https://github.com/liostech/lioslab).

Third-party ROMs, toolchains, runtimes, and icons shipped in `apps/web/public/` retain their respective licenses; see [NOTICE](NOTICE) for full attributions.
