import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BOARDS, CHIPS, Engine, EventKind, Level, Stop, chipOf, parseUf2 } from "../src/index.ts";

test("RP2350 (Pico 2) WASM engine boots with 4MB flash, 520KB SRAM, 150MHz clock, and runs blink", async () => {
  const board = BOARDS.pico2;
  assert.ok(board, "pico2 board must exist");
  const chip = chipOf(board);
  assert.equal(chip.id, "rp2350");

  const wasm = readFileSync(new URL("../../../apps/web/public/engines/rp2040.wasm", import.meta.url));
  const engine = await Engine.instantiate(wasm, chip);
  assert.equal(engine.regions[0].length, 4 * 1024 * 1024);
  assert.equal(engine.regions[1].length, 520 * 1024);
  assert.equal(engine.clockHz, 150_000_000);

  const blink = readFileSync(new URL("../../../apps/web/public/demos/blink-pico.bin", import.meta.url));
  engine.loadFirmware(blink);
  // Run ~1.3s virtual time at 150 MHz (~200M cycles) and confirm GP25 LED toggles multiple times
  let toggles = 0;
  for (let i = 0; i < 80; i++) {
    engine.run(2_500_000);
    for (const ev of engine.drainEvents()) {
      if (ev.kind === EventKind.Pin && ev.a === 25) toggles++;
    }
  }
  assert.ok(toggles >= 2, `expected GP25 toggles on RP2350, got ${toggles}`);

  // Verify RP2350 UF2 family ID 0xe48bff59 is accepted
  const uf2 = new Uint8Array(512);
  const dv = new DataView(uf2.buffer);
  dv.setUint32(0, 0x0a324655, true);
  dv.setUint32(4, 0x9e5d5157, true);
  dv.setUint32(8, 0x2000, true);      // FLAG_FAMILY
  dv.setUint32(12, 0x1000_0000, true);
  dv.setUint32(16, 4, true);
  dv.setUint32(28, 0xe48bff59, true); // RP2350 ARM-S family
  dv.setUint32(508, 0x0ab16f30, true);
  assert.equal(parseUf2(uf2, chip.uf2Family).length, 1);
});

test("RP2350 WASM engine runs native Cortex-M33 + FPv5-SP hardware FPU instructions", async () => {
  const wasm = readFileSync(new URL("../../../apps/web/public/engines/rp2040.wasm", import.meta.url));
  const engine = await Engine.instantiate(wasm, CHIPS.rp2350);

  // Native RP2350 image with vector table at 0x1000_0000:
  // SP = 0x2008_0000, Reset = 0x1000_0041 (Thumb)
  const img = new Uint8Array(0x100);
  const dv = new DataView(img.buffer);
  dv.setUint32(0, 0x2008_0000, true);
  dv.setUint32(4, 0x1000_0041, true);
  let pc = 0x40;
  const emit16 = (w: number) => { dv.setUint16(pc, w, true); pc += 2; };
  const emit32 = (h: number, l: number) => { emit16(h); emit16(l); };

  // Enable CP10/CP11 in CPACR (0xE000_ED88 = 0x00F0_0000)
  emit32(0xf64e, 0x5488); emit32(0xf2ce, 0x0400);
  emit32(0xf240, 0x0500); emit32(0xf2c0, 0x05f0);
  emit16(0x6025);
  // r0 = 3.0f, r1 = 4.0f -> s0 = 3.0f, s1 = 4.0f -> sqrt(s0*s0 + s1*s1) = 5.0f -> r2
  emit32(0xf240, 0x0000); emit32(0xf2c4, 0x0040);
  emit32(0xf240, 0x0100); emit32(0xf2c4, 0x0180);
  emit32(0xee00, 0x0a10); // VMOV s0, r0
  emit32(0xee00, 0x1a90); // VMOV s1, r1
  emit32(0xee20, 0x0a00); // VMUL.F32 s0, s0, s0
  emit32(0xee60, 0x0aa0); // VMUL.F32 s1, s1, s1
  emit32(0xee30, 0x1a20); // VADD.F32 s2, s0, s1
  emit32(0xeef1, 0x1ac1); // VSQRT.F32 s3, s2
  emit32(0xee11, 0x2a90); // VMOV r2, s3
  emit16(0xbe00);         // BKPT #0

  engine.loadFirmware(img);
  assert.equal(engine.peek32(0xe000_ed00), 0x410f_d214, "RP2350 CPUID must be Cortex-M33 (0x410FD214)");
  assert.equal(engine.peek32(0x4000_0000), 0x0004_0927, "RP2350 SYSINFO CHIP_ID must be 0x00040927");
  assert.equal(engine.run(1000), Stop.Bkpt);
  const regs = engine.regs();
  const fbuf = new ArrayBuffer(4);
  new DataView(fbuf).setUint32(0, Number(regs[2]), true);
  assert.equal(new DataView(fbuf).getFloat32(0, true), 5.0, "Cortex-M33 FPv5-SP sqrt(3^2+4^2) must equal 5.0");
  // Verify FPU register s3 is exposed directly in CPU regs (index 42 + 3)
  assert.equal(CHIPS.rp2350.regs[42 + 3], "s3");
  new DataView(fbuf).setUint32(0, Number(regs[42 + 3]), true);
  assert.equal(new DataView(fbuf).getFloat32(0, true), 5.0, "RP2350 s3 FPU register must read 5.0");
});

test("ESP32-P4 WASM engine runs RV32F hardware FPU and dual-core SMP", async () => {
  const wasm = readFileSync(new URL("../../../apps/web/public/engines/esp.wasm", import.meta.url));
  const engine = await Engine.instantiate(wasm, CHIPS.esp32p4);
  const hp = 0x500e_5000;
  const rb = 0x4ff0_0000;
  const img = new Uint8Array(0x100);
  const dv = new DataView(img.buffer);
  const c0 = [
    0x4040_0000 | (10 << 7) | 0x37,
    0x4080_0000 | (11 << 7) | 0x37,
    (0x78 << 25) | (10 << 15) | (1 << 7) | 0x53,
    (0x78 << 25) | (11 << 15) | (2 << 7) | 0x53,
    (0x08 << 25) | (1 << 20) | (1 << 15) | (3 << 7) | 0x53,
    (3 << 27) | (2 << 20) | (2 << 15) | (4 << 7) | 0x43,
    (0x2c << 25) | (4 << 15) | (5 << 7) | 0x53,
    (0x70 << 25) | (5 << 15) | (12 << 7) | 0x53,
    hp | (5 << 7) | 0x37,
    0x4000_0000 | (6 << 7) | 0x37,
    (0x80 << 20) | (6 << 15) | (6 << 7) | 0x13,
    ((0x20 >> 5) << 25) | (6 << 20) | (5 << 15) | (2 << 12) | ((0x20 & 0x1f) << 7) | 0x23,
    (1 << 20) | (7 << 7) | 0x13,
    ((0x24 >> 5) << 25) | (7 << 20) | (5 << 15) | (2 << 12) | ((0x24 & 0x1f) << 7) | 0x23,
    rb | (8 << 7) | 0x37,
    (8 << 15) | (2 << 12) | (9 << 7) | 0x03,
    (1 << 31) | (0x3f << 25) | (0 << 20) | (9 << 15) | (0 << 12) | (0xe << 8) | (1 << 7) | 0x63,
    0x0010_0073,
  ];
  c0.forEach((w, i) => dv.setUint32(i * 4, w >>> 0, true));
  const c1 = [
    (0xf14 << 20) | (2 << 12) | (10 << 7) | 0x73,
    (0x123 << 20) | (10 << 15) | (10 << 7) | 0x13,
    rb | (8 << 7) | 0x37,
    (10 << 20) | (8 << 15) | (2 << 12) | 0x23,
    0x0010_0073,
  ];
  c1.forEach((w, i) => dv.setUint32(0x80 + i * 4, w >>> 0, true));

  engine.loadFirmware(img);
  assert.equal(engine.run(2000), Stop.Bkpt);
  const regs = engine.regs();
  const fbuf = new ArrayBuffer(4);
  new DataView(fbuf).setUint32(0, Number(regs[12]), true);
  assert.equal(new DataView(fbuf).getFloat32(0, true), 5.0, "ESP32-P4 RV32F sqrt(3^2+4^2) must equal 5.0");
  assert.equal(engine.peek32(rb), 0x124, "ESP32-P4 Core 1 (hartid=1) must execute in SMP");
  // Verify Core 1 a0′ (37 + 10) and Core 0 FPU f5 (74 + 5) are exposed in CPU regs
  assert.equal(CHIPS.esp32p4.regs[37 + 10], "a0′");
  assert.equal(Number(regs[37 + 10]), 0x124, "ESP32-P4 Core 1 a0′ must equal 0x124");
  assert.equal(CHIPS.esp32p4.regs[74 + 5], "f5");
  new DataView(fbuf).setUint32(0, Number(regs[74 + 5]), true);
  assert.equal(new DataView(fbuf).getFloat32(0, true), 5.0, "ESP32-P4 f5 FPU register must read 5.0");
  // Verify Blue Pill USB CDC UART is listed
  assert.equal(CHIPS.stm32f103.uarts[3], "USB");
});

test("AVR, RP2040, and STM32 WASM engines expose lio_i2c_slave_op ABI", async () => {
  const rpRom = readFileSync(new URL("../../../apps/web/public/roms/rp2040.bin", import.meta.url));
  for (const [file, chip, rom] of [
    ["avr.wasm", chipOf(BOARDS.uno), undefined],
    ["rp2040.wasm", chipOf(BOARDS.pico), rpRom],
    ["stm32.wasm", chipOf(BOARDS.bluepill), undefined],
  ] as const) {
    const wasm = readFileSync(new URL(`../../../apps/web/public/engines/${file}`, import.meta.url));
    const engine = await Engine.instantiate(wasm, chip, rom ? { rom } : undefined);
    // Unconfigured slave returns 0xFFFF_FFFF (NACK / not addressed) without trapping
    assert.equal(engine.i2cSlaveOp(0, 0, 0x42 << 1), 0xffff_ffff, `${file} i2cSlaveOp should return NACK when idle`);
  }
});

test("ESP32-C6, ESP32-H2, and ESP32-P4 WASM engines execute RV32 UART + GPIO firmware", async () => {
  const wasm = readFileSync(new URL("../../../apps/web/public/engines/esp.wasm", import.meta.url));
  const targets: { boardId: string; chipId: string; uart0: number; gpio: number; hz: number; ram: number }[] = [
    { boardId: "esp32c6", chipId: "esp32c6", uart0: 0x6000_0000, gpio: 0x6009_1000, hz: 160_000_000, ram: 512 * 1024 },
    { boardId: "esp32h2", chipId: "esp32h2", uart0: 0x6000_0000, gpio: 0x6009_1000, hz: 96_000_000, ram: 320 * 1024 },
    { boardId: "esp32p4", chipId: "esp32p4", uart0: 0x500c_a000, gpio: 0x500e_0000, hz: 360_000_000, ram: 768 * 1024 },
  ];

  for (const t of targets) {
    assert.ok(BOARDS[t.boardId], `${t.boardId} board must exist`);
    const engine = await Engine.instantiate(wasm, CHIPS[t.chipId]);
    assert.equal(engine.clockHz, t.hz);
    assert.equal(engine.regions[1].length, t.ram);

    const insns = new Uint32Array([
      (t.uart0 & ~0xfff) | (5 << 7) | 0x37,                                          // lui x5, uart0
      ("O".charCodeAt(0) << 20) | (6 << 7) | 0x13,                                   // addi x6, x0, 'O'
      (6 << 20) | (5 << 15) | (2 << 12) | 0x23,                                      // sw x6, 0(x5)
      ("K".charCodeAt(0) << 20) | (6 << 7) | 0x13,                                   // addi x6, x0, 'K'
      (6 << 20) | (5 << 15) | (2 << 12) | 0x23,                                      // sw x6, 0(x5)
      (t.gpio & ~0xfff) | (7 << 7) | 0x37,                                           // lui x7, gpio
      (0x100 << 20) | (8 << 7) | 0x13,                                               // addi x8, x0, 1<<8
      ((0x24 >> 5) << 25) | (8 << 20) | (7 << 15) | (2 << 12) | ((0x24 & 0x1f) << 7) | 0x23, // GPIO_ENABLE_W1TS
      ((0x08 >> 5) << 25) | (8 << 20) | (7 << 15) | (2 << 12) | ((0x08 & 0x1f) << 7) | 0x23, // GPIO_OUT_W1TS
      0x0010_0073,                                                                   // ebreak
    ]);
    engine.loadFirmware(new Uint8Array(insns.buffer));
    const stop = engine.run(1000);
    assert.equal(stop, Stop.Bkpt, `${t.chipId} should stop on ebreak`);
    assert.equal(engine.pins()[8].level, Level.High, `${t.chipId} GPIO8 should be HIGH`);
    const uart = engine.drainEvents().filter((e) => e.kind === EventKind.UartTx).map((e) => String.fromCharCode(e.data & 0xff)).join("");
    assert.equal(uart, "OK", `${t.chipId} UART0 should print OK`);
  }
});
