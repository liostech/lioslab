// The text and lit pixels a test reads of a screen.

import assert from "node:assert/strict";
import { test } from "node:test";

import { FONT5X8 } from "../src/library/font.ts";
import { textOf } from "../src/library/screen.ts";

/** Draws like Adafruit GFX print(): 6 pixels a character at size 1, transparent background. */
function draw(lit: Uint8Array, w: number, x: number, y: number, s: number, text: string): void {
  for (const [i, ch] of [...text].entries()) {
    const g = ch.charCodeAt(0) - 32;
    for (let c = 0; c < 5; c++) {
      for (let r = 0; r < 8; r++) {
        if (!((FONT5X8[g * 5 + c] >> r) & 1)) continue;
        for (let k = 0; k < s * s; k++) lit[(y + r * s + Math.floor(k / s)) * w + x + (i * 6 + c) * s + (k % s)] = 1;
      }
    }
  }
}

test("text in the GFX font is read at any place and size", () => {
  const lit = new Uint8Array(128 * 64);
  draw(lit, 128, 3, 2, 1, "Lio: lapar 3/5");
  draw(lit, 128, 10, 20, 2, "MAKAN!");
  draw(lit, 128, 0, 44, 1, "A  B");
  // A sprite beside the text is not read as letters.
  for (let y = 40; y < 60; y++) for (let x = 100; x < 120; x++) lit[y * 128 + x] = 1;
  assert.equal(textOf(128, 64, lit), "Lio: lapar 3/5\nMAKAN!\nA  B");
});

test("a blank or full screen has no text", () => {
  assert.equal(textOf(84, 48, new Uint8Array(84 * 48)), "");
  assert.equal(textOf(84, 48, new Uint8Array(84 * 48).fill(1)), "");
});
