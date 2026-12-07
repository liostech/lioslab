// Firmware that changes the clock of its CPU (firmware/test/clocks).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import type { Project } from "../src/parts.ts";
import { Rig } from "./rig.ts";

/** Notes when its pin rises and falls. */
const meter: Project["customParts"][number] = {
  type: "meter", name: "meter", category: "c", width: 1, height: 1, svg: "", pins: [{ name: "P", x: 0, y: 0 }],
  logic: "let up = 0; part.pin('P').onEdge((v, us) => { if (v) up = us; else if (up) part.log(String(Math.round((us - up) / 100) / 10)); })",
};

for (const [board, ext, pin, pulses] of [
  // The first of each pair is delay(), the second counts cycles.
  ["uno", "hex", "D7", [40, 40, 80, 80, 320, 322]],
  ["esp32", "bin", "IO4", [40, 40, 40, 40, 40, 40, 40, 40]],
  ["esp32c3", "bin", "IO4", [40, 40, 40, 40, 40, 40]],
] as const) {
  test(`${board}: time stays right when the CPU clock changes`, async () => {
    const image = new Uint8Array(readFileSync(new URL(`fixtures/clocks-${board}.${ext}`, import.meta.url)));
    const rig = await Rig.make(board, image, {
      customParts: [meter], parts: [{ id: "m", type: "meter", x: 0, y: 0 }], wires: [{ from: "m.P", to: `board.${pin}` }],
    });
    rig.run(1500);
    const got = rig.all.flatMap((u) => u.logs.filter((l) => l.part === "m").map((l) => Number(l.text))).slice(-pulses.length);
    assert.equal(got.length, pulses.length, rig.text + rig.warnings());
    // delay() starts anywhere within a tick of a millisecond.
    got.forEach((ms, i) => assert.ok(Math.abs(ms - pulses[i]) <= 1.1 + pulses[i] / 100, `${got}`));
    for (const [, mhz, cycles] of rig.text.matchAll(/mhz=(\d+) cycles=(\d+)/g)) assert.ok(Math.abs(Number(mhz) - Number(cycles)) <= 2, rig.text);
  });
}
