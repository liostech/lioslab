// Draws boards and parts to a PNG, to be compared with the reference.
//
//   node render.mjs out.png <name...> [--scale 4] [--plain]
//
// A name is a board's id, a part's type, `boards` or `parts`. The grid is 2.54 mm.
// --plain leaves the dots out that the bench puts on parts whose drawing shows no pins. Parts are drawn as before setup() has shown anything.

import { writeFileSync } from "node:fs";
import { findChrome, Page } from "../../../../apps/web/test/browser.ts";
import { BOARDS, BOARD_LIST, tagPlace, LIBRARY, PALETTE } from "../../../../packages/sdk/src/index.ts";

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, name === "--plain" ? 1 : 2)[1] ?? true;
};
const plain = option("--plain") !== undefined;
const scale = Number(option("--scale") ?? 3);
const [out, ...names] = args;
const defs = names.flatMap((n) => (n === "boards" ? BOARD_LIST : n === "parts" ? PALETTE : [BOARDS[n] ?? LIBRARY[n] ?? fail(n)]));
function fail(n) {
  throw new Error(`no board or part called ${n}`);
}

const fill = (def, props = {}) => def.svg.replace(/\{\{(\w+)\}\}/g, (_, k) => props[k] ?? def.props?.find((p) => p.key === k)?.default ?? "");
const color = (p) => (p.kind === "vcc" ? "#e5484d" : p.kind === "gnd" ? "#555" : "#e0b94b");
const tags = (def) => def.pins.filter((p) => p.tag).map((p) => {
  const t = tagPlace(p, def.pins, def.width, def.height);
  return `<text transform="translate(${t.x} ${t.y}) rotate(${t.turn ? -90 : 0})" y="${t.size * 0.36}" font-size="${t.size}" text-anchor="middle" fill="${p.quiet ? "#999" : "#000"}">${p.tag}</text>`;
}).join("");
const one = (def) => {
  const fixed = (def.fixed ?? []).map(({ part }) => `<g transform="translate(${part.x} ${part.y})">${fill(LIBRARY[part.type], part.props)}</g>`).join("");
  const inner = (def.circuit?.parts ?? []).map((p) => `<g transform="translate(${p.x} ${p.y}) rotate(${p.rotate ?? 0})">${fill(LIBRARY[p.type] ?? { svg: "" }, p.props)}</g>`).join("");
  const pins = plain ? "" : def.pins.filter((p) => !p.hidden && !def.marked && !def.chip).map((p) => `<circle cx="${p.x}" cy="${p.y}" r="2.6" fill="${color(p)}" stroke="#0006" stroke-width=".6"/>`).join("");
  return `<figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="-24 -20 ${def.width + 48} ${def.height + 40}" width="${(def.width + 48) * scale}" height="${(def.height + 40) * scale}">
    <defs><pattern id="g" width="10" height="10" patternUnits="userSpaceOnUse"><circle r=".6" fill="#b8bcc2"/></pattern></defs><rect x="-10" y="-10" width="999" height="999" fill="url(#g)"/>
    <rect width="${def.width}" height="${def.height}" fill="none" stroke="#f0f8" stroke-width=".4" stroke-dasharray="2 2"/>${fill(def)}${inner}${fixed}${pins}${tags(def)}</svg>
    <figcaption>${def.id ?? def.type} — ${def.name} · ${(def.width * 0.254).toFixed(1)} × ${(def.height * 0.254).toFixed(1)} mm</figcaption></figure>`;
};
const html = `<!doctype html><meta charset="utf-8"><style>body{margin:8px;display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start;background:#eef0f2;color:#333;font:11px sans-serif}figure{margin:0}</style>${defs.map(one).join("")}`;

const page = await Page.open(findChrome() ?? fail("Chrome"), "about:blank");
await page.eval(`document.open(), document.write(${JSON.stringify(html)}), document.close()`);
const { w, h } = await page.eval("({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight })");
const shot = await page.send("Page.captureScreenshot", { captureBeyondViewport: true, clip: { x: 0, y: 0, width: w, height: h, scale: 1 } });
writeFileSync(out, Buffer.from(shot.data, "base64"));
await page.close();
console.log(`${out}: ${w} × ${h}`);
