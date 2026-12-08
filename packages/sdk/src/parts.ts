// The part model: what a part declares (drawing, pins, settings) and the API
// its behaviour is written against. Built-in and custom parts use the same.

import { drawPackage, packageProblem } from "./ic.ts";
import type { RobotScene } from "./robot.ts";

export interface PartPin {
  /** The name is not printed on the part: the bench writes this beside the pin. */
  tag?: string;
  /** The tag shows only while the part is pointed at, selected or being wired. */
  quiet?: boolean;
  name: string;
  x: number;
  y: number;
  /** `vcc` and `gnd` pins decide whether the part is powered. */
  kind?: "vcc" | "gnd" | "io";
  /** What the pin is for. */
  info?: string;
  /** Internal node without a terminal on the drawing. */
  hidden?: boolean;
  /** Number on the package, for parts drawn from `package`. */
  no?: number;
}

export type PropValue = number | string | boolean;

export interface PartProp {
  key: string;
  label: string;
  type: "number" | "text" | "color" | "bool" | "select";
  default: PropValue;
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
}

/** Something the person at the bench operates while the board runs. */
export interface PartControl {
  key: string;
  label: string;
  type: "button" | "toggle" | "slider";
  default: number;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  /** Keyboard key that presses a button; `{{prop}}` takes it from a setting. */
  hotkey?: string;
  /**
   * How far a slider wanders in a second when its values are random, in its
   * own unit; 0 keeps it still. Left out: a hundredth of its range.
   */
  wander?: number;
}

export interface PartDef {
  type: string;
  name: string;
  category: string;
  description?: string;
  width: number;
  height: number;
  pins: PartPin[];
  props?: PartProp[];
  controls?: PartControl[];
  /**
   * SVG markup in the part's own coordinates. `{{prop}}` inserts a setting.
   * Elements with an `id` can be changed by `show`; an element with
   * `data-control="key"` operates that control; `<image id>` shows pixels.
   */
  svg: string;
  /** Behaviour as JavaScript source: the body of a function taking `part`. */
  logic?: string;
  /** Behaviour of built-in parts. */
  setup?: (part: PartApi) => void;
  /** Made of other parts. */
  circuit?: PartCircuit;
  /** The drawing shows where the pins are. */
  marked?: boolean;
  /** Saved by the user rather than shipped with lioslab. */
  custom?: boolean;
  /** Legs of other parts that land on its pins are joined to them, as in a breadboard. */
  socket?: boolean;
  /** Drawn as a chip of this kind; pins go by their `no`. */
  package?: PackageSpec;
  /** Logic family of the blocks inside, and of its datasheet. */
  family?: string;
  /** What the datasheet allows; going past it warns on the bench. */
  limits?: { vcc?: [number, number]; outMa?: number };
  /** Students cannot open it to see what is inside. */
  hideInside?: boolean;
  /** Counts up each time it is saved. */
  version?: number;
  /** What the IC Designer found it does: for each row of inputs (the first the lowest bit), its outputs. */
  truth?: TruthTable;
}

export interface TruthTable { inputs: string[]; outputs: string[]; rows: string[] }

export type PackageKind = "DIP" | "SOIC" | "SIP" | "TO92" | "TO220";
export interface PackageSpec {
  kind: PackageKind;
  pins: number;
}

/** The inside of a part that is made of parts. */
export interface PartCircuit {
  parts: PartInstance[];
  /** Terminals are `partId.pin`; the part's own pins are `self.pin`. */
  wires: Wire[];
  /** Definitions of inner parts that are not built in. */
  defs?: PartDef[];
}

export interface PinApi {
  readonly name: string;
  /** 0 or 1. Floating pins read 0. */
  read(): 0 | 1;
  /** Voltage in millivolts. */
  mv(): number;
  /** Share of the time the pin is high, 0..1. Fast PWM arrives as its average voltage, not as edges. */
  duty(): number;
  readonly floating: boolean;
  readonly connected: boolean;
  /** Drive high or low (`true` drives to this part's supply, or the board's). */
  drive(level: number | boolean): void;
  release(): void;
  pull(to: "up" | "down" | null, ohms?: number): void;
  /** `maxMa`: complain about more current than this. Default 40. */
  analog(millivolts: number, ohms?: number, maxMa?: number): void;
  /** Called with the new level and the time in microseconds. */
  onEdge(fn: (level: 0 | 1, us: number) => void): void;
  onVoltage(fn: (millivolts: number) => void): void;
}

export interface Timer {
  cancel(): void;
}

export interface PartApi {
  readonly id: string;
  pin(name: string): PinApi;
  prop<T extends PropValue = number>(key: string): T;
  control(key: string): number;
  /** The person moved a control. */
  onControl(key: string, fn: (value: number) => void): void;
  /** Move a control from code, e.g. a latching switch. */
  setControl(key: string, value: number): void;

  /** Virtual time in microseconds. */
  now(): number;
  after(us: number, fn: () => void): Timer;
  every(us: number, fn: () => void): Timer;
  /** Called about 60 times a second, just before the drawing updates. */
  onFrame(fn: (elapsedUs: number) => void): void;

  resistor(a: string, b: string, ohms: number): { set(ohms: number): void; current(): number; average(): number };
  switch(a: string, b: string, closed?: boolean): { set(closed: boolean): void };
  /** Holds its charge; `farads` as in 100e-9. */
  capacitor(a: string, b: string, farads: number): { mv(): number; current(): number };
  /** A coil with `ohms` of wire. Warns when its current is cut off with nowhere to go. */
  inductor(a: string, b: string, henries: number, ohms?: number): { current(): number; average(): number };
  /** A battery or another source that floats: `mv` from minus to plus, behind `ohms`. */
  cell(plus: string, minus: string, mv: number, ohms?: number): { set(mv: number, ohms?: number): void; current(): number; average(): number };
  /**
   * A bipolar transistor: collector current beta times the base current, up
   * to saturation. `force` holds it fully on or off, e.g. for a pulse train.
   */
  bjt(c: string, b: string, e: string, opts?: { beta?: number; pnp?: boolean }): { ib(): number; ic(): number; force(on: boolean | null): void };
  /** A MOSFET by the square law: `vth` in mV, `k` in mA/mV² (1e-3 is 1 A/V²). */
  fet(d: string, g: string, s: string, opts?: { vth?: number; k?: number; p?: boolean }): { id(): number; force(on: boolean | null, gateMv?: number): void };
  /** An op-amp: `high` and `low` are how close its output gets to the supply and to ground, in mV. */
  opamp(out: string, plus: string, minus: string, vcc: string, gnd: string, opts?: { gain?: number; rout?: number; high?: number; low?: number }): { out(): number };
  /** A linear regulator to `mv` above ground, needing `drop` more at its input. */
  regulator(input: string, gnd: string, out: string, mv: number, opts?: { drop?: number }): { out(): number; in(): number };
  diode(anode: string, cathode: string, opts?: { vf?: number; rs?: number }): {
    /** Milliamps now, and on average since the last call. */
    current(): number;
    average(): number;
  };

  i2c(opts: I2cDevice): void;
  spi(opts: SpiDevice): void;
  i2s(opts: I2sDevice): void;
  uart(opts: { rx?: string; tx?: string; baud: number; onByte?(byte: number): void }): { send(data: Uint8Array | string): void };

  /** Behave like a built-in part as well. Pins, settings and controls need the names it uses. */
  use(type: string): void;

  /** Whether the vcc and gnd pins carry a supply of at least `minMv`. */
  powered(minMv?: number): boolean;
  onPower(fn: (on: boolean) => void): void;

  /**
   * For going back in time: `get` lists the part's own variables, `set` puts
   * them back. Contents of arrays and objects in the list are taken care of.
   */
  keep<T extends unknown[]>(get: () => [...T], set: (values: T) => void): void;

  /** Set `attribute` of the drawing's element `id`; `text` sets its content. */
  show(id: string, attribute: string, value: string | number): void;
  /**
   * What a test can read of the part, as the `shown` probe with `key`: an angle,
   * whether it is on, the text it shows. Plain names, no dot; units as the key says.
   */
  state(key: string, value: string | number): void;
  /** Put RGBA pixels into `<image id>`. */
  pixels(id: string, width: number, height: number, rgba: Uint8ClampedArray): void;
  /** Sound the page plays; 0 is silence. */
  tone(hz: number, volume?: number): void;
  log(text: string): void;
  /** A problem with how the part is wired or driven, shown on the bench. */
  warn(text: string | null): void;
  /** Data from the page for this part, such as the files of a card. */
  onData(fn: (data: unknown) => void): void;
  /** Data for the page, such as the files a sketch wrote to a card. */
  send(data: unknown): void;
  /** Feed a live camera frame (JPEG bytes, or null to revert to test pattern) into the SoC camera DMA. */
  setCameraFrame?(data: Uint8Array | null, fmt?: number): void;
  /** Called when the bench is disposed, to detach from shared mediums. */
  onDispose?(fn: () => void): void;
}

export interface I2cDevice {
  sda: string;
  scl: string;
  address: number | (() => number[]);
  /** `read` is the direction bit. Return false to refuse. */
  onStart?(read: boolean, address: number): boolean | void;
  onWrite?(byte: number): boolean | void;
  onRead?(): number;
  onStop?(): void;
}

export interface SpiDevice {
  clk: string;
  mosi?: string;
  miso?: string;
  /** Output to the next device of a chain: gets what `onByte` returns. */
  next?: string;
  /** Chip select, active low. */
  cs?: string;
  /** 0..3, for firmware that bit-bangs. Default 0. */
  mode?: number;
  onSelect?(selected: boolean): void;
  /** One byte in, one byte out. */
  onByte(byte: number): number | void;
  /**
   * For firmware that bit-bangs: what goes out while the next byte comes in.
   * `head` has the bits that came so far on top. Must not change anything.
   */
  reply?(head: number): number;
}

export interface I2sFormat {
  rate: number;
  bits: number;
  channels: number;
}

export interface I2sDevice {
  sck: string;
  ws: string;
  sd: string;
  onTx?(bytes: Uint8Array, fmt: I2sFormat): void;
  onRx?(bytes: Uint8Array, fmt: I2sFormat): number | void;
}

/** A part placed on the bench. */
export interface PartInstance {
  id: string;
  type: string;
  x: number;
  y: number;
  rotate?: number;
  props?: Record<string, PropValue>;
  /** Where the values of its sliders come from, when not from a person. */
  feed?: Feed;
}

/** At `t` ms after the start, these values of its controls. */
export interface FeedPoint {
  t: number;
  v: Record<string, number>;
}

/**
 * `random`: the sliders wander about where they were set, as such a value does
 * in the world; the same `seed` gives the same values. `track`: they follow
 * points, in between them in a straight line, from a file such as a GPX route.
 */
export type Feed =
  | { kind: "random"; every?: number; seed?: number; /** Sliders left where they are set. */ fixed?: string[] }
  | { kind: "track"; points: FeedPoint[]; loop?: boolean; name?: string };

/** Terminals are `partId.pin`; the board's id is `board`. */
export interface Wire {
  from: string;
  to: string;
  color?: string;
  /** Optional intermediate bend waypoints in world coordinates. */
  via?: { x: number; y: number }[];
}

export const MAX_BOARDS = 4;

export interface BoardInstance {
  /** Terminal prefix on wires: "board" for the primary board (v1 compat), "board2", etc. */
  id: string;
  /** Board definition id from BOARDS ("uno" | "esp32" | "pico" | "bluepill" | ...). */
  board: string;
  /** Optional display label on canvas & tabs. */
  label?: string;
  x: number;
  y: number;
  /** Clockwise rotation in degrees (0, 90, 180, 270). */
  rotate?: number;
  /** Optional virtual LAN identity for network-capable boards. */
  net?: {
    hostname?: string;
    ip?: string;
  };
}

export interface VirtualLink {
  kind: "uart";
  from: { board: string; uart: number };
  to: { board: string; uart: number };
}

export interface Project {
  version: 1 | 2;
  board: string;
  parts: PartInstance[];
  wires: Wire[];
  customParts: PartDef[];
  boardPos?: { x: number; y: number; rotate?: number };
  /** Multi-board list. When omitted (v1), implicitly one board with id "board". */
  boards?: BoardInstance[];
  /** Optional non-wired logical links (e.g. UART bridge between boards). */
  links?: VirtualLink[];
  /** Optional 3D robot simulation world & device bindings. */
  robot?: RobotScene;
}

/** Normalized list of boards in a project (always at least one; primary id is "board"). */
export function boardsOf(p: Pick<Project, "board" | "boardPos" | "boards">): BoardInstance[] {
  if (p.boards?.length) return p.boards;
  const pos = p.boardPos ?? { x: 320, y: 60 };
  return [{ id: "board", board: p.board, x: pos.x, y: pos.y, ...(pos.rotate ? { rotate: pos.rotate } : {}) }];
}

export function checkedBoards(raw: unknown, validBoard: (id: string) => boolean): BoardInstance[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: BoardInstance[] = [];
  for (const item of raw.slice(0, MAX_BOARDS)) {
    if (!item || typeof item !== "object") continue;
    const b = item as Record<string, unknown>;
    const id = typeof b.id === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(b.id) ? b.id : "";
    const board = typeof b.board === "string" && validBoard(b.board) ? b.board : "";
    if (!id || !board || seen.has(id)) continue;
    seen.add(id);
    const x = typeof b.x === "number" && Number.isFinite(b.x) ? b.x : 320 + out.length * 260;
    const y = typeof b.y === "number" && Number.isFinite(b.y) ? b.y : 60;
    const rawRot = typeof b.rotate === "number" && Number.isFinite(b.rotate) ? ((b.rotate % 360) + 360) % 360 : 0;
    const label = typeof b.label === "string" && b.label.trim() ? b.label.trim().slice(0, 32) : undefined;
    const rawNet = b.net && typeof b.net === "object" ? (b.net as Record<string, unknown>) : null;
    const net = rawNet
      ? {
          ...(typeof rawNet.hostname === "string" && /^[a-zA-Z0-9.-]{1,48}$/.test(rawNet.hostname) ? { hostname: rawNet.hostname.toLowerCase() } : {}),
          ...(typeof rawNet.ip === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(rawNet.ip) ? { ip: rawNet.ip } : {}),
        }
      : undefined;
    out.push({ id, board, x, y, ...(rawRot ? { rotate: rawRot } : {}), ...(label ? { label } : {}), ...(net && Object.keys(net).length ? { net } : {}) });
  }
  return out;
}

export function checkedLinks(raw: unknown): VirtualLink[] {
  if (!Array.isArray(raw)) return [];
  const out: VirtualLink[] = [];
  for (const item of raw.slice(0, 32)) {
    if (!item || typeof item !== "object") continue;
    const l = item as Record<string, unknown>;
    if (l.kind !== "uart") continue;
    const from = l.from as Record<string, unknown> | undefined;
    const to = l.to as Record<string, unknown> | undefined;
    if (typeof from?.board !== "string" || typeof to?.board !== "string") continue;
    const fu = typeof from.uart === "number" && Number.isInteger(from.uart) && from.uart >= 0 && from.uart < 8 ? from.uart : 0;
    const tu = typeof to.uart === "number" && Number.isInteger(to.uart) && to.uart >= 0 && to.uart < 8 ? to.uart : 0;
    out.push({ kind: "uart", from: { board: from.board, uart: fu }, to: { board: to.board, uart: tu } });
  }
  return out;
}

export function propsOf(def: PartDef, inst: PartInstance): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  for (const p of def.props ?? []) out[p.key] = inst.props?.[p.key] ?? p.default;
  return out;
}

/** Parts may be nested this deep. */
const MAX_DEPTH = 8;

/**
 * Parts inside parts, all the way down: ids are `outer/inner`, and wires
 * reach `outer.pin` where the circuit says `self.pin`.
 */
export function expand(inst: PartInstance, def: PartDef, find: (type: string) => PartDef | undefined, depth = 0): { parts: { inst: PartInstance; def: PartDef }[]; wires: Wire[]; missing: string[] } {
  const out = { parts: [] as { inst: PartInstance; def: PartDef }[], wires: [] as Wire[], missing: [] as string[] };
  if (!def.circuit) return out;
  if (depth >= MAX_DEPTH) throw new Error(`${inst.id.split("/")[0]}: parts inside parts go too deep`);
  const look = (type: string) => find(type) ?? def.circuit!.defs?.find((d) => d.type === type);
  for (const p of def.circuit.parts) {
    const d = look(p.type);
    if (!d) {
      out.missing.push(p.type);
      continue;
    }
    const inner = { ...p, id: `${inst.id}/${p.id}` };
    out.parts.push({ inst: inner, def: d });
    const deeper = expand(inner, d, look, depth + 1);
    out.parts.push(...deeper.parts);
    out.wires.push(...deeper.wires);
    out.missing.push(...deeper.missing);
  }
  const terminal = (t: string) => (t.startsWith("self.") ? inst.id + t.slice(4) : `${inst.id}/${t}`);
  for (const w of def.circuit.wires) out.wires.push({ from: terminal(w.from), to: terminal(w.to) });
  // Supply pins nobody wired take the part's own, as the blocks of a chip do.
  const wired = new Set(def.circuit.wires.flatMap((w) => [w.from, w.to]));
  for (const kind of ["vcc", "gnd"] as const) {
    const own = def.pins.find((p) => p.kind === kind);
    if (!own) continue;
    for (const p of def.circuit.parts) {
      const d = look(p.type);
      for (const pin of d?.pins ?? []) {
        if (pin.kind === kind && !wired.has(`${p.id}.${pin.name}`)) out.wires.push({ from: `${inst.id}.${own.name}`, to: `${inst.id}/${p.id}.${pin.name}` });
      }
    }
  }
  return out;
}

/** Where a pin of a placed part or board is on the bench. */
export function pinSpot(inst: Pick<PartInstance, "x" | "y" | "rotate">, def: Pick<PartDef, "width" | "height">, pin: Pick<PartPin, "x" | "y">): { x: number; y: number } {
  const r = ((inst.rotate ?? 0) * Math.PI) / 180;
  const [cx, cy] = [def.width / 2, def.height / 2];
  const [dx, dy] = [pin.x - cx, pin.y - cy];
  const round = (v: number) => Math.round(v * 1000) / 1000;
  return { x: round(inst.x + cx + dx * Math.cos(r) - dy * Math.sin(r)), y: round(inst.y + cy + dx * Math.sin(r) + dy * Math.cos(r)) };
}

const spotKey = (p: { x: number; y: number }) => `${Math.round(p.x * 2)},${Math.round(p.y * 2)}`;

/** The holes of every socket (breadboard) on the bench, by where they are. */
export function socketHoles(parts: PartInstance[], defOf: (type: string) => PartDef | undefined): Map<string, { terminal: string; x: number; y: number }> {
  const holes = new Map<string, { terminal: string; x: number; y: number }>();
  for (const inst of parts) {
    const def = defOf(inst.type);
    if (!def?.socket) continue;
    for (const p of def.pins) {
      const at = pinSpot(inst, def, p);
      holes.set(spotKey(at), { terminal: `${inst.id}.${p.name}`, ...at });
    }
  }
  return holes;
}

/** Legs pushed into a breadboard: a wire from each to its hole. */
export function plugged(parts: PartInstance[], defOf: (type: string) => PartDef | undefined): Wire[] {
  const holes = socketHoles(parts, defOf);
  if (!holes.size) return [];
  const out: Wire[] = [];
  for (const inst of parts) {
    const def = defOf(inst.type);
    if (!def || def.socket) continue;
    for (const p of def.pins) {
      if (p.hidden) continue;
      const hole = holes.get(spotKey(pinSpot(inst, def, p)));
      if (hole) out.push({ from: `${inst.id}.${p.name}`, to: hole.terminal });
    }
  }
  return out;
}

/** How far to move a part so its legs drop into the nearest holes, if it is over a breadboard. */
export function seat(inst: PartInstance, def: PartDef, parts: PartInstance[], defOf: (type: string) => PartDef | undefined, reach = 6): { dx: number; dy: number } | null {
  if (def.socket) return null;
  const holes = [...socketHoles(parts.filter((p) => p.id !== inst.id), defOf).values()];
  const legs = def.pins.filter((p) => !p.hidden).map((p) => pinSpot(inst, def, p));
  if (!holes.length || !legs.length) return null;
  let best: { dx: number; dy: number; d: number } | null = null;
  for (const leg of legs.slice(0, 1)) {
    for (const h of holes) {
      const dx = h.x - leg.x;
      const dy = h.y - leg.y;
      const d = Math.hypot(dx, dy);
      if (d <= reach && (!best || d < best.d)) best = { dx, dy, d };
    }
  }
  if (!best) return null;
  const map = new Set(holes.map(spotKey));
  // Most legs must land in a hole, or it is only passing over.
  const inHoles = legs.filter((l) => map.has(spotKey({ x: l.x + best!.dx, y: l.y + best!.dy }))).length;
  return inHoles * 2 >= legs.length ? { dx: best.dx, dy: best.dy } : null;
}

export function checkedInstances(list: unknown[]): PartInstance[] {
  const ids = new Set<string>();
  return (list as PartInstance[])
    .filter((x) => x && typeof x.id === "string" && typeof x.type === "string" && Number.isFinite(x.x) && Number.isFinite(x.y) && /^[^\s./]+$/.test(x.id) && !ids.has(x.id) && ids.add(x.id))
    .map((x) => {
      const feed = checkedFeed(x.feed);
      return { id: x.id, type: x.type, x: x.x, y: x.y, rotate: Number(x.rotate) || 0, props: x.props, ...(feed ? { feed } : {}) };
    });
}

/** A feed from outside, kept to numbers and a sensible size; anything else is dropped. */
export function checkedFeed(v: unknown): Feed | undefined {
  const f = v as Feed | undefined;
  if (!f || typeof f !== "object") return undefined;
  if (f.kind === "random") {
    const every = Number(f.every);
    const seed = Number(f.seed);
    const fixed = Array.isArray(f.fixed) ? f.fixed.filter((k: unknown): k is string => typeof k === "string" && /^[\w-]{1,40}$/.test(k)).slice(0, 40) : [];
    return { kind: "random", ...(Number.isFinite(every) ? { every: Math.min(60000, Math.max(50, every)) } : {}), ...(Number.isInteger(seed) ? { seed } : {}), ...(fixed.length ? { fixed } : {}) };
  }
  if (f.kind !== "track" || !Array.isArray(f.points)) return undefined;
  const points: FeedPoint[] = [];
  for (const p of f.points.slice(0, 5000)) {
    if (!p || !Number.isFinite(p.t) || !p.v || typeof p.v !== "object") continue;
    const values: Record<string, number> = {};
    for (const [k, x] of Object.entries(p.v).slice(0, 16)) if (/^[A-Za-z0-9_]{1,24}$/.test(k) && Number.isFinite(x)) values[k] = Number(x);
    points.push({ t: Math.max(0, Math.round(p.t)), v: values });
  }
  if (!points.length) return undefined;
  return { kind: "track", points, ...(f.loop === false ? { loop: false } : {}), ...(typeof f.name === "string" ? { name: f.name.slice(0, 80) } : {}) };
}

export function checkedWires(list: unknown[]): Wire[] {
  return (list as Wire[])
    .filter((w) => w && typeof w.from === "string" && typeof w.to === "string")
    .map((w) => {
      const via = Array.isArray(w.via)
        ? w.via
            .slice(0, 32)
            .filter((pt) => pt && typeof pt.x === "number" && typeof pt.y === "number" && Number.isFinite(pt.x) && Number.isFinite(pt.y))
            .map((pt) => ({ x: pt.x, y: pt.y }))
        : undefined;
      return {
        from: w.from,
        to: w.to,
        color: /^#[0-9a-f]{3,8}$/i.test(w.color ?? "") ? w.color : undefined,
        ...(via?.length ? { via } : {}),
      };
    });
}

/** Structural check of a part that came from outside (a file, an editor). */
export function validatePart(value: unknown, depth = 0): PartDef {
  const p = value as Partial<PartDef>;
  const need = (ok: unknown, what: string) => {
    if (!ok) throw new Error(`part definition: ${what}`);
  };
  need(p && typeof p === "object", "not an object");
  need(typeof p.type === "string" && /^[a-z0-9][a-z0-9-]*$/.test(p.type), "`type` must be lowercase letters, digits and dashes");
  need(typeof p.name === "string" && p.name, "`name` is missing");
  need(Array.isArray(p.pins), "`pins` must be a list");
  if (p.package !== undefined) need(!packageProblem(p.package), packageProblem(p.package) ?? "");
  else {
    need(Number.isFinite(p.width) && Number.isFinite(p.height) && p.width! > 0 && p.height! > 0, "`width` and `height` must be positive numbers");
    need(typeof p.svg === "string", "`svg` is missing");
  }
  const names = new Set<string>();
  const numbers = new Set<number>();
  for (const pin of p.pins!) {
    need(pin && typeof pin.name === "string" && /^[^\s.]+$/.test(pin.name), "every pin needs a name without spaces or dots");
    need(!names.has(pin.name), `pin ${pin.name} is listed twice`);
    need(pin.info === undefined || typeof pin.info === "string", `pin ${pin.name}: \`info\` must be text`);
    need(pin.kind === undefined || ["vcc", "gnd", "io"].includes(pin.kind), `pin ${pin.name}: \`kind\` is vcc, gnd or io`);
    if (p.package) {
      need(Number.isInteger(pin.no) && pin.no! >= 1 && pin.no! <= p.package.pins, `pin ${pin.name} needs \`no\` from 1 to ${p.package.pins}`);
      need(!numbers.has(pin.no!), `two pins have number ${pin.no}`);
      numbers.add(pin.no!);
    } else need(Number.isFinite(pin.x) && Number.isFinite(pin.y), `pin ${pin.name} needs x and y`);
    names.add(pin.name);
  }
  need(p.logic === undefined || typeof p.logic === "string", "`logic` must be text");
  need(p.family === undefined || (typeof p.family === "string" && p.family.length <= 20), "`family` must be a short text");
  need(p.hideInside === undefined || typeof p.hideInside === "boolean", "`hideInside` is true or false");
  need(p.version === undefined || Number.isInteger(p.version), "`version` is a whole number");
  if (p.limits !== undefined) {
    const l = p.limits;
    need(l && typeof l === "object", "`limits` must be an object");
    need(l.vcc === undefined || (Array.isArray(l.vcc) && l.vcc.length === 2 && l.vcc.every(Number.isFinite)), "`limits.vcc` is [lowest, highest] in mV");
    need(l.outMa === undefined || Number.isFinite(l.outMa), "`limits.outMa` is a number");
  }
  if (p.truth !== undefined) {
    const t = p.truth;
    const pinNames = (l: unknown) => Array.isArray(l) && l.every((n) => typeof n === "string" && names.has(n));
    need(t && typeof t === "object" && pinNames(t.inputs) && pinNames(t.outputs) && t.inputs.length <= 8 && t.outputs.length <= 16, "`truth` names inputs and outputs among the pins");
    need(Array.isArray(t.rows) && t.rows.length === 2 ** t.inputs.length && t.rows.every((r) => typeof r === "string" && new RegExp(`^[01x]{${t.outputs.length}}$`).test(r)), "`truth.rows` has a row of 0, 1 or x for each outputs, one per combination of inputs");
    p.truth = { inputs: [...t.inputs], outputs: [...t.outputs], rows: [...t.rows] };
  }
  for (const key of ["props", "controls"] as const) need(p[key] === undefined || Array.isArray(p[key]), `\`${key}\` must be a list`);
  const { setup: _drop, socket: _socket, ...rest } = p as PartDef;
  if (p.package) {
    const look = drawPackage(p.package, p.name!.split(" ")[0], p.pins!.map((x) => ({ ...x })));
    Object.assign(rest, { width: look.width, height: look.height, pins: look.pins, svg: look.svg, marked: p.package.kind === "DIP" });
  }
  if (p.circuit !== undefined) {
    const c = p.circuit;
    need(depth < MAX_DEPTH, "parts inside parts go too deep");
    need(c && Array.isArray(c.parts) && Array.isArray(c.wires), "`circuit` needs parts and wires");
    rest.circuit = { parts: checkedInstances(c.parts), wires: checkedWires(c.wires), defs: (Array.isArray(c.defs) ? c.defs : []).map((d) => validatePart(d, depth + 1)) };
  }
  return { ...rest, category: p.category || "Custom", custom: true };
}

/** Parts inside one custom part, at most. */
export const MAX_INSIDE = 200;

/**
 * A custom part as others may see it: chips keep the drawing made from their
 * package, other parts become a plain box, so a drawing cannot carry script
 * to whoever opens the circuit. Throughout the parts inside, too.
 */
export function plainDrawing(def: PartDef): PartDef {
  const box = `<rect x="-4" y="-4" width="${def.width + 8}" height="${def.height + 8}" rx="5" fill="#64748b" fill-opacity=".12" stroke="#64748b" stroke-dasharray="4 3"/>`;
  return {
    ...def, svg: def.package ? def.svg : box,
    ...(def.circuit ? { circuit: { ...def.circuit, defs: (def.circuit.defs ?? []).map(plainDrawing) } } : {}),
  };
}

/**
 * Why a custom part cannot go where its code must not run (a course, the
 * grader), or null: only built-in parts and data, no JavaScript at any depth.
 */
export function codeFreeProblem(def: PartDef, builtIn: (type: string) => boolean, others: PartDef[] = []): string | null {
  const count = (d: PartDef, depth: number): number => {
    if (d.logic !== undefined || d.setup) throw new Error(`${d.name} runs JavaScript`);
    if (!d.circuit) return 0;
    if (depth >= MAX_DEPTH) throw new Error(`${d.name}: parts inside parts go too deep`);
    let n = 0;
    for (const inner of d.circuit.parts) {
      n += 1;
      if (builtIn(inner.type)) continue;
      const sub = d.circuit.defs?.find((x) => x.type === inner.type) ?? others.find((x) => x.type === inner.type && x !== d);
      if (!sub) throw new Error(`${d.name}: there is no part of type ${inner.type}`);
      n += count(sub, depth + 1);
      if (n > MAX_INSIDE) break;
    }
    return n;
  };
  try {
    if (count(def, 0) > MAX_INSIDE) return `${def.name}: more than ${MAX_INSIDE} parts inside`;
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** The middle of a pin's tag, the size of its letters and whether it reads upwards: outside the part, next to the pin. */
export function tagPlace(p: PartPin, pins: PartPin[], width: number, height: number): { x: number; y: number; size: number; turn: boolean } {
  const text = p.tag ?? p.name;
  const near = (a: number, b: number) => Math.abs(a - b) > 0 && Math.abs(a - b) <= 10;
  const column = pins.some((q) => q.x === p.x && near(q.y, p.y));
  const row = pins.some((q) => q.y === p.y && near(q.x, p.x));
  const d = { left: p.x, right: width - p.x, up: p.y, down: height - p.y };
  let side: keyof typeof d = "down";
  if (column && !row) side = d.left <= d.right ? "left" : "right";
  else if (row) side = d.up < d.down && d.up < 14 ? "up" : "down";
  else for (const k of ["up", "left", "right"] as const) if (d[k] < d[side]) side = k;
  if (d[side] > 14 && row) side = "down";
  const edge = d[side] <= 14 ? d[side] : 0;
  const size = 5;
  const half = (text.length * size * 0.62) / 2;
  if (side === "left") return { x: p.x - Math.max(edge + 1.5, 5) - half, y: p.y, size, turn: false };
  if (side === "right") return { x: p.x + Math.max(edge + 1.5, 5) + half, y: p.y, size, turn: false };
  // There are ten units from pin to pin: room for two letters, more read upwards.
  const turn = row && pins.some((q) => q.y === p.y && !q.hidden && (q.tag ?? q.name).length > 2);
  const away = turn ? half : size / 2;
  return { x: p.x, y: side === "up" ? p.y - Math.max(edge + 1.5, 4) - away : p.y + Math.max(edge + 1.5, 4) + away, size, turn };
}
