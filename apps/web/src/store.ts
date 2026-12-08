// The project being edited, its undo history, and the user's part library.

import { BOARDS, LIBRARY, MAX_BOARDS, boardsOf, checkedBoards, checkedInstances, checkedLinks, checkedWires, codeFreeProblem, normalizeRobotScene, plainDrawing, validatePart, type BoardInstance, type PackageSpec, type PartDef, type PartInstance, type Project, type RobotScene, type Wire } from "@lioslab/sdk";
import { MAIN, parseFiles, type SourceFile } from "./files.ts";
import { LEARN } from "./host.ts";

const PROJECT_KEY = "lioslab.project";
const PARTS_KEY = "lioslab.parts";
const SKETCH_KEY = "lioslab.sketch.";
const FILES_KEY = "lioslab.files.";

/** Parts people made, as far as they may be used here: in lioslab learn only those put together from others. */
function allowed(defs: PartDef[]): PartDef[] {
  if (!LEARN) return defs;
  return defs.filter((d) => d.circuit && !codeOf(d).length).map(plain);
}
const plain = (d: PartDef): PartDef => ({
  // A chip is drawn from its package, not by its maker.
  ...d, svg: d.package ? d.svg : `<rect x="-4" y="-4" width="${d.width + 8}" height="${d.height + 8}" rx="5" fill="#64748b" fill-opacity=".12" stroke="#64748b" stroke-dasharray="4 3"/>`,
  circuit: d.circuit && { ...d.circuit, defs: allowed(d.circuit.defs ?? []) },
});

/** A pin a chip made from a selection would have. */
export interface IcPin {
  /** The terminal inside that it stands for. */
  terminal: string;
  name: string;
  kind?: "vcc" | "gnd" | "io";
  info?: string;
  /** What it is wired to outside. */
  outer: string[];
}

export interface IcOptions {
  package?: PackageSpec;
  /** In package order: pin 1 first. */
  pins?: { terminal: string; name: string; kind?: "vcc" | "gnd" | "io"; no?: number }[];
  /** Put the chip on the bench in place of the parts; otherwise it only goes into the library. */
  replace?: boolean;
  family?: string;
}

/**
 * Chips a circuit from elsewhere brings, as far as they may be shown in
 * lioslab learn: made of built-in parts, without code, drawn plainly.
 */
export function safeParts(list: unknown): PartDef[] {
  const defs: PartDef[] = [];
  for (const raw of Array.isArray(list) ? list.slice(0, 20) : []) {
    try {
      defs.push(validatePart(raw));
    } catch {
      // Left out.
    }
  }
  return defs.filter((d) => !Object.hasOwn(LIBRARY, d.type) && !codeFreeProblem(d, (t) => Object.hasOwn(LIBRARY, t), defs)).map(plainDrawing);
}

type Listener = (what: "layout" | "circuit" | "board") => void;

export function emptyProject(board: string): Project {
  return { version: 1, board, parts: [], wires: [], customParts: [], boardPos: { x: 320, y: 60 } };
}

export function parseProject(value: unknown): Project {
  const p = value as Project;
  if (LEARN && p?.board === "rpi3") throw new Error("the Raspberry Pi is not in this playground");
  if (!p || typeof p !== "object" || (p.version !== 1 && p.version !== 2) || !Object.hasOwn(BOARDS, p.board) || !Array.isArray(p.parts) || !Array.isArray(p.wires)) {
    throw new Error("not a lioslab project file");
  }
  const customParts = allowed((Array.isArray(p.customParts) ? p.customParts : []).map((d) => validatePart(d)));
  const parts = checkedInstances(p.parts);
  const wires = checkedWires(p.wires);
  const normRot = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) && n % 360 !== 0 ? ((n % 360) + 360) % 360 : 0;
  };
  const posOf = (b: { x: number; y: number; rotate?: number }) => {
    const r = normRot(b.rotate);
    return r ? { x: b.x, y: b.y, rotate: r } : { x: b.x, y: b.y };
  };
  const bp = p.boardPos;
  const boardPos = bp && Number.isFinite(bp.x) && Number.isFinite(bp.y) ? posOf(bp) : { x: 320, y: 60 };
  const boards = p.boards ? checkedBoards(p.boards, (id) => Object.hasOwn(BOARDS, id) && (!LEARN || id !== "rpi3")) : [];
  const links = p.links ? checkedLinks(p.links) : [];
  const robot = p.robot ? normalizeRobotScene(p.robot) ?? undefined : undefined;
  if (boards.length > 1) {
    return {
      version: 2, board: boards[0].board, boardPos: posOf(boards[0]),
      boards, parts, wires, ...(links.length ? { links } : {}), ...(robot ? { robot } : {}), customParts,
    };
  }
  const first = boards[0];
  return {
    version: 1, board: first?.board ?? p.board, parts, wires, customParts,
    boardPos: first ? posOf(first) : boardPos,
    ...(links.length ? { links } : {}),
    ...(robot ? { robot } : {}),
  };
}

/** The code of a part and of those inside it. */
export function codeOf(def: PartDef): string[] {
  return [...(def.logic ? [def.logic] : []), ...(def.circuit?.defs ?? []).flatMap(codeOf)];
}

/** The part with some of the code replaced by a warning. */
export function withoutCode(def: PartDef, off: Set<string>): PartDef {
  return {
    ...def,
    ...(def.logic && off.has(def.logic) ? { logic: 'part.warn("Its code is switched off because the simulator hung. Edit the part to use it again.")' } : {}),
    ...(def.circuit?.defs ? { circuit: { ...def.circuit, defs: def.circuit.defs.map((d) => withoutCode(d, off)) } } : {}),
  };
}

export class Store {
  project: Project;
  /** Parts the user made, kept across projects. */
  userParts: PartDef[] = [];
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private listeners: Listener[] = [];

  private readonly kept: boolean;

  /** Without `kept`, nothing is read from or written to this browser. */
  constructor(kept = true, project = emptyProject("uno")) {
    this.kept = kept;
    this.project = project;
    if (!kept) return;
    try {
      const saved = localStorage.getItem(PROJECT_KEY);
      if (saved) this.project = parseProject(JSON.parse(saved));
    } catch (err) {
      console.warn("saved project ignored:", err);
    }
    try {
      for (const p of JSON.parse(localStorage.getItem(PARTS_KEY) ?? "[]")) this.userParts.push(...allowed([validatePart(p)]));
    } catch (err) {
      console.warn("saved parts ignored:", err);
    }
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  onChange(fn: Listener): void {
    this.listeners.push(fn);
  }

  /** Edit the project. `circuit` edits rebuild what the engine sees. */
  edit(what: "layout" | "circuit" | "board", fn: (p: Project) => void): void {
    this.undoStack.push(JSON.stringify(this.project));
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
    fn(this.project);
    this.changed(what);
  }

  private boardSig(p: Project): string {
    return boardsOf(p).map((b) => `${b.id}:${b.board}`).join(",");
  }

  replace(p: Project): void {
    this.undoStack.push(JSON.stringify(this.project));
    this.redoStack = [];
    const board = this.boardSig(p) !== this.boardSig(this.project);
    this.project = p;
    this.changed(board ? "board" : "circuit");
  }

  undo(): void {
    this.travel(this.undoStack, this.redoStack);
  }
  redo(): void {
    this.travel(this.redoStack, this.undoStack);
  }

  private travel(from: string[], to: string[]): void {
    const s = from.pop();
    if (s === undefined) return;
    to.push(JSON.stringify(this.project));
    const next = JSON.parse(s) as Project;
    const board = this.boardSig(next) !== this.boardSig(this.project);
    this.project = next;
    this.changed(board ? "board" : "circuit");
  }

  private changed(what: "layout" | "circuit" | "board"): void {
    this.save(PROJECT_KEY, JSON.stringify(this.project));
    for (const fn of this.listeners) fn(what);
  }

  private save(key: string, value: string): void {
    if (!this.kept) return;
    try {
      localStorage.setItem(key, value);
    } catch (err) {
      console.warn("cannot save:", err);
    }
  }

  def(type: string): PartDef | undefined {
    return (Object.hasOwn(LIBRARY, type) ? LIBRARY[type] : undefined) ?? this.project.customParts.find((p) => p.type === type) ?? this.userParts.find((p) => p.type === type);
  }

  saveUserPart(def: PartDef): void {
    const i = this.userParts.findIndex((p) => p.type === def.type);
    if (i >= 0) this.userParts[i] = def;
    else this.userParts.push(def);
    this.save(PARTS_KEY, JSON.stringify(this.userParts));
    if (this.project.parts.some((p) => p.type === def.type)) {
      this.edit("circuit", (p) => {
        p.customParts = [...p.customParts.filter((d) => d.type !== def.type), def];
        const pins = new Set(def.pins.map((x) => x.name));
        const ids = new Set(p.parts.filter((x) => x.type === def.type).map((x) => x.id));
        p.wires = p.wires.filter((w) => [w.from, w.to].every((t) => {
          const dot = t.indexOf(".");
          return !ids.has(t.slice(0, dot)) || pins.has(t.slice(dot + 1));
        }));
      });
    } else for (const fn of this.listeners) fn("layout");
  }

  deleteUserPart(type: string): void {
    this.userParts = this.userParts.filter((p) => p.type !== type);
    this.save(PARTS_KEY, JSON.stringify(this.userParts));
    if (!this.project.parts.some((p) => p.type === type)) {
      this.project.customParts = this.project.customParts.filter((d) => d.type !== type);
    }
    for (const fn of this.listeners) fn("layout");
  }

  /** Ids for new parts, distinct from those there and from each other. */
  private freeId(type: string, taken: Set<string>): string {
    const stem = type.replace(/[^a-z0-9]/g, "");
    let n = 1;
    while (taken.has(`${stem}${n}`)) n++;
    taken.add(`${stem}${n}`);
    return `${stem}${n}`;
  }

  /**
   * Make one part of some on the bench. Wires that leave the group become its
   * pins; without any, all pins nothing inside is wired to do.
   */
  combine(ids: string[], name: string, opts: IcOptions = {}): string {
    const plan = this.split(ids);
    const { parts, own, crossing, rest, x0, y0 } = plan;
    const replace = opts.replace ?? true;
    const chosen: NonNullable<IcOptions["pins"]> = opts.pins ?? plan.pins.map((p) => ({ terminal: p.terminal, name: p.name, kind: p.kind }));
    const names = new Map<string, string>();
    const pins: PartDef["pins"] = [];
    chosen.forEach((c, i) => {
      const p = plan.at(c.terminal);
      if (!p) return;
      names.set(c.terminal, c.name);
      const kind = c.kind ?? p.pin.kind;
      pins.push({ name: c.name, x: Math.round(p.x), y: Math.round(p.y), ...(kind ? { kind } : {}), ...(p.pin.info ? { info: p.pin.info } : {}), ...(opts.package ? { no: c.no ?? i + 1 } : {}) });
    });
    const stem = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "group";
    let type = opts.package ? `ic-${stem}` : stem;
    for (let n = 2, base = type; this.def(type); n++) type = `${base}-${n}`;
    const defs = [...new Set(parts.map((p) => p.type))].map((t) => this.def(t)!).filter((d) => d.custom);
    const width = Math.max(10, ...parts.map((p) => p.x - x0 + this.def(p.type)!.width));
    const height = Math.max(10, ...parts.map((p) => p.y - y0 + this.def(p.type)!.height));
    const def = validatePart({
      type, name: name.trim() || "Group", category: "Custom", width, height, pins, props: [], controls: [], custom: true,
      ...(opts.package ? { package: opts.package, version: 1, ...(opts.family ? { family: opts.family } : {}) } : {}),
      svg: `<rect x="-4" y="-4" width="${width + 8}" height="${height + 8}" rx="5" fill="#64748b" fill-opacity=".12" stroke="#64748b" stroke-dasharray="4 3"/>`,
      circuit: {
        parts: parts.map((p) => ({ ...structuredClone(p), x: p.x - x0, y: p.y - y0 })),
        wires: [...own, ...[...names].map(([t, n]) => ({ from: `self.${n}`, to: t })), ...[...plan.alias].filter(([, t]) => names.has(t)).map(([a, t]) => ({ from: `self.${names.get(t)}`, to: a }))],
        defs,
      },
    });
    this.userParts.push(def);
    this.save(PARTS_KEY, JSON.stringify(this.userParts));
    if (!replace) {
      for (const fn of this.listeners) fn("layout");
      return type;
    }
    const id = this.freeId(type.replace(/^ic-/, ""), new Set(this.project.parts.map((p) => p.id)));
    this.edit("circuit", (p) => {
      p.parts = [...p.parts.filter((q) => !plan.inside.has(q.id)), { id, type, x: x0, y: y0 }];
      p.customParts = p.customParts.filter((d) => p.parts.some((q) => q.type === d.type));
      p.customParts.push(def);
      p.wires = [...rest, ...crossing.filter((c) => names.has(c.inner)).map((c) => ({ from: `${id}.${names.get(c.inner)}`, to: c.outer, color: c.color }))];
    });
    return id;
  }

  /** The pins a part made of these would have: wires that leave them, or else what nothing inside is wired to. */
  icPins(ids: string[]): IcPin[] {
    return this.split(ids).pins;
  }

  private split(ids: string[]) {
    const inside = new Set(ids);
    const parts = this.project.parts.filter((p) => inside.has(p.id));
    if (!parts.length || parts.some((p) => !this.def(p.type))) throw new Error("select the parts to combine first");
    const owner = (t: string) => t.slice(0, t.indexOf("."));
    const own: Wire[] = [];
    const crossing: { inner: string; outer: string; color?: string }[] = [];
    const rest: Wire[] = [];
    for (const w of this.project.wires) {
      const [a, b] = [inside.has(owner(w.from)), inside.has(owner(w.to))];
      if (a && b) own.push(w);
      else if (a) crossing.push({ inner: w.from, outer: w.to, color: w.color });
      else if (b) crossing.push({ inner: w.to, outer: w.from, color: w.color });
      else rest.push(w);
    }
    const x0 = Math.min(...parts.map((p) => p.x));
    const y0 = Math.min(...parts.map((p) => p.y));
    const at = (t: string) => {
      const p = parts.find((q) => q.id === owner(t));
      const d = p && this.def(p.type);
      const pin = d?.pins.find((q) => q.name === t.slice(p!.id.length + 1));
      if (!p || !d || !pin) return null;
      const r = ((p.rotate ?? 0) * Math.PI) / 180;
      const [dx, dy] = [pin.x - d.width / 2, pin.y - d.height / 2];
      return { pin, x: p.x - x0 + d.width / 2 + dx * Math.cos(r) - dy * Math.sin(r), y: p.y - y0 + d.height / 2 + dx * Math.sin(r) + dy * Math.cos(r) };
    };
    let open = [...new Set(crossing.map((c) => c.inner))];
    if (!open.length) {
      const wired = new Set(own.flatMap((w) => [w.from, w.to]));
      open = parts.flatMap((p) => this.def(p.type)!.pins.filter((q) => !q.hidden).map((q) => `${p.id}.${q.name}`)).filter((t) => !wired.has(t));
    }
    const pins: IcPin[] = [];
    const alias = new Map<string, string>();
    for (const t of open) {
      const p = at(t);
      if (!p) continue;
      const outer = crossing.filter((c) => c.inner === t).map((c) => c.outer);
      // A wire to a supply makes it a supply pin.
      const rail = outer.map((o) => (o.startsWith("board.") ? BOARDS[this.project.board]?.pins.find((b) => b.name === o.slice(6)) : undefined)).find((b) => b?.rail !== undefined);
      const kind = p.pin.kind ?? (rail ? (rail.rail ? "vcc" : "gnd") : undefined);
      const base = kind === "vcc" ? "VCC" : kind === "gnd" ? "GND" : p.pin.name;
      const name = pins.some((q) => q.name === base) ? (kind ? base : t.replace(".", "_")) : base;
      const same = kind && pins.find((q) => q.name === name);
      if (same) {
        // Every wire to the same supply is one pin.
        alias.set(t, same.terminal);
        continue;
      }
      pins.push({ terminal: t, name, ...(kind ? { kind } : {}), ...(p.pin.info ? { info: p.pin.info } : {}), outer });
    }
    return { inside, parts, own, crossing, rest, x0, y0, at, pins, alias };
  }

  /** Put what a combined part is made of back on the bench. */
  takeApart(id: string): string[] {
    const inst = this.project.parts.find((p) => p.id === id);
    const def = inst && this.def(inst.type);
    if (!inst || !def?.circuit) return [];
    const circuit = def.circuit;
    const taken = new Set(this.project.parts.map((p) => p.id));
    const names = new Map(circuit.parts.map((p) => [p.id, this.freeId(p.type, taken)]));
    const turn = inst.rotate ?? 0;
    const [cos, sin] = [Math.cos((turn * Math.PI) / 180), Math.sin((turn * Math.PI) / 180)];
    const parts: PartInstance[] = circuit.parts.map((p) => {
      const d = this.def(p.type) ?? circuit.defs?.find((c) => c.type === p.type);
      const [w, h] = [(d?.width ?? 0) / 2, (d?.height ?? 0) / 2];
      const [dx, dy] = [p.x + w - def.width / 2, p.y + h - def.height / 2];
      return {
        ...structuredClone(p), id: names.get(p.id)!, rotate: ((p.rotate ?? 0) + turn) % 360,
        x: Math.round(inst.x + def.width / 2 + dx * cos - dy * sin - w), y: Math.round(inst.y + def.height / 2 + dx * sin + dy * cos - h),
      };
    });
    const real = (t: string) => {
      const dot = t.indexOf(".");
      return `${names.get(t.slice(0, dot))}${t.slice(dot)}`;
    };
    // One of the terminals behind each pin stands for it.
    const stand = new Map<string, string>();
    const wires: Wire[] = [];
    const selfPin = (t: string) => (t.startsWith("self.") ? t.slice(5) : null);
    for (const w of circuit.wires) {
      const [a, b] = [selfPin(w.from), selfPin(w.to)];
      if (a !== null && b === null && !stand.has(a)) stand.set(a, real(w.to));
      else if (b !== null && a === null && !stand.has(b)) stand.set(b, real(w.from));
      else if (a === null || b === null || (stand.has(a) && stand.has(b))) wires.push({ from: a === null ? real(w.from) : stand.get(a)!, to: b === null ? real(w.to) : stand.get(b)!, color: w.color });
    }
    const outside = (t: string) => (t.startsWith(`${id}.`) ? stand.get(t.slice(id.length + 1)) : t);
    this.edit("circuit", (p) => {
      p.parts = [...p.parts.filter((q) => q.id !== id), ...parts];
      for (const d of circuit.defs ?? []) if (!p.customParts.some((c) => c.type === d.type)) p.customParts.push(d);
      p.customParts = p.customParts.filter((d) => p.parts.some((q) => q.type === d.type));
      p.wires = [...p.wires.flatMap((w) => {
        const [from, to] = [outside(w.from), outside(w.to)];
        return from && to ? [{ ...w, from, to }] : [];
      }), ...wires];
    });
    return parts.map((p) => p.id);
  }

  removeParts(ids: Set<string>): void {
    this.edit("circuit", (p) => {
      p.parts = p.parts.filter((x) => !ids.has(x.id));
      p.wires = p.wires.filter((w) => [w.from, w.to].every((t) => !ids.has(t.slice(0, t.indexOf(".")))));
      p.customParts = p.customParts.filter((d) => p.parts.some((x) => x.type === d.type));
    });
  }

  addPart(def: PartDef, x: number, y: number): string {
    const id = this.freeId(def.type, new Set(this.project.parts.map((p) => p.id)));
    this.edit("circuit", (p) => {
      if (def.custom && !p.customParts.some((d) => d.type === def.type)) p.customParts.push(def);
      p.parts.push({ id, type: def.type, x, y });
    });
    return id;
  }

  removePart(id: string): void {
    this.removeParts(new Set([id]));
  }

  /** All boards in this project (always at least one). */
  boards(): BoardInstance[] {
    return boardsOf(this.project);
  }

  /** Add another board to the canvas (up to MAX_BOARDS). */
  addBoard(boardType: string): BoardInstance | null {
    const existing = this.boards();
    if (existing.length >= MAX_BOARDS || !Object.hasOwn(BOARDS, boardType)) return null;
    const taken = new Set(existing.map((b) => b.id));
    let n = existing.length + 1;
    while (taken.has(`board${n}`)) n++;
    const id = `board${n}`;
    let right = 320;
    let top = 60;
    for (const b of existing) {
      const def = BOARDS[b.board];
      const w = (b.rotate ?? 0) % 180 ? (def?.height ?? 180) : (def?.width ?? 180);
      const cx = b.x + (def?.width ?? 180) / 2;
      const edge = cx + w / 2 + 50;
      if (edge > right) {
        right = Math.round(edge / 10) * 10;
        top = b.y;
      }
    }
    const added: BoardInstance = { id, board: boardType, x: right, y: top };
    this.edit("board", (p) => {
      const list = boardsOf(p).map((b) => ({ ...b }));
      list.push(added);
      p.version = 2;
      p.boards = list;
      p.board = list[0].board;
      p.boardPos = { x: list[0].x, y: list[0].y, ...(list[0].rotate ? { rotate: list[0].rotate } : {}) };
    });
    return added;
  }

  /** Remove a board (keeping at least one) along with wires and links attached to it. */
  removeBoard(boardId: string): boolean {
    const existing = this.boards();
    if (existing.length <= 1 || !existing.some((b) => b.id === boardId)) return false;
    this.edit("board", (p) => {
      const list = boardsOf(p).filter((b) => b.id !== boardId).map((b) => ({ ...b }));
      p.wires = p.wires.filter((w) => !w.from.startsWith(`${boardId}.`) && !w.to.startsWith(`${boardId}.`));
      if (p.links) p.links = p.links.filter((l) => l.from.board !== boardId && l.to.board !== boardId);
      if (list.length === 1 && list[0].id === "board") {
        p.version = 1;
        p.boards = undefined;
      } else {
        p.version = 2;
        p.boards = list;
      }
      p.board = list[0].board;
      p.boardPos = { x: list[0].x, y: list[0].y, ...(list[0].rotate ? { rotate: list[0].rotate } : {}) };
    });
    return true;
  }

  /** Change the chip/board type of one board instance. */
  setBoardType(boardId: string, boardType: string): void {
    if (!Object.hasOwn(BOARDS, boardType)) return;
    const validPins = new Set(BOARDS[boardType].pins.map((x) => x.name));
    this.edit("board", (p) => {
      if (p.boards?.length) {
        const inst = p.boards.find((b) => b.id === boardId);
        if (inst) inst.board = boardType;
        p.board = p.boards[0].board;
      } else {
        p.board = boardType;
      }
      p.wires = p.wires.filter((w) => [w.from, w.to].every((t) => !t.startsWith(`${boardId}.`) || validPins.has(t.slice(boardId.length + 1))));
    });
  }

  /** Update or clear the project's 3D robot simulation scene without resetting the circuit. */
  setRobot(robot: RobotScene | undefined): void {
    const clean = robot ? normalizeRobotScene(robot) ?? undefined : undefined;
    this.edit("layout", (p) => {
      if (clean) p.robot = clean;
      else delete p.robot;
    });
  }

  /** Storage key for a board instance's sketch files (preserves v1 key for primary board). */
  fileKey(boardId: string, boardType: string): string {
    return boardId === "board" ? boardType : `${boardId}.${boardType}`;
  }

  /** The files of the board's sketch, if there is one. */
  files(board: string): SourceFile[] | null {
    try {
      const saved = localStorage.getItem(FILES_KEY + board);
      if (saved) return parseFiles(JSON.parse(saved));
    } catch (err) {
      console.warn("saved sketch ignored:", err);
    }
    // From before sketches had several files.
    const text = localStorage.getItem(SKETCH_KEY + board);
    return text === null ? null : [{ name: MAIN, text }];
  }
  saveFiles(board: string, files: SourceFile[]): void {
    this.save(FILES_KEY + board, JSON.stringify(files));
  }
}
