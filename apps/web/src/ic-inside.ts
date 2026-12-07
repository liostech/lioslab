// "Open the chip": what is inside a chip on the bench, running, to look at.

import type { BenchUpdate, PartDef } from "@lioslab/sdk";
import { BenchView } from "./bench-view.ts";
import { frameOf, insideProject } from "./ic-frame.ts";
import { t } from "./lang.ts";
import { Store } from "./store.ts";
import { h } from "./svg.ts";

export class InsideView {
  private readonly dialog = h("dialog", { className: "ic-inside" });
  private view: BenchView | null = null;
  private id = "";

  constructor() {
    this.dialog.addEventListener("close", () => {
      this.view = null;
      this.dialog.replaceChildren();
    });
    document.body.append(this.dialog);
  }

  get open(): boolean {
    return this.dialog.open;
  }

  /** `live`: what the bench knows now, so it does not start blank. */
  show(id: string, def: PartDef, live: { volts: Map<string, number | null>; warnings: Map<string, string> }): void {
    this.id = id;
    const project = insideProject(def);
    const store = new Store(false, project);
    const frame = frameOf(def.package, def.pins.filter((p) => !p.hidden).map((p, i) => ({ name: p.name, no: p.no ?? i + 1, kind: p.kind })), project.parts, (x) => store.def(x));
    const host = h("div", { className: "ic-inside-bench" });
    this.dialog.replaceChildren(
      h("header", {},
        h("strong", {}, `${id} · ${def.name}`),
        h("span", { className: "chip-badge" }, t("view only")),
        h("span", { className: "spacer" }),
        h("button", { "data-icon": "x", onclick: () => this.dialog.close() }, "Back to the bench")),
      host,
      h("p", { className: "muted small" }, "What is inside runs with the rest. Wires are coloured by their voltage; point at a pin to read it."),
    );
    this.dialog.showModal();
    const view = new BenchView(host, store, { frame, readOnly: true });
    view.showLevels = true;
    this.view = view;
    const volts: Record<string, number | null> = {};
    for (const [k, v] of live.volts) volts[k] = v;
    const warnings: Record<string, string | null> = {};
    for (const [k, v] of live.warnings) warnings[k] = v;
    this.apply({ volts, warnings, shown: {}, pixels: [], controls: {}, tones: {}, logs: [], amps: {} } as unknown as BenchUpdate);
    requestAnimationFrame(() => view.fit(40));
  }

  /** The bench's news, in the names of the inside. */
  apply(u: BenchUpdate): void {
    if (!this.view) return;
    const id = this.id;
    const inner = (key: string): string | null => {
      if (key.startsWith(`${id}/`)) return key.slice(id.length + 1);
      if (key.startsWith(`${id}.`)) return `board.${key.slice(id.length + 1)}`;
      return null;
    };
    const pick = <T>(rec: Record<string, T> | undefined): Record<string, T> => {
      const out: Record<string, T> = {};
      for (const [k, v] of Object.entries(rec ?? {})) {
        const n = inner(k);
        if (n !== null) out[n] = v;
      }
      return out;
    };
    this.view.apply({
      ...u, volts: pick(u.volts), warnings: pick(u.warnings), shown: pick(u.shown), controls: pick(u.controls), amps: pick(u.amps),
      pixels: u.pixels.flatMap((p) => {
        const n = inner(`${p.part}.x`);
        return n && !n.startsWith("board.") ? [{ ...p, part: n.slice(0, -2) }] : [];
      }),
    });
  }
}
