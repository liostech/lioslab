import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CHIPS, Engine, EventKind, sanitizeVcdName, serializeVcd, vcdBit, vcdId } from "../src/index.ts";

test("vcdId encodes 0..200+ channels in base-94 printable ASCII", () => {
  assert.equal(vcdId(0), "!");
  assert.equal(vcdId(1), '"');
  assert.equal(vcdId(93), "~");
  assert.equal(vcdId(94), "!!");
  assert.equal(vcdId(95), '!"');
  const seen = new Set(Array.from({ length: 200 }, (_, i) => vcdId(i)));
  assert.equal(seen.size, 200);
});

test("vcdBit and sanitizeVcdName map logic levels and clean names", () => {
  assert.equal(vcdBit(0), "0");
  assert.equal(vcdBit(1), "1");
  assert.equal(vcdBit(2), "z");
  assert.equal(vcdBit(99), "x");
  assert.equal(sanitizeVcdName("#1 Uno R3"), "_1_Uno_R3".replace(/^_+/, ""));
  assert.equal(sanitizeVcdName("  $$$  ", "fb"), "fb");
});

test("serializeVcd supports multi-board scopes, deduplication, and monotonic timestamps", () => {
  const vcd = serializeVcd([
    {
      name: "#1 Uno R3",
      channels: [
        { name: "D8", times: [0.001, 0.002, 0.003], values: [1, 1, 0] },
        { name: "D13", times: [0.0015], values: [2] },
      ],
    },
    {
      name: "#2 Uno R3",
      channels: [
        { name: "D2", times: [0.001, 0.003], values: [1, 0] },
      ],
    },
  ], { timescale: "1us", date: "2026-01-01T00:00:00Z" });

  assert.match(vcd, /\$version\n  lioslab\n\$end/);
  assert.match(vcd, /\$timescale\n  1us\n\$end/);
  assert.match(vcd, /\$scope module 1_Uno_R3 \$end/);
  assert.match(vcd, /\$scope module 2_Uno_R3 \$end/);
  assert.match(vcd, /\$var wire 1 ! D8 \$end/);
  assert.match(vcd, /\$var wire 1 " D13 \$end/);
  assert.match(vcd, /\$var wire 1 # D2 \$end/);
  assert.match(vcd, /\$dumpvars\n0!\n0"\n0#\n\$end/);
  // t=0.001s = 1000us: D8=1 and D2=1; t=0.002s is duplicate D8=1 so skipped!
  assert.match(vcd, /#1000\n1!\n1#\n#1500\nz"\n#3000\n0!\n0#/);
  assert.ok(!vcd.includes("#2000\n"));
});

test("serializeVcd viewport slicing preserves held state at startSec", () => {
  const vcd = serializeVcd([
    {
      name: "uno",
      channels: [
        { name: "D13", times: [0.1, 0.5, 0.8, 1.2], values: [1, 0, 1, 0] },
      ],
    },
  ], { timescale: "1us", startSec: 0.2, endSec: 1.0, date: "fixed" });

  // At t=0.2s, D13 is already 1 from the edge at t=0.1s
  assert.match(vcd, /\$dumpvars\n1!\n\$end/);
  // Edge at 0.5s -> 0.3s relative = 300000us; edge at 0.8s -> 0.6s = 600000us; edge at 1.2s excluded
  assert.match(vcd, /#300000\n0!\n#600000\n1!\n#800000\n$/);
});

test("serializeVcd captures live AVR blink simulation waveform", async () => {
  const wasm = readFileSync(new URL("../../../apps/web/public/engines/avr.wasm", import.meta.url));
  const hex = readFileSync(new URL("../../../apps/web/public/demos/blink-uno.hex", import.meta.url));
  const engine = await Engine.instantiate(wasm, CHIPS.atmega328p);
  engine.loadFirmware(hex);

  const times: number[] = [];
  const values: number[] = [];
  // Run ~1.2 virtual seconds (16 MHz -> ~19.2M cycles) in chunks and collect PB5 (pin 5 = D13) edges
  for (let i = 0; i < 60; i++) {
    engine.run(320_000);
    for (const ev of engine.drainEvents()) {
      if (ev.kind === EventKind.Pin && ev.a === 5) {
        times.push(engine.timeUs(ev.cycle) / 1e6);
        values.push(ev.b);
      }
    }
  }
  assert.ok(times.length >= 2, `expected blink toggles on PB5, got ${times.length}`);
  const vcd = serializeVcd([{ name: "Arduino Uno R3", channels: [{ name: "D13", times, values }] }]);
  assert.ok(vcd.includes("$scope module Arduino_Uno_R3 $end"));
  assert.ok(vcd.includes("$var wire 1 ! D13 $end"));
  assert.ok(vcd.includes("1!"));
});
