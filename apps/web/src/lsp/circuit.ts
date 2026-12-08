// Extracts wired GPIO/Arduino pins for the active board from the live 2D circuit project.
// Powers Circuit-Aware Pin Completion and Hover Wiring Cards inside the code editor.

import type { Project } from "@lioslab/sdk";
import type { LspCircuitPin } from "./types.ts";

const POWER_PINS = new Set([
  "GND", "5V", "3V3", "3.3V", "VIN", "VCC", "VBUS", "VSYS", "RESET", "RST", "IOREF", "AREF", "EN", "RUN", "BAT",
]);

/** Convert a board pin name ("D11", "A4", "GP15", "IO2", "PA5") into its idiomatic code literal. */
export function boardPinToCodeLiteral(pin: string, language: "cpp" | "py"): string {
  const p = pin.trim();
  if (/^D(\d+)$/i.test(p)) return p.slice(1);
  if (/^(?:GP|GPIO|IO)(\d+)$/i.test(p)) return p.replace(/^(?:GP|GPIO|IO)/i, "");
  if (language === "py" && /^A(\d+)$/i.test(p)) return p;
  return p;
}

/** Resolve all signal pins wired to `boardId` in the current 2D circuit. */
export function resolveCircuitPins(
  project: Pick<Project, "parts" | "wires">,
  boardId: string,
  language: "cpp" | "py",
): LspCircuitPin[] {
  const partById = new Map(project.parts.map((p) => [p.id, p]));
  const prefix = `${boardId}.`;
  const out: LspCircuitPin[] = [];
  const seen = new Set<string>();

  for (const w of project.wires) {
    let pin = "";
    let other = "";
    if (w.from.startsWith(prefix)) {
      pin = w.from.slice(prefix.length);
      other = w.to;
    } else if (w.to.startsWith(prefix)) {
      pin = w.to.slice(prefix.length);
      other = w.from;
    } else {
      continue;
    }
    if (!pin || POWER_PINS.has(pin.toUpperCase())) continue;

    const dot = other.indexOf(".");
    const otherId = dot >= 0 ? other.slice(0, dot) : other;
    const part = partById.get(otherId);
    const key = `${pin}|${other}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      pin,
      codeLiteral: boardPinToCodeLiteral(pin, language),
      target: other,
      partType: part?.type ?? "wire",
    });
  }

  return out;
}
