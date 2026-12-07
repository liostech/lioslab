// Corners of the PWM units (firmware/test/pwm).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Rig } from "./rig.ts";

const image = (f: string) => new Uint8Array(readFileSync(new URL(`fixtures/${f}`, import.meta.url)));
const near = (a: number, b: number, d: number, text: string) => assert.ok(Math.abs(a - b) <= d, `${a} is not ${b}\n${text}`);

test("bluepill: centre-aligned and complementary PWM, repetition, counting down", async () => {
  const rig = await Rig.make("bluepill", image("pwm-bluepill.bin"));
  rig.run(1500);
  const got = [...rig.text.matchAll(/^(\w+) (\d+) (\d+)\r?$/gm)].map((m) => [m[1], Number(m[2]), Number(m[3])] as const);
  const all = (name: string) => got.filter((g) => g[0] === name).map((g) => [g[1], g[2]]);
  const is = (name: string, want: [number, number][], d: [number, number]) => {
    const a = all(name);
    assert.equal(a.length, want.length, `${name}\n${rig.text}`);
    want.forEach((w, i) => w.forEach((v, k) => near(a[i][k], v, d[k], rig.text)));
  };
  is("off", [[0, 20000]], [0, 0]);
  // Two reads a moment apart may straddle an edge.
  is("pair", [[200, 0]], [10, 600]);
  is("inverted", [[800, 0]], [10, 20000]);
  is("mode2", [[800, 0]], [10, 600]);
  is("match", [[100, 100], [200, 100]], [2, 3]);
  is("update", [[200, 0], [200, 0]], [2, 0]);
  is("repeat", [[25, 0]], [1, 0]);
  is("down", [[5000, 0]], [30, 0]);
});

test("pico: PWM slices that count and time their B pin", async () => {
  const rig = await Rig.make("pico", image("pwm-pico.uf2"), { wires: [{ from: "board.GP2", to: "board.GP5" }] });
  rig.run(1500);
  assert.match(rig.text, /rising 37/);
  // 26 edges by two, in tens.
  assert.match(rig.text, /falling 3 wrapped 1/);
  near(Number(rig.text.match(/gated (\d+)/)?.[1]), 1000, 40, rig.text);
});
