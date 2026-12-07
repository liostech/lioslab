import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CHIPS, CTRL_A, CTRL_B, CTRL_C, CTRL_D, Engine, EventKind, RawReplSession,
  buildSaveFileScript, encodeRawReplExec, parseFirmware,
} from "../src/index.ts";

test("MicroPython RawReplSession negotiates Raw REPL, executes script, and captures stdout/stderr", async () => {
  const sent: Uint8Array[] = [];
  const session = new RawReplSession({
    write(data) {
      sent.push(new Uint8Array(data));
    },
  });

  const promise = session.exec('print("hello from mp")\n');
  assert.deepEqual([...sent[0]], [CTRL_C, CTRL_C, CTRL_A]);

  // Simulate board responding with Raw REPL banner
  session.feed("MicroPython v1.24.0\r\nraw REPL; CTRL-B to exit\r\n>");
  // Check script + CTRL-D were sent
  const flat = Buffer.concat(sent.slice(1));
  assert.ok(flat.toString("utf8").includes('print("hello from mp")\n'));
  assert.equal(flat[flat.length - 1], CTRL_D);

  // Simulate MicroPython executing and returning stdout + empty stderr
  session.feed("OKhello from mp\r\n\x04\x04>");
  const res = await promise;
  assert.equal(res.ok, true);
  assert.equal(res.stdout, "hello from mp\r\n");
  assert.equal(res.stderr, "");
  assert.deepEqual([...sent[sent.length - 1]], [CTRL_B]);
});

test("MicroPython buildSaveFileScript and encodeRawReplExec encode scripts cleanly", () => {
  const py = buildSaveFileScript("main.py", "print(42)\n");
  assert.match(py, /open\('main\.py', 'wb'\)/);
  assert.match(py, /ubinascii\.unhexlify/);

  const chunks = encodeRawReplExec("x = 1\nprint(x)\n");
  assert.deepEqual([...chunks[0]], [CTRL_C, CTRL_C]);
  assert.deepEqual([...chunks[1]], [CTRL_A]);
  assert.deepEqual([...chunks[chunks.length - 1]], [CTRL_D]);
});

test("ESP-IDF 0xE9 app image & Rust/Zephyr ELF images parse cleanly across targets", async () => {
  // 1. Synthetic ESP-IDF / Rust esp-hal 0xE9 app image for ESP32-C6 (loads segment into HP SRAM & jumps)
  const entry = 0x4080_0100;
  const u0 = 0x6000_0000;
  // RV32: lui x5, 0x60000; addi x6, x0, 'R'; sw x6, 0(x5); ebreak
  const code = new Uint32Array([
    u0 | (5 << 7) | 0x37,
    (("R".charCodeAt(0)) << 20) | (6 << 7) | 0x13,
    (6 << 20) | (5 << 15) | (2 << 12) | 0x23,
    0x0010_0073,
  ]);
  const codeBytes = new Uint8Array(code.buffer);
  const img = new Uint8Array(24 + 8 + codeBytes.length);
  const dv = new DataView(img.buffer);
  img[0] = 0xe9; // ESP magic
  img[1] = 1;    // 1 segment
  dv.setUint32(4, entry, true);
  dv.setUint32(24, entry, true); // segment load addr in HP SRAM
  dv.setUint32(28, codeBytes.length, true);
  img.set(codeBytes, 32);

  const fw = parseFirmware(img, CHIPS.esp32c6);
  assert.equal(fw.format, "esp-app");

  const espWasm = readFileSync(new URL("../../../apps/web/public/engines/esp.wasm", import.meta.url));
  const c6 = await Engine.instantiate(espWasm, CHIPS.esp32c6);
  c6.loadFirmware(img);
  c6.run(1000);
  const tx = c6.drainEvents().filter((e) => e.kind === EventKind.UartTx).map((e) => String.fromCharCode(e.data & 0xff)).join("");
  assert.equal(tx, "R");

  // 2. Minimal ARM ELF (Rust rp-hal / Zephyr layout) rejected for AVR, accepted for RP2350/STM32
  const elf = new Uint8Array(52 + 32 + 16);
  const ev = new DataView(elf.buffer);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1], 0); // ELF32 LE
  ev.setUint16(18, 40, true); // EM_ARM
  ev.setUint32(28, 52, true); // e_phoff
  ev.setUint16(42, 32, true); // e_phentsize
  ev.setUint16(44, 1, true);  // e_phnum
  ev.setUint32(52, 1, true);  // PT_LOAD
  ev.setUint32(56, 84, true); // p_offset
  ev.setUint32(64, 0x1000_0000, true); // p_paddr (RP2350 flash)
  ev.setUint32(68, 16, true); // p_filesz
  assert.throws(() => parseFirmware(elf, CHIPS.atmega328p), /not AVR code/);
  const parsedArm = parseFirmware(elf, CHIPS.rp2350);
  assert.equal(parsedArm.format, "elf");
  assert.equal(parsedArm.bytes, 16);
});
