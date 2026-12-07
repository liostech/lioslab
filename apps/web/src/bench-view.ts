// The bench: board, parts and wires as one SVG you can pan, zoom and edit.

import {
  BOARDS, LIBRARY, boardsOf, commitOrthogonalClick, dragOrthogonalSegment, finishOrthogonalWire,
  nearestSegment, orthogonalPath, pinSpot, plugged, previewOrthogonal, propsOf, routeOrthogonal, seat, segmentAxis,
  segmentsOf, tagPlace, type BenchUpdate, type BoardDef, type BoardInstance, type Flow, type PartDef, type PartInstance,
  type PartPin, type Pt, type Rect, type WireSegment,
} from "@lioslab/sdk";
import type { Store } from "./store.ts";
import { t as say, tl } from "./lang.ts";
import { draw, placement, setPixels, setShown, svg } from "./svg.ts";

export type Selection = { kind: "part"; id: string } | { kind: "wire"; index: number } | { kind: "board"; id?: string } | { kind: "group" } | null;

const WIRE_COLORS = ["#3b82f6", "#22c55e", "#eab308", "#a855f7", "#f97316", "#14b8a6", "#ec4899"];
const GRID = 10;
const snap = (v: number) => Math.round(v / GRID) * GRID;
const boundsOf = (pos: { x: number; y: number; rotate?: number }, size: { width: number; height: number }) => {
  const cx = pos.x + size.width / 2;
  const cy = pos.y + size.height / 2;
  const turned = ((pos.rotate ?? 0) % 180) !== 0;
  const w = turned ? size.height : size.width;
  const h = turned ? size.width : size.height;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
};

interface Placed {
  g: SVGGElement;
  art: SVGGElement;
  badge: SVGGElement;
}

export class BenchView {
  selection: Selection = null;
  showLevels = false;
  onSelect: (s: Selection) => void = () => {};
  /** Called whenever pan, zoom, resize, or drag moves items on the stage. */
  onViewChange: () => void = () => {};
  /** A wire was begun, or is no more. */
  onWiring: (from: string | null) => void = () => {};
  onControl: (part: string, key: string, value: number) => void = () => {};
  readonly warnings = new Map<string, string>();
  /** Terminal → millivolts, null while floating. */
  readonly volts = new Map<string, number | null>();
  /** Part → current through each of its elements. */
  readonly amps = new Map<string, Flow[]>();
  /** Parts selected together. */
  readonly group = new Set<string>();
  /** Latest control values, so the inspector and the drawing agree. */
  readonly controls = new Map<string, number>();

  private readonly root: SVGSVGElement;
  private readonly world = svg("g");
  private readonly boardLayer = svg("g");
  private readonly partLayer = svg("g");
  private readonly wireLayer = svg("g");
  private readonly overlay = svg("g");
  private readonly tip: HTMLElement;
  private readonly store: Store;
  private placed = new Map<string, Placed>();
  private shown = new Map<string, Record<string, string | number>>();
  private pixels = new Map<string, BenchUpdate["pixels"][number]>();
  private pan = { x: 20, y: 20, k: 1.3 };
  private autoFitted = true;
  private lastSize = { w: 0, h: 0 };
  private resizeRaf = 0;
  private pendingFrom: string | null = null;
  private pendingVia: Pt[] = [];
  private pendingFlip = false;
  private pendingHoverPin: string | null = null;
  private canvasDown: { id: number; x: number; y: number; moved: boolean } | null = null;
  private pointers = new Map<number, { x: number; y: number }>();
  private nextColor = 0;
  private vcc = 3300;
  private activeBoardId = "board";
  private boardNodes = new Map<string, SVGGElement>();
  private panRaf = 0;
  private wireRaf = 0;
  private pendingWirePt: { x: number; y: number } | null = null;
  private pendingWireRaf = 0;
  private clipboard: { parts: PartInstance[]; wires: { from: string; to: string; color?: string; via?: { x: number; y: number }[] }[] } | null = null;
  private pasteBump = 0;

  /** In place of a board: the frame of a chip, its pins on the edge. */
  private readonly frame: BoardDef | null;
  /** To look at, not to change. */
  readonly readOnly: boolean;
  private _locked = false;
  /** Called when the user attempts to move, wire, or edit while the simulation is running. */
  onEditBlocked: () => void = () => {};

  get locked(): boolean {
    return this._locked;
  }

  /** True when structural/layout edits are disallowed (either permanent readOnly or running simulation). */
  get editLocked(): boolean {
    return this.readOnly || this._locked;
  }

  /** Lock or unlock circuit/layout editing while simulation runs (live part controls & selection stay active). */
  setLocked(locked: boolean): void {
    if (this._locked === locked) return;
    this._locked = locked;
    this.root.classList.toggle("locked", locked);
    if (locked && this.pendingFrom) this.cancelWire();
    this.drawWires();
  }

  private blockIfLocked(): boolean {
    if (this.readOnly) return true;
    if (this._locked) {
      this.onEditBlocked();
      return true;
    }
    return false;
  }

  constructor(host: HTMLElement, store: Store, opts: { frame?: BoardDef; readOnly?: boolean } = {}) {
    this.store = store;
    this.frame = opts.frame ?? null;
    this.readOnly = !!opts.readOnly;
    this.root = svg("svg", { class: "bench", tabindex: 0, role: "application", "aria-label": say("Bench") });
    const pattern = svg("pattern", { id: "grid", width: 10, height: 10, patternUnits: "userSpaceOnUse" },
      svg("circle", { cx: 0, cy: 0, r: 0.6, class: "grid-dot" }));
    this.root.append(svg("defs", {}, pattern), this.world);
    this.world.append(
      svg("rect", { x: -5000, y: -5000, width: 10000, height: 10000, fill: "url(#grid)", class: "backdrop" }),
      this.boardLayer, this.partLayer, this.wireLayer, this.overlay,
    );
    this.tip = document.createElement("div");
    this.tip.className = "tip";
    this.tip.hidden = true;
    host.append(this.root, this.tip);
    this.bindCanvas();
    this.applyPan();
    this.rebuild();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (!rect || rect.width < 10 || rect.height < 10) return;
        const dw = Math.abs(rect.width - this.lastSize.w);
        const dh = Math.abs(rect.height - this.lastSize.h);
        if (dw < 8 && dh < 8) return;
        this.lastSize = { w: rect.width, h: rect.height };
        if (this.resizeRaf) cancelAnimationFrame(this.resizeRaf);
        this.resizeRaf = requestAnimationFrame(() => {
          this.resizeRaf = 0;
          if (this.autoFitted) this.fit();
        });
      });
      ro.observe(host);
    }
  }

  // ---- geometry ----

  setActiveBoard(id: string): void {
    this.activeBoardId = id;
    this.mark();
  }

  private boardList(): { inst: BoardInstance; def: BoardDef }[] {
    if (this.frame) {
      const pos = this.store.project.boardPos ?? { x: 320, y: 60 };
      return [{ inst: { id: "board", board: this.frame.id, x: pos.x, y: pos.y }, def: this.frame }];
    }
    return boardsOf(this.store.project).map((inst) => ({ inst, def: BOARDS[inst.board] }));
  }

  private boardById(id: string): { inst: BoardInstance; def: BoardDef } | undefined {
    return this.boardList().find((b) => b.inst.id === id);
  }

  private transform(inst: PartInstance, def: PartDef): string {
    return placement(inst, def);
  }

  /** Where a terminal sits on the bench. */
  private at(terminal: string): { x: number; y: number } | null {
    const dot = terminal.indexOf(".");
    const id = terminal.slice(0, dot);
    const pin = terminal.slice(dot + 1);
    const b = this.boardById(id);
    if (b) {
      const p = b.def.pins.find((x) => x.name === pin);
      return p ? pinSpot(b.inst, b.def, p) : null;
    }
    const inst = this.store.project.parts.find((p) => p.id === id);
    const def = inst && this.store.def(inst.type);
    const p = def?.pins.find((x) => x.name === pin);
    if (!inst || !def || !p) return null;
    return pinSpot(inst, def, p);
  }

  private readonly defOf = (type: string) => this.store.def(type);

  private toWorld(ev: { clientX: number; clientY: number }): { x: number; y: number } {
    const b = this.root.getBoundingClientRect();
    return { x: (ev.clientX - b.left - this.pan.x) / this.pan.k, y: (ev.clientY - b.top - this.pan.y) / this.pan.k };
  }

  /** Where on the bench the pointer is. */
  under(ev: { clientX: number; clientY: number }, def: PartDef): { x: number; y: number } {
    const w = this.toWorld(ev);
    return { x: snap(w.x - def.width / 2), y: snap(w.y - def.height / 2) };
  }

  /** A free spot near the middle of what is visible. */
  freeSpot(def: PartDef): { x: number; y: number } {
    const b = this.root.getBoundingClientRect();
    const c = this.toWorld({ clientX: b.left + b.width / 4, clientY: b.top + b.height / 3 });
    const boxes = [
      ...this.boardList().map(({ inst, def: bd }) => boundsOf(inst, bd)),
      ...this.store.project.parts.map((p) => {
        const d = this.store.def(p.type);
        return boundsOf(p, { width: d?.width ?? 50, height: d?.height ?? 50 });
      }),
    ];
    for (let ring = 0; ring < 40; ring++) {
      for (let a = 0; a < Math.max(1, ring * 6); a++) {
        const t = (a / Math.max(1, ring * 6)) * Math.PI * 2;
        const x = snap(c.x + Math.cos(t) * ring * 30);
        const y = snap(c.y + Math.sin(t) * ring * 30);
        if (boxes.every((q) => x + def.width + 15 < q.x || q.x + q.w + 15 < x || y + def.height + 15 < q.y || q.y + q.h + 15 < y)) return { x, y };
      }
    }
    return { x: snap(c.x), y: snap(c.y) };
  }

  /** How much of the right is under something else. */
  covered: () => number = () => 0;
  /** How much of the top is occupied by banners (hint / shared project card). */
  topInset: () => number = () => 0;
  /** How much of the bottom is occupied by stage controls. */
  bottomInset: () => number = () => 48;

  /** Shows everything, if what is selected cannot be seen. */
  reveal(): void {
    if (this.selection?.kind !== "part") return;
    const g = this.placed.get(this.selection.id)?.g.getBoundingClientRect();
    const b = this.root.getBoundingClientRect();
    if (g && (g.left < b.left || g.top < b.top + this.topInset() || g.bottom > b.bottom - this.bottomInset() || g.right > b.right - this.covered())) this.fit();
  }

  fit(margin = 60, least = 0.3): void {
    const list = this.boardList();
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const { inst, def: bd } of list) {
      const box = boundsOf(inst, bd);
      [x0, y0, x1, y1] = [Math.min(x0, box.x), Math.min(y0, box.y), Math.max(x1, box.x + box.w), Math.max(y1, box.y + box.h)];
    }
    for (const p of this.store.project.parts) {
      const d = this.store.def(p.type);
      if (!d) continue;
      const box = boundsOf(p, d);
      [x0, y0, x1, y1] = [Math.min(x0, box.x), Math.min(y0, box.y), Math.max(x1, box.x + box.w), Math.max(y1, box.y + box.h)];
    }
    if (!Number.isFinite(x0)) return;
    const b = this.root.getBoundingClientRect();
    if (b.width < 10 || b.height < 10) return;
    this.lastSize = { w: b.width, h: b.height };
    const topPad = Math.max(0, this.topInset());
    const botPad = Math.max(0, this.bottomInset());
    const wide = Math.max(80, b.width - this.covered());
    const tall = Math.max(80, b.height - topPad - botPad);
    const k = Math.max(least, Math.min(2.5, (wide - margin) / (x1 - x0), (tall - Math.min(margin, 36)) / (y1 - y0)));
    this.pan = { k, x: wide / 2 - ((x0 + x1) / 2) * k, y: topPad + tall / 2 - ((y0 + y1) / 2) * k };
    this.autoFitted = true;
    this.applyPan();
  }

  /** Bounding box of a selected board, part, wire, or group in `.stage` pixel coordinates. */
  selectionBounds(s: Selection = this.selection): { left: number; top: number; right: number; bottom: number; cx: number } | null {
    if (!s) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const include = (box: { x: number; y: number; w: number; h: number }) => {
      x0 = Math.min(x0, box.x);
      y0 = Math.min(y0, box.y);
      x1 = Math.max(x1, box.x + box.w);
      y1 = Math.max(y1, box.y + box.h);
    };
    if (s.kind === "board") {
      const b = this.boardById(s.id ?? "board");
      if (b) include(boundsOf(b.inst, b.def));
    } else if (s.kind === "part") {
      const inst = this.store.project.parts.find((p) => p.id === s.id);
      const def = inst && this.store.def(inst.type);
      if (inst && def) include(boundsOf(inst, def));
    } else if (s.kind === "wire") {
      const w = this.store.project.wires[s.index];
      if (w) {
        const a = this.at(w.from);
        const b = this.at(w.to);
        if (a && b) {
          include({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) });
        }
      }
    } else if (s.kind === "group") {
      for (const id of this.group) {
        const inst = this.store.project.parts.find((p) => p.id === id);
        const def = inst && this.store.def(inst.type);
        if (inst && def) include(boundsOf(inst, def));
      }
    }
    if (!Number.isFinite(x0)) return null;
    const left = this.pan.x + x0 * this.pan.k;
    const top = this.pan.y + y0 * this.pan.k;
    const right = this.pan.x + x1 * this.pan.k;
    const bottom = this.pan.y + y1 * this.pan.k;
    return { left, top, right, bottom, cx: (left + right) / 2 };
  }

  private applyPan(): void {
    this.world.setAttribute("transform", `translate(${this.pan.x} ${this.pan.y}) scale(${this.pan.k})`);
    this.onViewChange();
  }

  private schedulePan(): void {
    if (this.panRaf) return;
    this.panRaf = requestAnimationFrame(() => {
      this.panRaf = 0;
      this.applyPan();
    });
  }

  private scheduleWires(): void {
    if (this.wireRaf) return;
    this.wireRaf = requestAnimationFrame(() => {
      this.wireRaf = 0;
      this.drawWires();
    });
  }

  zoom(f: number, at?: { clientX: number; clientY: number }): void {
    const b = this.root.getBoundingClientRect();
    const cx = (at?.clientX ?? b.left + b.width / 2) - b.left;
    const cy = (at?.clientY ?? b.top + b.height / 2) - b.top;
    const k = Math.max(0.2, Math.min(6, this.pan.k * f));
    const r = k / this.pan.k;
    this.pan = { k, x: cx - (cx - this.pan.x) * r, y: cy - (cy - this.pan.y) * r };
    this.autoFitted = false;
    this.schedulePan();
  }

  // ---- drawing ----

  rebuild(): void {
    this.placed.clear();
    this.boardNodes.clear();
    this.boardLayer.replaceChildren();
    this.partLayer.replaceChildren();
    const list = this.boardList();
    list.forEach(({ inst, def }) => {
      this.drawBoard(inst, def);
    });
    // Breadboards lie under what is pushed into them.
    const under = (p: PartInstance) => (this.store.def(p.type)?.socket ? 0 : 1);
    for (const inst of [...this.store.project.parts].sort((a, b) => under(a) - under(b))) {
      const def = this.store.def(inst.type);
      if (def) this.partLayer.append(this.drawPart(inst, def));
      else this.partLayer.append(svg("text", { x: inst.x, y: inst.y, class: "missing" }, say("missing part: {0}", inst.type)));
    }
    for (const [id, state] of this.shown) {
      const p = this.placed.get(id);
      if (p) for (const [k, v] of Object.entries(state)) setShown(p.art, k, v);
    }
    for (const px of this.pixels.values()) {
      const p = this.placed.get(px.part);
      if (p) setPixels(p.art, px.id, px.width, px.height, px.rgba);
    }
    for (const [id, w] of this.warnings) this.setWarning(id, w);
    this.drawWires();
    this.mark();
  }

  /** Fast incremental update for position/rotation-only layout changes without re-parsing SVGs. */
  syncLayout(): void {
    const list = this.boardList();
    if (list.length !== this.boardNodes.size || this.store.project.parts.length !== this.placed.size) {
      this.rebuild();
      return;
    }
    for (const { inst, def } of list) {
      const node = this.boardNodes.get(inst.id);
      if (!node || node.dataset.rotate !== String(inst.rotate ?? 0)) {
        this.rebuild();
        return;
      }
      node.setAttribute("transform", placement(inst, def));
    }
    for (const inst of this.store.project.parts) {
      const p = this.placed.get(inst.id);
      const def = this.store.def(inst.type);
      if (!p || !def || p.g.dataset.rotate !== String(inst.rotate ?? 0)) {
        this.rebuild();
        return;
      }
      p.g.setAttribute("transform", this.transform(inst, def));
    }
    this.drawWires();
    this.mark();
  }

  private drawBoard(inst: BoardInstance, bd: BoardDef): void {
    const rot = inst.rotate ?? 0;
    const g = svg("g", { transform: placement(inst, bd), class: "board", "data-part": inst.id, "data-board-id": inst.id, "data-rotate": String(rot) });
    const art = draw(bd.svg, {}, inst.id);
    art.classList.add("board-art");
    const ring = svg("rect", { x: -5, y: -5, width: bd.width + 10, height: bd.height + 10, rx: 6, class: "board-ring" });
    g.append(ring, svg("rect", { width: bd.width, height: bd.height, class: "hit" }), art);
    for (const f of bd.fixed) {
      const def = LIBRARY[f.part.type];
      const fixedInst = inst.id === "board" ? f.part : { ...f.part, id: `${inst.id}/${f.part.id}` };
      if (def) g.append(this.drawPart(fixedInst, def, true));
    }
    g.append(...this.drawTags(inst.id, bd.pins.filter((p) => p.tag), bd.pins, bd, rot));
    g.append(...bd.pins.map((p) => this.drawPin(inst.id, p, p.pad === undefined && p.rail === undefined, true)));
    this.boardLayer.append(g);
    this.boardNodes.set(inst.id, g);
    g.addEventListener("pointerdown", (ev) => this.startDrag(ev, inst.id));
  }

  private drawPart(inst: PartInstance, def: PartDef, fixed = false): SVGGElement {
    const g = svg("g", { transform: this.transform(inst, def), class: "part", "data-part": inst.id, "data-rotate": String(inst.rotate ?? 0) });
    let art: SVGGElement;
    try {
      art = draw(def.svg, propsOf(def, inst), `p-${inst.id}`);
    } catch {
      art = svg("g", {}, svg("rect", { width: def.width, height: def.height, class: "broken" }));
    }
    const badge = svg("g", { class: "badge", transform: `translate(${def.width} 0)`, visibility: "hidden" },
      svg("circle", { r: 6 }), svg("text", { y: 3 }, "!"), svg("title"));
    g.append(svg("rect", { x: -4, y: -4, width: def.width + 8, height: def.height + 8, rx: 4, class: "hit" }), art);
    if (def.circuit && !def.package && inst.id.split("/").length <= 8) {
      for (const p of def.circuit.parts) {
        const d = this.store.def(p.type) ?? def.circuit.defs?.find((x) => x.type === p.type);
        if (d) g.append(this.drawPart({ ...p, id: `${inst.id}/${p.id}` }, d, true));
      }
    }
    const marked = !!def.marked && (!def.custom || !!def.package);
    const shown = def.pins.filter((p) => !p.hidden);
    // A drawing somebody made may have no names on it.
    if (!fixed) g.append(...this.drawTags(inst.id, marked ? shown.filter((p) => p.tag) : shown.map((p) => ({ ...p, tag: p.name, quiet: true })), shown, def, inst.rotate));
    if (!fixed) g.append(...shown.map((p) => this.drawPin(inst.id, p, false, marked)));
    g.append(badge);
    this.placed.set(inst.id, { g, art, badge });
    for (const el of art.querySelectorAll("[data-control]")) this.bindControl(el as SVGElement, inst.id, def);
    if (!fixed) g.addEventListener("pointerdown", (ev) => this.startDrag(ev, inst.id));
    return g;
  }

  private bindControl(el: SVGElement, id: string, def: PartDef): void {
    const key = el.getAttribute("data-control")!;
    if (key === "touchpad") {
      el.classList.add("control");
      const at = (ev: PointerEvent) => {
        const svgEl = el as unknown as SVGGraphicsElement;
        const ctm = svgEl.getScreenCTM?.();
        const x0 = Number(el.getAttribute("x") ?? 0);
        const y0 = Number(el.getAttribute("y") ?? 0);
        const w = Math.max(1, Number(el.getAttribute("width") ?? 1));
        const h = Math.max(1, Number(el.getAttribute("height") ?? 1));
        let lx = 0, ly = 0;
        if (ctm) {
          const pt = new DOMPoint(ev.clientX, ev.clientY).matrixTransform(ctm.inverse());
          lx = pt.x - x0;
          ly = pt.y - y0;
        } else {
          const r = el.getBoundingClientRect();
          lx = ((ev.clientX - r.left) / Math.max(1, r.width)) * w;
          ly = ((ev.clientY - r.top) / Math.max(1, r.height)) * h;
        }
        const tx = Math.max(0, Math.min(1000, Math.round((lx / w) * 1000)));
        const ty = Math.max(0, Math.min(1000, Math.round((ly / h) * 1000)));
        this.control(id, "tx", tx);
        this.control(id, "ty", ty);
      };
      el.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        ev.stopPropagation();
        const root = id.split("/")[0];
        this.select(this.store.project.parts.some((p) => p.id === root) ? { kind: "part", id: root } : { kind: "board", id: this.boardNodes.has(root) ? root : "board" });
        at(ev);
        this.control(id, "touch", 1);
        const move = (e: PointerEvent) => at(e);
        const up = () => {
          this.control(id, "touch", 0);
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          window.removeEventListener("pointercancel", up);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", up);
      });
      return;
    }
    const c = def.controls?.find((x) => x.key === key);
    if (!c) return;
    el.classList.add("control");
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      const root = id.split("/")[0];
      this.select(this.store.project.parts.some((p) => p.id === root) ? { kind: "part", id: root } : { kind: "board", id: this.boardNodes.has(root) ? root : "board" });
      if (c.type === "button") {
        this.control(id, key, 1);
        const up = () => {
          this.control(id, key, 0);
          window.removeEventListener("pointerup", up);
          window.removeEventListener("pointercancel", up);
        };
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", up);
      } else if (c.type === "toggle") this.control(id, key, (this.controls.get(`${id}.${key}`) ?? c.default) ? 0 : 1);
    });
  }

  control(id: string, key: string, value: number): void {
    this.controls.set(`${id}.${key}`, value);
    this.onControl(id, key, value);
  }

  private drawTags(id: string, tagged: PartPin[], pins: PartPin[], size: { width: number; height: number }, rotate = 0): SVGElement[] {
    return tagged.map((p) => {
      const t = tagPlace(p, pins, size.width, size.height);
      // Upright however the part is turned; what reads upwards does so on its side too.
      const turn = ((((t.turn ? -90 : 0) + rotate) % 180) === 0 ? 0 : -90) - rotate;
      return svg("text", { transform: `translate(${t.x} ${t.y}) rotate(${turn})`, y: t.size * 0.36, "font-size": t.size, "text-anchor": "middle", class: `pin-tag${p.quiet ? " quiet" : ""}`, "data-tag": `${id}.${p.name}` }, p.tag!);
    });
  }

  private drawPin(id: string, p: PartPin, dead: boolean, marked: boolean): SVGElement {
    const t = `${id}.${p.name}`;
    const el = svg("circle", { cx: p.x, cy: p.y, r: marked ? 4.2 : 3.2, class: `pin ${p.kind ?? "io"}${dead ? " dead" : ""}${marked ? "" : " dot"}`, "data-terminal": t });
    el.addEventListener("pointerenter", (ev) => this.showTip(t, ev));
    el.addEventListener("pointerleave", () => (this.tip.hidden = true));
    if (dead) return el;
    el.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      ev.preventDefault();
      el.releasePointerCapture?.(ev.pointerId);
      this.pressPin(t);
    });
    // Drag from pin to pin works as well as click, click.
    el.addEventListener("pointerup", () => {
      if (this.pendingFrom && this.pendingFrom !== t) this.finishWire(t);
    });
    return el;
  }

  /** Marks a pin, as if the pointer were on it. */
  pointAt(t: string | null): void {
    this.pendingHoverPin = t;
    for (const el of this.root.querySelectorAll(".pin.pointed")) el.classList.remove("pointed");
    if (t) this.root.querySelector(`.pin[data-terminal="${CSS.escape(t)}"]`)?.classList.add("pointed");
    if (this.pendingFrom) this.drawPendingWire();
  }

  private showTip(t: string, ev: PointerEvent): void {
    const dot = t.indexOf(".");
    const mv = this.volts.get(t);
    const id = t.slice(0, dot);
    const ma = into(this.amps.get(id), t.slice(dot + 1));
    const state = (mv === undefined ? "" : mv === null ? ` · ${say("floating")}` : ` · ${(mv / 1000).toFixed(2)} V`) + (ma === null ? "" : ` · ${amps(Math.abs(ma))}${Math.abs(ma) < 0.005 ? "" : ` ${say(ma > 0 ? "in" : "out")}`}`);
    const b = this.root.getBoundingClientRect();
    const bEntry = this.boardById(id);
    const pins: PartPin[] = bEntry ? bEntry.def.pins : this.store.def(this.store.project.parts.find((p) => p.id === id)?.type ?? "")?.pins ?? [];
    const info = pins.find((p) => p.name === t.slice(dot + 1))?.info;
    const note = document.createElement("small");
    note.textContent = tl(info ?? "");
    this.tip.replaceChildren(`${t.slice(dot + 1)}${state}`, ...(info ? [note] : []));
    this.tip.hidden = false;
    this.tip.style.left = `${Math.max(4, Math.min(ev.clientX - b.left + 12, b.width - this.tip.offsetWidth - 4))}px`;
    this.tip.style.top = `${Math.max(4, Math.min(ev.clientY - b.top - 10, b.height - this.tip.offsetHeight - 4))}px`;
  }

  private obstacles(): Rect[] {
    const out: Rect[] = [];
    for (const { inst, def } of this.boardList()) out.push(boundsOf(inst, def));
    for (const p of this.store.project.parts) {
      const def = this.store.def(p.type);
      if (!def || def.socket) continue;
      out.push(boundsOf(p, def));
    }
    return out;
  }

  private wirePoints(
    from: string,
    to: string,
    via?: Pt[],
    obstacles?: Rect[],
    laneOffset = 0,
    occupied?: readonly WireSegment[],
  ): Pt[] | null {
    const a = this.at(from);
    const b = this.at(to);
    if (!a || !b) return null;
    if (via?.length) return [a, ...via, b];
    return routeOrthogonal(a, b, this.outward(from), this.outward(to), { obstacles, laneOffset, occupied });
  }

  private path(from: string, to: string, via?: Pt[], obstacles?: Rect[], laneOffset = 0): string | null {
    const pts = this.wirePoints(from, to, via, obstacles, laneOffset);
    return pts ? orthogonalPath(pts, 4) : null;
  }

  /** Wires leave a pin away from the middle of what it belongs to. */
  private outward(t: string): { x: number; y: number } {
    const dot = t.indexOf(".");
    const id = t.slice(0, dot);
    const pin = t.slice(dot + 1);
    const p = this.at(t)!;
    const board = this.boardById(id);
    if (board) {
      const out = board.def.pins.find((b) => b.name === pin)?.out ?? "up";
      const v = { left: { x: -1, y: 0 }, right: { x: 1, y: 0 }, up: { x: 0, y: -1 }, down: { x: 0, y: 1 } }[out];
      const r = ((board.inst.rotate ?? 0) * Math.PI) / 180;
      const [c, s] = [Math.cos(r), Math.sin(r)];
      return { x: Math.round(v.x * c - v.y * s), y: Math.round(v.x * s + v.y * c) };
    }
    const inst = this.store.project.parts.find((x) => x.id === id)!;
    const def = this.store.def(inst.type)!;
    const c = { x: inst.x + def.width / 2, y: inst.y + def.height / 2 };
    let half = { x: def.width / 2, y: def.height / 2 };
    if ((inst.rotate ?? 0) % 180) half = { x: half.y, y: half.x };
    const [nx, ny] = [(p.x - c.x) / half.x, (p.y - c.y) / half.y];
    return Math.abs(nx) >= Math.abs(ny) ? { x: Math.sign(nx), y: 0 } : { x: 0, y: Math.sign(ny) };
  }

  private drawWires(): void {
    this.wireLayer.replaceChildren();
    const obs = this.obstacles();
    const occupied: WireSegment[] = [];
    // Register manually-bent wires first so auto-routed wires stay clear of them.
    for (const w of this.store.project.wires) {
      if (!w.via?.length) continue;
      const pts = this.wirePoints(w.from, w.to, w.via);
      if (pts) occupied.push(...segmentsOf(pts));
    }
    const pairCount = new Map<string, number>();
    const laneFor = (from: string, to: string): number => {
      const ownerA = from.slice(0, from.indexOf("."));
      const ownerB = to.slice(0, to.indexOf("."));
      const key = ownerA < ownerB ? `${ownerA}|${ownerB}` : `${ownerB}|${ownerA}`;
      const n = pairCount.get(key) ?? 0;
      pairCount.set(key, n + 1);
      if (n === 0) return 0;
      const step = Math.ceil(n / 2) * 7;
      return n % 2 === 1 ? -step : step;
    };

    this.store.project.wires.forEach((w, i) => {
      const lane = w.via?.length ? 0 : laneFor(w.from, w.to);
      const pts = this.wirePoints(w.from, w.to, w.via, obs, lane, w.via?.length ? undefined : occupied);
      if (!pts) return;
      if (!w.via?.length) occupied.push(...segmentsOf(pts));
      const d = orthogonalPath(pts, 4);
      const hit = svg("path", { d, class: "wire-hit" });
      const casing = svg("path", { d, class: "wire-case", "data-wire-case": i });
      const line = svg("path", { d, class: "wire", stroke: w.color ?? "#3b82f6", "data-wire": i });
      const under = (ev: PointerEvent) => document.elementsFromPoint(ev.clientX, ev.clientY).find((x) => x.matches(".pin:not(.dead)"))?.getAttribute("data-terminal");
      hit.addEventListener("pointermove", (ev) => {
        const t = under(ev);
        if (t) {
          this.showTip(t, ev);
          hit.style.cursor = "pointer";
        } else {
          this.tip.hidden = true;
          if (!this.editLocked && !this.pendingFrom) {
            const seg = nearestSegment(pts, this.toWorld(ev));
            const axis = segmentAxis(pts, seg);
            hit.style.cursor = axis === "h" ? "ns-resize" : axis === "v" ? "ew-resize" : "pointer";
          } else {
            hit.style.cursor = "pointer";
          }
        }
        this.pointAt(t ?? null);
      });
      hit.addEventListener("pointerleave", () => {
        this.tip.hidden = true;
        hit.style.cursor = "";
        this.pointAt(null);
      });
      for (const el of [hit, line]) {
        el.addEventListener("pointerdown", (ev) => {
          ev.stopPropagation();
          // Wires lie over the pins they end on; pins win.
          const t = under(ev);
          if (t) {
            this.pressPin(t);
            return;
          }
          if (this.pendingFrom) {
            if (ev.button === 2) {
              this.cancelWire();
            } else if (ev.button === 0) {
              const p = this.toWorld(ev);
              this.placeWireBend({ x: snap(p.x), y: snap(p.y) });
            }
            return;
          }
          this.select({ kind: "wire", index: i });
          if (ev.button === 0 && !this.readOnly) {
            if (this._locked) this.watchBlockedDrag(ev);
            else this.dragWireSegment(ev, i, pts);
          }
        });
        el.addEventListener("dblclick", (ev) => {
          if (this.pendingFrom || this.blockIfLocked()) return;
          ev.stopPropagation();
          const pt = this.toWorld(ev);
          this.addWireWaypoint(i, { x: snap(pt.x), y: snap(pt.y) });
        });
      }
      this.wireLayer.append(hit, casing, line);
      if (!this.editLocked && this.selection?.kind === "wire" && this.selection.index === i && w.via?.length) {
        w.via.forEach((pt, k) => {
          const handle = svg("circle", { cx: pt.x, cy: pt.y, r: 4.2, class: "wire-node", "data-wire": i, "data-node": k });
          handle.addEventListener("pointerdown", (ev) => this.dragWaypoint(ev, i, k));
          handle.addEventListener("dblclick", (ev) => {
            ev.stopPropagation();
            this.removeWireWaypoint(i, k);
          });
          handle.addEventListener("contextmenu", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            this.removeWireWaypoint(i, k);
          });
          this.wireLayer.append(handle);
        });
      }
    });
    const legs = plugged(this.store.project.parts, this.defOf).flatMap((w) => [w.from, w.to]);
    const used = new Set([...this.store.project.wires.flatMap((w) => [w.from, w.to]), ...legs]);
    for (const el of this.root.querySelectorAll<SVGElement>(".bench .pin-tag")) el.classList.toggle("used", used.has(el.dataset.tag!));
    // Legs in a breadboard are joined without a wire: show which.
    const inHoles = new Set(legs);
    for (const el of this.root.querySelectorAll<SVGElement>(".bench .pin[data-terminal]")) el.classList.toggle("plugged", inHoles.has(el.dataset.terminal!));
    this.paintLevels();
    this.mark();
  }

  paintLevels(): void {
    for (const el of this.wireLayer.querySelectorAll<SVGElement>(".wire")) {
      const w = this.store.project.wires[Number(el.dataset.wire)];
      if (!w) continue;
      const mv = this.volts.get(w.from) ?? this.volts.get(w.to);
      const color = !this.showLevels ? w.color ?? "#3b82f6"
        : mv === undefined || mv === null ? "#8a8a8a"
        : `hsl(${mv > this.vcc * 0.5 ? 12 : 215} ${60 + 35 * Math.abs((mv / this.vcc) * 2 - 1)}% 55%)`;
      el.setAttribute("stroke", color);
    }
  }

  // ---- live state ----

  setVcc(mv: number): void {
    this.vcc = mv;
  }

  clearLive(): void {
    this.shown.clear();
    this.pixels.clear();
    this.warnings.clear();
    this.volts.clear();
    this.amps.clear();
  }

  apply(u: BenchUpdate): void {
    for (const [id, f] of Object.entries(u.amps ?? {})) this.amps.set(id, f);
    for (const [id, state] of Object.entries(u.shown)) {
      this.shown.set(id, { ...this.shown.get(id), ...state });
      const p = this.placed.get(id);
      if (p) for (const [k, v] of Object.entries(state)) setShown(p.art, k, v);
    }
    for (const px of u.pixels) {
      this.pixels.set(`${px.part}.${px.id}`, px);
      const p = this.placed.get(px.part);
      if (p) setPixels(p.art, px.id, px.width, px.height, px.rgba);
    }
    for (const [id, w] of Object.entries(u.warnings)) {
      if (w) this.warnings.set(id, w);
      else this.warnings.delete(id);
      this.setWarning(id, w);
    }
    for (const [id, c] of Object.entries(u.controls)) for (const [k, v] of Object.entries(c)) this.controls.set(`${id}.${k}`, v);
    let volts = false;
    for (const [t, v] of Object.entries(u.volts)) {
      this.volts.set(t, v);
      volts = true;
    }
    if (volts && this.showLevels) this.paintLevels();
  }

  private setWarning(id: string, w: string | null): void {
    const p = this.placed.get(id);
    if (!p) return;
    p.badge.setAttribute("visibility", w ? "visible" : "hidden");
    p.badge.querySelector("title")!.textContent = tl(w ?? "");
  }

  // ---- editing ----

  /** Select several parts. */
  selectGroup(ids: Iterable<string>): void {
    const list = [...ids];
    if (list.length < 2) return this.select(list.length ? { kind: "part", id: list[0] } : null);
    this.select({ kind: "group" });
    for (const id of list) this.group.add(id);
    this.mark();
    this.onSelect(this.selection);
  }

  /** Those selected, be it one or several. */
  selectedParts(): string[] {
    return this.selection?.kind === "part" ? [this.selection.id] : this.selection?.kind === "group" ? [...this.group] : [];
  }

  select(s: Selection): void {
    const wireChanged = this.selection?.kind === "wire" || s?.kind === "wire";
    this.group.clear();
    this.selection = s;
    if (wireChanged) this.drawWires();
    else this.mark();
    this.onSelect(s);
  }

  private mark(): void {
    const multi = this.boardNodes.size > 1;
    for (const [id, g] of this.boardNodes) {
      g.classList.toggle("active-board", multi && id === this.activeBoardId);
      g.classList.toggle("selected", this.selection?.kind === "board" && (this.selection.id ?? "board") === id);
    }
    for (const [id, p] of this.placed) p.g.classList.toggle("selected", this.group.has(id) || (this.selection?.kind === "part" && this.selection.id === id));
    for (const el of this.wireLayer.querySelectorAll<SVGElement>(".wire")) {
      el.classList.toggle("selected", this.selection?.kind === "wire" && this.selection.index === Number(el.dataset.wire));
    }
    for (const el of this.wireLayer.querySelectorAll<SVGElement>(".wire-case")) {
      el.classList.toggle("selected", this.selection?.kind === "wire" && this.selection.index === Number(el.dataset.wireCase));
    }
  }

  deleteSelection(): void {
    if (this.blockIfLocked()) return;
    const s = this.selection;
    if (s?.kind === "part") {
      this.select(null);
      this.store.removePart(s.id);
    } else if (s?.kind === "group") {
      const ids = new Set(this.group);
      this.select(null);
      this.store.removeParts(ids);
    } else if (s?.kind === "wire") {
      this.select(null);
      this.store.edit("circuit", (p) => void p.wires.splice(s.index, 1));
    }
  }

  rotateSelection(): void {
    if (this.blockIfLocked()) return;
    const s = this.selection;
    if (s?.kind === "part") {
      this.store.edit("layout", (p) => {
        const inst = p.parts.find((x) => x.id === s.id);
        if (inst) inst.rotate = ((inst.rotate ?? 0) + 90) % 360;
      });
      return;
    }
    if (s?.kind === "group" && this.group.size) {
      const ids = new Set(this.group);
      this.store.edit("layout", (p) => {
        const list = p.parts.filter((x) => ids.has(x.id));
        if (!list.length) return;
        let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
        for (const inst of list) {
          const d = this.store.def(inst.type);
          if (!d) continue;
          const b = boundsOf(inst, d);
          [x0, y0, x1, y1] = [Math.min(x0, b.x), Math.min(y0, b.y), Math.max(x1, b.x + b.w), Math.max(y1, b.y + b.h)];
        }
        const [gx, gy] = [(x0 + x1) / 2, (y0 + y1) / 2];
        for (const inst of list) {
          const d = this.store.def(inst.type);
          if (!d) continue;
          const [cx, cy] = [inst.x + d.width / 2, inst.y + d.height / 2];
          const [ncx, ncy] = [gx - (cy - gy), gy + (cx - gx)];
          inst.x = snap(ncx - d.width / 2);
          inst.y = snap(ncy - d.height / 2);
          inst.rotate = ((inst.rotate ?? 0) + 90) % 360;
        }
      });
      return;
    }
    if (s?.kind === "board" && !this.frame) {
      const boardId = s.id ?? "board";
      this.store.edit("layout", (p) => {
        const bi = p.boards?.find((b) => b.id === boardId);
        if (bi) {
          const next = ((bi.rotate ?? 0) + 90) % 360;
          if (next) bi.rotate = next;
          else delete bi.rotate;
        }
        if (boardId === "board" || !p.boards?.length) {
          const pos = (p.boardPos ??= { x: 320, y: 60 });
          const next = ((pos.rotate ?? 0) + 90) % 360;
          if (next) pos.rotate = next;
          else delete pos.rotate;
        }
      });
    }
  }

  /** Copy selected part(s) and internal wires between them to the bench clipboard. */
  copySelection(): boolean {
    const ids = new Set(this.selectedParts());
    if (!ids.size) return false;
    const parts = this.store.project.parts.filter((p) => ids.has(p.id)).map((p) => structuredClone(p));
    const wires = this.store.project.wires
      .filter((w) => ids.has(w.from.split(".")[0]) && ids.has(w.to.split(".")[0]))
      .map((w) => structuredClone(w));
    this.clipboard = { parts, wires };
    this.pasteBump = 0;
    return true;
  }

  /** Paste previously copied part(s) & internal wires offset cleanly on the grid. */
  pasteSelection(): boolean {
    if (this.blockIfLocked() || !this.clipboard?.parts.length) return false;
    this.pasteBump++;
    const step = 20 * this.pasteBump;
    const addedIds: string[] = [];
    this.store.edit("circuit", (p) => {
      const taken = new Set(p.parts.map((x) => x.id));
      const rename = new Map<string, string>();
      for (const src of this.clipboard!.parts) {
        const base = src.id.replace(/\d+$/, "") || "part";
        let n = 1;
        while (taken.has(`${base}${n}`)) n++;
        const id = `${base}${n}`;
        taken.add(id);
        rename.set(src.id, id);
        addedIds.push(id);
        p.parts.push({ ...structuredClone(src), id, x: snap(src.x + step), y: snap(src.y + step) });
      }
      const mapEnd = (t: string) => {
        const dot = t.indexOf(".");
        const id = t.slice(0, dot);
        return `${rename.get(id) ?? id}${t.slice(dot)}`;
      };
      for (const w of this.clipboard!.wires) {
        p.wires.push({
          ...structuredClone(w),
          from: mapEnd(w.from),
          to: mapEnd(w.to),
          ...(w.via?.length ? { via: w.via.map((pt) => ({ x: snap(pt.x + step), y: snap(pt.y + step) })) } : {}),
        });
      }
    });
    if (addedIds.length === 1) this.select({ kind: "part", id: addedIds[0] });
    else if (addedIds.length > 1) this.selectGroup(addedIds);
    return addedIds.length > 0;
  }

  /** Duplicate the current part or group selection in place. */
  duplicateSelection(): boolean {
    if (!this.copySelection()) return false;
    return this.pasteSelection();
  }

  private addWireWaypoint(index: number, pt: { x: number; y: number }): void {
    const w = this.store.project.wires[index];
    if (!w) return;
    const a = this.at(w.from);
    const b = this.at(w.to);
    const chain = [a, ...(w.via ?? []), b].filter((x): x is { x: number; y: number } => !!x);
    let insertAt = w.via?.length ?? 0;
    let best = Infinity;
    for (let i = 0; i < chain.length - 1; i++) {
      const p1 = chain[i], p2 = chain[i + 1];
      const dx = p2.x - p1.x, dy = p2.y - p1.y;
      const len2 = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((pt.x - p1.x) * dx + (pt.y - p1.y) * dy) / len2));
      const d = Math.hypot(pt.x - (p1.x + t * dx), pt.y - (p1.y + t * dy));
      if (d < best) {
        best = d;
        insertAt = i;
      }
    }
    this.store.edit("layout", (p) => {
      const wire = p.wires[index];
      if (!wire) return;
      wire.via = [...(wire.via ?? [])];
      wire.via.splice(insertAt, 0, pt);
    });
    this.select({ kind: "wire", index });
  }

  private removeWireWaypoint(index: number, nodeIdx: number): void {
    this.store.edit("layout", (p) => {
      const wire = p.wires[index];
      if (!wire?.via) return;
      wire.via.splice(nodeIdx, 1);
      if (!wire.via.length) delete wire.via;
    });
  }

  private dragWireSegment(ev: PointerEvent, wireIdx: number, startPts: Pt[]): void {
    const w = this.store.project.wires[wireIdx];
    if (!w) return;
    const startWorld = this.toWorld(ev);
    const segIdx = nearestSegment(startPts, startWorld);
    const axis = segmentAxis(startPts, segIdx);
    if (!axis) return;

    const startClient = { x: ev.clientX, y: ev.clientY };
    const origVia = w.via ? w.via.map((p) => ({ ...p })) : undefined;
    let dragged = false;
    let latestVia: Pt[] | null = null;

    const move = (e: PointerEvent) => {
      if (!dragged) {
        if (Math.hypot(e.clientX - startClient.x, e.clientY - startClient.y) < 4) return;
        dragged = true;
      }
      const p = this.toWorld(e);
      const target = axis === "h" ? snap(p.y) : snap(p.x);
      const nextVia = dragOrthogonalSegment(startPts, segIdx, target);
      if (!nextVia) return;
      latestVia = nextVia;
      w.via = nextVia.length ? nextVia : undefined;
      this.scheduleWires();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!dragged || latestVia === null) return;
      w.via = origVia;
      const finalVia = latestVia;
      this.store.edit("layout", (p) => {
        const wire = p.wires[wireIdx];
        if (!wire) return;
        if (finalVia.length) wire.via = finalVia;
        else delete wire.via;
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  private dragWaypoint(ev: PointerEvent, wireIdx: number, nodeIdx: number): void {
    if (ev.button !== 0 || this.blockIfLocked()) return;
    ev.stopPropagation();
    const w = this.store.project.wires[wireIdx];
    const orig = w?.via?.[nodeIdx] ? { ...w.via[nodeIdx] } : null;
    if (!orig) return;
    const cur = { ...orig };
    const move = (e: PointerEvent) => {
      const p = this.toWorld(e);
      const nx = snap(p.x), ny = snap(p.y);
      if (nx === cur.x && ny === cur.y) return;
      cur.x = nx;
      cur.y = ny;
      if (w.via?.[nodeIdx]) {
        w.via[nodeIdx].x = nx;
        w.via[nodeIdx].y = ny;
      }
      this.scheduleWires();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (cur.x === orig.x && cur.y === orig.y) return;
      if (w.via?.[nodeIdx]) Object.assign(w.via[nodeIdx], orig);
      this.store.edit("layout", (p) => {
        const pt = p.wires[wireIdx]?.via?.[nodeIdx];
        if (pt) Object.assign(pt, cur);
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  /** Build a standalone, self-contained SVG string of the current circuit for export. */
  exportSvgString(): string {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const { inst, def: bd } of this.boardList()) {
      const b = boundsOf(inst, bd);
      [x0, y0, x1, y1] = [Math.min(x0, b.x), Math.min(y0, b.y), Math.max(x1, b.x + b.w), Math.max(y1, b.y + b.h)];
    }
    for (const p of this.store.project.parts) {
      const d = this.store.def(p.type);
      if (!d) continue;
      const b = boundsOf(p, d);
      [x0, y0, x1, y1] = [Math.min(x0, b.x), Math.min(y0, b.y), Math.max(x1, b.x + b.w), Math.max(y1, b.y + b.h)];
    }
    for (const w of this.store.project.wires) {
      for (const pt of w.via ?? []) {
        [x0, y0, x1, y1] = [Math.min(x0, pt.x), Math.min(y0, pt.y), Math.max(x1, pt.x), Math.max(y1, pt.y)];
      }
    }
    // Include auto-routed wire paths so bends arching outside part bounds are never cropped.
    if (this.store.project.wires.length) {
      try {
        const wb = this.wireLayer.getBBox();
        if (wb.width > 0 || wb.height > 0) {
          [x0, y0, x1, y1] = [Math.min(x0, wb.x), Math.min(y0, wb.y), Math.max(x1, wb.x + wb.width), Math.max(y1, wb.y + wb.height)];
        }
      } catch {}
    }
    if (!Number.isFinite(x0)) [x0, y0, x1, y1] = [0, 0, 400, 300];
    const pad = 28;
    const vx = Math.floor(x0 - pad), vy = Math.floor(y0 - pad);
    const vw = Math.ceil(x1 - x0 + pad * 2), vh = Math.ceil(y1 - y0 + pad * 2);

    const css = getComputedStyle(this.root);
    const bg = css.getPropertyValue("--bench").trim() || "#191917";
    const ink = css.getPropertyValue("--ink").trim() || "#f1efe6";
    const panel = css.getPropertyValue("--panel").trim() || "#1c1c19";
    const mono = css.getPropertyValue("--mono").trim() || "monospace";
    const isLight = document.documentElement.dataset.theme === "light";
    const wireCase = isLight ? "rgba(250,249,246,.9)" : "rgba(0,0,0,.55)";

    const clone = this.world.cloneNode(true) as SVGGElement;
    clone.removeAttribute("transform");
    clone.querySelector(".backdrop")?.remove();
    for (const el of clone.querySelectorAll(".hit, .wire-hit, .wire-node, .wire-bend-dot, .board-ring, .rubber, .badge")) el.remove();

    const style = `<style>.wire-case{fill:none;stroke:${wireCase};stroke-width:4.4;stroke-linecap:round;stroke-linejoin:round}.wire{fill:none;stroke-width:2.6;stroke-linecap:round;stroke-linejoin:round}.pin{fill:transparent;stroke:transparent}.pin.dot{fill:#e0b94b;stroke:#0006;stroke-width:.6}.pin.dot.vcc{fill:#e5484d}.pin.dot.gnd{fill:#555;stroke:#aaa}.pin.plugged{fill:#22c55e;fill-opacity:.9;stroke:#14532d;stroke-width:.8}.pin-tag{font-family:${mono};fill:${ink};opacity:.85}.pin-tag.used,.pin-tag.quiet{opacity:0}text{font-family:system-ui,sans-serif}</style>`;
    const body = clone.innerHTML
      .replace(/var\(--panel\)/g, panel)
      .replace(/var\(--ink\)/g, ink)
      .replace(/var\(--bench\)/g, bg);
    return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${vw}" height="${vh}" viewBox="${vx} ${vy} ${vw} ${vh}">${style}<rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="${bg}"/>${body}</svg>`;
  }

  /** Download the circuit diagram as an SVG file. */
  exportSvg(filename = "lioslab-circuit.svg"): void {
    const blob = new Blob([this.exportSvgString()], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** Render the circuit diagram at 2× resolution and download as PNG. */
  async exportPng(filename = "lioslab-circuit.png", scale = 2): Promise<void> {
    const svgText = this.exportSvgString();
    const mW = svgText.match(/width="(\d+)"/);
    const mH = svgText.match(/height="(\d+)"/);
    const w = Number(mW?.[1] ?? 800);
    const h = Number(mH?.[1] ?? 600);
    const blob = new Blob([svgText], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise<void>((ok, bad) => {
        img.onload = () => ok();
        img.onerror = () => bad(new Error("PNG render failed"));
        img.src = url;
      });
      const canvas = document.createElement("canvas");
      canvas.width = Math.min(4096, Math.round(w * scale));
      canvas.height = Math.min(4096, Math.round(h * scale));
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const pngBlob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
      if (!pngBlob) return;
      const pngUrl = URL.createObjectURL(pngBlob);
      const a = document.createElement("a");
      a.href = pngUrl;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private pressPin(t: string): void {
    if (this.blockIfLocked()) return;
    if (this.pendingFrom === t) this.cancelWire();
    else if (this.pendingFrom) this.finishWire(t);
    else this.startWire(t);
  }

  isWiring(): boolean {
    return this.pendingFrom !== null;
  }

  popWireWaypoint(): boolean {
    if (!this.pendingFrom) return false;
    if (!this.pendingVia.length) {
      this.cancelWire();
      return true;
    }
    this.pendingVia.pop();
    this.pendingFlip = false;
    this.drawPendingWire();
    return true;
  }

  flipWireCorner(): boolean {
    if (!this.pendingFrom) return false;
    this.pendingFlip = !this.pendingFlip;
    this.drawPendingWire();
    return true;
  }

  private placeWireBend(pt: Pt): void {
    if (!this.pendingFrom) return;
    const a = this.at(this.pendingFrom);
    if (!a) return;
    this.pendingVia = commitOrthogonalClick(a, this.outward(this.pendingFrom), this.pendingVia, pt, this.pendingFlip);
    this.pendingFlip = false;
    this.pendingWirePt = pt;
    this.drawPendingWire();
  }

  private drawPendingWire(): void {
    if (!this.pendingFrom) return;
    const a = this.at(this.pendingFrom);
    if (!a) return;
    const rawTarget = this.pendingHoverPin && this.pendingHoverPin !== this.pendingFrom
      ? this.at(this.pendingHoverPin)
      : this.pendingWirePt
        ? { x: snap(this.pendingWirePt.x), y: snap(this.pendingWirePt.y) }
        : null;
    const pts = rawTarget
      ? previewOrthogonal(a, this.outward(this.pendingFrom), this.pendingVia, rawTarget, this.pendingFlip)
      : [a, ...this.pendingVia];
    const d = orthogonalPath(pts, 4);
    const els: SVGElement[] = [
      svg("path", { d, class: "wire-case pending-case" }),
      svg("path", { d, class: "wire pending" }),
    ];
    for (const p of this.pendingVia) {
      els.push(svg("circle", { cx: p.x, cy: p.y, r: 3, class: "wire-bend-dot" }));
    }
    this.overlay.replaceChildren(...els);
  }

  private startWire(t: string): void {
    this.pendingFrom = t;
    this.pendingVia = [];
    this.pendingFlip = false;
    this.pendingHoverPin = null;
    this.root.classList.add("wiring");
    this.onWiring(t);
  }

  cancelWire(): void {
    this.pendingFrom = null;
    this.pendingVia = [];
    this.pendingFlip = false;
    this.pendingHoverPin = null;
    this.pendingWirePt = null;
    this.overlay.replaceChildren();
    this.root.classList.remove("wiring");
    this.onWiring(null);
  }

  private finishWire(to: string): void {
    const from = this.pendingFrom!;
    const a = this.at(from);
    const b = this.at(to);
    const via = a && b ? finishOrthogonalWire(a, this.outward(from), this.pendingVia, b, this.pendingFlip) : undefined;
    this.cancelWire();
    const same = (x: string, y: string) => this.store.project.wires.some((w) => (w.from === x && w.to === y) || (w.from === y && w.to === x));
    if (same(from, to)) return;
    const kind = [from, to].map((t) => this.kindOf(t));
    const color = kind.includes("gnd") ? "#555" : kind.includes("vcc") ? "#e5484d" : WIRE_COLORS[this.nextColor++ % WIRE_COLORS.length];
    this.store.edit("circuit", (p) => void p.wires.push({ from, to, color, ...(via?.length ? { via } : {}) }));
  }

  private kindOf(t: string): string | undefined {
    const dot = t.indexOf(".");
    const id = t.slice(0, dot);
    const bEntry = this.boardById(id);
    const pins: PartPin[] = bEntry ? bEntry.def.pins : this.store.def(this.store.project.parts.find((p) => p.id === id)?.type ?? "")?.pins ?? [];
    return pins.find((p) => p.name === t.slice(dot + 1))?.kind;
  }

  /** Notify only if the user tries to drag an element while simulation is running (plain clicks still select cleanly). */
  private watchBlockedDrag(ev: PointerEvent): void {
    const sx = ev.clientX;
    const sy = ev.clientY;
    let notified = false;
    const move = (e: PointerEvent) => {
      if (notified) return;
      if (Math.hypot(e.clientX - sx, e.clientY - sy) >= 5) {
        notified = true;
        this.onEditBlocked();
        up();
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  private startDrag(ev: PointerEvent, id: string): void {
    if (ev.button !== 0) return;
    ev.stopPropagation();
    if (this.pendingFrom) return this.cancelWire();
    const isBoard = this.boardNodes.has(id);
    if (ev.shiftKey && !isBoard) {
      const ids = new Set(this.selectedParts());
      if (!ids.delete(id)) ids.add(id);
      return this.selectGroup(ids);
    }
    if (!this.group.has(id)) this.select(isBoard ? (this.frame ? null : { kind: "board", id }) : { kind: "part", id });
    if (this.readOnly || (isBoard && this.frame)) return;
    if (this._locked) {
      this.watchBlockedDrag(ev);
      return;
    }
    const start = this.toWorld(ev);
    if (this.group.has(id)) return this.dragGroup(start);
    const inst = isBoard ? undefined : this.store.project.parts.find((p) => p.id === id);
    const bEntry = isBoard ? this.boardById(id) : undefined;
    const origin = isBoard ? { x: bEntry!.inst.x, y: bEntry!.inst.y } : { x: inst!.x, y: inst!.y };
    const target = { ...origin };
    const g = ev.currentTarget as SVGGElement;
    const def = inst && this.store.def(inst.type);
    const livePos = (): { x: number; y: number } => {
      if (!isBoard) return inst!;
      const bi = this.store.project.boards?.find((b) => b.id === id);
      if (bi) return bi;
      return (this.store.project.boardPos ??= { ...origin });
    };
    let lastX = origin.x;
    let lastY = origin.y;
    const move = (e: PointerEvent) => {
      const w = this.toWorld(e);
      let nx = snap(origin.x + w.x - start.x);
      let ny = snap(origin.y + w.y - start.y);
      // Over a breadboard the legs drop into its holes, half a step off the grid.
      if (inst && def && !e.altKey) {
        const s = seat({ ...inst, x: nx, y: ny }, def, this.store.project.parts, this.defOf);
        if (s) {
          nx += s.dx;
          ny += s.dy;
        }
      }
      if (nx === lastX && ny === lastY) return;
      lastX = target.x = nx;
      lastY = target.y = ny;
      const live = livePos();
      live.x = target.x;
      live.y = target.y;
      if (isBoard && id === "board" && this.store.project.boardPos) {
        this.store.project.boardPos.x = target.x;
        this.store.project.boardPos.y = target.y;
      }
      g.setAttribute("transform", inst && def ? this.transform(inst, def) : placement({ ...bEntry!.inst, x: target.x, y: target.y }, bEntry!.def));
      this.scheduleWires();
      this.onViewChange();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (target.x === origin.x && target.y === origin.y) return;
      const live = livePos();
      // Put it back first so undo returns to the starting point.
      Object.assign(live, origin);
      if (isBoard && id === "board" && this.store.project.boardPos) Object.assign(this.store.project.boardPos, origin);
      this.store.edit("layout", (p) => {
        if (isBoard) {
          const bi = p.boards?.find((b) => b.id === id);
          if (bi) Object.assign(bi, target);
          if (id === "board" || !p.boards?.length) Object.assign((p.boardPos ??= { ...origin }), target);
        } else {
          Object.assign(p.parts.find((x) => x.id === id)!, target);
        }
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  private dragGroup(start: { x: number; y: number }): void {
    const moved = this.store.project.parts.filter((p) => this.group.has(p.id)).map((p) => ({ p, x: p.x, y: p.y }));
    let d = { x: 0, y: 0 };
    const put = (dx: number, dy: number) => {
      for (const m of moved) Object.assign(m.p, { x: m.x + dx, y: m.y + dy });
    };
    const move = (e: PointerEvent) => {
      const w = this.toWorld(e);
      const nx = snap(w.x - start.x);
      const ny = snap(w.y - start.y);
      if (nx === d.x && ny === d.y) return;
      d = { x: nx, y: ny };
      put(d.x, d.y);
      for (const m of moved) {
        const def = this.store.def(m.p.type);
        if (def) this.placed.get(m.p.id)?.g.setAttribute("transform", this.transform(m.p, def));
      }
      this.scheduleWires();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!d.x && !d.y) return;
      put(0, 0);
      const ids = new Set(moved.map((m) => m.p.id));
      this.store.edit("layout", (p) => {
        for (const x of p.parts) if (ids.has(x.id)) Object.assign(x, { x: x.x + d.x, y: x.y + d.y });
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  /** Select what a rectangle touches. */
  private rubberBand(ev: PointerEvent): void {
    const a = this.toWorld(ev);
    const box = svg("rect", { class: "rubber" });
    this.overlay.replaceChildren(box);
    let r = { x: a.x, y: a.y, w: 0, h: 0 };
    const move = (e: PointerEvent) => {
      const b = this.toWorld(e);
      r = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
      for (const [k, v] of Object.entries({ x: r.x, y: r.y, width: r.w, height: r.h })) box.setAttribute(k, String(v));
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      this.overlay.replaceChildren();
      this.selectGroup(this.store.project.parts.filter((p) => {
        const d = this.store.def(p.type);
        return d && p.x < r.x + r.w && p.x + d.width > r.x && p.y < r.y + r.h && p.y + d.height > r.y;
      }).map((p) => p.id));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  private bindCanvas(): void {
    this.root.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      if (ev.ctrlKey || ev.metaKey || Math.abs(ev.deltaY) >= 50) this.zoom(Math.exp(-ev.deltaY * 0.003), ev);
      else {
        this.pan.x -= ev.deltaX;
        this.pan.y -= ev.deltaY;
        this.autoFitted = false;
        this.schedulePan();
      }
    }, { passive: false });
    this.root.addEventListener("contextmenu", (ev) => {
      if (this.pendingFrom) {
        ev.preventDefault();
        this.cancelWire();
      }
    });
    this.root.addEventListener("pointerdown", (ev) => {
      this.root.focus({ preventScroll: true });
      if (this.pendingFrom && ev.button === 2) {
        ev.preventDefault();
        this.cancelWire();
        return;
      }
      if (ev.shiftKey && ev.button === 0 && !this.pendingFrom && !this.editLocked) return this.rubberBand(ev);
      this.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (this.pendingFrom) {
        this.canvasDown = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, moved: false };
      } else {
        this.select(null);
      }
      this.root.setPointerCapture(ev.pointerId);
      this.root.classList.add("panning");
    });
    this.root.addEventListener("pointermove", (ev) => {
      if (this.pendingFrom) {
        this.pendingWirePt = this.toWorld(ev);
        if (!this.pendingWireRaf) {
          this.pendingWireRaf = requestAnimationFrame(() => {
            this.pendingWireRaf = 0;
            this.drawPendingWire();
          });
        }
      }
      const prev = this.pointers.get(ev.pointerId);
      if (!prev) return;
      if (this.canvasDown && this.canvasDown.id === ev.pointerId) {
        if (!this.canvasDown.moved && Math.hypot(ev.clientX - this.canvasDown.x, ev.clientY - this.canvasDown.y) > 6) {
          this.canvasDown.moved = true;
        }
        if (!this.canvasDown.moved) return;
      }
      if (this.pointers.size === 2) {
        const other = [...this.pointers].find(([id]) => id !== ev.pointerId)![1];
        const before = Math.hypot(prev.x - other.x, prev.y - other.y);
        const now = Math.hypot(ev.clientX - other.x, ev.clientY - other.y);
        if (before > 10) this.zoom(now / before, { clientX: (ev.clientX + other.x) / 2, clientY: (ev.clientY + other.y) / 2 });
      } else {
        this.pan.x += ev.clientX - prev.x;
        this.pan.y += ev.clientY - prev.y;
        this.autoFitted = false;
        this.schedulePan();
      }
      this.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    });
    const end = (ev: PointerEvent) => {
      if (this.canvasDown && this.canvasDown.id === ev.pointerId) {
        const wasClick = !this.canvasDown.moved && ev.type === "pointerup" && ev.button === 0;
        this.canvasDown = null;
        if (wasClick && this.pendingFrom) {
          const p = this.toWorld(ev);
          this.placeWireBend({ x: snap(p.x), y: snap(p.y) });
        }
      }
      this.pointers.delete(ev.pointerId);
      if (!this.pointers.size) this.root.classList.remove("panning");
    };
    this.root.addEventListener("pointerup", end);
    this.root.addEventListener("pointercancel", end);
  }
}

/** Milliamps into a part at one of its pins, when any of its elements meets it there. */
export function into(flows: Flow[] | undefined, pin: string): number | null {
  let ma: number | null = null;
  for (const f of flows ?? []) {
    if (f.from === pin) ma = (ma ?? 0) + f.ma;
    else if (f.to === pin) ma = (ma ?? 0) - f.ma;
  }
  return ma;
}

/** A current as a person reads it: mA below an ampere, µA below a milliampere. */
export function amps(ma: number): string {
  const a = Math.abs(ma);
  if (a < 0.005) return "0 mA";
  if (a < 1) return `${(ma * 1000).toFixed(0)} µA`;
  if (a < 1000) return `${ma.toFixed(a < 10 ? 2 : 1)} mA`;
  return `${(ma / 1000).toFixed(2)} A`;
}
