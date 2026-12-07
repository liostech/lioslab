import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BOARDS, Bench, CHIPS, Engine, LIBRARY } from "../src/index.ts";
import { DEFAULT_MAX_SNAPSHOTS, History } from "../src/snapshot.ts";

test("History strictly caps snapshot count and skips immutable LIBRARY / PartDef graphs", async () => {
  const wasm = readFileSync(new URL("../../../apps/web/public/engines/avr.wasm", import.meta.url));
  const hex = readFileSync(new URL("../../../apps/web/public/demos/blink-uno.hex", import.meta.url));
  const engine = await Engine.instantiate(wasm, CHIPS.atmega328p);
  engine.loadFirmware(hex);

  const project = {
    version: 1 as const,
    board: "uno",
    parts: [
      { id: "led1", type: "led", x: 10, y: 10 },
      { id: "r1", type: "resistor", x: 40, y: 10 },
    ],
    wires: [
      { from: "board.D13", to: "r1.1" },
      { from: "r1.2", to: "led1.A" },
      { from: "led1.K", to: "board.GND" },
    ],
    customParts: [],
  };
  const bench = new Bench(engine, BOARDS.uno, project, LIBRARY);
  const history = new History(engine, bench, [], { maxSnapshots: 40, maxBytes: 16 << 20 });

  // Take 160 consecutive snapshots (4x the cap) and verify bounded retention & zero LIBRARY cloning
  let lastSnap = history.take();
  assert.equal(lastSnap.objects.has(LIBRARY), false, "ObjectCopy must skip static LIBRARY");
  assert.equal(lastSnap.objects.has(LIBRARY.led), false, "ObjectCopy must skip static PartDef");

  for (let i = 0; i < 160; i++) {
    engine.run(50_000);
    bench.sync();
    lastSnap = history.take();
  }

  assert.equal(history.count, 40, `expected history count capped at 40, got ${history.count}`);
  assert.ok(history.keptBytes <= (16 << 20), `expected keptBytes <= 16MB, got ${history.keptBytes}`);
  assert.equal(lastSnap.objects.has(LIBRARY), false);

  // Confirm time-travel restore still works cleanly after eviction
  const mid = history.at(history.from! + 10_000);
  assert.ok(mid, "expected a snapshot to restore after eviction");
  history.restore(mid);
  assert.equal(engine.cycles, mid.cycles);
  assert.ok(DEFAULT_MAX_SNAPSHOTS <= 200);
});
