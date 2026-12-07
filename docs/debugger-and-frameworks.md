# Panduan Debugger, GDB RSP & Dukungan Framework

Dokumen ini mencakup fitur debugging interaktif (`#12`) serta cara menjalankan firmware dari berbagai framework (`#14`: MicroPython/CircuitPython, ESP-IDF, Rust, dan Zephyr) di lioslab.

---

## 1. Debugger di Browser (`lab.liostech.id` & Playground)

### Breakpoint per Baris Kode & Highlight PC Aktif
- Klik area gutter di sebelah kiri nomor baris pada editor kode untuk memasang atau menghapus **breakpoint** (titik merah `●`).
- Untuk board AVR (Arduino Uno / Mega), compiler browser otomatis menyertakan info debug DWARF (`-gdwarf-4`) pada file sketch milikmu sehingga alamat mesin dipetakan langsung ke `file:line`.
- Untuk board ARM / RISC-V (Pico, Pico 2, Blue Pill, ESP32-C6/H2/P4), muat file `.elf` hasil compile (GCC, PlatformIO, Rust, Zephyr) yang berisi `.debug_line` dan `.symtab`.
- Saat simulasi berhenti di breakpoint, di-**Step**, atau di-**Back** (time-travel rewind), baris yang sedang dieksekusi otomatis disorot di editor dan lokasi `fungsi+offset · file:baris` tampil di panel **CPU**.

### Watch Variabel & Call Frame di Panel CPU
- Di panel **CPU → Watch**, ketik nama variabel global dari simbol ELF (mis. `counter`) atau alamat memori (`0x100`, `0x20000000`), pilih format (`u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `hex`), lalu klik **Add**.
- Alamat SRAM ELF AVR (`0x800000+`) otomatis dipetakan ke alamat memori emulator.
- Baris **Frame** di atas daftar register menampilkan frame aktif `#0` dan caller `#1` (dari `lr` / `ra` / `x30`) beserta lokasi sumbernya.

---

## 2. Debugging Interaktif dengan GDB RSP (`lio-cli --gdb`)

`lio-cli` menyertakan server **GDB Remote Serial Protocol** bawaan yang mendukung semua target (`atmega328p`, `atmega2560`, `rp2040`, `rp2350`, `stm32f103`, `esp32`, `esp32c3`, `esp32s3`, `esp32c6`, `esp32h2`, `esp32p4`, `bcm2837`).

### Jalankan Server GDB
```sh
cargo run --release -p lio-cli -- rp2040 path/to/firmware.elf --gdb 127.0.0.1:3333
```

### Sambungkan dari GDB Lokal
```sh
# ARM Cortex-M (RP2040 / RP2350 / STM32)
arm-none-eabi-gdb path/to/firmware.elf -ex "target remote 127.0.0.1:3333"

# AVR (Uno / Mega)
avr-gdb path/to/sketch.elf -ex "target remote 127.0.0.1:3333"

# RISC-V (ESP32-C3 / C6 / H2 / P4)
riscv32-esp-elf-gdb path/to/firmware.elf -ex "target remote 127.0.0.1:3333"
```

### Contoh `launch.json` untuk VS Code
```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Attach to lio-cli GDB",
      "type": "cppdbg",
      "request": "launch",
      "program": "${workspaceFolder}/build/firmware.elf",
      "miDebuggerServerAddress": "127.0.0.1:3333",
      "miDebuggerPath": "arm-none-eabi-gdb",
      "cwd": "${workspaceFolder}"
    }
  ]
}
```

Paket RSP yang didukung: `qSupported`, `?`, `g`, `p`, `m`, `Z0`/`Z1` (tambah breakpoint), `z0`/`z1` (hapus breakpoint), `c` (continue + Ctrl-C interrupt), `s` (single-step), `D` (detach), `k` (kill).

---

## 3. Framework yang Didukung

### A. MicroPython & CircuitPython (`.py` + Raw-REPL)
1. Pilih board target (mis. **Raspberry Pi Pico**, **Pico 2**, atau **ESP32**).
2. Muat firmware prebuilt MicroPython/CircuitPython (`.uf2` atau `.bin`) lewat menu **Proyek → Muat firmware** lalu jalankan board hingga prompt REPL siap.
3. Buat atau buka file berakhiran `.py` (mis. `main.py`) di tab **Sketch** (syntax highlighting Python aktif otomatis).
4. Tekan **Jalankan** (`Ctrl+Enter`): script dikirim langsung lewat protokol **MicroPython Raw-REPL** (`Ctrl-C` → `Ctrl-A` → script → `Ctrl-D`) tanpa compile C++.

Untuk pemakaian programatik di SDK:
```ts
import { RawReplSession, buildSaveFileScript } from "@lioslab/sdk";

const repl = new RawReplSession({ write: (bytes) => board.uartWrite(0, bytes) });
board.on("uart", ({ data }) => repl.feed(data));

const res = await repl.exec('print("Halo dari MicroPython!")\n');
console.log(res.stdout, res.stderr);

// Atau simpan permanen ke main.py di filesystem virtual:
await repl.exec(buildSaveFileScript("main.py", 'print("boot ok")\n'));
```

### B. ESP-IDF (C/C++)
- **ESP32 / ESP32-C3 / ESP32-S3:** muat file `.bin` aplikasi (`0xE9`) atau `merged.bin` hasil `idf.py build` / `esptool merge_bin`.
- **ESP32-C6 / ESP32-H2 / ESP32-P4:** mendukung file `.bin` aplikasi `0xE9` maupun file `.elf` RISC-V secara langsung.

### C. Rust Embedded (`esp-hal`, `rp-hal`, `stm32f1xx-hal`, `embassy`)
- **RP2040 / RP2350 / STM32F103:** muat langsung hasil `target/thumbv6m-none-eabi/release/<app>` (ELF) atau `.uf2` / `.bin`.
- **ESP32-C6 / ESP32-H2 / ESP32-P4:** muat langsung binary ELF RV32 hasil `cargo build` atau image `espflash save-image`.
- **ESP32 / ESP32-C3 / ESP32-S3:** gunakan `espflash save-image --chip esp32c3 --merge out.bin` lalu muat `out.bin`.

### D. Zephyr RTOS
- Muat `build/zephyr/zephyr.elf` atau `zephyr.hex` / `zephyr.bin` untuk target STM32F103 (`bluepill`), RP2040 (`pico`), RP2350 (`pico2`), atau ESP32-C6/H2/P4 langsung lewat Playground/Lab atau `lio-cli`.
