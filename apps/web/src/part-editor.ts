// Full-screen editor for custom parts: drawing, pins, settings, behaviour.

import { Trial, compile, validatePart, type PartControl, type PartDef, type PartPin, type PartProp, type TrialPin } from "@lioslab/sdk";
import { editorState, makeEditor } from "./code-editor.ts";
import { controlRow } from "./controls.ts";
import { t, tl } from "./lang.ts";
import { confirmDialog } from "./prompt-dialog.ts";
import { codeOf, type Store } from "./store.ts";
import { draw, drawWhole, h, setPixels, setShown, svg } from "./svg.ts";

const TEMPLATES: Record<string, () => PartDef> = {
  "Blank": () => ({
    type: "my-part", name: "My part", category: "Custom", width: 60, height: 40, custom: true,
    pins: [{ name: "VCC", x: 10, y: 40, kind: "vcc" }, { name: "OUT", x: 30, y: 40 }, { name: "GND", x: 50, y: 40, kind: "gnd" }],
    props: [], controls: [],
    svg: `<rect width="60" height="36" rx="3" fill="#334155"/>\n<circle id="led" cx="30" cy="16" r="6" fill="#64748b"/>`,
    logic: `// Blinks OUT once a second.\nconst out = part.pin("OUT");\nlet on = false;\npart.every(500000, () => {\n  on = !on && part.powered();\n  out.drive(on);\n  part.show("led", "fill", on ? "#facc15" : "#64748b");\n});\n`,
  }),
  "Analog sensor": () => ({
    type: "my-sensor", name: "My analog sensor", category: "Custom", width: 60, height: 50, custom: true,
    pins: [{ name: "VCC", x: 10, y: 50, kind: "vcc" }, { name: "AOUT", x: 30, y: 50 }, { name: "GND", x: 50, y: 50, kind: "gnd" }],
    props: [{ key: "gain", label: "Millivolts per unit", type: "number", default: 10 }],
    controls: [{ key: "value", label: "Reading", type: "slider", default: 100, min: 0, max: 300, unit: "" }],
    svg: `<rect width="60" height="46" rx="3" fill="#166534"/>\n<text id="t" x="30" y="26" font-size="12" text-anchor="middle" fill="#fff">-</text>`,
    logic: `const out = part.pin("AOUT");\nfunction update() {\n  const v = part.control("value");\n  if (part.powered()) out.analog(Math.min(v * part.prop("gain"), part.pin("VCC").mv()));\n  else out.release();\n  part.show("t", "text", v);\n}\npart.onControl("value", update);\npart.onPower(update);\n`,
  }),
  "Microphone (real mic)": () => ({
    type: "my-mic", name: "My microphone", category: "Custom", width: 64, height: 84, custom: true,
    pins: [
      { name: "VCC", x: 17, y: 80, kind: "vcc" },
      { name: "GND", x: 27, y: 80, kind: "gnd" },
      { name: "AO", x: 37, y: 80 },
      { name: "DO", x: 47, y: 80 },
    ],
    props: [
      { key: "threshold", label: "DO switches at", type: "number", default: 45, min: 0, max: 100, unit: "%" },
      { key: "gain", label: "Mic gain", type: "number", default: 2, min: 1, max: 10, unit: "×" },
    ],
    controls: [{ key: "level", label: "Loudness", type: "slider", default: 5, min: 0, max: 100, step: 1, unit: "%" }],
    svg: `<rect x="2" y="6" width="60" height="74" rx="4" fill="#3b2366" stroke="#0004"/>\n<circle id="ring" cx="32" cy="26" r="14" fill="#b8bec5" stroke="#7f8790" stroke-width="2"/>\n<circle cx="32" cy="26" r="10" fill="#1f2328"/>\n<rect x="10" y="48" width="44" height="6" rx="2" fill="#1f2328"/>\n<rect id="bar" x="10" y="48" width="4" height="6" rx="2" fill="#22c55e"/>\n<circle id="led" cx="50" cy="64" r="3" fill="#311"/>\n<text x="26" y="66" font-size="6" text-anchor="middle" fill="#d8d4f2">MIC</text>`,
    logic: `// Works with real browser microphone (click "Use real microphone" in Inspector).\nfunction update() {\n  const powered = part.powered(2200);\n  const lvl = Math.max(0, Math.min(100, part.control("level")));\n  const on = powered && lvl >= part.prop("threshold");\n  if (powered) {\n    part.pin("AO").analog(part.pin("VCC").mv() * (lvl / 100), 1000);\n    part.pin("DO").drive(on ? 0 : 1);\n  } else {\n    part.pin("AO").release();\n    part.pin("DO").release();\n  }\n  part.show("bar", "width", Math.round(44 * (lvl / 100)));\n  part.show("bar", "fill", on ? "#ef4444" : "#22c55e");\n  part.show("led", "fill", on ? "#3f3" : "#311");\n  part.show("ring", "stroke", on ? "#ef4444" : "#22c55e");\n}\npart.onControl("level", update);\npart.onPower(update);\npart.pin("VCC").onVoltage(update);\n`,
  }),
  "I²C device": () => ({
    type: "my-i2c", name: "My I²C device", category: "Custom", width: 60, height: 50, custom: true,
    pins: [{ name: "VCC", x: 15, y: 50, kind: "vcc" }, { name: "GND", x: 25, y: 50, kind: "gnd" }, { name: "SCL", x: 35, y: 50 }, { name: "SDA", x: 45, y: 50 }],
    props: [{ key: "address", label: "Address", type: "text", default: "0x42" }],
    controls: [{ key: "value", label: "Register 0", type: "slider", default: 7, min: 0, max: 255 }],
    svg: `<rect width="60" height="46" rx="3" fill="#1e3a8a"/>\n<text id="t" x="30" y="24" font-size="9" text-anchor="middle" fill="#fff">I2C</text>`,
    logic: `// 16 registers; the first byte written selects one.\nconst regs = new Uint8Array(16);\nlet reg = 0, first = true;\npart.i2c({\n  sda: "SDA", scl: "SCL",\n  address: Number(part.prop("address")),\n  onStart(read) { if (!read) first = true; },\n  onWrite(byte) {\n    if (first) reg = byte & 15; else regs[reg++ & 15] = byte;\n    first = false;\n    part.show("t", "text", "reg " + reg);\n  },\n  onRead() {\n    const r = reg++ & 15;\n    return r === 0 ? part.control("value") : regs[r];\n  },\n});\n`,
  }),
  "SPI device": () => ({
    type: "my-spi", name: "My SPI device", category: "Custom", width: 70, height: 50, custom: true,
    pins: ["VCC", "GND", "CS", "CLK", "MOSI", "MISO"].map((name, i): PartPin => ({ name, x: 10 + i * 10, y: 50, ...(i === 0 ? { kind: "vcc" as const } : i === 1 ? { kind: "gnd" as const } : {}) })),
    props: [], controls: [],
    svg: `<rect width="70" height="46" rx="3" fill="#581c87"/>\n<text id="t" x="35" y="24" font-size="9" text-anchor="middle" fill="#fff">SPI</text>`,
    logic: `let last = 0;\npart.spi({\n  clk: "CLK", mosi: "MOSI", miso: "MISO", cs: "CS", mode: 0,\n  onSelect(on) { if (on) last = 0; },\n  onByte(byte) {\n    const reply = last;      // echo the previous byte\n    last = byte;\n    part.show("t", "text", "0x" + byte.toString(16));\n    return reply;\n  },\n});\n`,
  }),
  "UART device": () => ({
    type: "my-uart", name: "My serial device", category: "Custom", width: 60, height: 40, custom: true,
    pins: [{ name: "VCC", x: 15, y: 40, kind: "vcc" }, { name: "GND", x: 25, y: 40, kind: "gnd" }, { name: "RX", x: 35, y: 40 }, { name: "TX", x: 45, y: 40 }],
    props: [{ key: "baud", label: "Baud rate", type: "number", default: 9600 }], controls: [],
    svg: `<rect width="60" height="36" rx="3" fill="#7c2d12"/>\n<text x="30" y="22" font-size="10" text-anchor="middle" fill="#fff">UART</text>`,
    logic: `// Answers every line with OK.\nlet line = "";\nconst port = part.uart({\n  rx: "RX", tx: "TX", baud: part.prop("baud"),\n  onByte(b) {\n    if (b === 10) { part.log("got " + line); port.send("OK\\r\\n"); line = ""; }\n    else if (b !== 13) line += String.fromCharCode(b);\n  },\n});\n`,
  }),
  "Display": () => ({
    type: "my-display", name: "My display", category: "Custom", width: 80, height: 70, custom: true,
    pins: [{ name: "VCC", x: 20, y: 70, kind: "vcc" }, { name: "GND", x: 30, y: 70, kind: "gnd" }, { name: "SCL", x: 50, y: 70 }, { name: "SDA", x: 60, y: 70 }],
    props: [], controls: [],
    svg: `<rect width="80" height="66" rx="3" fill="#1e293b"/>\n<image id="px" x="8" y="6" width="64" height="48" style="image-rendering:pixelated"/>`,
    logic: `// 16 x 12 pixels. Write a position, then RGB332 colours.\nconst W = 16, H = 12;\nconst rgba = new Uint8ClampedArray(W * H * 4).fill(255);\nlet at = 0, first = true, dirty = true;\npart.i2c({\n  sda: "SDA", scl: "SCL", address: 0x30,\n  onStart() { first = true; },\n  onWrite(b) {\n    if (first) at = b;\n    else rgba.set([b & 0xe0, (b << 3) & 0xe0, (b << 6) & 0xc0], (at++ % (W * H)) * 4);\n    first = false;\n    dirty = true;\n  },\n});\npart.onFrame(() => {\n  if (dirty) part.pixels("px", W, H, rgba);\n  dirty = false;\n});\n`,
  }),
  "Motor": () => ({
    type: "my-motor", name: "My motor", category: "Custom", width: 60, height: 60, custom: true,
    pins: [{ name: "+", x: 20, y: 60 }, { name: "-", x: 40, y: 60 }],
    props: [{ key: "ohms", label: "Winding", type: "number", default: 60, unit: "Ω" }], controls: [],
    svg: `<circle cx="30" cy="28" r="26" fill="#94a3b8"/>\n<g id="rotor"><path d="M30 8V48M10 28H50" stroke="#1e293b" stroke-width="4"/></g>`,
    logic: `// Turns with the current through its winding.\nconst coil = part.resistor("+", "-", part.prop("ohms"));\nlet angle = 0;\npart.onFrame((us) => {\n  angle = (angle + coil.average() * us * 6e-5) % 360;\n  part.show("rotor", "transform", \`rotate(\${angle.toFixed(1)} 30 28)\`);\n});\n`,
  }),
  "Built-in part, changed": () => ({
    type: "my-button", name: "My button", category: "Custom", width: 60, height: 40, custom: true,
    pins: [{ name: "1a", x: 0, y: 10 }, { name: "1b", x: 60, y: 10 }, { name: "2a", x: 0, y: 30 }, { name: "2b", x: 60, y: 30 }],
    props: [], controls: [{ key: "press", label: "Press", type: "button", default: 0, hotkey: "b" }],
    svg: `<rect width="60" height="40" rx="6" fill="#7c3aed"/>\n<circle id="cap" data-control="press" cx="30" cy="20" r="11" fill="#fff"/>\n<text id="n" x="50" y="36" font-size="7" text-anchor="end" fill="#fff">0</text>`,
    logic: `// All of the push button, and a counter.\npart.use("button");\nlet n = 0;\npart.onControl("press", (v) => {\n  if (v) part.show("n", "text", ++n);\n});\n`,
  }),
};

const API = `part.pin(name)
  .read()            0 or 1
  .mv()              millivolts
  .duty()            share of time it is high, 0..1
  .drive(0|1)        push the pin
  .analog(mv, ohms, maxMa)  voltage source
  .pull("up", ohms)  or "down", null
  .release()         high impedance
  .onEdge((level, us) => …)
  .onVoltage(mv => …)
part.prop(key)       a setting
part.control(key)    a control's value
part.onControl(key, v => …)
part.now()           virtual µs
part.after(us, fn)   part.every(us, fn)
part.onFrame(us => …)
part.resistor(a, b, ohms)  .set() .current()
part.switch(a, b, closed)  .set()
part.capacitor(a, b, farads)  .mv()
part.inductor(a, b, henries, ohms)  .current()
part.diode(a, k, {vf, rs}) .average()
part.i2c({sda, scl, address,
  onStart, onWrite, onRead, onStop})
part.spi({clk, mosi, miso, cs, mode,
  onSelect, onByte, reply})
part.uart({rx, tx, baud, onByte}) .send()
part.use(type)       act like a built-in part too
part.keep(get, set)  variables to restore on Back
part.powered(minMv)  part.onPower(on => …)
part.show(id, attribute, value)
part.state(key, value)  what tests read
part.pixels(id, w, h, rgba)
part.tone(hz)   part.log(text)
part.warn(text | null)`;

async function mayRun(def: PartDef): Promise<boolean> {
  if (!codeOf(def).length) return true;
  return confirmDialog({
    title: t("Import custom part"),
    message: t("\"{0}\" contains code that will run in this page's simulator. Import it only if you trust where it came from.", def.name),
    confirmLabel: t("Import"),
  });
}

export class PartEditor {
  onSaved: (def: PartDef) => void = () => {};
  private readonly dialog: HTMLDialogElement;
  private readonly store: Store;
  private def: PartDef = TEMPLATES["Blank"]();
  private originalType = "";
  private error = h("p", { className: "warning", hidden: true });
  private preview = svg("svg", { class: "preview" });
  private readonly trial = new Trial();
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private arts = new Map<string, SVGGElement>();
  /** How the pins are held, where not as usual, and where controls are. */
  private held: Record<string, TrialPin> = {};
  private controls: Record<string, number> = {};
  private supply = "5000";
  private readonly volts = new Map<string, HTMLElement>();
  private readonly trialHost = h("section", { className: "trial" });
  private readonly problem = h("p", { className: "warning", hidden: true });
  private readonly clock = h("span", { className: "muted mono" });
  private readonly logOut = h("pre", { className: "mono", "aria-label": "Log" });
  private readonly busHost = h("div");
  private readonly busOut = h("pre", { className: "mono", "aria-label": "Answers" });

  constructor(store: Store) {
    this.store = store;
    this.dialog = h("dialog", { className: "editor" });
    this.dialog.addEventListener("close", () => this.trial.stop());
    document.body.append(this.dialog);
    this.trial.onMessage = (m) => {
      if (m.t === "error") return this.say(m.message);
      if (m.t === "started") return this.showBuses(m.buses);
      if (m.t === "reply") {
        this.busOut.textContent += `${m.reply.map((b) => (b === null ? t("no answer") : b.toString(16).padStart(2, "0"))).join(" ") || t("written")}\n`;
        this.busOut.scrollTop = this.busOut.scrollHeight;
        return;
      }
      const u = m.update;
      for (const [id, state] of Object.entries(u.shown)) {
        const art = this.arts.get(id);
        if (art) for (const [k, v] of Object.entries(state)) setShown(art, k, v);
      }
      for (const px of u.pixels) {
        const art = this.arts.get(px.part);
        if (art) setPixels(art, px.id, px.width, px.height, px.rgba);
      }
      for (const [pin, mv] of Object.entries(u.volts)) {
        const out = pin.startsWith("part.") ? this.volts.get(pin.slice(5)) : undefined;
        if (out) out.textContent = mv === null ? t("floating") : `${(mv / 1000).toFixed(2)} V`;
      }
      for (const [id, w] of Object.entries(u.warnings)) if (id === "part") this.say(tl(w ?? ""));
      for (const l of u.logs) this.log(l.part === "part" ? l.text : `${l.part}: ${l.text}`);
      if (u.received.length) this.log(t("sent on its serial line: {0}", new TextDecoder().decode(Uint8Array.from(u.received)).trimEnd()));
      this.clock.textContent = `${(m.timeUs / 1e6).toFixed(1)} s`;
    };
  }

  private begin(): void {
    this.held = {};
    this.controls = {};
    this.supply = "5000";
  }

  openNew(): void {
    this.begin();
    this.originalType = "";
    this.def = TEMPLATES["Blank"]();
    this.render();
    this.dialog.showModal();
  }

  /** Edit a custom part, or a copy of a built-in one. */
  open(def: PartDef): void {
    const { setup, ...data } = structuredClone({ ...def, setup: undefined });
    void setup;
    this.begin();
    this.def = { ...data, custom: true };
    this.originalType = def.custom ? def.type : "";
    if (!def.custom) {
      this.def.type = `my-${def.type}`;
      this.def.name = `My ${def.name}`;
      this.def.category = "Custom";
      this.def.logic = `// Everything the built-in part does. Add to it here, or replace it.\npart.use("${def.type}");\n`;
    }
    this.render();
    this.dialog.showModal();
  }

  async importFile(file: File): Promise<void> {
    const def = validatePart(JSON.parse(await file.text()));
    if (!await mayRun(def)) return;
    this.store.saveUserPart(def);
    this.onSaved(def);
  }

  private fail(err: unknown): void {
    this.error.textContent = err instanceof Error ? err.message : String(err);
    this.error.hidden = false;
  }

  // ---- trying it ----

  private say(text: string): void {
    this.problem.textContent = text;
    this.problem.hidden = !text;
  }

  private log(text: string): void {
    const lines = `${this.logOut.textContent}${text}\n`.split("\n");
    this.logOut.textContent = lines.slice(-60).join("\n");
    this.logOut.scrollTop = this.logOut.scrollHeight;
  }

  /** Run the part again, a moment after the last change. */
  private restart(soon = 350): void {
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      if (!this.dialog.open) return;
      let def: PartDef;
      try {
        def = this.checked();
      } catch (err) {
        return this.say(err instanceof Error ? err.message : String(err));
      }
      this.say("");
      this.logOut.textContent = "";
      this.drawPreview();
      const keys = new Set((def.controls ?? []).map((c) => c.key));
      this.trial.start({
        def, pins: this.held, controls: Object.fromEntries(Object.entries(this.controls).filter(([k]) => keys.has(k))),
        options: { vcc: Number(this.supply) || 5000, powered: this.supply !== "0", customParts: [...this.store.project.customParts, ...this.store.userParts].filter((d) => d.type !== def.type) },
      });
    }, soon);
  }

  private turn(key: string, value: number): void {
    this.controls[key] = value;
    this.trial.send({ t: "control", key, value });
  }

  private renderTrial(): void {
    const d = this.def;
    this.volts.clear();
    const pins = d.pins.filter((p) => !p.hidden && p.name).map((p) => {
      const out = h("output", { className: "mono small" });
      this.volts.set(p.name, out);
      const hold = p.kind === "vcc" || p.kind === "gnd" ? h("span", { className: "muted small" }, p.kind === "vcc" ? "supply" : "ground")
        : h("select", { "aria-label": t("Pin {0}", p.name), onchange: (e: Event) => {
            const v = (e.target as HTMLSelectElement).value as TrialPin | "";
            if (v) {
              this.held[p.name] = v;
              this.trial.send({ t: "drive", pin: p.name, to: v });
            } else {
              delete this.held[p.name];
              this.restart(0);
            }
          } }, ...["", "open", "low", "high", "pull-up", "pull-down"].map((o) => h("option", { value: o, selected: o === (this.held[p.name] ?? "") }, o || "as usual")));
      return [h("span", { className: "mono small" }, p.name), hold, out];
    });
    this.trialHost.replaceChildren(
      h("h3", {}, "Try it"),
      h("div", { className: "bar" },
        h("label", { className: "row" }, "Supply", h("select", { "aria-label": "Supply", onchange: (e: Event) => {
          this.supply = (e.target as HTMLSelectElement).value;
          this.restart(0);
        } }, ...[["5000", "5 V"], ["3300", "3.3 V"], ["0", "off"]].map(([v, n]) => h("option", { value: v, selected: v === this.supply }, n)))),
        h("button", { onclick: () => this.restart(0) }, "Restart"), this.clock),
      this.problem,
      ...(d.controls ?? []).filter((c) => c.key && c.label).map((c) => controlRow(c, c.label, this.controls[c.key] ?? c.default ?? 0, (v) => this.turn(c.key, v))),
      h("div", { className: "pins" }, ...pins.flat()),
      this.busHost, this.logOut,
    );
  }

  private showBuses(b: { i2c: number[]; spi: boolean; uart: boolean }): void {
    const kinds = [...(b.i2c.length ? ["i2c"] : []), ...(b.spi ? ["spi"] : []), ...(b.uart ? ["uart"] : [])];
    const key = JSON.stringify(b);
    if (this.busHost.dataset.key === key) return;
    this.busHost.dataset.key = key;
    this.busHost.replaceChildren();
    if (!kinds.length) return;
    const bytes = (text: string) => {
      const out = text.trim().split(/[\s,]+/).filter(Boolean).map((x) => parseInt(x.replace(/^0x/i, ""), 16));
      if (out.some((x) => !(x >= 0 && x <= 255))) throw new Error(t("write bytes in hex, as in 01 ff"));
      return out;
    };
    const row = (kind: string): HTMLElement => {
      const address = h("input", { value: `0x${(b.i2c[0] ?? 0).toString(16)}`, "aria-label": "I²C address", size: 5 });
      const data = h("input", { placeholder: kind === "uart" ? "text" : "hex bytes", "aria-label": `${kind} data` });
      const count = h("input", { type: "number", min: 0, max: 64, value: "0", "aria-label": "Bytes to read" });
      const go = () => {
        try {
          if (kind === "i2c") this.trial.send({ t: "i2c", address: Number(address.value), write: bytes(data.value), read: Math.max(0, Math.min(64, Number(count.value))) });
          else if (kind === "spi") this.trial.send({ t: "spi", data: bytes(data.value) });
          else this.trial.send({ t: "uart", data: [...new TextEncoder().encode(`${data.value}\n`)] });
        } catch (err) {
          this.say(err instanceof Error ? err.message : String(err));
        }
      };
      data.addEventListener("keydown", (e) => {
        if (e.key === "Enter") go();
      });
      return h("div", { className: "bar" },
        h("span", { className: "mono small" }, { i2c: "I²C", spi: "SPI", uart: "Serial" }[kind]!),
        ...(kind === "i2c" ? [address] : []), data,
        ...(kind === "i2c" ? [h("label", { className: "row small" }, "read", count)] : []),
        h("button", { onclick: go }, "Send"));
    };
    this.busHost.replaceChildren(h("h3", {}, "Bus"), ...kinds.map(row), this.busOut);
  }

  private text(label: string, value: string, set: (v: string) => void, extra: Record<string, unknown> = {}): HTMLElement {
    return h("label", { className: "row" }, label, h("input", { value, ...extra, onchange: (e: Event) => set((e.target as HTMLInputElement).value) }));
  }

  private area(value: string, language: "js" | "svg", label: string, set: (v: string) => void): HTMLElement {
    const host = h("div", { className: "code-host" });
    makeEditor(host, editorState(value, { language, label, onChange: set }));
    return host;
  }

  private table<T extends object>(title: string, rows: T[], columns: { key: keyof T & string; label: string; type?: string; options?: string[] }[], make: () => T, after: () => void): HTMLElement {
    const body = h("tbody");
    const fill = () => {
      body.replaceChildren(...rows.map((r, i) => h("tr", {},
        ...columns.map((c) => {
          const v = r[c.key];
          const set = (x: unknown) => {
            if (x === "" || x === undefined) delete r[c.key];
            else (r as Record<string, unknown>)[c.key] = x;
            after();
          };
          return h("td", {}, c.options
            ? h("select", { "aria-label": c.label, onchange: (e: Event) => set((e.target as HTMLSelectElement).value) }, ...c.options.map((o) => h("option", { value: o, selected: o === (v ?? "") }, o || "-")))
            : h("input", {
                "aria-label": c.label, type: c.type ?? "text", step: "any", value: v === undefined ? "" : String(v),
                onchange: (e: Event) => {
                  const v = (e.target as HTMLInputElement).value;
                  set(c.type === "number" ? (v === "" ? undefined : Number(v)) : c.key === "options" ? v.split(",").map((s) => s.trim()).filter(Boolean) : c.key === "default" && v !== "" && Number.isFinite(Number(v)) && (r as unknown as PartProp).type === "number" ? Number(v) : c.key === "default" && (r as unknown as PartProp).type === "bool" ? v === "true" : v);
                },
              }));
        }),
        h("td", {}, h("button", { className: "icon", "data-icon": "x", title: "Remove", "aria-label": "Remove", onclick: () => { rows.splice(i, 1); fill(); after(); } })),
      )));
    };
    fill();
    return h("section", {},
      h("h3", {}, title),
      h("table", { className: "grid" }, h("thead", {}, h("tr", {}, ...columns.map((c) => h("th", {}, c.label)), h("th"))), body),
      h("button", { onclick: () => { rows.push(make()); fill(); after(); } }, "Add"),
    );
  }

  private render(): void {
    const d = this.def;
    d.props ??= [];
    d.controls ??= [];
    this.error.hidden = true;
    const redraw = () => {
      this.drawPreview();
      this.restart();
    };
    const changed = () => {
      this.renderTrial();
      redraw();
    };
    this.busHost.dataset.key = "";
    this.busOut.textContent = "";
    const pinTable = h("div");
    const pins = () => pinTable.replaceChildren(this.table<PartPin>("Pins", d.pins,
      [{ key: "name", label: "Name" }, { key: "x", label: "X", type: "number" }, { key: "y", label: "Y", type: "number" }, { key: "kind", label: "Kind", options: ["", "io", "vcc", "gnd"] }, { key: "info", label: "What it is for" }],
      () => ({ name: `P${d.pins.length + 1}`, x: 10 * (d.pins.length + 1), y: d.height }), changed));
    pins();
    this.pinsChanged = pins;
    const templates = h("select", {
      "aria-label": "Template",
      onchange: (e: Event) => {
        const name = (e.target as HTMLSelectElement).value;
        if (!TEMPLATES[name]) return;
        this.begin();
        this.def = TEMPLATES[name]();
        this.render();
      },
    }, h("option", { value: "" }, "Start from…"), ...Object.keys(TEMPLATES).map((name) => h("option", { value: name }, name)));
    const importInput = h("input", {
      type: "file", accept: ".json", hidden: true,
      onchange: async () => {
        const f = importInput.files?.[0];
        if (!f) return;
        try {
          const def = validatePart(JSON.parse(await f.text()));
          if (!await mayRun(def)) return;
          this.begin();
          this.def = def;
          this.originalType = "";
          this.render();
        } catch (err) {
          this.fail(err);
        }
      },
    });
    const num = (label: string, key: "width" | "height") => this.text(label, String(d[key]), (v) => {
      d[key] = Math.max(10, Math.min(1000, Number(v) || 10));
      redraw();
    }, { type: "number", min: 10, max: 1000 });

    this.dialog.replaceChildren(
      h("header", {},
        h("h2", {}, this.originalType ? "Edit part" : "New part"), templates,
        h("span", { className: "spacer" }),
        importInput,
        h("button", { onclick: () => importInput.click() }, "Open file"),
        h("button", { onclick: () => this.exportFile() }, "Save file"),
        this.originalType && this.store.userParts.some((p) => p.type === this.originalType)
          ? h("button", {
              className: "danger",
              "data-icon": "trash",
              onclick: async () => {
                if (!await confirmDialog({ title: t("Delete part"), message: t('Delete "{0}" from your parts?', d.name), confirmLabel: t("Delete"), danger: true })) return;
                this.store.deleteUserPart(this.originalType);
                this.dialog.close();
              },
            }, "Delete from library") : null,
        h("button", { onclick: () => this.dialog.close() }, "Cancel"),
        h("button", { className: "primary", onclick: () => this.save() }, "Save part"),
      ),
      this.error,
      h("div", { className: "columns" },
        h("div", { className: "col" },
          h("section", {}, h("h3", {}, "Part"),
            this.text("Name", d.name, (v) => void (d.name = v)),
            this.text("Description", d.description ?? "", (v) => void (d.description = v || undefined)),
            this.text("Type id", d.type, (v) => void (d.type = v), { pattern: "[a-z0-9][a-z0-9-]*", title: "lowercase letters, digits and dashes" }),
            num("Width", "width"), num("Height", "height"),
            d.circuit ? h("p", { className: "muted small" }, t("Made of {0} parts; take it apart on the bench to change them.", d.circuit.parts.length)) : null,
          ),
          h("section", {}, h("h3", {}, "Preview"), h("p", { className: "muted small" }, "Drag the pins to place them."), this.preview),
          this.trialHost,
          pinTable,
        ),
        h("div", { className: "col" },
          h("section", {}, h("h3", {}, "Drawing (SVG)"),
            h("p", { className: "muted small" }, "Give elements an id to change them with part.show. data-control=\"key\" makes one operate a control."),
            this.area(d.svg, "svg", "Drawing", (v) => { d.svg = v; redraw(); })),
          this.table<PartProp>("Settings", d.props,
            [{ key: "key", label: "Key" }, { key: "label", label: "Label" }, { key: "type", label: "Type", options: ["number", "text", "color", "bool", "select"] }, { key: "default", label: "Default" }, { key: "options", label: "Options" }, { key: "min", label: "Min", type: "number" }, { key: "max", label: "Max", type: "number" }, { key: "unit", label: "Unit" }],
            () => ({ key: `setting${d.props!.length + 1}`, label: "Setting", type: "number", default: 0 }), redraw),
          this.table<PartControl>("Controls", d.controls,
            [{ key: "key", label: "Key" }, { key: "label", label: "Label" }, { key: "type", label: "Type", options: ["button", "toggle", "slider"] }, { key: "default", label: "Default", type: "number" }, { key: "min", label: "Min", type: "number" }, { key: "max", label: "Max", type: "number" }, { key: "step", label: "Step", type: "number" }, { key: "unit", label: "Unit" }, { key: "hotkey", label: "Key" }],
            () => ({ key: `control${d.controls!.length + 1}`, label: "Control", type: "slider", default: 0, min: 0, max: 100 }), changed),
        ),
        h("div", { className: "col wide" },
          h("section", { className: "grow" }, h("h3", {}, "Behaviour (JavaScript)"), this.area(d.logic ?? "", "js", "Behaviour", (v) => {
            d.logic = v;
            this.restart();
          })),
          h("details", {}, h("summary", {}, "API reference"), h("pre", { className: "api" }, API)),
        ),
      ),
    );
    this.renderTrial();
    redraw();
  }

  private pinsChanged: () => void = () => {};

  private drawPreview(): void {
    const d = this.def;
    this.preview.setAttribute("viewBox", `-15 -15 ${d.width + 30} ${d.height + 30}`);
    const props = Object.fromEntries((d.props ?? []).map((p) => [p.key, p.default]));
    this.preview.replaceChildren();
    this.arts.clear();
    try {
      this.preview.append(drawWhole(d, props, "part", (t) => this.store.def(t), this.arts, "preview"));
      for (const [id, art] of this.arts) this.bindControls(id, art, id === "part" ? d : null);
      this.error.hidden = true;
    } catch (err) {
      this.fail(t("Drawing: {0}", err instanceof Error ? err.message : err));
    }
    this.preview.append(svg("rect", { width: d.width, height: d.height, class: "outline" }));
    for (const p of d.pins) {
      const dot = svg("circle", { cx: p.x, cy: p.y, r: 3.2, class: `pin dot ${p.kind ?? "io"}` });
      const name = svg("text", { x: p.x, y: p.y - 5, class: "pin-name" }, p.name);
      dot.addEventListener("pointerdown", (ev) => {
        dot.setPointerCapture(ev.pointerId);
        const move = (e: PointerEvent) => {
          const m = this.preview.getScreenCTM();
          if (!m) return;
          const w = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
          p.x = Math.round(w.x / 5) * 5;
          p.y = Math.round(w.y / 5) * 5;
          dot.setAttribute("cx", String(p.x));
          dot.setAttribute("cy", String(p.y));
          name.setAttribute("x", String(p.x));
          name.setAttribute("y", String(p.y - 5));
        };
        dot.addEventListener("pointermove", move);
        dot.addEventListener("pointerup", () => {
          dot.removeEventListener("pointermove", move);
          this.pinsChanged();
        }, { once: true });
      });
      this.preview.append(dot, name);
    }
  }

  private bindControls(id: string, art: SVGGElement, def: PartDef | null): void {
    for (const el of art.querySelectorAll<SVGElement>("[data-control]")) {
      const key = el.getAttribute("data-control")!;
      const c = def?.controls?.find((x) => x.key === key);
      if (def && (!c || c.type === "slider")) continue;
      const set = (v: number) => (def ? this.turn(key, v) : this.trial.send({ t: "control", key, value: v, id }));
      el.classList.add("control");
      el.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        if (c?.type === "toggle") return set(this.controls[key] ?? c.default ? 0 : 1);
        set(1);
        window.addEventListener("pointerup", () => set(0), { once: true });
      });
    }
  }

  private checked(): PartDef {
    const def = validatePart(structuredClone(this.def));
    draw(def.svg, {}, "check");
    // Parse only; it runs in the simulator's worker.
    if (def.logic) compile(def.logic);
    return def;
  }

  private exportFile(): void {
    try {
      const def = this.checked();
      const a = h("a", { href: URL.createObjectURL(new Blob([JSON.stringify(def, null, 2)], { type: "application/json" })), download: `${def.type}.part.json` });
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (err) {
      this.fail(err);
    }
  }

  private save(): void {
    try {
      const def = this.checked();
      const clash = this.store.def(def.type);
      if (clash && !clash.custom) throw new Error(t("\"{0}\" is a built-in part; choose another type id", def.type));
      if (clash && this.originalType !== def.type) throw new Error(t("you already have a part with type id \"{0}\"", def.type));
      this.store.saveUserPart(def);
      this.dialog.close();
      this.onSaved(def);
    } catch (err) {
      this.fail(err);
    }
  }
}
