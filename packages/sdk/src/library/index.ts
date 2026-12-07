import { validatePart, type PartDef } from "../parts.ts";
import { partPin } from "../pin-info.ts";
import { basic, onboard } from "./basic.ts";
import { drivers } from "./drivers.ts";
import { logic } from "./logic.ts";
import { modules } from "./modules.ts";
import { onboardRgb, pixels } from "./pixels.ts";
import { sensors } from "./sensors.ts";

const told = (defs: PartDef[]): PartDef[] => defs.map((d) => ({ ...d, pins: d.pins.map((p) => (p.hidden ? p : { ...p, info: partPin(d.type, p.name) })) }));

const ALL_PARTS: PartDef[] = told([...basic, ...pixels, ...modules, ...sensors, ...drivers, ...logic]);

/** Parts offered in the palette. */
export const PALETTE: PartDef[] = ALL_PARTS.filter((p) => p.category !== "");

/** Every built-in part, by type. */
export const LIBRARY: Record<string, PartDef> = Object.fromEntries(
  [...ALL_PARTS, ...onboard, onboardRgb].map((p) => [p.type, p]),
);

const BUILTIN_PARTS = new Set(Object.keys(LIBRARY));

/** Register a custom part into the SDK library (and optionally the palette). Built-ins cannot be overwritten. */
export function registerPart(def: PartDef, opts: { palette?: boolean } = {}): void {
  if (BUILTIN_PARTS.has(def.type)) {
    throw new Error(`cannot overwrite built-in part "${def.type}"`);
  }
  const checked = validatePart(def);
  const entry: PartDef = { ...checked, custom: true };
  LIBRARY[entry.type] = entry;
  if (opts.palette !== false) {
    const idx = PALETTE.findIndex((p) => p.type === entry.type);
    if (idx >= 0) PALETTE[idx] = entry;
    else PALETTE.push(entry);
  }
}

/** Remove a previously registered custom part. Returns false for built-in or unknown types. */
export function unregisterPart(type: string): boolean {
  if (BUILTIN_PARTS.has(type) || !(type in LIBRARY)) return false;
  delete LIBRARY[type];
  const idx = PALETTE.findIndex((p) => p.type === type);
  if (idx >= 0) PALETTE.splice(idx, 1);
  return true;
}
