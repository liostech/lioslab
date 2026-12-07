// The inside of a chip as a small bench: its package pins stand on the edge of
// a frame, as a board's pins do, and wires to them are wires to the chip's pins.

import type { BoardDef, BoardPin, PackageSpec, PartDef, PartInstance, Project, Wire } from "@lioslab/sdk";

const SPACE = 60;
const MARGIN = 40;

/** Package pin numbers on the frame: pin 1 at the bottom left, as the chip lies. */
function frameSpot(spec: PackageSpec | undefined, no: number, count: number, width: number, height: number): { x: number; y: number; out: BoardPin["out"] } {
  if (!spec || spec.kind === "DIP" || spec.kind === "SOIC") {
    const half = Math.ceil(count / 2);
    const step = (width - 2 * MARGIN) / Math.max(1, half - 1);
    // Wires leave the pins inwards, towards the blocks.
    return no <= half ? { x: MARGIN + (no - 1) * step, y: height, out: "up" } : { x: MARGIN + (count - no) * step, y: 0, out: "down" };
  }
  const step = (width - 2 * MARGIN) / Math.max(1, count - 1);
  return { x: MARGIN + (no - 1) * step, y: height, out: "up" };
}

export interface FramePin { name: string; no: number; kind?: "vcc" | "gnd" | "io" }

/** A frame big enough for the parts inside, with the pins on its edge. */
export function frameOf(spec: PackageSpec | undefined, pins: FramePin[], parts: PartInstance[], defOf: (type: string) => PartDef | undefined): BoardDef {
  const count = spec?.pins ?? Math.max(1, ...pins.map((p) => p.no));
  const across = !spec || spec.kind === "DIP" || spec.kind === "SOIC" ? Math.ceil(count / 2) : count;
  let width = Math.max(240, (across - 1) * SPACE + 2 * MARGIN);
  let height = 240;
  for (const p of parts) {
    const d = defOf(p.type);
    if (!d) continue;
    width = Math.max(width, Math.ceil((p.x + d.width + MARGIN) / 10) * 10);
    height = Math.max(height, Math.ceil((p.y + d.height + MARGIN) / 10) * 10);
  }
  const placed: BoardPin[] = pins.map((p, i) => {
    const at = frameSpot(spec, p.no, count, width, height);
    return { name: p.name, x: Math.round(at.x / 10) * 10, y: at.y, out: at.out, pad: i, ...(p.kind ? { kind: p.kind } : {}) };
  });
  const labels = placed.map((p, i) => {
    const y = p.out === "up" ? p.y + 16 : p.y - 8;
    return `<text x="${p.x}" y="${y}" font-size="8" text-anchor="middle" fill="currentColor" opacity=".7">${pins[i].no} ${esc(p.name)}</text>`;
  }).join("");
  return {
    id: "ic-frame", name: "IC", chip: "none", width, height, pins: placed, fixed: [], serial: 0, demos: [], network: false,
    svg: `<rect x="0" y="0" width="${width}" height="${height}" rx="8" fill="none" stroke="currentColor" stroke-opacity=".35" stroke-width="1.5" stroke-dasharray="6 4"/>${labels}`,
  };
}

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[c]};`);

/** Wires of a chip's circuit as the bench draws them, and back. */
export const toBench = (w: Wire): Wire => ({ ...w, from: w.from.replace(/^self\./, "board."), to: w.to.replace(/^self\./, "board.") });
export const toChip = (w: Wire): Wire => ({ ...w, from: w.from.replace(/^board\./, "self."), to: w.to.replace(/^board\./, "self.") });

/** What is inside a chip, as a project for a bench of its own. */
export function insideProject(def: PartDef): Project {
  const c = def.circuit ?? { parts: [], wires: [] };
  // Up from the bottom edge and in from the left, clear of the pins.
  const x0 = Math.min(0, ...c.parts.map((p) => p.x));
  const y0 = Math.min(0, ...c.parts.map((p) => p.y));
  return {
    version: 1, board: "uno", boardPos: { x: 0, y: 0 },
    parts: c.parts.map((p) => ({ ...structuredClone(p), x: p.x - x0 + MARGIN, y: p.y - y0 + MARGIN + 20 })),
    wires: c.wires.map(toBench),
    customParts: structuredClone(c.defs ?? []),
  };
}
