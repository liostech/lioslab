// Chips drawn from their package: a custom IC says DIP-14 and which pin is
// which number, and gets legs on the 2.54 mm grid, a notch and its name.

import type { PackageKind, PackageSpec, PartPin } from "./parts.ts";

export const PACKAGES: Record<PackageKind, { label: string; counts: number[] }> = {
  DIP: { label: "DIP", counts: [4, 6, 8, 14, 16, 18, 20, 24, 28, 40] },
  SOIC: { label: "SOIC", counts: [8, 14, 16, 20] },
  SIP: { label: "Modul, satu baris", counts: [2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 16] },
  TO92: { label: "TO-92", counts: [3] },
  TO220: { label: "TO-220", counts: [3] },
};

const f = (v: number) => Math.round(v * 100) / 100;
const esc = (t: string) => t.replace(/[&<>"]/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[c]};`);
const text = (x: number, y: number, t: string, size: number, fill: string) => `<text x="${f(x)}" y="${f(y)}" font-size="${f(size)}" text-anchor="middle" fill="${fill}">${esc(t)}</text>`;

/** Where pin `no` of a package sits, in the part's own units. */
export function packageSpot(spec: PackageSpec, no: number): { x: number; y: number } {
  const n = spec.pins;
  if (spec.kind === "DIP" || spec.kind === "SOIC") {
    const half = n / 2;
    return no <= half ? { x: 10 * no, y: 30 } : { x: 10 * (n - no + 1), y: 0 };
  }
  if (spec.kind === "TO220") return { x: 10 * no, y: 80 };
  if (spec.kind === "TO92") return { x: 10 * no, y: 50 };
  return { x: 10 * no, y: 35 };
}

export function packageProblem(spec: unknown): string | null {
  const s = spec as PackageSpec;
  if (!s || typeof s !== "object" || !Object.hasOwn(PACKAGES, s.kind)) return "`package.kind` must be DIP, SOIC, SIP, TO92 or TO220";
  if (!PACKAGES[s.kind].counts.includes(s.pins)) return `a ${s.kind} has ${PACKAGES[s.kind].counts.join(", ")} pins`;
  return null;
}

/** Width, height, pins placed by number, and the drawing. */
export function drawPackage(spec: PackageSpec, label: string, pins: PartPin[]): { width: number; height: number; pins: PartPin[]; svg: string } {
  const n = spec.pins;
  const placed = pins.map((p) => ({ ...p, ...packageSpot(spec, p.no!) }));
  const short = (p: PartPin) => (p.name.length > 3 ? p.name.slice(0, 3) : p.name);
  if (spec.kind === "DIP" || spec.kind === "SOIC") {
    const w = (n / 2) * 10 + 10;
    const legs = Array.from({ length: n / 2 }, (_, i) => `M${10 + i * 10} 0V30`).join("");
    const soic = spec.kind === "SOIC";
    const body = soic ? [7, 23] : [3.5, 26.5];
    return {
      width: w, height: 30, pins: placed,
      svg: `<path d="${legs}" fill="none" stroke="#c3c8cd" stroke-width="${soic ? 3 : 4.5}"/>` +
        `<rect x="5" y="${body[0]}" width="${w - 10}" height="${body[1] - body[0]}" rx="1" fill="#2b2f34"/>` +
        `<path d="M5 ${11 + (soic ? 0.5 : 0)}a4 4 0 0 1 0 ${soic ? 7 : 8}z" fill="#14171a"/><circle cx="11" cy="${body[1] - 4}" r="1" fill="#777"/>` +
        text(w / 2 + 2, 17, label, Math.min(6.5, ((w - 20) * 1.5) / Math.max(1, label.length)), "#c8ced4") +
        (soic ? "" : placed.map((p) => text(p.x, p.y ? 25.6 : 7.6, short(p), 2.9, "#9aa3ab")).join("")),
    };
  }
  if (spec.kind === "TO220") {
    return {
      width: 40, height: 80, pins: placed,
      svg: `<path d="M10 52V80M20 52V80M30 52V80" stroke="#c3c8cd" stroke-width="2.5"/><rect x="2" y="0" width="36" height="24" rx="1" fill="#c3c8cd"/><circle cx="20" cy="11" r="4.5" fill="#f1f3f2"/><rect x="3" y="22" width="34" height="32" rx="1" fill="#2b2f34"/>` + text(20, 40, label, Math.min(6, 48 / Math.max(1, label.length)), "#c8ced4"),
    };
  }
  if (spec.kind === "TO92") {
    return {
      width: 40, height: 50, pins: placed,
      svg: `<path d="M15 22L12.5 30L10 34V50M20 22V50M25 22L27.5 30L30 34V50" fill="none" stroke="#a9afb5" stroke-width="2"/><path d="M11 5q0-3 3-3h12q3 0 3 3v18H11z" fill="#222528"/>` + text(20, 13, label, Math.min(5, 26 / Math.max(1, label.length)), "#c8ced4"),
    };
  }
  const w = n * 10 + 10;
  return {
    width: w, height: 40, pins: placed,
    svg: `<rect x="1" y="0" width="${w - 2}" height="40" rx="2" fill="#17468f" stroke="#0004"/>` + text(w / 2, 17, label, Math.min(7, (w * 1.4) / Math.max(1, label.length)), "#eef2f5") +
      placed.map((p) => `<circle cx="${p.x}" cy="35" r="3.7" fill="#d8c27a"/><circle cx="${p.x}" cy="35" r="1.9" fill="#23262a"/>` + text(p.x, 27, short(p), 3.6, "#eef2f5")).join(""),
  };
}
