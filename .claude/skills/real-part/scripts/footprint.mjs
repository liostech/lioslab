// Sizes and pin positions from KiCad's footprint libraries.
//
//   node footprint.mjs find <words>          footprints whose names have all the words
//   node footprint.mjs <Library/Footprint>   outline and pads, in mm and in bench units
//
// Only facts are taken from a footprint (sizes, positions), never its drawing.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const UNIT = 0.254; // mm: ten units are 2.54 mm
const root = [
  process.env.KICAD_FOOTPRINTS ?? "", "/Applications/KiCad/KiCad.app/Contents/SharedSupport/footprints", "/usr/share/kicad/footprints",
].find((d) => d && existsSync(d));
if (!root) throw new Error("KiCad's footprints were not found; set KICAD_FOOTPRINTS");

const [first, ...rest] = process.argv.slice(2);
if (first === "find") {
  for (const lib of readdirSync(root).filter((d) => d.endsWith(".pretty"))) {
    for (const f of readdirSync(join(root, lib))) {
      const name = `${lib.slice(0, -7)}/${f.replace(".kicad_mod", "")}`;
      if (rest.every((w) => name.toLowerCase().includes(w.toLowerCase()))) console.log(name);
    }
  }
} else {
  const [lib, name] = first.split("/");
  const tree = parse(readFileSync(join(root, `${lib}.pretty`, `${name}.kicad_mod`), "utf8"));
  const all = (key) => tree.filter((x) => Array.isArray(x) && x[0] === key);
  const of = (n, key) => n.find((x) => Array.isArray(x) && x[0] === key);
  const nums = (n) => n.slice(1).map(Number);
  console.log((of(tree, "descr") ?? [])[1] ?? "");
  // The body is on the fabrication layer; the silkscreen goes around it.
  for (const layer of ["F.Fab", "F.SilkS"]) {
    const pts = ["fp_line", "fp_rect", "fp_arc", "fp_poly", "fp_circle"].flatMap((k) => all(k).filter((n) => String((of(n, "layer") ?? [])[1]) === layer)
      .flatMap((n) => ["start", "end", "mid"].map((p) => of(n, p)).filter(Boolean).concat((of(n, "pts") ?? []).slice(1)).map(nums)));
    if (!pts.length) continue;
    const [xs, ys] = [pts.map((p) => p[0]), pts.map((p) => p[1])];
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    console.log(`${layer}: x ${x0}..${x1} (${(x1 - x0).toFixed(2)} mm = ${((x1 - x0) / UNIT).toFixed(1)}), y ${y0}..${y1} (${(y1 - y0).toFixed(2)} mm = ${((y1 - y0) / UNIT).toFixed(1)})`);
  }
  console.log(all("pad").map((p) => `${p[1]}@${nums(of(p, "at")).slice(0, 2).join(",")}`).join(" "));
}

function parse(text) {
  const stack = [[]];
  for (const [t, quoted] of text.matchAll(/\(|\)|"((?:[^"\\]|\\.)*)"|[^\s()"]+/g)) {
    if (t === "(") stack.push([]);
    else if (t === ")") {
      const done = stack.pop();
      stack.at(-1).push(done);
    } else stack.at(-1).push(quoted ?? t);
  }
  return stack[0][0];
}
