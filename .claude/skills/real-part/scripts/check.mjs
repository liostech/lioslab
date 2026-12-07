// Checks the drawings against references/parts.json:
//   node check.mjs [types…]     all parts when none are named
import { readFileSync } from "node:fs";
import { LIBRARY } from "../../../../packages/sdk/src/index.ts";

const refs = JSON.parse(readFileSync(new URL("../references/parts.json", import.meta.url), "utf8"));
// Not products: instruments, symbols, and what is soldered onto boards.
const NONE = new Set(["supply", "logic-probe", "multimeter", "terminal", "gate", "logic-gate", "logic-table", "logic-dff", "logic-counter", "logic-shift", "logic-schmitt", "onboard-led", "onboard-button", "onboard-rgb", "cyd-speaker", "cyd-display", "cyd-rgb", "cyd-ldr", "cyd-sdcard", "m5-display", "cardputer-display", "cardputer-kb", "epaper-29", "led-matrix-53x11", "microbit-matrix", "ov2640-cam"]);
// Pin pitches that are not multiples of 2.54 mm: screw terminals, and gaps between groups.
const LOOSE = new Set(["l298n", "neomatrix", "pca9685", "ws2812", "mcp2515"]);
const only = new Set(process.argv.slice(2));
let bad = 0;
const fail = (type, what) => {
  bad++;
  console.log(`${type}: ${what}`);
};

for (const d of Object.values(LIBRARY)) {
  if ((only.size && !only.has(d.type)) || NONE.has(d.type)) continue;
  const ref = refs[d.type];
  if (!ref) {
    fail(d.type, "no entry in references/parts.json");
    continue;
  }
  if (!["drawing", "listing", "convention"].includes(ref.status)) fail(d.type, `status ${ref.status}`);
  if (ref.status !== "convention" && !ref.source) fail(d.type, "no source");
  if (/NaN|undefined/.test(d.svg)) fail(d.type, "NaN or undefined in the drawing");
  const ids = [...d.svg.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  for (const id of new Set(ids.filter((x, i) => ids.indexOf(x) !== i))) fail(d.type, `id ${id} twice`);
  const controls = new Set((d.controls ?? []).map((c) => c.key));
  for (const m of d.svg.matchAll(/data-control="([^"]+)"/g)) if (!controls.has(m[1]) && !(m[1] === "touchpad" && controls.has("touch"))) fail(d.type, `no control ${m[1]}`);
  const names = new Set();
  for (const p of d.pins) {
    if (names.has(p.name)) fail(d.type, `pin ${p.name} twice`);
    names.add(p.name);
    if (!p.hidden && !p.info) fail(d.type, `nothing in pin-info.ts about ${p.name}`);
    if (p.x < 0 || p.y < 0 || p.x > d.width || p.y > d.height) fail(d.type, `pin ${p.name} is outside`);
  }
  if (ref.order && ref.order !== d.pins.map((p) => p.name).join(" ")) fail(d.type, `pins are ${d.pins.map((p) => p.name).join(" ")}, not ${ref.order}`);
  // Pins of one row are whole steps of 2.54 mm apart.
  if (!LOOSE.has(d.type))
    for (const axis of ["x", "y"]) {
      const other = axis === "x" ? "y" : "x";
      const rows = Map.groupBy(d.pins.filter((p) => !p.hidden), (p) => p[other]);
      for (const row of rows.values()) for (const p of row) if (Math.abs(p[axis] - row[0][axis]) % 10) fail(d.type, `${p.name} is ${Math.abs(p[axis] - row[0][axis])} units from ${row[0].name}`);
    }
  // Each pin has its name next to it: printed, or as a tag that the bench writes.
  const printed = [...d.svg.matchAll(/<text ([^>]*)>([^<\s]+)</g)].map(([, at]) => /translate\(([-\d.]+) ([-\d.]+)\)/.exec(at)?.slice(1).map(Number) ?? [Number(/\bx="([-\d.]+)/.exec(at)?.[1]), Number(/\by="([-\d.]+)/.exec(at)?.[1])]);
  if (d.type !== "breadboard")
    for (const p of d.pins) if (!p.hidden && !p.tag && !printed.some(([x, y]) => Math.hypot(x - p.x, y - p.y) < 25)) fail(d.type, `no name at pin ${p.name}`);
  // The box holds the body; legs and cables make it bigger.
  const [a, b] = [Math.max(d.width, d.height), Math.min(d.width, d.height)].map((v) => v * 0.254);
  if (a < Math.max(...ref.mm) - 1 || b < Math.min(...ref.mm) - 1) fail(d.type, `${a.toFixed(1)} × ${b.toFixed(1)} mm is smaller than ${ref.mm.join(" × ")}`);
}
for (const t of Object.keys(refs)) if (!LIBRARY[t]) fail(t, "in references/parts.json, but no such part");
console.log(bad ? `${bad} problems` : "all fine");
process.exit(bad ? 1 : 0);
