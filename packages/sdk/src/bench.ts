// Runs everything attached to the board: builds nets from the wiring, hosts
// part behaviour, and translates between the engine's pads and the circuit.
// Lives next to the engine (in the worker, or in Node for tests).

import type { BoardDef } from "./boards.ts";
import { startFeed } from "./feed.ts";
import { compile } from "./lockdown.ts";
import type { BusRole } from "./chips.ts";
import { Bjt, Capacitor, Cell, Circuit, Diode, Fet, OpAmp, Regulator, Inductor, Net, Resistor, STRONG, Source, Switch, type NetListener } from "./circuit.ts";
import type { Engine } from "./engine.ts";
import { Drive, Ext, I2c } from "./layout.ts";
import {
  expand, plugged, propsOf,
  type Feed, type I2cDevice, type I2sDevice, type I2sFormat, type PartApi, type PartDef, type PartInstance, type PinApi, type Project, type PropValue,
  type SpiDevice, type Timer,
} from "./parts.ts";

const PULL_G = 1 / 45000;
const STRONG_G = 1 / STRONG;
/** Supplies are stiff but not ideal enough to swallow a short silently. */
const MAX_LOG = 200;

/** What the bench needs of an engine. */
export type BenchEngine = Pick<Engine, "vcc" | "cycles" | "clockHz" | "timeUs" | "host" | "mailWake" | "mailExt" | "mailWatch" | "mailUart" | "peek32" | "pinDrive"> & {
  readonly chip: Pick<Engine["chip"], "bus" | "inputs" | "family">;
  setCameraFrame?(data: Uint8Array | null, fmt?: number): void;
};

export interface BenchUpdate {
  /** partId → "element.attribute" → value */
  shown: Record<string, Record<string, string | number>>;
  pixels: { part: string; id: string; width: number; height: number; rgba: Uint8ClampedArray }[];
  /** partId → message, null when it cleared. */
  warnings: Record<string, string | null>;
  controls: Record<string, Record<string, number>>;
  tones: Record<string, { hz: number; volume: number }>;
  logs: { part: string; text: string }[];
  /** Net voltage by terminal, for wire colouring: "part.pin" → mV, or null when floating. */
  volts: Record<string, number | null>;
  /** partId → the current through each of its elements, from pin to pin, in mA. */
  amps: Record<string, Flow[]>;
  /** What parts sent to the page, such as the files on a card. */
  data: { part: string; value: unknown }[];
}

/** Milliamps from one pin of a part to another, through one of its elements. */
export interface Flow {
  from: string;
  to: string;
  ma: number;
}

interface Job {
  at: number;
  seq: number;
  fn: () => void;
  dead: boolean;
}

/** Binary heap of timed callbacks. */
class Schedule {
  private heap: Job[] = [];
  private seq = 0;

  get next(): number {
    while (this.heap.length && this.heap[0].dead) this.pop();
    return this.heap.length ? this.heap[0].at : Infinity;
  }

  add(at: number, fn: () => void): Job {
    const job: Job = { at, seq: this.seq++, fn, dead: false };
    const h = this.heap;
    let i = h.push(job) - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!before(h[i], h[p])) break;
      const tmp = h[i];
      h[i] = h[p];
      h[p] = tmp;
      i = p;
    }
    return job;
  }

  pop(): Job | undefined {
    const h = this.heap;
    const top = h[0];
    const last = h.pop();
    if (h.length && last) {
      h[0] = last;
      for (let i = 0; ; ) {
        let c = i * 2 + 1;
        if (c >= h.length) break;
        if (c + 1 < h.length && before(h[c + 1], h[c])) c++;
        if (!before(h[c], h[i])) break;
        const tmp = h[i];
        h[i] = h[c];
        h[c] = tmp;
        i = c;
      }
    }
    return top;
  }
}

function before(a: Job, b: Job): boolean {
  return a.at < b.at || (a.at === b.at && a.seq < b.seq);
}

class Pin implements PinApi, NetListener {
  readonly name: string;
  readonly net: Net;
  readonly connected: boolean;
  private readonly bench: Bench;
  private readonly supply: () => number;
  private readonly strong = new Source();
  private readonly weak = new Source();
  private level: 0 | 1 = 0;
  private edges: ((level: 0 | 1, us: number) => void)[] = [];
  private volts: ((mv: number) => void)[] = [];

  constructor(bench: Bench, name: string, net: Net, connected: boolean, supply: () => number) {
    this.bench = bench;
    this.name = name;
    this.net = net;
    this.connected = connected;
    this.supply = supply;
    bench.circuit.attach(this.strong, net);
    bench.circuit.attach(this.weak, net);
    net.listeners.push(this);
  }

  netChanged(net: Net): void {
    const vcc = this.bench.circuit.vcc;
    const level = net.mv >= vcc * (this.level ? 0.4 : 0.5) && !net.floating ? 1 : 0;
    if (level !== this.level) {
      this.level = level;
      for (const fn of this.edges) this.bench.guard(fn, level, this.bench.us);
    }
    for (const fn of this.volts) this.bench.guard(fn, net.mv);
  }

  read(): 0 | 1 {
    return this.level;
  }
  mv(): number {
    return this.net.mv;
  }
  get floating(): boolean {
    return this.net.floating;
  }
  duty(): number {
    return this.bench.duty(this.net) ?? this.level;
  }
  drive(level: number | boolean): void {
    this.strong.limit = 40;
    this.bench.change(this.strong, level ? this.supply() : 0, STRONG_G);
  }
  analog(mv: number, ohms = 100, maxMa = 40): void {
    this.strong.limit = maxMa;
    this.bench.change(this.strong, mv, 1 / Math.max(ohms, 1));
  }
  release(): void {
    this.bench.change(this.strong, 0, 0);
  }
  pull(to: "up" | "down" | null, ohms = 10000): void {
    this.bench.change(this.weak, to === "up" ? this.supply() : 0, to === null ? 0 : 1 / ohms);
  }
  onEdge(fn: (level: 0 | 1, us: number) => void): void {
    this.edges.push(fn);
  }
  onVoltage(fn: (mv: number) => void): void {
    this.volts.push(fn);
  }
}

class Pad implements NetListener {
  readonly pad: number;
  readonly net: Net;
  readonly source = new Source();
  func = 0;
  drive: number = Drive.None;
  private readonly bench: Bench;
  private sentLevel = -1;
  private sentMv = 0;

  constructor(bench: Bench, pad: number, net: Net) {
    this.bench = bench;
    this.pad = pad;
    this.net = net;
    bench.circuit.attach(this.source, net);
    net.listeners.push(this);
  }

  apply(state: number): void {
    const drive = state & 0xff;
    const duty = (state >>> 16) & 0xff;
    const func = (state >>> 8) & 0xff;
    this.drive = drive;
    if (func !== this.func) {
      this.func = func;
      this.bench.invalidateBusCache();
    }
    const c = this.bench.circuit;
    this.source.duty = duty && drive <= Drive.High ? duty / 255 : null;
    if (duty && drive <= Drive.High) c.set(this.source, (c.vcc * duty) / 255, STRONG_G);
    else if (drive === Drive.Low) c.set(this.source, 0, STRONG_G);
    else if (drive === Drive.High) c.set(this.source, c.vcc, STRONG_G);
    else if (drive === Drive.PullUp) c.set(this.source, c.vcc, PULL_G);
    else if (drive === Drive.PullDown) c.set(this.source, 0, PULL_G);
    else c.set(this.source, 0, 0);
    this.netChanged(this.net);
  }

  /** Tell the engine what the rest of the circuit does to this pad. */
  netChanged(net: Net): void {
    const vcc = this.bench.circuit.vcc;
    let level: number = Ext.None;
    let mv = 0;
    if (this.drive <= Drive.High) {
      // The engine reads a driven pad as its own level; only a lost fight matters.
      if (this.source.mv === 0 && net.mv > vcc / 2) {
        level = Ext.High;
        mv = net.mv;
      } else if (this.source.mv === vcc && net.mv < vcc / 2) level = Ext.Low;
    } else if (!net.floating && (net.group || net.rail !== null || net.sources.some((s) => s !== this.source && s.g > 0))) {
      level = Ext.Analog;
      mv = net.mv;
    }
    const rmv = Math.round(mv);
    if (level === this.sentLevel && rmv === this.sentMv) return;
    this.sentLevel = level;
    this.sentMv = rmv;
    this.bench.engine.mailExt(this.pad, level, mv);
  }

  disconnect(): void {
    this.bench.engine.mailExt(this.pad, Ext.None, 0);
    this.bench.engine.mailWatch(this.pad, false);
  }
}

class Part {
  readonly id: string;
  readonly def: PartDef;
  readonly props: Record<string, PropValue>;
  readonly pins = new Map<string, Pin>();
  readonly controls: Record<string, number> = {};
  readonly controlFns = new Map<string, ((v: number) => void)[]>();
  readonly dataFns: ((data: unknown) => void)[] = [];
  feed: Feed | undefined;
  stopFeed: (() => void) | null = null;
  baseKeeps = 0;
  readonly frameFns: ((us: number) => void)[] = [];
  readonly powerFns: ((on: boolean) => void)[] = [];
  readonly shown: Record<string, string | number> = {};
  fresh: Record<string, string | number> = {};
  warning: string | null = null;
  readonly keeps: { get: () => unknown[]; set: (v: never) => void }[] = [];
  readonly pictures: BenchUpdate["pixels"] = [];
  tone: { hz: number; volume: number } | null = null;
  /** Its elements, by the pins they join. */
  readonly elements: { from: string; to: string; ma: () => number }[] = [];
  lastAmps = "";
  /** What a chip shows, its own warning or one from inside. */
  rolled: string | null = null;
  lastFrame = 0;
  power = false;

  constructor(inst: PartInstance, def: PartDef) {
    this.id = inst.id;
    this.def = def;
    this.props = propsOf(def, inst);
    for (const c of def.controls ?? []) this.controls[c.key] = c.default;
    this.feed = inst.feed;
  }
}

/** Decodes I2C from edges, for firmware that bit-bangs it. */
class BitI2c {
  private bits = 0;
  private count = -1;
  private phase: "addr" | "write" | "read" | "idle" = "idle";
  private ack = false;
  private out = 0xff;

  constructor(sda: Pin, scl: Pin, dev: BusI2c) {
    sda.onEdge((level) => {
      if (!scl.read()) return;
      if (level === 0) {
        if (this.phase !== "idle") dev.stop();
        this.phase = "addr";
        this.count = 0;
        this.bits = 0;
      } else {
        if (this.phase !== "idle") dev.stop();
        this.phase = "idle";
        sda.release();
      }
    });
    scl.onEdge((level) => {
      if (this.phase === "idle") return;
      if (level) {
        if (this.count < 8) {
          if (this.phase !== "read") this.bits = (this.bits << 1) | sda.read();
          this.count++;
        } else if (this.count === 8) {
          if (this.phase === "read" && sda.read()) this.phase = "idle";
          this.count = 9;
        }
        return;
      }
      if (this.count === 8) {
        // Falling edge before the acknowledge bit.
        if (this.phase === "read") {
          sda.release();
          return;
        }
        this.ack = this.phase === "addr" ? dev.start(this.bits & 0xff) : dev.write(this.bits & 0xff);
        if (this.ack) sda.drive(0);
        return;
      }
      if (this.count === 9) {
        sda.release();
        this.count = 0;
        if (this.phase === "addr") this.phase = !this.ack ? "idle" : this.bits & 1 ? "read" : "write";
        this.bits = 0;
        if (this.phase === "read") this.out = dev.read();
      }
      if (this.phase === "read" && this.count < 8) {
        if (this.out & (0x80 >> this.count)) sda.release();
        else sda.drive(0);
      }
    });
  }
}

/** One I2C device as the buses see it. */
class BusI2c {
  readonly sda: Pin;
  readonly scl: Pin;
  private readonly dev: I2cDevice;
  private readonly bench: Bench;
  private readonly alive: () => boolean;
  private active = false;

  constructor(bench: Bench, sda: Pin, scl: Pin, dev: I2cDevice, alive: () => boolean) {
    this.bench = bench;
    this.sda = sda;
    this.scl = scl;
    this.dev = dev;
    this.alive = alive;
    new BitI2c(sda, scl, this);
  }

  start(addressByte: number): boolean {
    const address = addressByte >> 1;
    const a = this.dev.address;
    const hit = typeof a === "number" ? a === address : a().includes(address);
    this.active = hit && this.alive() && this.bench.guard(this.dev.onStart, (addressByte & 1) === 1, address) !== false;
    return this.active;
  }
  write(byte: number): boolean {
    return this.active && this.bench.guard(this.dev.onWrite, byte) !== false;
  }
  read(): number {
    return this.active ? (this.bench.guard(this.dev.onRead) ?? 0xff) & 0xff : 0xff;
  }
  stop(): void {
    if (this.active) this.bench.guard(this.dev.onStop);
    this.active = false;
  }
  addresses(): number[] {
    const a = this.dev.address;
    return typeof a === "number" ? [a] : (this.bench.guard(a) ?? []);
  }
}

class BusSpi {
  readonly clk: Pin;
  readonly mosi: Pin | null;
  readonly miso: Pin | null;
  readonly cs: Pin | null;
  readonly next: Pin | null;
  private readonly dev: SpiDevice;
  private readonly bench: Bench;
  private readonly alive: () => boolean;
  private shiftIn = 0;
  private shiftOut = 0xff;
  private count = 0;

  constructor(bench: Bench, pins: { clk: Pin; mosi: Pin | null; miso: Pin | null; cs: Pin | null; next: Pin | null }, dev: SpiDevice, alive: () => boolean) {
    this.bench = bench;
    this.clk = pins.clk;
    this.mosi = pins.mosi;
    this.miso = pins.miso;
    this.cs = pins.cs;
    this.next = pins.next;
    this.dev = dev;
    this.alive = alive;
    const mode = dev.mode ?? 0;
    this.cs?.onEdge((level) => {
      this.count = 0;
      this.shiftIn = 0;
      this.shiftOut = 0xff;
      this.bench.guard(this.dev.onSelect, level === 0);
      if (level) this.miso?.release();
      // Half of the modes show the first bit before the first edge.
      else if (dev.reply && (mode & 1) === 0 && this.alive() && this.bench.bitBanged(this.clk.net)) this.show();
    });
    // Modes 0 and 3 sample on the rising edge, 1 and 2 on the falling one.
    const sampleOn = mode === 0 || mode === 3 ? 1 : 0;
    this.clk.onEdge((level) => {
      if (!this.selected() || !this.alive() || !this.bench.bitBanged(this.clk.net)) return;
      if (level === sampleOn) {
        this.shiftIn = ((this.shiftIn << 1) | (this.mosi?.read() ?? 1)) & 0xff;
        if (++this.count === 8) {
          this.count = 0;
          this.shiftOut = this.byte(this.shiftIn);
          this.shiftIn = 0;
          return;
        }
        this.shiftOut = (this.shiftOut << 1) & 0xff;
      } else if (dev.reply) this.show();
      else if (this.miso && this.cs) this.miso.drive(this.shiftOut & 0x80);
    });
  }

  /** The bit to be sampled next. */
  private show(): void {
    const v = this.bench.guard(this.dev.reply, (this.shiftIn << (8 - this.count)) & 0xff) ?? 0xff;
    this.miso?.drive((v >> (7 - this.count)) & 1);
  }

  selected(): boolean {
    return !this.cs || (this.cs.read() === 0 && !this.cs.floating);
  }
  powered(): boolean {
    return this.alive();
  }
  byte(v: number): number {
    return (this.bench.guard(this.dev.onByte, v) ?? 0xff) & 0xff;
  }
}

interface UartPort {
  rx: Pin | null;
  tx: Pin | null;
  baud: number;
  onByte?: (byte: number) => void;
}

interface I2sPort {
  sck: Pin;
  ws: Pin;
  sd: Pin;
  onTx?: (bytes: Uint8Array, fmt: I2sFormat) => void;
  onRx?: (bytes: Uint8Array, fmt: I2sFormat) => number | void;
}

interface I2sBusCfg {
  rate: number;
  bits: number;
  channels: number;
  sck: number;
  ws: number;
  sd: number;
}

export class Bench {
  readonly circuit = new Circuit();
  readonly engine: BenchEngine;
  private readonly library: Record<string, PartDef>;
  private readonly schedule = new Schedule();
  private readonly pads = new Map<number, Pad>();
  private readonly parts = new Map<string, Part>();
  private readonly terminals = new Map<string, Net>();
  private readonly i2c: BusI2c[] = [];
  private readonly spi: BusSpi[] = [];
  private readonly uarts: UartPort[] = [];
  private readonly i2sPorts: I2sPort[] = [];
  private readonly i2sCfg = new Map<string, I2sBusCfg>();
  private i2cSelected = new Map<number, BusI2c[]>();
  private inputs: [number, BusRole][] = [];
  private busGen = 0;
  private cacheBusGen = -1;
  private cacheSwitchGen = -1;
  private roleCache = new Map<string, Set<Net>>();
  private reachCache = new Map<Net, Set<Net>>();
  private update: BenchUpdate = emptyUpdate();
  private lastVolts = new Map<string, number | null>();
  private cycle = 0;
  private wakeAt = Infinity;
  private depth = 0;
  private current: Part | null = null;
  private dead = false;
  private readonly disposers: (() => void)[] = [];

  constructor(engine: BenchEngine, board: BoardDef, project: Project, library: Record<string, PartDef>) {
    this.engine = engine;
    this.circuit.vcc = engine.vcc;
    this.cycle = engine.cycles;
    this.circuit.now = this.cycle;
    this.circuit.hz = () => this.engine.clockHz;
    this.circuit.later = (us, fn) => this.as(null, () => this.at(us, fn))!;
    this.library = library;
    this.build(board, project, library);
    engine.host = {
      pin: (pad, state, cycle) => this.enter(cycle, () => this.pads.get(pad)?.apply(state)),
      wake: (cycle) => this.enter(cycle, () => {}),
      i2c: (bus, op, data, cycle) => this.enter(cycle, () => this.onI2c(bus, op, data)),
      spi: (bus, mosi, bits, cycle) => this.enter(cycle, () => this.onSpi(bus, mosi, bits)),
      uart: (uart, byte, cycle) => this.enter(cycle, () => this.onUart(uart, byte)),
      audio: (op, bus, buf) => this.enter(this.engine.cycles, () => this.onAudio(op, bus, buf)),
    };
  }

  /** Immutable definitions that never change during simulation and should be skipped by snapshots. */
  immutableObjects(): object[] {
    const out: object[] = [this.library];
    for (const part of this.parts.values()) out.push(part.def);
    return out;
  }

  /** Detach from the engine. */
  dispose(): void {
    this.dead = true;
    for (const fn of this.disposers.splice(0)) {
      try { fn(); } catch { /* ignore */ }
    }
    for (const p of this.pads.values()) p.disconnect();
    this.engine.mailWake(Infinity);
    this.engine.host = {
      pin() {},
      wake() {},
      i2c: (_b, op) => (op === I2c.Read ? 0xff : 0),
      spi: (_b, _m, bits) => (bits >= 32 ? 0xffff_ffff : 2 ** bits - 1),
      uart() {},
    };
  }

  // ---- time ----

  get us(): number {
    return this.engine.timeUs(this.cycle);
  }

  /** Run `fn` at a point in virtual time, then let the circuit settle. */
  private enter<T>(cycle: number, fn: () => T): T {
    if (this.dead) return 0 as T;
    if (cycle > this.cycle) this.cycle = cycle;
    this.circuit.now = this.cycle;
    this.depth++;
    try {
      // Timers that fell due first, so parts see events in order.
      if (this.depth === 1 && this.schedule.next <= this.cycle) this.runDue();
      const r = fn();
      if (this.circuit.dirty) this.circuit.settle(this.cycle);
      return r;
    } finally {
      this.depth--;
      if (this.depth === 0) this.arm();
    }
  }

  private runDue(): void {
    const now = this.cycle;
    for (let n = 0; this.schedule.next <= now; n++) {
      if (n > 100_000) {
        this.update.logs.push({ part: "bench", text: "too many timers due at once; a part re-arms itself with no delay" });
        break;
      }
      const job = this.schedule.pop()!;
      // Parts that keep a period see ideal times, not when the engine got there.
      this.cycle = Math.min(job.at, now);
      this.circuit.now = this.cycle;
      job.fn();
      this.circuit.settle(this.cycle);
    }
    this.cycle = now;
    this.circuit.now = now;
  }

  private arm(): void {
    const next = Math.ceil(this.schedule.next);
    // The engine clears its wake time when it fires, so always write it.
    if (next !== Infinity || this.wakeAt !== Infinity) this.engine.mailWake(next);
    this.wakeAt = next;
  }

  private at(us: number, fn: () => void): Job {
    const part = this.current;
    const job = this.schedule.add(this.cycle + Math.max(0, us) * (this.engine.clockHz / 1e6), () => this.as(part, fn));
    if (this.depth === 0) this.arm();
    return job;
  }

  change(s: Source, mv: number, g: number): void {
    this.circuit.set(s, mv, g);
    // Outside a host call nobody settles for us.
    if (this.depth === 0 && !this.building) this.enter(this.cycle, () => {});
  }

  private building = false;

  private as<T>(part: Part | null, fn: () => T): T | undefined {
    const prev = this.current;
    this.current = part;
    try {
      return fn();
    } catch (err) {
      this.fail(part, err);
      return undefined;
    } finally {
      this.current = prev;
    }
  }

  /** Call part code; its errors become warnings on that part. */
  guard<A extends unknown[], R>(fn: ((...args: A) => R) | undefined, ...args: A): R | undefined {
    if (!fn) return undefined;
    const owner = this.owners.get(fn) ?? this.current;
    return this.as(owner, () => fn(...args));
  }

  private owners = new WeakMap<object, Part>();

  private own<F extends ((...a: never[]) => unknown) | undefined>(part: Part, fn: F): F {
    if (fn) this.owners.set(fn, part);
    return fn;
  }

  private fail(part: Part | null, err: unknown): void {
    const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    if (part) this.warn(part, text);
    else this.log("bench", text);
  }

  private log(part: string, text: string): void {
    if (this.update.logs.length < MAX_LOG) this.update.logs.push({ part, text });
  }

  private warn(part: Part, text: string | null): void {
    if (part.warning === text) return;
    part.warning = text;
    this.update.warnings[part.id] = text;
    const slash = part.id.indexOf("/");
    this.rollUp(slash > 0 ? part.id.slice(0, slash) : part.id);
  }

  /** The chip shows a warning from what is inside it, in terms of its own pins. */
  private rollUp(outer: string): void {
    const own = this.parts.get(outer);
    if (!own) return;
    let text = own.warning;
    if (!text) {
      for (const p of this.parts.values()) {
        if (!p.id.startsWith(`${outer}/`) || !p.warning) continue;
        const pin = p.warning.match(/^(\S+) at /)?.[1];
        const theirs = pin ? this.outerPin.get(`${p.id}.${pin}`) : undefined;
        text = theirs ? theirs + p.warning.slice(pin!.length) : p.warning;
        break;
      }
    }
    if (this.update.warnings[outer] !== text || own.rolled !== text) {
      own.rolled = text;
      this.update.warnings[outer] = text;
    }
  }
  /** External pin drivers from peer boards, keyed by pad index. */
  private readonly extSources = new Map<number, Source>();
  /** Terminal inside a chip → the chip's pin it is wired to. */
  private readonly outerPin = new Map<string, string>();
  /** Board supply rails (mV → Net) for overload / brownout monitoring. */
  private readonly boardRailNets = new Map<number, Net>();
  private readonly fixedIds = new Set<string>();
  private boardShort = false;
  private boardWarning: string | null = null;

  // ---- construction ----

  private build(board: BoardDef, project: Project, library: Record<string, PartDef>): void {
    this.building = true;
    const parent = new Map<string, string>();
    const find = (k: string): string => {
      let p = parent.get(k);
      if (p === undefined) {
        parent.set(k, k);
        return k;
      }
      while (p !== parent.get(p)) p = parent.get(p)!;
      parent.set(k, p);
      return p;
    };
    const join = (a: string, b: string) => parent.set(find(a), find(b));
    const pinByName = new Map(board.pins.map((p) => [p.name, p]));
    const endpoints = new Set<string>();

    for (const p of board.pins) {
      const key = `board.${p.name}`;
      if (p.rail !== undefined) join(key, `rail.${p.rail}`);
      else if (p.pad !== undefined) join(key, `#${p.pad}`);
      else find(key);
    }
    const instances: { inst: PartInstance; def: PartDef; fixed: boolean }[] = [];
    for (const f of board.fixed) {
      const def = library[f.part.type];
      if (!def) continue;
      instances.push({ inst: f.part, def, fixed: true });
      for (const [pin, to] of Object.entries(f.pins)) {
        const bp = pinByName.get(to);
        const target = to.startsWith("#") ? to : bp?.rail !== undefined ? `rail.${bp.rail}` : `board.${to}`;
        join(`${f.part.id}.${pin}`, target);
        endpoints.add(`${f.part.id}.${pin}`);
        if (to.startsWith("#")) endpoints.add(to);
      }
    }
    const defOf = (type: string) => (Object.hasOwn(library, type) ? library[type] : undefined) ?? project.customParts.find((d) => d.type === type);
    // Legs in a breadboard are joined as if wired.
    const wires = [...project.wires, ...plugged(project.parts, defOf)];
    for (const inst of project.parts) {
      const def = defOf(inst.type);
      if (!def) {
        this.log(inst.id, `unknown part type ${inst.type}`);
        continue;
      }
      instances.push({ inst, def, fixed: false });
      try {
        const inner = expand(inst, def, defOf);
        instances.push(...inner.parts.map((p) => ({ ...p, fixed: false })));
        wires.push(...inner.wires);
        for (const w of inner.wires) {
          const [a, b] = [w.from, w.to].sort((x, y) => x.indexOf("/") - y.indexOf("/"));
          if (a.startsWith(`${inst.id}.`) && b.indexOf("/") > 0 && b.split("/").length === 2) this.outerPin.set(b, a.slice(inst.id.length + 1));
        }
        for (const t of inner.missing) this.log(inst.id, `unknown part type ${t}`);
      } catch (err) {
        this.log(inst.id, err instanceof Error ? err.message : String(err));
      }
    }
    const known = new Set<string>(board.pins.map((p) => `board.${p.name}`));
    for (const { inst, def } of instances) for (const p of def.pins) known.add(`${inst.id}.${p.name}`);
    for (const w of wires) {
      if (!known.has(w.from) || !known.has(w.to)) continue;
      join(w.from, w.to);
      endpoints.add(w.from);
      endpoints.add(w.to);
    }

    const nets = new Map<string, Net>();
    const netOf = (key: string): Net => {
      const root = find(key);
      let n = nets.get(root);
      if (!n) nets.set(root, (n = this.circuit.net()));
      return n;
    };
    for (const p of board.pins) {
      if (p.rail === undefined) continue;
      const n = netOf(`rail.${p.rail}`);
      if (n.rail !== null && n.rail !== p.rail) {
        this.log("bench", `short circuit: ${n.rail} mV is wired to ${p.rail} mV`);
        this.update.warnings.board = "Short circuit between two supplies";
        this.boardShort = true;
        n.rail = 0;
      } else {
        n.rail = p.rail;
        if (p.rail > 0) this.boardRailNets.set(p.rail, n);
      }
    }
    // Pads take part only if something is attached to them.
    const used = new Set([...endpoints].map(find));
    for (const p of board.pins) if (p.pad !== undefined) this.addPad(p.pad, used, find, netOf);
    for (const f of board.fixed) {
      for (const to of Object.values(f.pins)) if (to.startsWith("#")) this.addPad(Number(to.slice(1)), used, find, netOf);
    }
    for (const key of endpoints) {
      if (key.startsWith("#")) continue;
      const n = netOf(key);
      this.terminals.set(key, n);
      n.names.push(key.startsWith("board.") ? key.slice(6) : key);
    }
    this.circuit.onFault = (net, message) => {
      if (message) this.log("bench", message);
      const key = [...this.terminals].find(([, n]) => n === net)?.[0];
      const id = key ? key.slice(0, key.indexOf(".")) : "board";
      this.update.warnings[id] = message;
    };

    const setups: (() => void)[] = [];
    for (const { inst, def, fixed } of instances) {
      if (fixed) this.fixedIds.add(inst.id);
      const part = new Part(inst, def);
      this.parts.set(part.id, part);
      const vccPin = def.pins.find((p) => p.kind === "vcc");
      const gndPin = def.pins.find((p) => p.kind === "gnd");
      const supply = () => {
        const v = vccPin ? part.pins.get(vccPin.name)!.mv() : 0;
        return v > 1500 ? v : this.circuit.vcc;
      };
      for (const p of def.pins) {
        const key = `${part.id}.${p.name}`;
        part.pins.set(p.name, new Pin(this, p.name, netOf(key), endpoints.has(key), supply));
      }
      const refresh = () => {
        const on = this.powered(part, vccPin?.name, gndPin?.name, 2700);
        if (on === part.power) return;
        part.power = on;
        for (const fn of part.powerFns) this.guard(fn, on);
      };
      for (const p of [vccPin, gndPin]) if (p) part.pins.get(p.name)!.net.listeners.push({ netChanged: refresh });
      setups.push(() => {
        const api = this.api(part, vccPin?.name, gndPin?.name);
        this.as(part, () => {
          if (def.setup) def.setup(api);
          else if (def.logic) compile(def.logic)(api);
          else if (def.limits?.vcc && vccPin && gndPin) watchSupply(api, vccPin.name, gndPin.name, def.limits.vcc);
        });
      });
    }
    for (const s of setups) s();
    // Values that come by themselves, once the parts listen for them.
    for (const part of this.parts.values()) {
      part.baseKeeps = part.keeps.length;
      if (!part.feed || part.id.includes("/")) continue;
      this.attachFeed(part, part.feed);
    }
    this.circuit.build();
    this.building = false;
    for (const [n, pad] of this.pads) pad.apply(this.engine.pinDrive(n));
    this.enter(this.cycle, () => {});
    this.pollInputs();
  }

  private addPad(pad: number, used: Set<string>, find: (k: string) => string, netOf: (k: string) => Net): void {
    if (this.pads.has(pad) || !used.has(find(`#${pad}`))) return;
    this.pads.set(pad, new Pad(this, pad, netOf(`#${pad}`)));
    this.engine.mailWatch(pad, true);
  }

  private powered(part: Part, vcc: string | undefined, gnd: string | undefined, min: number): boolean {
    const g = gnd ? part.pins.get(gnd)! : null;
    if (g && (g.floating || g.mv() > 500)) return false;
    if (!vcc) return true;
    const v = part.pins.get(vcc)!;
    return !v.floating && v.mv() - (g?.mv() ?? 0) >= min;
  }

  private api(part: Part, vcc?: string, gnd?: string): PartApi {
    const pin = (name: string): Pin => {
      const p = part.pins.get(name);
      if (!p) throw new Error(`part has no pin ${name}`);
      return p;
    };
    const optional = (name?: string) => (name === undefined ? null : pin(name));
    const push = <F>(list: F[], fn: F) => {
      this.own(part, fn as never);
      list.push(fn);
    };
    const needBuild = () => {
      if (!this.building) throw new Error("resistors, switches, diodes and buses must be created while the part starts");
    };
    const alive = () => this.powered(part, vcc, gnd, 2300);
    const api: PartApi = {
      id: part.id,
      pin: (name) => {
        const p = pin(name);
        return {
          name: p.name,
          connected: p.connected,
          get floating() {
            return p.floating;
          },
          read: () => p.read(),
          mv: () => p.mv(),
          duty: () => p.duty(),
          drive: (l) => p.drive(l),
          release: () => p.release(),
          analog: (mv, ohms, maxMa) => p.analog(mv, ohms, maxMa),
          pull: (to, ohms) => p.pull(to, ohms),
          onEdge: (fn) => p.onEdge(this.own(part, fn)),
          onVoltage: (fn) => p.onVoltage(this.own(part, fn)),
        };
      },
      prop: <T extends PropValue>(key: string) => part.props[key] as T,
      control: (key) => part.controls[key] ?? 0,
      onControl: (key, fn) => {
        const list = part.controlFns.get(key) ?? [];
        push(list, fn);
        part.controlFns.set(key, list);
      },
      setControl: (key, value) => {
        part.controls[key] = value;
        (this.update.controls[part.id] ??= {})[key] = value;
      },
      onData: (fn) => push(part.dataFns, fn),
      send: (value) => void this.update.data.push({ part: part.id, value }),
      now: () => this.us,
      after: (us, fn) => {
        const job = this.at(us, fn);
        return { cancel: () => void (job.dead = true) };
      },
      every: (us, fn): Timer => {
        if (!(us > 0)) throw new Error("every() needs a period above 0");
        const run = { job: null as Job | null, stopped: false };
        part.keeps.push({ get: () => [run], set: () => {} });
        const tick = () => {
          run.job = this.at(us, tick);
          fn();
          if (run.stopped) run.job.dead = true;
        };
        run.job = this.at(us, tick);
        return {
          cancel: () => {
            run.stopped = true;
            run.job!.dead = true;
          },
        };
      },
      onFrame: (fn) => push(part.frameFns, fn),
      resistor: (a, b, ohms) => {
        needBuild();
        const r = new Resistor(Math.max(ohms, 0.05));
        this.circuit.add(r, pin(a).net, pin(b).net);
        part.elements.push({ from: a, to: b, ma: () => r.current });
        return { set: (v) => this.poke(() => r.set(v)), current: () => r.current, average: () => r.average(this.cycle) };
      },
      switch: (a, b, closed = false) => {
        needBuild();
        const s = new Switch(closed);
        this.circuit.add(s, pin(a).net, pin(b).net);
        part.elements.push({ from: a, to: b, ma: () => s.current });
        return { set: (on) => this.poke(() => s.setClosed(on)) };
      },
      capacitor: (a, b, farads) => {
        needBuild();
        const c = new Capacitor(farads);
        this.circuit.add(c, pin(a).net, pin(b).net);
        part.elements.push({ from: a, to: b, ma: () => c.current });
        return { mv: () => c.mv, current: () => c.current };
      },
      inductor: (a, b, henries, ohms = 1) => {
        needBuild();
        const l = new Inductor(henries, ohms);
        l.onKick = (mv) => this.warn(part, `kick of ${Math.round(Math.abs(mv) / 1000)} V when its current was cut off: put a diode across the coil`);
        this.circuit.add(l, pin(a).net, pin(b).net);
        part.elements.push({ from: a, to: b, ma: () => l.current });
        return { current: () => l.ma, average: () => l.average(this.cycle) };
      },
      diode: (a, k, opts = {}) => {
        needBuild();
        const d = new Diode(opts.vf ?? 700, opts.rs ?? 10);
        this.circuit.add(d, pin(a).net, pin(k).net);
        part.elements.push({ from: a, to: k, ma: () => d.current });
        return { current: () => d.current, average: () => d.average(this.cycle) };
      },
      cell: (plus, minus, mv, ohms = 0.1) => {
        needBuild();
        const c = new Cell(mv, ohms);
        this.circuit.add(c, pin(plus).net, pin(minus).net);
        // Out of the plus end, as the person at the bench counts it.
        part.elements.push({ from: minus, to: plus, ma: () => -c.current });
        return { set: (v, r) => this.poke(() => c.set(v, r)), current: () => -c.current, average: () => -c.average(this.cycle) };
      },
      bjt: (c, b, e, opts = {}) => {
        needBuild();
        const q = new Bjt(opts.beta ?? 100, opts.pnp ?? false);
        this.circuit.addDevice(q, [pin(c).net, pin(b).net, pin(e).net]);

        const [x, y] = opts.pnp ? [e, b] : [b, e];
        part.elements.push({ from: x, to: y, ma: () => q.ib }, { from: opts.pnp ? e : c, to: opts.pnp ? c : e, ma: () => q.ic });
        return { ib: () => q.ib, ic: () => q.ic, force: (on) => this.poke(() => q.force(on)) };
      },
      fet: (d, g, src, opts = {}) => {
        needBuild();
        const f = new Fet(opts.vth ?? 2000, opts.k ?? 0.01, opts.p ?? false);
        this.circuit.addDevice(f, [pin(d).net, pin(g).net, pin(src).net]);

        part.elements.push(opts.p ? { from: src, to: d, ma: () => f.id } : { from: d, to: src, ma: () => f.id });
        return { id: () => f.id, force: (on, mv) => this.poke(() => f.force(on, mv)) };
      },
      opamp: (out, plus, minus, vcc, gnd, opts = {}) => {
        needBuild();
        const a = new OpAmp(opts.gain, opts.rout, opts.high, opts.low);
        this.circuit.addDevice(a, [out, plus, minus, vcc, gnd].map((n) => pin(n).net));

        part.elements.push({ from: vcc, to: out, ma: () => Math.max(0, a.out) }, { from: out, to: gnd, ma: () => Math.max(0, -a.out) });
        return { out: () => a.out };
      },
      regulator: (input, gnd, out, mv, opts = {}) => {
        needBuild();
        const r = new Regulator(mv, opts.drop);
        this.circuit.addDevice(r, [input, gnd, out].map((n) => pin(n).net));

        part.elements.push({ from: input, to: out, ma: () => r.out }, { from: input, to: gnd, ma: () => r.in - r.out });
        return { out: () => r.out, in: () => r.in };
      },
      i2c: (dev) => {
        needBuild();
        for (const k of ["onStart", "onWrite", "onRead", "onStop"] as const) this.own(part, dev[k]);
        this.i2c.push(new BusI2c(this, pin(dev.sda), pin(dev.scl), dev, alive));
      },
      spi: (dev) => {
        needBuild();
        this.own(part, dev.onSelect);
        this.own(part, dev.onByte);
        this.own(part, dev.reply);
        this.spi.push(
          new BusSpi(this, { clk: pin(dev.clk), mosi: optional(dev.mosi), miso: optional(dev.miso), cs: optional(dev.cs), next: optional(dev.next) }, dev, alive),
        );
      },
      i2s: (dev: I2sDevice) => {
        needBuild();
        this.own(part, dev.onTx);
        this.own(part, dev.onRx);
        this.i2sPorts.push({ sck: pin(dev.sck), ws: pin(dev.ws), sd: pin(dev.sd), onTx: dev.onTx, onRx: dev.onRx });
      },
      uart: (opts) => {
        needBuild();
        this.own(part, opts.onByte);
        const port: UartPort = { rx: optional(opts.rx), tx: optional(opts.tx), baud: opts.baud, onByte: opts.onByte };
        this.uarts.push(port);
        port.tx?.drive(1);
        return this.uartSender(part, port, alive);
      },
      use: (type) => {
        const def = Object.hasOwn(this.library, type) ? this.library[type] : undefined;
        if (!def?.setup) throw new Error(`there is no built-in part ${type}`);
        def.setup(api);
      },
      keep: (get, set) => void part.keeps.push({ get, set: set as (v: never) => void }),
      powered: (min = 2700) => this.powered(part, vcc, gnd, min),
      onPower: (fn) => push(part.powerFns, fn),
      show: (id, attribute, value) => {
        const key = `${id}.${attribute}`;
        if (part.shown[key] === value) return;
        part.shown[key] = value;
        part.fresh[key] = value;
      },
      state: (key, value) => {
        if (part.shown[key] === value) return;
        part.shown[key] = value;
        part.fresh[key] = value;
      },
      pixels: (id, width, height, rgba) => {
        this.update.pixels = this.update.pixels.filter((p) => p.part !== part.id || p.id !== id);
        this.update.pixels.push({ part: part.id, id, width, height, rgba: new Uint8ClampedArray(rgba) });
        const old = part.pictures.findIndex((p) => p.id === id);
        part.pictures.splice(old < 0 ? part.pictures.length : old, 1, { part: part.id, id, width, height, rgba: new Uint8ClampedArray(rgba) });
      },
      tone: (hz, volume = 1) => {
        part.tone = { hz, volume };
        this.update.tones[part.id] = part.tone;
      },
      log: (text) => this.log(part.id, String(text)),
      warn: (text) => this.warn(part, text),
      setCameraFrame: (data, fmt = 0) => this.engine.setCameraFrame?.(data, fmt),
      onDispose: (fn) => void this.disposers.push(fn),
    };
    return api;
  }

  private poke(fn: () => void): void {
    fn();
    if (this.depth === 0 && !this.building) this.enter(this.cycle, () => {});
  }

  /** How long a net is high, if a pulse train reaches it over resistors. */
  duty(net: Net): number | null {
    const seen = new Set([net]);
    for (const n of seen) {
      if (n.rail !== null) continue;
      for (const s of n.sources) if (s.duty !== null) return s.duty;
      for (const e of n.group?.elements ?? []) {
        if (!(e instanceof Resistor) || e.g === 0) continue;
        if (e.a === n) seen.add(e.b!);
        else if (e.b === n) seen.add(e.a!);
      }
    }
    return null;
  }

  // ---- from the outside ----

  setControl(partId: string, key: string, value: number): void {
    const part = this.parts.get(partId);
    if (!part) return;
    part.controls[key] = value;
    this.enter(Math.max(this.cycle, this.engine.cycles), () => {
      for (const fn of part.controlFns.get(key) ?? []) this.guard(fn, value);
    });
  }

  /** Replace a part's live value feed (manual, random, or track) without rebuilding the bench. */
  setFeed(partId: string, feed: Feed | undefined): void {
    const part = this.parts.get(partId);
    if (!part || part.id.includes("/")) return;
    this.enter(Math.max(this.cycle, this.engine.cycles), () => {
      this.attachFeed(part, feed);
    });
  }

  private attachFeed(part: Part, feed: Feed | undefined): void {
    part.stopFeed?.();
    part.stopFeed = null;
    part.keeps.length = part.baseKeeps;
    part.feed = feed;
    if (!feed) return;
    const api = this.api(part);
    const timers: Timer[] = [];
    const feedApi: PartApi = {
      ...api,
      after: (us, fn) => {
        const t = api.after(us, fn);
        timers.push(t);
        return t;
      },
      every: (us, fn) => {
        const t = api.every(us, fn);
        timers.push(t);
        return t;
      },
    };
    this.as(part, () => startFeed(feedApi, part.def, feed, (key, value) => this.drive(part, key, value)));
    part.stopFeed = () => {
      for (const t of timers) t.cancel();
    };
  }

  /** Data from the page for a part. */
  sendData(partId: string, value: unknown): void {
    const part = this.parts.get(partId);
    if (!part) return;
    this.enter(Math.max(this.cycle, this.engine.cycles), () => {
      for (const fn of part.dataFns) this.guard(fn, value);
    });
  }

  /** Drive a board pad's circuit net from a peer board; returns false if the pad has no local net. */
  setExternalPin(pad: number, level: 0 | 1 | null): boolean {
    const p = this.pads.get(pad);
    if (!p) return false;
    let src = this.extSources.get(pad);
    if (!src) {
      if (level === null) return true;
      src = new Source();
      src.limit = 40;
      this.circuit.attach(src, p.net);
      this.extSources.set(pad, src);
    }
    this.enter(Math.max(this.cycle, this.engine.cycles), () => {
      if (level === null) this.circuit.set(src!, 0, 0);
      else this.circuit.set(src!, level ? this.circuit.vcc : 0, 1 / 100);
    });
    return true;
  }

  /** A feed moves a slider, as a person would, from inside the bench's time. */
  private drive(part: Part, key: string, value: number): void {
    part.controls[key] = value;
    (this.update.controls[part.id] ??= {})[key] = value;
    for (const fn of part.controlFns.get(key) ?? []) this.guard(fn, value);
  }

  /** Between runs: catch up with time and the input routing matrix. */
  sync(): void {
    this.enter(this.engine.cycles, () => {});
    this.pollInputs();
  }

  private pollInputs(): void {
    const { inputs } = this.engine.chip;
    if (inputs && (this.uarts.length || this.spi.length)) this.inputs = inputs((a) => this.engine.peek32(a));
  }

  /** Everything that changed since the last call. */
  takeUpdate(): BenchUpdate {
    this.enter(this.engine.cycles, () => {
      for (const part of this.parts.values()) {
        const dt = this.us - part.lastFrame;
        part.lastFrame = this.us;
        for (const fn of part.frameFns) this.guard(fn, dt);
      }
    });
    const u = this.update;
    for (const part of this.parts.values()) {
      if (Object.keys(part.fresh).length) {
        u.shown[part.id] = part.fresh;
        part.fresh = {};
      }
    }
    for (const [key, net] of this.terminals) {
      const v = net.floating ? null : Math.round(net.mv);
      if (this.lastVolts.get(key) !== v) {
        this.lastVolts.set(key, v);
        u.volts[key] = v;
      }
    }
    for (const part of this.parts.values()) {
      if (!part.elements.length) continue;
      const flows = this.flows(part);
      const key = flows.map((f) => f.ma).join();
      if (key !== part.lastAmps) {
        part.lastAmps = key;
        u.amps[part.id] = flows;
      }
    }
    if (!this.boardShort && this.boardRailNets.size) {
      const rail33 = this.boardRailNets.get(3300);
      const rail50 = this.boardRailNets.get(5000);
      let ma33 = 0;
      let ma50 = 0;
      for (const part of this.parts.values()) {
        if (this.fixedIds.has(part.id) || !part.elements.length) continue;
        for (const el of part.elements) {
          const a = part.pins.get(el.from)?.net;
          const b = part.pins.get(el.to)?.net;
          if (!a || !b || a === b) continue;
          const i = Math.abs(el.ma());
          if (i < 0.01) continue;
          if (rail33 && (a === rail33 || b === rail33)) ma33 += i;
          else if (rail50 && (a === rail50 || b === rail50)) ma50 += i;
        }
      }
      const next =
        ma33 > 500
          ? `3.3 V rail overload (${Math.round(ma33)} mA): board may brownout — use an external 5 V supply`
          : ma50 > 900
            ? `5 V rail overload (${Math.round(ma50)} mA): board may brownout — use an external supply`
            : null;
      if (next !== this.boardWarning) {
        this.boardWarning = next;
        u.warnings.board = next;
      }
    }
    this.update = emptyUpdate();
    return u;
  }

  private flows(part: Part): Flow[] {
    return part.elements.map(({ from, to, ma }) => ({ from, to, ma: Math.round(ma() * 1000) / 1000 || 0 }));
  }

  /**
   * Milliamps through a part: through its element between `from` and `to`,
   * or its first one. Undefined when it has none there.
   */
  amps(partId: string, from?: string, to?: string): number | undefined {
    const part = this.parts.get(partId);
    if (!part) return undefined;
    const flows = this.flows(part);
    if (from === undefined) return flows[0]?.ma;
    const f = flows.find((x) => x.from === from && (to === undefined || x.to === to)) ?? flows.find((x) => x.to === from && (to === undefined || x.from === to));
    return f && (f.from === from ? f.ma : -f.ma);
  }

  /** Millivolts at a terminal, null when floating, undefined when not connected. */
  voltage(terminal: string): number | null | undefined {
    const n = this.terminals.get(terminal);
    return n && (n.floating ? null : n.mv);
  }

  /** The buses of the parts on it, by pin. */
  get buses() {
    const pin = (p: Pin | null) => p?.name ?? null;
    return {
      i2c: this.i2c.map((d) => ({ sda: d.sda.name, scl: d.scl.name, addresses: () => d.addresses() })),
      spi: this.spi.map((d) => ({ clk: d.clk.name, mosi: pin(d.mosi), miso: pin(d.miso), cs: pin(d.cs) })),
      uart: this.uarts.map((u) => ({ rx: pin(u.rx), tx: pin(u.tx), baud: u.baud })),
    };
  }

  // ---- going back ----

  /** Variables of the parts' own code, one list per `keep`. */
  keptValues(): unknown[][] {
    return [...this.parts.values()].flatMap((p) => p.keeps.map((k) => k.get()));
  }

  /** Back to an earlier state; everything is shown anew. */
  keptRestore(values: unknown[][]): void {
    let i = 0;
    for (const p of this.parts.values()) for (const k of p.keeps) this.as(p, () => k.set(values[i++] as never));
    const u = (this.update = emptyUpdate());
    this.lastVolts.clear();
    for (const p of this.parts.values()) {
      p.lastAmps = "";
      u.shown[p.id] = { ...p.shown };
      p.fresh = {};
      u.warnings[p.id] = p.id.includes("/") ? p.warning : p.rolled ?? p.warning;
      u.controls[p.id] = { ...p.controls };
      if (p.tone) u.tones[p.id] = p.tone;
      for (const x of p.pictures) u.pixels.push({ ...x, rgba: x.rgba.slice() });
    }
  }

  // ---- buses ----

  /** Called when a pad's peripheral mux changes so cached bus-role net sets refresh. */
  invalidateBusCache(): void {
    this.busGen++;
  }

  private ensureBusCache(): void {
    if (this.cacheBusGen !== this.busGen || this.cacheSwitchGen !== this.circuit.switchGen) {
      this.roleCache.clear();
      this.reachCache.clear();
      this.cacheBusGen = this.busGen;
      this.cacheSwitchGen = this.circuit.switchGen;
    }
  }

  /** All nets electrically joined to a single net through closed switches (cached per topology gen). */
  private reachedOne(seed: Net): Set<Net> {
    this.ensureBusCache();
    let hit = this.reachCache.get(seed);
    if (hit) return hit;
    hit = this.reached([seed]);
    this.reachCache.set(seed, hit);
    return hit;
  }

  /** All nets electrically joined to any seed net through closed switches (e.g. breadboard strips, relays). */
  private reached(seeds: Iterable<Net>): Set<Net> {
    const seen = new Set<Net>(seeds);
    for (const n of seen) {
      const elems = n.group?.elements;
      if (!elems) continue;
      for (let i = 0; i < elems.length; i++) {
        const e = elems[i];
        if (!(e instanceof Switch) || !e.closed) continue;
        if (e.a === n && e.b) seen.add(e.b);
        else if (e.b === n && e.a) seen.add(e.a);
      }
    }
    return seen;
  }

  private roles(kind: BusRole["kind"], bus: number, role: BusRole["role"]): Set<Net> {
    this.ensureBusCache();
    const key = `${kind}:${bus}:${role}`;
    let hit = this.roleCache.get(key);
    if (hit) return hit;
    const out: Net[] = [];
    for (const p of this.pads.values()) {
      const r = this.engine.chip.bus(p.pad, p.func);
      if (r && r.kind === kind && r.bus === bus && r.role === role) out.push(p.net);
    }
    hit = this.reached(out);
    this.roleCache.set(key, hit);
    return hit;
  }

  /** Whether firmware toggles this net itself rather than through a peripheral. */
  bitBanged(net: Net): boolean {
    const nets = this.reachedOne(net);
    for (const p of this.pads.values()) {
      if (!nets.has(p.net)) continue;
      const r = this.engine.chip.bus(p.pad, p.func);
      // On chips without function select the role is only potential; hardware
      // transfers there never toggle the pad.
      if (r && this.engine.chip.family !== "avr") return false;
    }
    return true;
  }

  private onI2c(bus: number, op: number, data: number): number {
    if (op === I2c.Start) {
      const prev = this.i2cSelected.get(bus);
      if (prev) for (let i = 0; i < prev.length; i++) prev[i].stop();
      const sda = this.roles("i2c", bus, "sda");
      const scl = this.roles("i2c", bus, "scl");
      const byte = data & 0xff;
      const hit: BusI2c[] = [];
      for (let i = 0; i < this.i2c.length; i++) {
        const d = this.i2c[i];
        if (sda.has(d.sda.net) && scl.has(d.scl.net) && d.start(byte)) hit.push(d);
      }
      this.i2cSelected.set(bus, hit);
      return hit.length ? 1 : 0;
    }
    const sel = this.i2cSelected.get(bus);
    if (!sel || !sel.length) return op === I2c.Read ? 0xff : 0;
    switch (op) {
      case I2c.Write: {
        const byte = data & 0xff;
        let ack = false;
        for (let i = 0; i < sel.length; i++) {
          if (sel[i].write(byte)) ack = true;
        }
        return ack ? 1 : 0;
      }
      case I2c.Read: {
        let v = 0xff;
        for (let i = 0; i < sel.length; i++) v &= sel[i].read();
        return v;
      }
      default:
        for (let i = 0; i < sel.length; i++) sel[i].stop();
        this.i2cSelected.delete(bus);
        return 0;
    }
  }

  /** Optional synchronous peer SPI slave handler (used in multi-board Lockstep Islands). */
  spiPeer: ((bus: number, mosi: number, bits: number) => number | undefined) | null = null;

  private onSpi(bus: number, mosi: number, bits: number): number {
    const all = bits >= 32 ? 0xffff_ffff : 2 ** bits - 1;
    const peer = this.spiPeer?.(bus, mosi, bits);
    if (peer !== undefined) return peer & all;
    const clk = this.roles("spi", bus, "clk");
    const out = this.roles("spi", bus, "mosi");

    // Fast path for the common single-device 8-bit SPI transfer (e.g. TFT / SD / flash)
    if (this.spi.length === 1 && bits === 8) {
      const d = this.spi[0];
      if (clk.has(d.clk.net) && (!d.mosi || out.has(d.mosi.net)) && d.selected() && d.powered()) {
        if (d.miso) this.pollInputs();
        const v = d.byte(mosi & 0xff);
        return d.miso && this.reachesMiso(d.miso.net, bus) ? v & 0xff : 0xff;
      }
    }

    const devs: BusSpi[] = [];
    let anyMiso = false;
    for (let i = 0; i < this.spi.length; i++) {
      const d = this.spi[i];
      if (clk.has(d.clk.net) && (!d.mosi || out.has(d.mosi.net)) && d.selected() && d.powered()) {
        devs.push(d);
        if (d.miso) anyMiso = true;
      }
    }
    if (!devs.length) {
      // A wire from output to input.
      if (!out.size) return all;
      this.pollInputs();
      for (const n of out) if (this.reachesMiso(n, bus)) return mosi;
      return all;
    }
    // Firmware may have set the routing up a moment ago.
    if (anyMiso) this.pollInputs();
    // Devices fed by another one's output see what it shifts out.
    let chain: BusSpi[] | null = null;
    if (devs.length < this.spi.length) {
      for (let i = 0; i < this.spi.length; i++) {
        const d = this.spi[i];
        if (!devs.includes(d) && clk.has(d.clk.net) && d.selected() && d.powered()) {
          (chain ??= []).push(d);
        }
      }
    }
    const feed = (d: BusSpi, byte: number): number => {
      const v = d.byte(byte);
      if (d.next && chain) {
        const nextNets = this.reachedOne(d.next.net);
        for (let i = 0; i < chain.length; i++) {
          const e = chain[i];
          if (e.mosi && nextNets.has(e.mosi.net)) feed(e, v);
        }
      }
      return v;
    };
    let result = 0;
    // Devices are byte oriented; wider frames go most significant byte first.
    const n = Math.max(1, Math.ceil(bits / 8));
    for (let i = n - 1; i >= 0; i--) {
      const b = Math.floor(mosi / 2 ** (i * 8)) & 0xff;
      let r = 0xff;
      for (let di = 0; di < devs.length; di++) {
        const d = devs[di];
        const v = chain ? feed(d, b) : d.byte(b);
        if (d.miso && this.reachesMiso(d.miso.net, bus)) r &= v;
      }
      result = result * 256 + r;
    }
    return result % (all + 1);
  }

  private reachesMiso(net: Net, bus: number): boolean {
    const nets = this.reachedOne(net);
    for (let i = 0; i < this.inputs.length; i++) {
      const [pad, r] = this.inputs[i];
      if (r.kind === "spi" && r.bus === bus && r.role === "miso") {
        const padNet = this.pads.get(pad)?.net;
        return Boolean(padNet && nets.has(padNet));
      }
    }
    const miso = this.roles("spi", bus, "miso");
    for (const n of nets) if (miso.has(n)) return true;
    return false;
  }

  private onUart(uart: number, byte: number): void {
    if (!this.uarts.length) return;
    const tx = this.roles("uart", uart, "tx");
    for (let i = 0; i < this.uarts.length; i++) {
      const u = this.uarts[i];
      if (u.rx && tx.has(u.rx.net)) this.guard(u.onByte, byte);
    }
  }

  private onAudio(op: number, bus: number, buf: Uint8Array): number {
    if (op === 2 && buf.byteLength >= 28) {
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const dir = dv.getUint32(0, true);
      this.i2sCfg.set(`${bus}:${dir}`, {
        rate: dv.getUint32(4, true),
        bits: dv.getUint32(8, true),
        channels: dv.getUint32(12, true),
        sck: dv.getUint32(16, true),
        ws: dv.getUint32(20, true),
        sd: dv.getUint32(24, true),
      });
      return 0;
    }
    if (!this.i2sPorts.length) return 0;
    const cfg = this.i2sCfg.get(`${bus}:${op === 1 ? 1 : 0}`);
    if (!cfg || cfg.sck === 0xffff_ffff || cfg.ws === 0xffff_ffff || cfg.sd === 0xffff_ffff) return 0;
    const sckNet = this.pads.get(cfg.sck)?.net;
    const wsNet = this.pads.get(cfg.ws)?.net;
    const sdNet = this.pads.get(cfg.sd)?.net;
    if (!sckNet || !wsNet || !sdNet) return 0;
    const sckNets = this.reachedOne(sckNet);
    const wsNets = this.reachedOne(wsNet);
    const sdNets = this.reachedOne(sdNet);
    const fmt: I2sFormat = { rate: cfg.rate, bits: cfg.bits, channels: cfg.channels };
    if (op === 0) {
      for (const p of this.i2sPorts) {
        if (p.onTx && sckNets.has(p.sck.net) && wsNets.has(p.ws.net) && sdNets.has(p.sd.net)) {
          this.guard(p.onTx, buf, fmt);
        }
      }
      return buf.length;
    }
    if (op === 1) {
      for (const p of this.i2sPorts) {
        if (p.onRx && sckNets.has(p.sck.net) && wsNets.has(p.ws.net) && sdNets.has(p.sd.net)) {
          const n = this.guard(p.onRx, buf, fmt);
          return typeof n === "number" ? n : buf.length;
        }
      }
    }
    return 0;
  }

  private uartSender(part: Part, port: UartPort, alive: () => boolean): { send(data: Uint8Array | string): void } {
    const queue: number[] = [];
    let busy = false;
    part.keeps.push({ get: () => [queue, busy], set: ([, b]: [unknown, boolean]) => void (busy = b) });
    const bit = 1e6 / port.baud;
    // A software receiver sees edges; a hardware one gets whole bytes.
    if (port.rx && port.onByte) {
      let reading = false;
      part.keeps.push({ get: () => [reading], set: ([r]: [boolean]) => void (reading = r) });
      const rx = port.rx;
      rx.onEdge((level) => {
        if (level || reading || !this.bitBanged(rx.net)) return;
        reading = true;
        let v = 0;
        for (let i = 0; i < 8; i++) this.at(bit * (1.5 + i), () => void (v |= rx.read() << i));
        this.at(bit * 9.5, () => {
          reading = false;
          if (rx.read()) this.guard(port.onByte, v);
        });
      });
    }
    const hardware = (): number => {
      if (!port.tx) return -1;
      this.pollInputs();
      const txNets = this.reached([port.tx.net]);
      for (const [pad, r] of this.inputs) {
        const padNet = this.pads.get(pad)?.net;
        if (r.kind === "uart" && padNet && txNets.has(padNet)) return r.bus;
      }
      for (const p of this.pads.values()) {
        if (!txNets.has(p.net)) continue;
        const r = this.engine.chip.bus(p.pad, p.func);
        if (r?.kind === "uart" && r.role === "rx") return r.bus;
      }
      return -1;
    };
    const next = () => {
      const byte = queue.shift();
      if (byte === undefined || !alive()) {
        queue.length = 0;
        busy = false;
        return;
      }
      busy = true;
      const hw = hardware();
      if (hw >= 0) this.engine.mailUart(hw, byte);
      else if (port.tx) {
        const tx = port.tx;
        tx.drive(0);
        for (let i = 0; i < 8; i++) this.at(bit * (1 + i), () => tx.drive((byte >> i) & 1));
        this.at(bit * 9, () => tx.drive(1));
      }
      this.at(bit * 10, next);
    };
    return {
      send: (data) => {
        for (const b of typeof data === "string" ? new TextEncoder().encode(data) : data) queue.push(b);
        if (!busy) next();
      },
    };
  }
}

/** A chip made of parts warns when its supply is outside its datasheet. */
function watchSupply(part: PartApi, vcc: string, gnd: string, [lo, hi]: [number, number]): void {
  part.onFrame(() => {
    const v = part.pin(vcc);
    if (v.floating) return part.warn(null);
    const mv = v.mv() - part.pin(gnd).mv();
    const range = `${lo / 1000} to ${hi / 1000} V`;
    part.warn(mv > hi * 1.02 ? `VCC ${(mv / 1000).toFixed(1)} V: more than its ${range}` : mv > 300 && mv < lo * 0.98 ? `VCC ${(mv / 1000).toFixed(1)} V: less than its ${range}` : null);
  });
}

function emptyUpdate(): BenchUpdate {
  return { shown: {}, pixels: [], warnings: {}, controls: {}, tones: {}, logs: [], volts: {}, amps: {}, data: [] };
}
