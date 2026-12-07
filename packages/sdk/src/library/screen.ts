// What a test reads of a screen of pixels: how many are lit, the text in the
// classic 5×8 font of Adafruit GFX (at sizes 1 to 4), and small screens row by row.

import type { PartApi } from "../parts.ts";
import { FONT5X8 } from "./font.ts";

/** Glyph columns, "c0,c1,c2,c3,c4" with bit 0 at the top, to the character; no space. */
const GLYPHS = new Map<string, string>();
for (let c = 33; c <= 126; c++) GLYPHS.set(Array.from(FONT5X8.subarray((c - 32) * 5, (c - 32) * 5 + 5)).join(","), String.fromCharCode(c));

/** The text drawn on a screen, lines from the top, characters found at any place and size 1 to 4. */
export function textOf(w: number, h: number, lit: Uint8Array): string {
  const found: { x: number; y: number; s: number; ch: string }[] = [];
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < w && y < h ? lit[y * w + x] : 0);
  for (let s = 1; s <= 4; s++) {
    for (let y = 0; y + 7 * s < h; y++) {
      for (let x = 0; x + 4 * s < w; x++) {
        const cols: number[] = [];
        for (let c = 0; c < 5; c++) {
          let b = 0;
          for (let r = 0; r < 8; r++) if (at(x + c * s, y + r * s)) b |= 1 << r;
          cols.push(b);
        }
        const ch = GLYPHS.get(cols.join(","));
        if (!ch) continue;
        // The gap after a character is dark, and at a larger size every block is whole.
        let ok = true;
        for (let r = 0; r < 8 * s && ok; r++) ok = !at(x + 5 * s, y + r);
        for (let c = 0; c < 5 && ok && s > 1; c++) {
          for (let r = 0; r < 8 && ok; r++) {
            const v = at(x + c * s, y + r * s);
            for (let i = 0; i < s * s && ok; i++) ok = at(x + c * s + (i % s), y + r * s + Math.floor(i / s)) === v;
          }
        }
        if (ok) found.push({ x, y, s, ch });
      }
    }
  }
  // A larger character also holds smaller shapes; keep the largest, then read lines left to right.
  found.sort((a, b) => b.s - a.s);
  const kept: typeof found = [];
  for (const f of found) if (!kept.some((k) => f.x < k.x + 6 * k.s && k.x < f.x + 5 * f.s && f.y < k.y + 8 * k.s && k.y < f.y + 8 * f.s)) kept.push(f);
  const lines = new Map<string, typeof found>();
  for (const k of kept) {
    const key = `${k.y},${k.s}`;
    lines.set(key, [...(lines.get(key) ?? []), k]);
  }
  return [...lines.values()]
    .sort((a, b) => a[0].y - b[0].y || a[0].x - b[0].x)
    .map((l) => {
      l.sort((a, b) => a.x - b.x);
      let out = "";
      l.forEach((k, i) => {
        if (i) out += " ".repeat(Math.max(0, Math.round((k.x - l[i - 1].x) / (6 * k.s)) - 1));
        out += k.ch;
      });
      return out;
    })
    .join("\n");
}

/**
 * Keeps the states of a screen: `lit` (pixels lit), `text`, and for screens of
 * at most 16 rows `rows` ("0110…/…", row by row). Read at most every 100 ms.
 */
export function screenStates(part: PartApi): (w: number, h: number, isLit: (i: number) => boolean) => void {
  let last = -1e12;
  let waiting = false;
  let next: (() => void) | null = null;
  const run = () => {
    last = part.now();
    next?.();
  };
  return (w, h, isLit) => {
    const lit = new Uint8Array(w * h);
    let n = 0;
    for (let i = 0; i < w * h; i++) if (isLit(i)) [lit[i], n] = [1, n + 1];
    next = () => {
      part.state("lit", n);
      part.state("text", n ? textOf(w, h, lit) : "");
      if (h <= 16) part.state("rows", Array.from({ length: h }, (_, y) => Array.from(lit.subarray(y * w, y * w + w)).join("")).join("/"));
    };
    if (waiting) return;
    const wait = last + 100_000 - part.now();
    if (wait <= 0) return run();
    waiting = true;
    part.after(wait, () => {
      waiting = false;
      run();
    });
  };
}
