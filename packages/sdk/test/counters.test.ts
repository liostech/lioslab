// Timers that count and time a pin, and a USART as an SPI master
// (firmware/test/counters).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Rig } from "./rig.ts";

test("uno: external timer clock, input capture, USART in SPI mode", async () => {
  const image = new Uint8Array(readFileSync(new URL("fixtures/counters-uno.hex", import.meta.url)));
  const rig = await Rig.make("uno", image, {
    parts: [], wires: [["D3", "D5"], ["D3", "D8"], ["D1", "D0"]].map(([a, b]) => ({ from: `board.${a}`, to: `board.${b}` })),
  });
  rig.run(1500);
  const n = (re: RegExp) => (rig.text.match(re) ?? assert.fail(rig.text)).slice(1);
  const [a, b, us] = n(/spi (\w+) (\w+) (\d+)/);
  assert.deepEqual([a, b], ["A5", "3C"]);
  assert.ok(Math.abs(Number(us) - 800) < 250, us);
  assert.ok(Math.abs(Number(n(/counted (\d+)/)[0]) - 490) <= 2, rig.text);
  const [period, high] = n(/period (\d+) high (\d+)/).map(Number);
  assert.ok(Math.abs(period - 510) <= 1 && Math.abs(high - 200) <= 2, rig.text);
});
