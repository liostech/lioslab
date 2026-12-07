# API Pembuatan Custom CPU / MCU & Board

Arsitektur emulator lioslab memisahkan **mesin CPU/SoC** (Rust → WebAssembly via flat C ABI `lio-abi` v6) dari **SDK & kanvas** (TypeScript `@lioslab/sdk`). Karena semua subsistem—mulai dari Multi-board Cluster, Logic Analyzer `.vcd`, DWARF/GDB Debugger, hingga Time-travel Rewind—berbicara lewat kontrak ABI dan registry yang sama, menambahkan CPU baru (baik built-in maupun kustom) tidak perlu mengubah inti simulator.

---

## 1. Gambaran Arsitektur

```text
┌──────────────────────────────────────────────────────────────────────┐
│  Browser / Node (@lioslab/sdk)                                       │
│  registerChip(ChipDef)  +  registerBoard(BoardDef)                   │
│         │                                                            │
│         ▼                                                            │
│  Board / Cluster / Worker / IslandWorker                             │
│  (memuat engines/<engineFile> atau BoardOptions.engineSource)        │
└───────────────────────────┬──────────────────────────────────────────┘
                            │  lio-abi v6 (WASM linear memory + C ABI)
┌───────────────────────────▼──────────────────────────────────────────┐
│  Rust Engine Crate (`crates/soc-<nama>`)                             │
│  impl lio_core::Machine for MySoc { ... }                            │
│  - Pads (GPIO, analog, contention, ring event EV_PIN / EV_UART_TX)   │
│  - Breakpoints (PC hit detection)                                    │
│  - Snapshot otomatis (seluruh state statis di WASM linear memory)    │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 2. Langkah 1 — Implementasi `lio_core::Machine` di Rust

Sumber trait: [`crates/lio-core/src/lib.rs`](../crates/lio-core/src/lib.rs)

Buat crate SoC baru (misalnya `crates/soc-mycpu`), atau tambahkan varian baru di crate keluarga yang sudah ada (seperti `Rp2350` di `soc-rp2040` atau `EspRvNext` di `soc-esp`).

```rust
use lio_core::*;

pub struct MySoc {
    flash: &'static mut [u8],
    ram: &'static mut [u8],
    pads: Pads,
    bps: Breakpoints,
    regs: [u32; 16], // mis. r0..r14, r15 = pc
    cycles: u64,
}

impl Machine for MySoc {
    fn reset(&mut self) {
        self.ram.fill(0);
        self.regs = [0; 16];
        self.pads.now = self.cycles;
    }

    fn run(&mut self, max_cycles: u64) -> Stop {
        let end = self.cycles.saturating_add(max_cycles);
        self.pads.poll(self.cycles);
        let mut first = true;
        while self.cycles < end {
            if self.bps.any() && !first && self.bps.hit(self.regs[15]) {
                return Stop::Breakpoint;
            }
            first = false;
            // Eksekusi 1 instruksi di sini:
            // - Tulis pin output via `self.pads.set(pin, PadCfg { ... })`
            // - Kirim serial via `self.pads.uart_tx(0, byte)`
            // - Baca input serial via `self.pads.rx_pop()`
            self.cycles += 1;
        }
        Stop::Budget
    }

    fn step(&mut self) -> Stop {
        self.run(1)
    }

    fn cycles(&self) -> u64 { self.cycles }
    fn clock_hz(&self) -> u32 { 16_000_000 }
    fn pads(&mut self) -> &mut Pads { &mut self.pads }
    fn breakpoints(&mut self) -> &mut Breakpoints { &mut self.bps }

    /// Urutan register harus sama dengan `ChipDef.regs` di TypeScript.
    fn reg(&self, id: u32) -> u64 {
        self.regs.get(id as usize).copied().unwrap_or(0) as u64
    }

    /// Pembacaan memori bebas efek samping (dipakai Memory Inspector, Watch, dan GDB `m`).
    fn peek32(&mut self, addr: u32) -> u32 {
        let off = addr as usize;
        self.ram.get(off..off + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .unwrap_or(0)
    }

    /// 0=sleeping, 1=locked_up, 2=fault_pc, 3=unmodelled_count, 4=last_unmodelled
    fn stat(&self, _id: u32) -> u32 { 0 }
}
```

### Kontrak `lio-abi` v6 untuk Modul WASM Kustom
Jika kamu membangun modul `.wasm` sendiri (bisa pakai Rust `crates/lio-abi`, C, Zig, atau AssemblyScript), modul harus mengekspor fungsi berikut:

| Export | Keterangan |
|---|---|
| `memory` | `WebAssembly.Memory` (semua region + pin table + ring + mailbox ada di sini) |
| `lio_abi_version() -> u32` | Harus mengembalikan `6` (`ABI_VERSION`) |
| `lio_init(variant: u32)` | Inisialisasi state SoC |
| `lio_region_count() -> u32`, `lio_region_ptr(id)`, `lio_region_len(id)`, `lio_region_base(id)` | Region `0` = program flash, region `1` = RAM, region `2` = ROM/EEPROM (opsional) |
| `lio_reset()`, `lio_run(cycles: f64) -> u32`, `lio_step() -> u32` | Kontrol eksekusi (return `Stop`: `0=Budget, 1=Breakpoint, 2=Lockup, 3=Bkpt, 4=Reset`) |
| `lio_cycles() -> f64`, `lio_time_us() -> f64`, `lio_clock_hz() -> u32` | Waktu virtual & clock |
| `lio_pin_count()`, `lio_pins_ptr()`, `lio_pin_high(pin)`, `lio_pin_drive(pin)`, `lio_vcc_mv()`, `lio_pin_ext(pin, level, mv)` | Tabel pin & input eksternal |
| `lio_ring_ptr()`, `lio_mailbox_ptr()` | Ring event (`EV_PIN`, `EV_UART_TX`, `EV_FAULT`) & mailbox host |
| `lio_reg(id)`, `lio_reg_hi(id)`, `lio_peek(addr)`, `lio_bp_add(addr)`, `lio_bp_clear()` | Debugger (register, memori, breakpoint) |
| `lio_uart_rx(idx, byte)`, `lio_stat(id)` | Input UART & statistik |
| `lio_spi_slave_xfer(bus, mosi, bits) -> u32` *(opsional)* | Untuk hardware SPI Master↔Slave multi-board |

Dan dapat mengimpor dari modul `"env"`: `host_pin`, `host_wake`, `host_i2c`, `host_spi`, `host_uart`, `host_block`, `host_net`, `host_bt`.

Untuk kompilasi ke WASM lewat `crates/lio-abi`:
```sh
sh scripts/build-wasm.sh rp2040 esp   # menghasilkan apps/web/public/engines/<family>.wasm
```

---

## 3. Langkah 2 — Registrasi CPU & Board di TypeScript SDK

Sumber: [`packages/sdk/src/chips.ts`](../packages/sdk/src/chips.ts) & [`packages/sdk/src/boards.ts`](../packages/sdk/src/boards.ts)

Kamu bisa mendaftarkan CPU dan Board kustom saat runtime tanpa menyentuh kode inti SDK:

```ts
import {
  Board,
  registerChip,
  registerBoard,
  unregisterBoard,
  unregisterChip,
  type ChipDef,
  type BoardDef,
} from "@lioslab/sdk";

const myCpu: ChipDef = {
  id: "my-rv32",
  name: "My Custom RV32",
  family: "my-rv32",                // bebas (tidak terbatas family bawaan)
  engineFile: "my-rv32.wasm",       // dicari di `${assets}engines/my-rv32.wasm`
  variant: 0,
  regs: ["zero", "ra", "sp", /* ... */ "pc"],
  pc: 32,
  sp: 2,
  flashBase: 0x2000_0000,           // alamat dasar flash di ELF/HEX/UF2
  binOffset: 0,
  vcc: 3300,
  elfMachine: 243,                  // EM_RISCV (40=ARM, 83=AVR, 94=Xtensa, 183=AArch64, 243=RISC-V)
  gdbArch: "riscv:rv32",
  uarts: ["UART0"],
  padPrefix: "IO",                  // otomatis dipakai saat hydrate di Web Worker
  pad: (pin) => `IO${pin}`,
  bus: () => null,
  wordBytes: 4,
};

const myBoard: BoardDef = {
  id: "my-rv32-devkit",
  name: "My RV32 DevKit",
  chip: "my-rv32",
  width: 100,
  height: 120,
  svg: `<rect width="100" height="120" rx="4" fill="#1e293b"/>`,
  pins: [
    { name: "IO0", x: 10, y: 20, pad: 0, out: "left", kind: "io" },
    { name: "IO1", x: 10, y: 30, pad: 1, out: "left", kind: "io" },
    { name: "3V3", x: 10, y: 40, rail: 3300, out: "left", kind: "vcc" },
    { name: "GND", x: 10, y: 50, rail: 0, out: "left", kind: "gnd" },
  ],
  fixed: [],
  serial: 0,
  demos: [],
  network: false,
};

registerChip(myCpu);
registerBoard(myBoard);

// Jalankan di Web Worker dengan file WASM dari server ATAU ArrayBuffer kustom:
const board = await Board.create({
  chip: "my-rv32",
  assets: "/",
  engineSource: customWasmArrayBuffer, // opsional: bypass fetch engines/<engineFile>
});
```

> Saat `Board.create()` memulai Web Worker (atau `IslandWorker` multi-board), definisi CPU kustom otomatis diserialisasi via `serializeChip()` dan dihidrasi di dalam worker via `hydrateChip()`.

---

## 4. Langkah 3 — Dukungan Native CLI & GDB RSP (Opsional)

Untuk menjalankan CPU Rust baru di headless runner `lio-cli` sekaligus langsung mendapatkan **GDB RSP server (`--gdb`)** dan **export `.vcd` (`--vcd-out`)**, cukup tambahkan satu entri `ChipSpec` dan satu cabang `boot()` di [`crates/lio-cli/src/image.rs`](../crates/lio-cli/src/image.rs):

```rust
ChipSpec {
    name: "my-rv32",
    gdb: GdbProfile { arch: "riscv:rv32", reg_count: 37, word_bytes: 4, pc_reg: 32 },
},
```

---

## 5. Fitur yang Otomatis Langsung Berjalan untuk Custom CPU

Begitu CPU kamu mengimplementasikan `Machine` / `lio-abi` v6 dan terdaftar lewat `registerChip()`:
- **Loader Firmware:** ELF (termasuk cek `elfMachine` otomatis), Intel HEX, UF2 (lewat `uf2Family`), dan raw `.bin`.
- **Debugger:** DWARF `.debug_line` source-level breakpoints, active PC line highlight, Watch variabel, Call Frame, dan GDB RSP (`lio-cli --gdb`).
- **Logic Analyzer:** Rekaman sinyal real-time + **Export `.vcd`** (PulseView / GTKWave).
- **Time-Travel Rewind (`Back`):** Otomatis karena seluruh state berada di WASM linear memory.
- **Multi-Board Cluster:** Komunikasi UART, GPIO, dan (jika mengekspor `lio_spi_slave_xfer`) Hardware SPI Master↔Slave dengan board lain.

Lihat contoh pengujian lengkap di [`packages/sdk/test/extensibility.test.ts`](../packages/sdk/test/extensibility.test.ts) dan [`packages/sdk/test/nextgen-chips.test.ts`](../packages/sdk/test/nextgen-chips.test.ts).
