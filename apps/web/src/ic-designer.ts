// The IC Designer: a chip as data. Its package and pinout, what is inside it
// (blocks wired to the package pins), a test bench and a truth table, and its
// datasheet. Saved to "My ICs" for projects here, and for course writers.

import {
  BLOCK_OUTPUTS, FAMILIES, LIBRARY, PACKAGES, PartTrial, drawPackage, validatePart,
  type PackageKind, type PackageSpec, type PartDef, type TruthTable,
} from "@lioslab/sdk";
import { BenchView } from "./bench-view.ts";
import { frameOf, insideProject, toChip } from "./ic-frame.ts";
import { Inspector } from "./inspector.ts";
import { t } from "./lang.ts";
import { confirmDialog } from "./prompt-dialog.ts";
import { Store } from "./store.ts";
import { h, svg } from "./svg.ts";

type Role = "in" | "out" | "vcc" | "gnd" | "nc";
interface Row { name: string; role: Role; info: string }
type Tab = "package" | "inside" | "test" | "data";

const ROLE_LABEL: Record<Role, string> = { in: "input", out: "output", vcc: "VCC", gnd: "GND", nc: "not connected" };
const CHOICES: [string, PackageKind, number][] = [["DIP-8", "DIP", 8], ["DIP-14", "DIP", 14], ["DIP-16", "DIP", 16], ["SOIC-14", "SOIC", 14], ["TO-92", "TO92", 3], ["TO-220", "TO220", 3], ["Module", "SIP", 6]];
const BLOCKS: [string, string, Record<string, string>?][] = [
  ["NAND gate", "logic-gate", { kind: "NAND" }], ["AND / OR / NOT", "logic-gate", { kind: "AND" }], ["Truth table", "logic-table"], ["D flip-flop", "logic-dff"],
  ["Counter", "logic-counter"], ["Shift register", "logic-shift"], ["Schmitt trigger", "logic-schmitt"],
];
const ANALOG: [string, string][] = [["Resistor", "resistor"], ["Capacitor", "capacitor"], ["Diode", "diode"], ["Zener diode", "zener"], ["NPN transistor", "transistor"], ["N-channel MOSFET", "mosfet"], ["Op-amp", "lm358"], ["Regulator", "regulator"]];

export const pkgName = (s: PackageSpec | undefined) => (!s ? "" : s.kind === "SIP" ? t("Module, {0} pins", s.pins) : s.kind === "TO92" ? "TO-92" : s.kind === "TO220" ? "TO-220" : `${s.kind}-${s.pins}`);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "chip";

export class IcDesigner {
  onSaved: (def: PartDef) => void = () => {};
  private readonly dialog = h("dialog", { className: "ic-designer" });
  private readonly store: Store;
  private tab: Tab = "inside";
  private type: string | null = null;
  private code = "";
  private title = "";
  private spec: PackageSpec = { kind: "DIP", pins: 8 };
  private rows: Row[] = [];
  private description = "";
  private family = "74HC";
  private hideInside = true;
  private vcc: [number, number] = [2, 6];
  private outMa = 25;
  private truth: TruthTable | null = null;
  private version = 0;
  private inner = new Store(false);
  private view: BenchView | null = null;
  private problem = "";
  /** Inputs held in the test, and what was seen. */
  private held: Record<string, 0 | 1> = {};
  private trace: Record<string, (0 | 1 | null)[]> = {};
  private trial: PartTrial | null = null;
  private table: TruthTable | null = null;
  private asking = false;
  /** What the inside tab redraws when the circuit inside changes. */
  private refresh: (() => void) | null = null;

  constructor(store: Store) {
    this.store = store;
    this.dialog.addEventListener("close", () => (this.view = null));
    document.body.append(this.dialog);
  }

  // ---- opening ----

  openNew(): void {
    this.load(null);
    this.tab = "package";
    this.show();
  }

  open(def: PartDef, tab: Tab = "inside"): void {
    this.load(def);
    this.tab = tab;
    this.show();
  }

  /** A chip made from a selection, to finish here. */
  private load(def: PartDef | null): void {
    this.problem = "";
    this.trial = null;
    this.table = null;
    this.held = {};
    this.trace = {};
    this.asking = false;
    if (!def) {
      this.type = null;
      this.code = "IC-1";
      for (let n = 2; this.store.userParts.some((d) => d.name.split(" ")[0] === this.code); n++) this.code = `IC-${n}`;
      this.title = t("New chip");
      this.spec = { kind: "DIP", pins: 8 };
      this.rows = Array.from({ length: 8 }, (_, i): Row => (i === 3 ? { name: "GND", role: "gnd", info: "" } : i === 7 ? { name: "VCC", role: "vcc", info: "" } : { name: "", role: "nc", info: "" }));
      this.description = "";
      this.family = "74HC";
      this.hideInside = true;
      this.vcc = [2, 6];
      this.outMa = 25;
      this.truth = null;
      this.version = 0;
      this.setInner(new Store(false, insideProject({ type: "x", name: "x", category: "", width: 0, height: 0, pins: [], svg: "" })));
      return;
    }
    this.type = def.type;
    const [code, ...rest] = def.name.split(" ");
    this.code = code;
    this.title = rest.join(" ");
    this.spec = def.package ?? { kind: "SIP", pins: Math.max(2, def.pins.length) };
    const outs = new Set<string>();
    for (const w of def.circuit?.wires ?? []) {
      const [self, other] = w.from.startsWith("self.") ? [w.from, w.to] : w.to.startsWith("self.") ? [w.to, w.from] : [null, null];
      if (!self || !other) continue;
      const [id, pin] = other.split(".");
      const type = def.circuit!.parts.find((p) => p.id === id)?.type ?? "";
      if (BLOCK_OUTPUTS[type]?.includes(pin)) outs.add(self.slice(5));
    }
    for (const o of def.truth?.outputs ?? []) outs.add(o);
    this.rows = Array.from({ length: this.spec.pins }, (): Row => ({ name: "", role: "nc", info: "" }));
    def.pins.filter((p) => !p.hidden).forEach((p, i) => {
      const no = (p.no ?? i + 1) - 1;
      while (this.rows.length <= no) this.rows.push({ name: "", role: "nc", info: "" });
      this.rows[no] = { name: p.name, info: p.info ?? "", role: p.kind === "vcc" ? "vcc" : p.kind === "gnd" ? "gnd" : outs.has(p.name) ? "out" : "in" };
    });
    this.description = def.description ?? "";
    this.family = def.family ?? "74HC";
    this.hideInside = def.hideInside ?? true;
    this.vcc = def.limits?.vcc ? [def.limits.vcc[0] / 1000, def.limits.vcc[1] / 1000] : [FAMILIES[this.family]?.vcc[0] / 1000 || 2, FAMILIES[this.family]?.vcc[1] / 1000 || 6];
    this.outMa = def.limits?.outMa ?? FAMILIES[this.family]?.maxMa ?? 25;
    this.truth = def.truth ?? null;
    this.version = def.version ?? 0;
    this.setInner(new Store(false, insideProject(def)));
  }

  private setInner(store: Store): void {
    this.inner = store;
    store.onChange(() => {
      this.trial = null;
      if (this.inner === store) this.refresh?.();
    });
  }

  /** From the selection dialog: a chip already made, opened to go on with. */
  continueWith(def: PartDef): void {
    this.open(def, "inside");
  }

  private show(): void {
    this.render();
    if (!this.dialog.open) this.dialog.showModal();
    if (this.tab === "inside") requestAnimationFrame(() => this.view?.fit(40));
  }

  // ---- what it is ----

  private get pins(): { name: string; no: number; kind?: "vcc" | "gnd" | "io" }[] {
    return this.rows.flatMap((r, i) => (r.role === "nc" || !r.name ? [] : [{ name: r.name, no: i + 1, kind: r.role === "vcc" ? "vcc" as const : r.role === "gnd" ? "gnd" as const : undefined }]));
  }

  /** The chip as it would be saved; throws what is wrong. */
  private build(): PartDef {
    const extra = this.rows.slice(this.spec.pins).filter((r) => r.role !== "nc" && r.name);
    if (extra.length) throw new Error(t("Pin {0} is not on a {1}.", extra[0].name, pkgName(this.spec)));
    const names = this.pins.map((p) => p.name);
    const twice = names.find((n, i) => names.indexOf(n) !== i);
    if (twice) throw new Error(t("Two pins are called {0}.", twice));
    if (!this.code.trim()) throw new Error(t("The chip needs a code, such as 74HC00."));
    const project = this.inner.project;
    const info = (r: Row) => r.info || (r.role === "vcc" ? t("Supply, {0} to {1} V", this.vcc[0], this.vcc[1]) : r.role === "gnd" ? "Ground" : "");
    return validatePart({
      type: this.type ?? this.freeType(), name: `${this.code.trim().replace(/\s+/g, "-")} ${this.title.trim()}`.trim(), category: "My ICs", custom: true,
      description: this.description.trim() || undefined,
      package: this.spec, family: this.family, hideInside: this.hideInside, version: this.version + 1,
      limits: { vcc: [Math.round(this.vcc[0] * 1000), Math.round(this.vcc[1] * 1000)], outMa: this.outMa },
      pins: this.rows.flatMap((r, i) => (r.role === "nc" || !r.name ? [] : [{ name: r.name, no: i + 1, x: 0, y: 0, ...(r.role === "vcc" ? { kind: "vcc" } : r.role === "gnd" ? { kind: "gnd" } : {}), ...(info(r) ? { info: info(r) } : {}) }])),
      ...(this.truth ? { truth: this.truth } : {}),
      circuit: {
        parts: project.parts.map((p) => ({ ...structuredClone(p), x: p.x - 40, y: p.y - 60 })),
        wires: project.wires.map(toChip).map(({ from, to }) => ({ from, to })),
        defs: project.customParts.filter((d) => project.parts.some((p) => p.type === d.type)),
      },
    });
  }

  private freeType(): string {
    let type = `ic-${slug(this.code)}`;
    for (let n = 2, base = type; this.store.def(type); n++) type = `${base}-${n}`;
    return type;
  }

  // ---- drawing ----

  private render(): void {
    const mine = this.store.userParts.filter((d) => d.package);
    const tabs: [Tab, string][] = [["package", "Package"], ["inside", "Inside"], ["test", "Test"], ["data", "Datasheet"]];
    const body = this.tab === "package" ? this.packageTab() : this.tab === "inside" ? this.insideTab() : this.tab === "test" ? this.testTab() : this.dataTab();
    this.dialog.replaceChildren(
      h("header", { className: "ic-top" },
        h("strong", { className: "logo" }, "lioslab"),
        h("span", { className: "muted" }, "Electronics playground"), h("span", { className: "muted" }, "/"), h("span", {}, "IC Designer"),
        h("span", { className: "spacer" }),
        h("button", { "data-icon": "x", onclick: () => this.dialog.close() }, "Back to the bench")),
      h("nav", { className: "ic-nav", "aria-label": "My ICs" },
        h("h3", {}, "My ICs"),
        ...mine.map((d) => h("button", { className: "ic-item", "aria-current": String(d.type === this.type), onclick: () => this.open(d, this.tab) },
          h("strong", {}, d.name.split(" ")[0]), h("span", { className: "muted small" }, `${d.name.split(" ").slice(1).join(" ") || t("Chip")} · ${pkgName(d.package)}`))),
        h("button", { className: "ic-new", "data-icon": "plus", onclick: () => this.openNew() }, "New IC"),
        h("p", { className: "muted small" }, "ICs here can be used in playground projects, and teachers take them when they make the circuit of a task.")),
      h("section", { className: "ic-main" },
        h("div", { className: "ic-head" },
          h("div", {},
            h("span", { className: "muted small" }, "My ICs · playground"),
            h("h2", {}, `${this.code} · ${this.title || pkgName(this.spec)}`),
            h("div", { className: "ic-badges" }, h("span", { className: "chip-badge" }, "Data, no code"), h("span", { className: "chip-badge quiet" }, this.version ? t("Version {0} · tasks use a copy of it", this.version) : t("Not saved yet")))),
          h("span", { className: "spacer" }),
          this.type && this.store.userParts.some((p) => p.type === this.type)
            ? h("button", {
                className: "danger",
                "data-icon": "trash",
                onclick: async () => {
                  const savedType = this.type;
                  if (!savedType) return;
                  const name = `${this.code}${this.title ? ` ${this.title}` : ""}`;
                  if (!await confirmDialog({ title: t("Delete part"), message: t('Delete "{0}" from your parts?', name), confirmLabel: t("Delete"), danger: true })) return;
                  this.store.deleteUserPart(savedType);
                  this.dialog.close();
                },
              }, "Delete from library")
            : null,
          h("button", { onclick: () => this.dialog.close() }, "Cancel"),
          h("button", { className: "primary", onclick: () => this.save() }, "Save to My ICs")),
        this.problem ? h("p", { className: "warning" }, this.problem) : null,
        this.asking ? this.askTruth() : null,
        h("div", { className: "ic-tabs", role: "tablist" }, ...tabs.map(([id, label]) => h("button", { role: "tab", "aria-selected": String(this.tab === id), onclick: () => this.go(id) }, label))),
        body),
    );
  }

  private go(tab: Tab): void {
    this.tab = tab;
    this.trial = null;
    this.problem = "";
    this.show();
  }

  // ---- package ----

  private packageTab(): HTMLElement {
    const n = this.spec.pins;
    while (this.rows.length < n) this.rows.push({ name: "", role: "nc", info: "" });
    const choice = (label: string, kind: PackageKind, pins: number) => {
      const on = this.spec.kind === kind && (kind === "SIP" || this.spec.pins === pins);
      return h("button", { className: "ic-choice", "aria-pressed": String(on), onclick: () => this.setPackage({ kind, pins: kind === "SIP" && this.spec.kind === "SIP" ? this.spec.pins : pins }) }, label);
    };
    const counts = PACKAGES[this.spec.kind].counts;
    const rows = this.rows.map((r, i) => {
      const off = i >= n;
      const name = h("input", { value: r.name, "aria-label": t("Name of pin {0}", i + 1), placeholder: "NC", onchange: (e: Event) => this.renamePin(i, (e.target as HTMLInputElement).value.trim()) });
      const role = h("select", { "aria-label": t("Kind of pin {0}", i + 1), onchange: (e: Event) => {
        r.role = (e.target as HTMLSelectElement).value as Role;
        if (r.role === "vcc" || r.role === "gnd") this.renamePin(i, r.role.toUpperCase());
        else this.show();
      } }, ...(["in", "out", "vcc", "gnd", "nc"] as Role[]).map((x) => h("option", { value: x, selected: x === r.role }, ROLE_LABEL[x])));
      const info = h("input", { value: r.info, "aria-label": t("What pin {0} is for", i + 1), onchange: (e: Event) => (r.info = (e.target as HTMLInputElement).value) });
      return h("tr", { className: `${off ? "off" : ""} role-${r.role}` }, h("td", { className: "mono" }, String(i + 1)), h("td", {}, name), h("td", {}, role), h("td", {}, info));
    });
    const missing = this.rows.slice(n).filter((r) => r.role !== "nc" && r.name).length;
    return h("div", { className: "ic-pane ic-package" },
      h("div", {},
        h("h3", {}, "Package"),
        h("div", { className: "ic-choices" }, ...CHOICES.map(([l, k, p]) => choice(l, k, p)),
          counts.length > 1 ? h("select", { "aria-label": "Pins", onchange: (e: Event) => this.setPackage({ kind: this.spec.kind, pins: Number((e.target as HTMLSelectElement).value) }) },
            ...counts.map((c) => h("option", { value: String(c), selected: c === n }, t("{0} pins", c)))) : null),
        h("div", { className: "row" },
          h("label", {}, "Code", h("input", { value: this.code, onchange: (e: Event) => ((this.code = (e.target as HTMLInputElement).value.trim()), this.show()) })),
          h("label", {}, "Name", h("input", { value: this.title, onchange: (e: Event) => ((this.title = (e.target as HTMLInputElement).value.trim()), this.show()) }))),
        h("table", { className: "ic-pins" },
          h("thead", {}, h("tr", {}, h("th", {}, "No"), h("th", {}, "Name"), h("th", {}, "Kind"), h("th", {}, "What it is for"))),
          h("tbody", {}, ...rows))),
      h("div", {},
        h("h3", {}, "Preview on the bench"),
        h("div", { className: "ic-preview" }, this.preview()),
        h("p", { className: missing ? "warning" : "muted small" }, missing ? t("{0}: {1} pins. Pins that are not on the package are marked red.", pkgName(this.spec), n) : t("{0}: {1} pins.", pkgName(this.spec), n)),
        h("p", { className: "muted small" }, "Pins are 2.54 mm apart. Their names are printed beside the legs, as on the built-in parts.")),
    );
  }

  private preview(): SVGSVGElement {
    const pins = this.pins.filter((p) => p.no <= this.spec.pins).map((p) => ({ ...p, x: 0, y: 0 }));
    const look = drawPackage(this.spec, this.code || "IC", pins);
    const el = svg("svg", { viewBox: `-10 -10 ${look.width + 20} ${look.height + 20}`, role: "img", "aria-label": pkgName(this.spec) });
    const g = svg("g");
    g.innerHTML = look.svg;
    el.append(g, ...look.pins.map((p) => svg("circle", { cx: p.x, cy: p.y, r: 2.6, class: `pin dot ${p.kind ?? "io"}` })));
    return el;
  }

  private setPackage(spec: PackageSpec): void {
    this.spec = spec;
    // A chip keeps its supply where chips have it: GND at the end of the bottom row, VCC at the end of the top.
    this.show();
  }

  /** Rename a pin, and the wires to it inside. */
  private renamePin(i: number, name: string): void {
    const r = this.rows[i];
    const old = r.name;
    r.name = name;
    if (!name) r.role = "nc";
    else if (r.role === "nc") r.role = "in";
    if (old && old !== name) {
      this.inner.edit("circuit", (p) => {
        for (const w of p.wires) for (const end of ["from", "to"] as const) if (w[end] === `board.${old}`) w[end] = `board.${name}`;
        if (!name) p.wires = p.wires.filter((w) => w.from !== "board." && w.to !== "board.");
      });
    }
    this.show();
  }

  // ---- inside ----

  private insideTab(): HTMLElement {
    const store = this.inner;
    const host = h("div", { className: "ic-bench" });
    const side = h("aside", { className: "ic-side" });
    const inspHost = h("div");
    const famBox = h("div", { className: "ic-family" });
    side.append(inspHost, famBox);
    const frame = frameOf(this.spec, this.pins.filter((p) => p.no <= this.spec.pins), store.project.parts, (x) => store.def(x));
    const add = (type: string, props?: Record<string, string>) => {
      const def = store.def(type) ?? LIBRARY[type];
      if (!def) return;
      const at = this.view!.freeSpot(def);
      const id = store.addPart(def, Math.max(50, at.x), Math.max(50, at.y));
      const family: Record<string, string> = def.props?.some((p) => p.key === "family") ? { family: this.family } : {};
      if (props || Object.keys(family).length) store.edit("circuit", (p) => void (p.parts.find((x) => x.id === id)!.props = { ...props, ...family }));
      this.view!.select({ kind: "part", id });
    };
    const group = (title: string, items: HTMLElement[]) => h("div", { className: "ic-group" }, h("h3", {}, title), ...items);
    const others = this.store.userParts.filter((d) => d.package && d.type !== this.type);
    const palette = h("aside", { className: "ic-palette", "aria-label": "Blocks" },
      group("Logic", BLOCKS.map(([label, type, props]) => h("button", { onclick: () => add(type, props) }, label))),
      group("Analog", ANALOG.map(([label, type]) => h("button", { onclick: () => add(type) }, label))),
      group("From the library", others.length ? others.map((d) => h("button", { onclick: () => {
        if (!store.project.customParts.some((c) => c.type === d.type)) store.project.customParts.push(d);
        add(d.type);
      } }, d.name)) : [h("p", { className: "muted small" }, "Other ICs you saved show here.")]),
    );
    queueMicrotask(() => {
      const view = new BenchView(host, store, { frame });
      view.showLevels = false;
      this.view = view;
      const insp = new Inspector(inspHost, store, view);
      insp.plain = true;
      const family = () => {
        const s = view.selection;
        const inst = s?.kind === "part" ? store.project.parts.find((p) => p.id === s.id) : undefined;
        const fam = inst && store.def(inst.type)?.props?.some((p) => p.key === "family") ? FAMILIES[String(inst.props?.family ?? "74HC")] : undefined;
        famBox.replaceChildren(...(fam ? [
          h("h3", {}, "Logic family"),
          h("dl", { className: "ic-facts" },
            h("dt", {}, "Input thresholds"), h("dd", {}, fam.absolute ? `LOW < ${fam.low / 1000} V · HIGH > ${fam.high / 1000} V` : `LOW < ${fam.low * 100}% · HIGH > ${fam.high * 100}%`),
            h("dt", {}, "Output resistance"), h("dd", {}, `${fam.rout} Ω`),
            h("dt", {}, "Propagation delay"), h("dd", {}, `${fam.ns} ns`),
            h("dt", {}, "Supply"), h("dd", {}, `${fam.vcc[0] / 1000}–${fam.vcc[1] / 1000} V`)),
        ] : [h("p", { className: "muted small" }, "Pins on the edge of the frame are the package pins. Draw wires from the blocks to them.")]));
      };
      view.onSelect = (s) => {
        insp.render(s);
        family();
      };
      this.refresh = () => {
        if (this.view !== view) return;
        view.rebuild();
        insp.render(view.selection);
        family();
      };
      insp.render(null);
      family();
      view.fit(40);
    });
    return h("div", { className: "ic-pane ic-inside-tab" }, palette, h("div", { className: "ic-stage" }, host), side);
  }

  // ---- test ----

  private testTab(): HTMLElement {
    let def: PartDef;
    try {
      def = this.build();
    } catch (err) {
      return h("div", { className: "ic-pane" }, h("p", { className: "warning" }, err instanceof Error ? err.message : String(err)));
    }
    const inputs = this.rows.filter((r) => r.role === "in" && r.name).map((r) => r.name);
    const outputs = this.rows.filter((r) => r.role === "out" && r.name).map((r) => r.name);
    if (!this.trial) {
      this.trial = new PartTrial(def, { vcc: 5000 });
      this.trace = Object.fromEntries([...inputs, ...outputs].map((n) => [n, []]));
      for (const n of inputs) this.trial.drive(n, (this.held[n] ??= 0) ? "high" : "low");
      this.trial.run(50);
      this.note();
    }
    const level = (n: string): 0 | 1 | null => {
      const mv = this.trial!.pin(n);
      return mv == null ? null : mv > 3500 ? 1 : mv < 1500 ? 0 : null;
    };
    const flip = (n: string) => {
      this.held[n] = this.held[n] ? 0 : 1;
      this.trial!.drive(n, this.held[n] ? "high" : "low");
      this.trial!.run(50);
      this.note();
      this.show();
    };
    const live = h("div", { className: "ic-live" },
      ...inputs.map((n) => h("button", { className: "ic-in", "aria-pressed": String(!!this.held[n]), onclick: () => flip(n) }, `${n} = ${this.held[n] ?? 0}`)),
      ...outputs.map((n) => {
        const mv = this.trial!.pin(n);
        const l = level(n);
        return h("span", { className: `ic-out ${l === 1 ? "hi" : l === 0 ? "lo" : "mid"}` }, `${n} = ${l ?? "?"}`, h("span", { className: "mono small" }, mv == null ? t("floating") : `${(mv / 1000).toFixed(2)} V`));
      }));
    const table = this.table;
    const differs = table && this.truth && JSON.stringify(table) !== JSON.stringify(this.truth);
    return h("div", { className: "ic-pane ic-test" },
      h("div", {},
        h("h3", {}, "Try it"),
        h("p", { className: "muted small" }, inputs.length ? "VCC 5 V, GND 0 V. Click an input to switch it." : "Mark some pins as inputs and outputs on the Package tab to try them here."),
        live,
        this.wave([...inputs, ...outputs]),
        h("p", { className: "muted small" }, "Logic recorder: each step reads the outputs 50 µs after an input changes.")),
      h("div", {},
        h("h3", {}, "Truth table, made for you"),
        inputs.length > 8 ? h("p", { className: "muted small" }, "More than eight inputs: too many rows for a table.") : h("div", { className: "row" },
          h("button", { onclick: () => {
            this.table = this.makeTable(def, inputs, outputs);
            this.show();
          } }, table ? "Make it again" : "Make the table"),
          table ? h("button", { className: "primary", disabled: !differs && !!this.truth, onclick: () => {
            this.truth = table;
            this.show();
          } }, this.truth && !differs ? "Saved as the chip's test" : "Make it the test") : null),
        table ? this.tableEl(table) : this.truth ? this.tableEl(this.truth) : null,
        h("p", { className: "muted small" }, "The table is kept as the chip's test. If you change what is inside and it gives other results, the designer tells you before saving."),
        differs ? h("p", { className: "warning" }, "This differs from the test saved with the chip.") : null),
    );
  }

  /** Remember the levels of this step. */
  private note(): void {
    for (const n of Object.keys(this.trace)) {
      const mv = this.trial!.pin(n);
      this.trace[n].push(mv == null ? null : mv > 3500 ? 1 : mv < 1500 ? 0 : null);
      if (this.trace[n].length > 24) this.trace[n].shift();
    }
  }

  private wave(names: string[]): SVGSVGElement | null {
    if (!names.length) return null;
    const step = 22;
    const row = 26;
    const width = 70 + 24 * step;
    const el = svg("svg", { viewBox: `0 0 ${width} ${names.length * row + 6}`, class: "ic-wave", role: "img", "aria-label": "Logic recorder" });
    names.forEach((n, i) => {
      const y = i * row + 4;
      el.append(svg("text", { x: 0, y: y + 14, "font-size": 11, class: "mono" }, n));
      let d = "";
      this.trace[n]?.forEach((v, k) => {
        const yy = v === 1 ? y + 2 : v === 0 ? y + 18 : y + 10;
        d += `${k ? "L" : "M"}${60 + k * step} ${yy}H${60 + (k + 1) * step}`;
      });
      if (d) el.append(svg("path", { d, fill: "none", stroke: "currentColor", "stroke-width": 1.6, class: "ic-trace" }));
    });
    return el;
  }

  private makeTable(def: PartDef, inputs: string[], outputs: string[]): TruthTable {
    const trial = new PartTrial(def, { vcc: 5000 });
    const rows: string[] = [];
    for (let i = 0; i < 2 ** inputs.length; i++) {
      inputs.forEach((n, k) => trial.drive(n, (i >> k) & 1 ? "high" : "low"));
      trial.run(50);
      rows.push(outputs.map((n) => {
        const mv = trial.pin(n);
        return mv == null ? "x" : mv > 3500 ? "1" : mv < 1500 ? "0" : "x";
      }).join(""));
    }
    return { inputs, outputs, rows };
  }

  private tableEl(table: TruthTable): HTMLElement {
    return h("table", { className: "ic-truth mono" },
      h("thead", {}, h("tr", {}, ...table.inputs.map((n) => h("th", {}, n)), ...table.outputs.map((n) => h("th", { className: "out" }, n)))),
      h("tbody", {}, ...table.rows.map((r, i) => h("tr", {}, ...table.inputs.map((_, k) => h("td", {}, String((i >> k) & 1))), ...[...r].map((c) => h("td", { className: "out" }, c))))));
  }

  // ---- datasheet ----

  private dataTab(): HTMLElement {
    const fam = FAMILIES[this.family];
    const num = (label: string, value: number, set: (v: number) => void, unit: string) => h("label", { className: "row" }, `${t(label)} (${unit})`,
      h("input", { type: "number", step: "any", value: String(value), onchange: (e: Event) => {
        const v = Number((e.target as HTMLInputElement).value);
        if (Number.isFinite(v)) set(v);
      } }));
    const named = this.pins;
    const pick = h("select", { "aria-label": "Pin" }, ...named.map((p) => h("option", { value: p.name }, `${p.no} ${p.name}`)));
    const tip = h("div", { className: "tip ic-tip" });
    const showTip = () => {
      const r = this.rows.find((x) => x.name === pick.value);
      tip.textContent = r ? `${r.name} · ${r.info || t(ROLE_LABEL[r.role])}` : "";
    };
    pick.addEventListener("change", showTip);
    showTip();
    return h("div", { className: "ic-pane ic-data" },
      h("div", {},
        h("h3", {}, "Description"),
        h("textarea", { rows: 4, value: this.description, "aria-label": "Description", onchange: (e: Event) => (this.description = (e.target as HTMLTextAreaElement).value) }),
        h("h3", {}, "Shown when the pointer is on a pin"),
        h("div", { className: "row" }, pick, tip),
        h("p", { className: "muted small" }, "Write what each pin is for on the Package tab."),
        h("h3", {}, "Students"),
        h("label", { className: "row" }, h("input", { type: "checkbox", checked: this.hideInside, onchange: (e: Event) => (this.hideInside = (e.target as HTMLInputElement).checked) }), "Hide what is inside from students"),
        h("p", { className: "muted small" }, "Students cannot open the chip. This is how it starts in a task; teachers can change it for each task.")),
      h("div", {},
        h("h3", {}, "Limits"),
        h("label", { className: "row" }, "Logic family", h("select", { onchange: (e: Event) => {
          this.family = (e.target as HTMLSelectElement).value;
          const f = FAMILIES[this.family];
          this.vcc = [f.vcc[0] / 1000, f.vcc[1] / 1000];
          this.outMa = f.maxMa;
          // The blocks inside follow.
          this.inner.edit("circuit", (p) => {
            for (const x of p.parts) if (this.inner.def(x.type)?.props?.some((q) => q.key === "family")) x.props = { ...x.props, family: this.family };
          });
          this.show();
        } }, ...Object.keys(FAMILIES).map((f) => h("option", { value: f, selected: f === this.family }, f)))),
        num("Lowest VCC", this.vcc[0], (v) => (this.vcc[0] = v), "V"),
        num("Highest VCC", this.vcc[1], (v) => (this.vcc[1] = v), "V"),
        num("Current per output", this.outMa, (v) => (this.outMa = v), "mA"),
        h("dl", { className: "ic-facts" }, h("dt", {}, "Propagation delay"), h("dd", {}, fam ? `${fam.ns} ns` : "—")),
        h("p", { className: "muted small" }, "Going past a limit shows a warning on the bench, as with the built-in parts.")),
    );
  }

  // ---- saving ----

  private save(): void {
    let def: PartDef;
    try {
      def = this.build();
    } catch (err) {
      this.problem = err instanceof Error ? err.message : String(err);
      return this.show();
    }
    // What is inside changed: does it still pass its test?
    if (this.truth && !this.asking) {
      const now = this.makeTable(def, this.truth.inputs.filter((n) => def.pins.some((p) => p.name === n)), this.truth.outputs.filter((n) => def.pins.some((p) => p.name === n)));
      if (JSON.stringify(now) !== JSON.stringify(this.truth)) {
        this.table = now;
        this.asking = true;
        return this.show();
      }
    }
    this.asking = false;
    this.store.saveUserPart(def);
    this.type = def.type;
    this.version = def.version ?? this.version + 1;
    this.onSaved(def);
    this.dialog.close();
  }

  private askTruth(): HTMLElement {
    return h("div", { className: "warning ic-ask" },
      h("span", {}, "What is inside now gives other results than the chip's test."),
      h("button", { onclick: () => {
        this.truth = this.table;
        this.asking = false;
        this.save();
      } }, "Update the test and save"),
      h("button", { onclick: () => {
        this.asking = false;
        this.tab = "test";
        this.show();
      } }, "Show me"));
  }
}
