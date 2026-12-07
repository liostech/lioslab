// Firmware that does nonsense may lock up or reset its chip, not the emulator.
// LIOSLAB_SEEDS sets how much is tried.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Bench } from "../src/bench.ts";
import { BOARDS, chipOf } from "../src/boards.ts";
import { Engine } from "../src/engine.ts";
import { parseFirmware } from "../src/firmware.ts";
import { Stop } from "../src/layout.ts";
import { LIBRARY } from "../src/library/index.ts";
import { file } from "./rig.ts";

const SEEDS = Number(process.env.LIOSLAB_SEEDS ?? 6);

async function engineFor(board: string): Promise<Engine> {
  const chip = chipOf(BOARDS[board]);
  return Engine.instantiate(file(`engines/${chip.family}.wasm`), chip, {
    rom: chip.romFile ? file(`roms/${chip.romFile}`) : undefined,
    boot: chip.bootFile ? file(`boot/${chip.bootFile}`) : undefined,
  });
}

function run(engine: Engine, board: string, ms: number): void {
  const bench = new Bench(engine, BOARDS[board], { version: 1, board, parts: [], wires: [], customParts: [] }, LIBRARY);
  for (let t = 0; t < ms; t++) {
    const end = engine.cycles + engine.clockHz / 1000;
    for (let i = 0; engine.cycles < end && i < 2000; i++) {
      const code = engine.run(end - engine.cycles);
      if (code !== Stop.Budget && code !== Stop.Reset) return;
    }
    bench.sync();
    engine.drainEvents();
  }
}

/** An ESP application ends with a checksum and a hash. */
function seal(b: Uint8Array): void {
  const v = new DataView(b.buffer);
  let sum = 0xef;
  let o = 24;
  for (let k = 0; k < b[1]; k++) {
    const len = v.getUint32(o + 4, true);
    for (let i = 0; i < len; i++) sum ^= b[o + 8 + i];
    o += 8 + len;
  }
  o |= 15;
  b[o++] = sum;
  b.set(createHash("sha256").update(b.subarray(0, o)).digest(), o);
}

for (const [board, ext] of [["uno", "hex"], ["mega", "hex"], ["pico", "uf2"], ["bluepill", "bin"], ["esp32", "bin"], ["esp32c3", "bin"], ["esp32s3", "bin"]]) {
  test(`${board}: registers are read and written at random`, async () => {
    const chip = chipOf(BOARDS[board]);
    const segs = parseFirmware(new Uint8Array(readFileSync(new URL(`fixtures/poke-${board}.${ext}`, import.meta.url))), chip).segments;
    const start = Math.min(...segs.map((s) => s.address));
    const flat = new Uint8Array(Math.max(...segs.map((s) => s.address + s.data.length)) - start).fill(0xff);
    for (const s of segs) flat.set(s.data, s.address - start);
    const v = new DataView(flat.buffer);
    const at = flat.findIndex((_, i) => i + 8 <= flat.length && v.getUint32(i, true) === 0x5eed5eed && v.getUint32(i + 4, true) === 0x5eed0001);
    assert.ok(at >= 0);
    for (let seed = 1; seed <= SEEDS; seed++) {
      v.setUint32(at, Math.imul(seed, 0x9e3779b1) >>> 0, true);
      if (chip.family === "esp") seal(flat);
      const engine = await engineFor(board);
      engine.loadFirmware(flat.slice());
      assert.doesNotThrow(() => run(engine, board, chip.family === "esp" ? 200 : 100), `seed ${seed}`);
    }
  });
}

for (const board of Object.keys(BOARDS)) {
  test(`${board}: noise instead of firmware`, async () => {
    const chip = chipOf(BOARDS[board]);
    let s = 1;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const engine = await engineFor(board);
      const size = Math.min(32768, engine.regions[0]?.length || 32768);
      const noise = new Uint8Array(size).map(() => (s = Math.imul(s, 1664525) + 1013904223) >>> 24);
      // As far as the chip starts it at all.
      if (chip.family === "stm32" || chip.family === "rp2040" || chip.family === "nrf52") new DataView(noise.buffer).setBigUint64(0, (BigInt(chip.flashBase + 0x201) << 32n) | 0x20002000n, true);
      if (chip.family === "esp") engine.regionView(0).set(noise, 0x1000);
      else engine.loadFirmware(noise);
      assert.doesNotThrow(() => {
        run(engine, board, 30);
        for (let i = 0; i < 50; i++) engine.step();
        for (let i = 0; i < 2000; i++) engine.readMemory((s = (Math.imul(s, 1664525) + 1013904223) >>> 0), 16);
      }, `seed ${seed}`);
    }
  });
}
