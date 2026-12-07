// "Make a chip" from parts selected on the bench: the wires that cross the
// edge of the selection become its pins, numbered the way chips are.

import { PACKAGES, drawPackage, type PackageSpec, type PartDef } from "@lioslab/sdk";
import { pkgName } from "./ic-designer.ts";
import { t } from "./lang.ts";
import type { IcPin, Store } from "./store.ts";
import { h, svg } from "./svg.ts";

interface Placed extends IcPin { no: number }

/** GND at the end of the bottom row, VCC at the end of the top, the rest from pin 1. */
export function numbered(pins: IcPin[], spec: PackageSpec): Placed[] {
  const n = spec.pins;
  const twoRows = spec.kind === "DIP" || spec.kind === "SOIC";
  const taken = new Set<number>();
  const out: Placed[] = [];
  const put = (p: IcPin, no: number) => {
    taken.add(no);
    out.push({ ...p, no });
  };
  if (twoRows) {
    const gnd = pins.find((p) => p.kind === "gnd");
    const vcc = pins.find((p) => p.kind === "vcc");
    if (gnd) put(gnd, n / 2);
    if (vcc) put(vcc, n);
  }
  let no = 1;
  for (const p of pins) {
    if (out.some((q) => q.terminal === p.terminal)) continue;
    while (taken.has(no)) no++;
    put(p, no);
  }
  return out.sort((a, b) => a.no - b.no);
}

/** Packages that hold this many pins: the smallest DIP, the next, and a module. */
export function packagesFor(count: number): PackageSpec[] {
  const dips = PACKAGES.DIP.counts.filter((c) => c >= count + (count % 2));
  const sip = PACKAGES.SIP.counts.find((c) => c >= count);
  return [...dips.slice(0, 2).map((c): PackageSpec => ({ kind: "DIP", pins: c })), ...(sip ? [{ kind: "SIP" as const, pins: sip }] : [])];
}

export class MakeChip {
  onMade: (def: PartDef, id: string | null, open: boolean) => void = () => {};
  private readonly dialog = h("dialog", { className: "ic-make" });
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
    document.body.append(this.dialog);
  }

  open(ids: string[]): void {
    let pins: IcPin[];
    try {
      pins = this.store.icPins(ids);
    } catch (err) {
      return void alertIn(this.dialog, err instanceof Error ? err.message : String(err));
    }
    const choices = packagesFor(Math.max(2, pins.length));
    let spec = choices[0];
    let name = t("MY-IC");
    let replace = true;
    const names = new Map(pins.map((p) => [p.terminal, p.name]));
    const crossing = pins.reduce((n, p) => n + Math.max(1, p.outer.length), 0);
    const problem = h("p", { className: "warning", hidden: true });

    const draw = () => {
      const placed = spec ? numbered(pins, spec) : [];
      const look = spec && drawPackage(spec, name.split(" ")[0] || "IC", placed.map((p) => ({ name: names.get(p.terminal)!, no: p.no, x: 0, y: 0, ...(p.kind ? { kind: p.kind } : {}) })));
      const pic = svg("svg", { viewBox: look ? `-10 -10 ${look.width + 20} ${look.height + 20}` : "0 0 10 10", role: "img", "aria-label": pkgName(spec) });
      if (look) {
        const g = svg("g");
        g.innerHTML = look.svg;
        pic.append(g);
      }
      const kind = (p: IcPin) => (p.kind === "vcc" || p.kind === "gnd" ? "power" : p.outer.length ? "signal" : "open");
      this.dialog.replaceChildren(
        h("header", {}, h("h2", {}, "Make a chip"), h("span", { className: "spacer" }), h("button", { className: "icon quiet", "data-icon": "x", "aria-label": "Close", onclick: () => this.dialog.close() })),
        h("p", { className: "muted" }, t("{0} parts go inside. The {1} wires that cross the edge of the selection become pins.", ids.length, crossing)),
        h("div", { className: "ic-make-body" },
          h("div", {},
            h("label", { className: "row" }, "Name", h("input", { value: name, onchange: (e: Event) => ((name = (e.target as HTMLInputElement).value), draw()) })),
            h("label", { className: "row" }, "Package", h("select", { onchange: (e: Event) => ((spec = choices[Number((e.target as HTMLSelectElement).value)]), draw()) },
              ...choices.map((c, i) => h("option", { value: String(i), selected: c === spec }, c.kind === "SIP" ? t("Module, 2.54 mm header") : i === 0 ? t("{0} (from {1} pins)", pkgName(c), pins.length) : pkgName(c))))),
            h("div", { className: "ic-preview" }, pic)),
          h("table", { className: "ic-pins" },
            h("thead", {}, h("tr", {}, h("th", {}, "No"), h("th", {}, "Name"), h("th", {}, "Kind"), h("th", {}, "Wired to"))),
            h("tbody", {}, ...placed.map((p) => h("tr", { className: `role-${p.kind ?? "io"}` },
              h("td", { className: "mono" }, String(p.no)),
              h("td", {}, h("input", { value: names.get(p.terminal), "aria-label": t("Name of pin {0}", p.no), onchange: (e: Event) => {
                names.set(p.terminal, (e.target as HTMLInputElement).value.trim());
                draw();
              } })),
              h("td", {}, h("span", { className: `chip-badge ${kind(p)}` }, t(kind(p)))),
              h("td", { className: "mono small" }, p.outer.join(", ") || p.terminal)))))),
        h("label", { className: "row" }, h("input", { type: "checkbox", checked: replace, onchange: (e: Event) => (replace = (e.target as HTMLInputElement).checked) }), "Replace the selected parts with this chip"),
        problem,
        h("div", { className: "buttons" },
          h("button", { onclick: () => this.dialog.close() }, "Cancel"),
          h("button", { onclick: () => make(true) }, "Open in IC Designer"),
          h("button", { className: "primary", onclick: () => make(false) }, "Make the chip")),
      );
    };
    const make = (open: boolean) => {
      try {
        const placed = numbered(pins, spec);
        const all = placed.map((p) => names.get(p.terminal) ?? "");
        if (all.some((n) => !n)) throw new Error(t("Every pin needs a name."));
        const twice = all.find((n, i) => all.indexOf(n) !== i);
        if (twice) throw new Error(t("Two pins are called {0}.", twice));
        const before = new Set(this.store.userParts.map((d) => d.type));
        const id = this.store.combine(ids, name, { package: spec, replace, pins: placed.map((p) => ({ terminal: p.terminal, name: names.get(p.terminal)!, kind: p.kind, no: p.no })) });
        const def = this.store.userParts.find((d) => !before.has(d.type))!;
        this.dialog.close();
        this.onMade(def, replace ? id : null, open);
      } catch (err) {
        problem.textContent = err instanceof Error ? err.message : String(err);
        problem.hidden = false;
      }
    };
    if (!spec) return void alertIn(this.dialog, t("A chip can have at most 40 pins."));
    draw();
    this.dialog.showModal();
  }
}

function alertIn(dialog: HTMLDialogElement, text: string): void {
  dialog.replaceChildren(h("p", { className: "warning" }, text), h("div", { className: "buttons" }, h("button", { onclick: () => dialog.close() }, "Close")));
  dialog.showModal();
}
