// A small DC circuit solver. Wires merge terminals into nets; resistors,
// switches and diodes link nets into groups that are solved together. Every
// driver (MCU pad, part pin, pull resistor) is a voltage source behind a
// resistance, so contention, dividers, pull-ups and LED currents all fall out
// of the same arithmetic. Nets settle instantly, except where a capacitor part
// hangs on them: between its steps a capacitor is a voltage source.

/** Output resistance of a strong driver, in ohms. */
export const STRONG = 25;
/** A pad that fights another driver beyond this current is in trouble. */
const CONTENTION_MA = 40;
const LEAK = 1e-9;

export class Source {
  net: Net | null = null;
  mv = 0;
  /** Conductance in siemens; 0 means disconnected. */
  g = 0;
  /** Milliamps it is made for. */
  limit = CONTENTION_MA;
  /** Share of the time it is high, 0..1, while it stands for a pulse train; else null. */
  duty: number | null = null;
}

export interface NetListener {
  netChanged(net: Net): void;
}

export class Net {
  readonly id: number;
  /** Fixed voltage, for supply nets. */
  rail: number | null = null;
  sources: Source[] = [];
  listeners: NetListener[] = [];
  group: Group | null = null;
  mv = 0;
  floating = true;
  /** Index in the group's matrix. */
  row = -1;
  queued = false;
  fault: string | null = null;
  /** Terminal names, for messages. */
  names: string[] = [];

  constructor(id: number) {
    this.id = id;
  }
}

/** Fast numeric discriminant for two-terminal elements (avoids hot-loop `instanceof` checks). */
const ElemKind = {
  Resistor: 0,
  Diode: 1,
  Capacitor: 2,
  Cell: 3,
  Inductor: 4,
} as const;
type ElemKindValue = (typeof ElemKind)[keyof typeof ElemKind];

/** Two-terminal element. */
export abstract class Element {
  readonly kind: ElemKindValue = ElemKind.Resistor;
  a: Net | null = null;
  b: Net | null = null;
  circuit: Circuit | null = null;
  /** Milliamps from a to b. */
  current = 0;
  private charge = 0;
  private since = 0;
  private avgFrom = 0;
  private mean = 0;

  setCurrent(ma: number, now: number): void {
    this.charge += this.current * (now - this.since);
    this.since = now;
    this.current = ma;
  }

  /** Mean current since the previous call, for brightness and the like. */
  average(now: number): number {
    this.setCurrent(this.current, now);
    const dt = now - this.avgFrom;
    if (dt <= 0) return this.mean;
    this.mean = this.charge / dt;
    this.charge = 0;
    this.avgFrom = now;
    return this.mean;
  }

  protected touched(): void {
    if (this.a && this.b && this.a.rail !== null && this.b.rail !== null) {
      const v = this.a.rail - this.b.rail;
      const ma =
        this instanceof Capacitor
          ? 0
          : this instanceof Cell
            ? (v - this.mv) / this.ohms
            : this instanceof Diode
              ? Math.max(0, (v - this.vf) / this.rs)
              : this instanceof Inductor
                ? v / this.ohms
                : v * (this as unknown as Resistor).g;
      this.setCurrent(ma, this.circuit?.now ?? 0);
      return;
    }
    const net = this.a?.group ? this.a : this.b;
    if (net) this.circuit?.touch(net);
  }
}

export class Resistor extends Element {
  private r: number;
  constructor(ohms: number) {
    super();
    this.r = ohms;
  }
  get ohms(): number {
    return this.r;
  }
  set(ohms: number): void {
    const r = Math.max(ohms, 0.05);
    if (r !== this.r) {
      this.r = r;
      this.touched();
    }
  }
  get g(): number {
    return this.r === Infinity ? 0 : 1 / this.r;
  }
}

/** Closed or open contact. */
export class Switch extends Resistor {
  constructor(closed: boolean) {
    super(closed ? 0.05 : Infinity);
  }
  get closed(): boolean {
    return this.ohms !== Infinity;
  }
  setClosed(on: boolean): void {
    const was = this.closed;
    this.set(on ? 0.05 : Infinity);
    if (was !== this.closed && this.circuit) this.circuit.switchGen++;
  }
}

/** Anode a, cathode b. */
export class Diode extends Element {
  override readonly kind = ElemKind.Diode;
  readonly vf: number;
  readonly rs: number;
  on = false;
  constructor(vfMv: number, rs: number) {
    super();
    this.vf = vfMv;
    this.rs = rs;
  }
}

/**
 * A voltage source that floats, such as a battery: `mv` from b to a, that is
 * a is the plus end, behind `ohms` of its own. Cells in series add up.
 */
export class Cell extends Element {
  override readonly kind = ElemKind.Cell;
  private v: number;
  private r: number;
  constructor(mv: number, ohms: number) {
    super();
    this.v = mv;
    this.r = Math.max(ohms, 0.01);
  }
  get mv(): number {
    return this.v;
  }
  get ohms(): number {
    return this.r;
  }
  set(mv: number, ohms = this.r): void {
    const r = Math.max(ohms, 0.01);
    if (mv === this.v && r === this.r) return;
    this.v = mv;
    this.r = r;
    this.touched();
  }
}

/** Series resistance of a capacitor. */
const ESR = 0.2;

export class Capacitor extends Element {
  override readonly kind = ElemKind.Capacitor;
  readonly farads: number;
  /** Charged to, in millivolts from a to b. */
  mv = 0;
  /** Ohms it sees. */
  seen = 0;
  constructor(farads: number) {
    super();
    this.farads = Math.max(farads, 1e-12);
  }
  /** Seconds to 63 % of the way. */
  get tau(): number {
    return this.seen * this.farads;
  }
  /** Millivolts still to go. */
  get gap(): number {
    return this.current * this.seen;
  }
}

/** What bridges a coil: without another way out, its current goes through this. */
const COIL_OHMS = 10_000;
/** Across a coil, this is a kick that breaks things. */
const KICK_MV = 60_000;

/** Between its steps it is a current source. */
export class Inductor extends Element {
  override readonly kind = ElemKind.Inductor;
  readonly henries: number;
  readonly ohms: number;
  /** Milliamps in the coil, from a to b. */
  ma = 0;
  /** Millivolts across it. */
  mv = 0;
  /** Ohms it sees. */
  seen = 0;
  /** What its current does to that of each capacitor of the group. */
  couple: number[] = [];
  /** Smallest inductance the steps can follow next to the capacitors there are. */
  floor = 0;
  /** The largest kick so far. */
  worst = 0;
  onKick: (mv: number) => void = () => {};
  constructor(henries: number, ohms: number) {
    super();
    this.henries = Math.max(henries, 1e-9);
    this.ohms = Math.max(ohms, 0.01);
  }
  get tau(): number {
    return Math.max(this.henries, this.floor) / (this.seen + this.ohms);
  }
  /** Milliamps still to go. */
  get gap(): number {
    return (this.mv - this.ma * this.ohms) / (this.seen + this.ohms);
  }
}

/** Voltage of a net in the solution being looked at. */
export type Volt = (n: Net) => number;

/**
 * Writes a group's equations: one row per net, what leaves it on the left,
 * what is driven into it on the right.
 */
export class Stamp {
  private readonly m: Float64Array;
  private readonly n: number;
  constructor(m: Float64Array, n: number) {
    this.m = m;
    this.n = n;
  }

  /**
   * A current from `from` to `to` through a device: the sum of `coef × V`
   * over the nets given, plus `ma`.
   */
  flow(from: Net, to: Net, terms: [Net, number][], ma = 0): void {
    const w = this.n + 1;
    let k = ma;
    for (const [net, c] of terms) if (net.rail !== null) k += c * net.rail;
    for (const [row, sign] of [[from, 1], [to, -1]] as const) {
      if (row.rail !== null) continue;
      const r = row.row * w;
      for (const [net, c] of terms) if (net.rail === null) this.m[r + net.row] += sign * c;
      this.m[r + this.n] -= sign * k;
    }
  }

  /** A resistance with a voltage in series, from a to b: as a diode that conducts. */
  branch(a: Net, b: Net, g: number, mv = 0): void {
    this.flow(a, b, [[a, g], [b, -g]], -g * mv);
  }
}

/** What a device makes of a solution. */
export interface Review {
  /** How far, in millivolts, its state is from fitting the solution; 0 when it fits. */
  bad: number;
  /** The change of state that would fit better. */
  flip?: () => void;
  /** It moved its own working point, and wants another look. */
  moved?: boolean;
}

/** A part of the circuit with more than two ends, or one that something else controls. */
export abstract class Device {
  /** Its terminals; which is which is up to the kind of device. */
  nets: Net[] = [];
  circuit: Circuit | null = null;
  /** Equations of its present state. */
  abstract stamp(s: Stamp): void;
  abstract review(v: Volt): Review;
  /** Currents, once the group is solved. */
  abstract finish(v: Volt): void;
  /** Nets it joins as it is, for which nets something drives. */
  abstract links(): [Net, Net][];
  protected touched(): void {
    const net = this.nets.find((n) => n.group);
    if (net) this.circuit?.touch(net);
  }
}

const worst = (list: Review[]): Review => list.reduce((a, b) => (b.bad > a.bad ? b : a), { bad: 0 });

/**
 * A bipolar transistor as books draw it: the base and emitter are a diode,
 * the collector current is beta times the base current until the transistor
 * saturates with a little voltage left between collector and emitter.
 * Terminals: collector, base, emitter.
 */
export class Bjt extends Device {
  /** Milliamps into the base and into the collector; out of them for a PNP. */
  ib = 0;
  ic = 0;
  private on = false;
  private sat = false;
  /** Fully on or fully off, for a pulse train too fast to follow. */
  private forced: boolean | null = null;
  readonly beta: number;
  readonly pnp: boolean;
  readonly vbe: number;
  readonly rbe: number;
  readonly vsat: number;
  readonly rsat: number;
  constructor(beta: number, pnp = false, vbe = 650, rbe = 10, vsat = 100, rsat = 1) {
    super();
    this.beta = beta;
    this.pnp = pnp;
    this.vbe = vbe;
    this.rbe = rbe;
    this.vsat = vsat;
    this.rsat = rsat;
  }
  /** Anode and cathode of the base diode; the high and low end of the collector path. */
  private get ends(): [Net, Net, Net, Net] {
    const [c, b, e] = this.nets;
    return this.pnp ? [e, b, e, c] : [b, e, c, e];
  }
  force(on: boolean | null): void {
    if (on === this.forced) return;
    this.forced = on;
    if (on !== null) {
      this.on = on;
      this.sat = on;
    }
    this.touched();
  }
  stamp(s: Stamp): void {
    const [a, k, h, l] = this.ends;
    s.branch(h, l, 1e-9);
    if (!this.on) return;
    const g = 1 / this.rbe;
    s.branch(a, k, g, this.vbe);
    if (this.sat) s.branch(h, l, 1 / this.rsat, this.vsat);
    // Beta times the base current, which follows the base voltage.
    else s.flow(h, l, [[a, this.beta * g], [k, -this.beta * g]], -this.beta * g * this.vbe);
  }
  review(v: Volt): Review {
    const [a, k, h, l] = this.ends;
    const vbe = v(a) - v(k);
    const ib = (vbe - this.vbe) / this.rbe;
    if (this.forced !== null) return { bad: 0 };
    if (!this.on) return vbe > this.vbe ? { bad: vbe - this.vbe, flip: () => ((this.on = true), (this.sat = false)) } : { bad: 0 };
    const out: Review[] = [];
    if (ib < 0) out.push({ bad: this.vbe - vbe, flip: () => (this.on = false) });
    const vce = v(h) - v(l);
    if (!this.sat && vce < this.vsat) out.push({ bad: this.vsat - vce, flip: () => (this.sat = true) });
    if (this.sat) {
      const ic = (vce - this.vsat) / this.rsat;
      if (ic > this.beta * Math.max(0, ib)) out.push({ bad: (ic - this.beta * Math.max(0, ib)) * this.rsat, flip: () => (this.sat = false) });
    }
    return worst(out);
  }
  finish(v: Volt): void {
    const [a, k, h, l] = this.ends;
    this.ib = this.on ? Math.max(0, (v(a) - v(k) - this.vbe) / this.rbe) : 0;
    const vce = v(h) - v(l);
    this.ic = !this.on ? 0 : this.sat ? (vce - this.vsat) / this.rsat : this.beta * this.ib;
  }
  links(): [Net, Net][] {
    const [a, k, h, l] = this.ends;
    return this.on ? [[a, k], [h, l]] : [];
  }
}

/**
 * A MOSFET by the square law, solved by Newton's method. Terminals: drain,
 * gate, source. `k` in mA/mV²; 1e-3 is 1 A/V².
 */
export class Fet extends Device {
  /** Milliamps from drain to source; from source to drain for a P channel. */
  id = 0;
  private vgs0 = 0;
  private vds0 = 0;
  private forced: boolean | null = null;
  /** Gate voltage while forced on. */
  drive = 5000;
  readonly vth: number;
  readonly k: number;
  readonly p: boolean;
  constructor(vth: number, k: number, p = false) {
    super();
    this.vth = vth;
    this.k = k;
    this.p = p;
  }
  force(on: boolean | null, drive = this.drive): void {
    if (on === this.forced && drive === this.drive) return;
    this.forced = on;
    this.drive = drive;
    this.touched();
  }
  /** Gate against source, drain against source, with the signs of an N channel. */
  private seen(v: Volt): [number, number] {
    const [d, g, s] = this.nets;
    const sign = this.p ? -1 : 1;
    const vgs = this.forced === null ? sign * (v(g) - v(s)) : this.forced ? this.drive : 0;
    return [vgs, sign * (v(d) - v(s))];
  }
  /** Current, and how it changes with vgs and vds. */
  private at(vgs: number, vds: number): [number, number, number] {
    const ov = vgs - this.vth;
    if (ov <= 0) return [0, 0, 0];
    const k = this.k;
    if (vds >= ov) return [(k / 2) * ov * ov, k * ov, 0];
    if (vds <= -ov) return [-(k / 2) * ov * ov, -k * ov, 0];
    return [k * (ov * vds - (vds * Math.abs(vds)) / 2), k * vds, k * (ov - Math.abs(vds))];
  }
  stamp(s: Stamp): void {
    const [d, g, src] = this.nets;
    const [h, l] = this.p ? [src, d] : [d, src];
    const [i0, gm0, gds] = this.at(this.vgs0, this.vds0);
    const gm = this.forced === null ? gm0 : 0;
    // i0 + gm (vgs - vgs0) + gds (vds - vds0), with vgs and vds of the right sign.
    const sign = this.p ? -1 : 1;
    const terms: [Net, number][] = [[h, gds + 1e-9], [l, -gds - 1e-9]];
    if (gm) terms.push([g, sign * gm], [src, -sign * gm]);
    s.flow(h, l, terms, i0 - gm * this.vgs0 - gds * this.vds0);
  }
  review(v: Volt): Review {
    const [vgs, vds] = this.seen(v);
    const move = Math.abs(vgs - this.vgs0) + Math.abs(vds - this.vds0);
    if (move < 0.01) return { bad: 0 };
    // Big steps are cut short: the square law overshoots from far away.
    const step = (from: number, to: number) => from + Math.max(-1000, Math.min(1000, to - from));
    this.vgs0 = step(this.vgs0, vgs);
    this.vds0 = step(this.vds0, vds);
    return { bad: move, moved: true };
  }
  finish(v: Volt): void {
    const [vgs, vds] = this.seen(v);
    this.id = this.at(vgs, vds)[0];
  }
  links(): [Net, Net][] {
    const [d, , s] = this.nets;
    return this.vgs0 > this.vth || this.forced ? [[d, s]] : [];
  }
}

/**
 * An operational amplifier: a large gain, and an output that stops short of
 * its supply. Terminals: output, +, −, supply, ground.
 */
export class OpAmp extends Device {
  /** Milliamps out of the output; negative while it sinks. */
  out = 0;
  private mode: 0 | 1 | -1 = 0;
  private sourcing = true;
  private powered = false;
  readonly gain: number;
  readonly rout: number;
  /** How close the output gets to the supply, and to ground. */
  readonly high: number;
  readonly low: number;
  /** Least supply that works. */
  readonly least: number;
  constructor(gain = 1e5, rout = 50, high = 1500, low = 20, least = 3000) {
    super();
    this.gain = gain;
    this.rout = rout;
    this.high = high;
    this.low = low;
    this.least = least;
  }
  /** Where the output would go, unloaded, in each mode. */
  private target(v: Volt, mode: number): number {
    const [, p, m, vcc, gnd] = this.nets;
    return mode > 0 ? v(vcc) - this.high : mode < 0 ? v(gnd) + this.low : v(gnd) + this.gain * (v(p) - v(m));
  }
  stamp(s: Stamp): void {
    if (!this.powered) return;
    const [o, p, m, vcc, gnd] = this.nets;
    const g = 1 / this.rout;
    const from = this.sourcing ? vcc : gnd;
    if (this.mode > 0) s.flow(from, o, [[vcc, g], [o, -g]], -g * this.high);
    else if (this.mode < 0) s.flow(from, o, [[gnd, g], [o, -g]], g * this.low);
    else s.flow(from, o, [[gnd, g], [p, g * this.gain], [m, -g * this.gain], [o, -g]]);
  }
  review(v: Volt): Review {
    const [o, , , vcc, gnd] = this.nets;
    const supply = v(vcc) - v(gnd);
    if ((supply >= this.least) !== this.powered) return { bad: Math.abs(supply - this.least) + 1, flip: () => (this.powered = !this.powered) };
    if (!this.powered) return { bad: 0 };
    const out: Review[] = [];
    const want = this.target(v, 0);
    const [top, bottom] = [this.target(v, 1), this.target(v, -1)];
    if (this.mode === 0 && want > top) out.push({ bad: want - top, flip: () => (this.mode = 1) });
    if (this.mode === 0 && want < bottom) out.push({ bad: bottom - want, flip: () => (this.mode = -1) });
    if (this.mode === 1 && want < top) out.push({ bad: top - want, flip: () => (this.mode = 0) });
    if (this.mode === -1 && want > bottom) out.push({ bad: want - bottom, flip: () => (this.mode = 0) });
    const ma = (this.target(v, this.mode) - v(o)) / this.rout;
    if (this.sourcing ? ma < 0 : ma > 0) out.push({ bad: Math.abs(ma) * this.rout, flip: () => (this.sourcing = !this.sourcing) });
    return worst(out);
  }
  finish(v: Volt): void {
    this.out = this.powered ? (this.target(v, this.mode) - v(this.nets[0])) / this.rout : 0;
  }
  links(): [Net, Net][] {
    const [o, , , vcc, gnd] = this.nets;
    return this.powered ? [[o, this.sourcing ? vcc : gnd]] : [];
  }
}

/**
 * A linear regulator such as the 7805: its output holds `mv` above ground
 * while the input is `drop` above that, follows the input below it, and
 * never sinks. Terminals: input, ground, output.
 */
export class Regulator extends Device {
  /** Milliamps out of the output, and into the input. */
  out = 0;
  in = 0;
  private mode: "hold" | "follow" | "off" = "off";
  /** What it takes for itself, as a resistance from input to ground. */
  readonly rq = 2000;
  readonly mv: number;
  readonly drop: number;
  readonly rout: number;
  constructor(mv: number, drop = 2000, rout = 0.05) {
    super();
    this.mv = mv;
    this.drop = drop;
    this.rout = rout;
  }
  private target(v: Volt): number {
    const [i, g] = this.nets;
    return Math.min(v(g) + this.mv, v(i) - this.drop);
  }
  stamp(s: Stamp): void {
    const [i, gnd, o] = this.nets;
    s.branch(i, gnd, 1 / this.rq);
    const g = 1 / this.rout;
    if (this.mode === "hold") s.flow(i, o, [[gnd, g], [o, -g]], g * this.mv);
    else if (this.mode === "follow") s.flow(i, o, [[i, g], [o, -g]], -g * this.drop);
  }
  review(v: Volt): Review {
    const [i, gnd, o] = this.nets;
    const t = this.target(v);
    const best = v(i) - this.drop >= v(gnd) + this.mv ? "hold" : "follow";
    if (this.mode === "off") return t > v(o) && t > v(gnd) ? { bad: t - v(o), flip: () => (this.mode = best) } : { bad: 0 };
    const out: Review[] = [];
    if (this.mode !== best) out.push({ bad: Math.abs(v(i) - this.drop - v(gnd) - this.mv), flip: () => (this.mode = best) });
    if (t < v(o)) out.push({ bad: v(o) - t, flip: () => (this.mode = "off") });
    return worst(out);
  }
  finish(v: Volt): void {
    const [i, gnd, o] = this.nets;
    this.out = this.mode === "off" ? 0 : (this.target(v) - v(o)) / this.rout;
    this.in = this.out + (v(i) - v(gnd)) / this.rq;
  }
  links(): [Net, Net][] {
    const [i, gnd, o] = this.nets;
    return this.mode === "off" ? [[i, gnd]] : [[i, gnd], [i, o]];
  }
}

class Group {
  nets: Net[] = [];
  elements: Element[] = [];
  diodes: Diode[] = [];
  cells: Cell[] = [];
  caps: Capacitor[] = [];
  coils: Inductor[] = [];
  devices: Device[] = [];
  /** Something in it reaches a supply rail. */
  railed = false;
  /** Row index of an unanchored Cell's negative net, or -1. */
  anchorRow = -1;
  /** When these were brought up to date, and their next step. */
  since = 0;
  step: { dead: boolean } | null = null;
  hasDiode = false;
  matrix = new Float64Array(0);
  values = new Float64Array(0);
  driven = new Uint8Array(0);
  stamp: Stamp | null = null;
  queued = false;
}

export class Circuit {
  readonly nets: Net[] = [];
  elements: Element[] = [];
  devices: Device[] = [];
  now = 0;
  /** Mid-scale threshold for digital readers. */
  vcc = 3300;
  /** Monotonic generation counter incremented whenever a Switch changes closed/open state. */
  switchGen = 0;
  onFault: (net: Net, message: string | null) => void = () => {};
  /** Cycles per second, and a way to be called later. */
  hz = () => 1;
  later: (us: number, fn: () => void) => { dead: boolean } = () => ({ dead: false });
  private queue: Net[] = [];
  private settling = false;

  /** True when at least one net is queued to be solved. */
  get dirty(): boolean {
    return this.queue.length > 0;
  }

  net(): Net {
    const n = new Net(this.nets.length);
    this.nets.push(n);
    return n;
  }

  attach(source: Source, net: Net): void {
    source.net = net;
    net.sources.push(source);
  }

  add(e: Element, a: Net, b: Net): void {
    e.a = a;
    e.b = b;
    e.circuit = this;
    this.elements.push(e);
  }

  /** A device on these nets, in the order its kind wants them. */
  addDevice(d: Device, nets: Net[]): void {
    d.nets = nets;
    d.circuit = this;
    this.devices.push(d);
  }

  /** Form groups. Call once after adding nets and elements. */
  build(): void {
    const parent = this.nets.map((_, i) => i);
    const find = (i: number): number => {
      while (parent[i] !== i) i = parent[i] = parent[parent[i]];
      return i;
    };
    const live = this.elements.filter((e) => e.a !== e.b);
    for (const e of live) {
      if (e.a!.rail === null && e.b!.rail === null) parent[find(e.a!.id)] = find(e.b!.id);
    }
    // A device's equations tie all its nets together.
    for (const d of this.devices) {
      const loose = d.nets.filter((n) => n.rail === null);
      for (const n of loose.slice(1)) parent[find(n.id)] = find(loose[0].id);
    }
    const groups = new Map<number, Group>();
    const groupOf = (n: Net): Group => {
      const root = find(n.id);
      let g = groups.get(root);
      if (!g) groups.set(root, (g = new Group()));
      n.group = g;
      if (n.row < 0) {
        n.row = g.nets.length;
        g.nets.push(n);
      }
      return g;
    };
    for (const e of live) {
      const g = e.a!.rail === null ? groupOf(e.a!) : e.b!.rail === null ? groupOf(e.b!) : null;
      if (e.a!.rail === null && e.b!.rail === null) groupOf(e.b!);
      if (g) {
        g.elements.push(e);
        if (e.a!.rail !== null || e.b!.rail !== null) g.railed = true;
        if (e.kind === ElemKind.Diode) {
          g.hasDiode = true;
          g.diodes.push(e as Diode);
        } else if (e.kind === ElemKind.Cell) {
          g.cells.push(e as Cell);
          if (g.anchorRow < 0 && e.b!.rail === null) g.anchorRow = e.b!.row;
        } else if (e.kind === ElemKind.Capacitor) {
          g.caps.push(e as Capacitor);
        } else if (e.kind === ElemKind.Inductor) {
          g.coils.push(e as Inductor);
        }
      } else {
        // Straight across two supplies: nothing to solve.
        const v = e.a!.rail! - e.b!.rail!;
        e.setCurrent(e instanceof Capacitor ? 0 : e instanceof Cell ? (v - e.mv) / e.ohms : e instanceof Diode ? Math.max(0, (v - e.vf) / e.rs) : e instanceof Inductor ? v / e.ohms : v * (e as Resistor).g, 0);
      }
    }
    for (const d of this.devices) {
      const loose = d.nets.filter((n) => n.rail === null);
      if (!loose.length) continue;
      for (const n of loose) groupOf(n);
      loose[0].group!.devices.push(d);
      if (loose.length < d.nets.length) loose[0].group!.railed = true;
    }
    for (const g of groups.values()) {
      const least = Math.min(...g.caps.map((c) => c.farads));
      for (const c of g.coils) c.floor = 4e-12 / least;
    }
    for (const g of groups.values()) {
      const n = g.nets.length;
      g.matrix = new Float64Array(n * (n + 1));
      g.values = new Float64Array(n);
      g.driven = new Uint8Array(n);
      g.stamp = g.devices.length ? new Stamp(g.matrix, n) : null;
    }
    for (const n of this.nets) this.touch(n);
  }

  touch(net: Net): void {
    if (net.group) net.group.queued = true;
    if (net.queued) return;
    net.queued = true;
    this.queue.push(net);
  }

  set(source: Source, mv: number, g: number): void {
    if (source.mv === mv && source.g === g) return;
    source.mv = mv;
    source.g = g;
    if (source.net) this.touch(source.net);
  }

  /** Solve everything touched, and whatever listeners touch in response. */
  settle(now: number): void {
    this.now = now;
    if (this.settling || this.queue.length === 0) return;
    this.settling = true;
    let budget = 5000;
    try {
      for (let i = 0; i < this.queue.length; i++) {
        const net = this.queue[i];
        net.queued = false;
        if (--budget < 0) {
          this.onFault(net, "circuit oscillates: its parts keep changing each other at the same instant");
          for (let j = i; j < this.queue.length; j++) this.queue[j].queued = false;
          break;
        }
        if (net.rail !== null) this.solveRail(net);
        else if (net.group) {
          // Several touched nets of one group need one solution.
          if (net.group.queued) {
            net.group.queued = false;
            this.solveGroup(net.group);
          }
        } else this.solveNet(net);
      }
    } finally {
      this.queue.length = 0;
      this.settling = false;
    }
  }

  private update(net: Net, mv: number, floating: boolean): void {
    if (Math.abs(net.mv - mv) < 0.5 && net.floating === floating) return;
    net.mv = mv;
    net.floating = floating;
    for (const l of net.listeners) l.netChanged(net);
  }

  private check(net: Net): void {
    let message: string | null = null;
    let strong = 0;
    for (const s of net.sources) if (s.g >= 1 / (STRONG * 4)) strong++;
    for (const s of net.sources) {
      const ma = Math.abs(net.mv - s.mv) * s.g;
      if (s.g >= 1 / (STRONG * 4) && ma > s.limit) {
        const what = strong > 1 || net.rail !== null ? "drivers fight each other" : "too much current";
        message = `${net.names.slice(0, 3).join(", ")}: ${what} (${Math.round(ma)} mA)`;
      }
    }
    if (message !== net.fault && (message === null || net.fault === null)) {
      net.fault = message;
      this.onFault(net, message);
    }
  }

  private solveRail(net: Net): void {
    this.update(net, net.rail!, false);
    this.check(net);
  }

  private solveNet(net: Net): void {
    let g = 0;
    let i = 0;
    for (const s of net.sources) {
      g += s.g;
      i += s.g * s.mv;
    }
    if (g === 0) this.update(net, 0, true);
    else this.update(net, i / g, false);
    if (net.fault !== null || net.sources.length > 1) this.check(net);
  }

  /** Voltages of a group with its diodes as they are, in the last column. */
  private linear(group: Group): void {
    const n = group.nets.length;
    const w = n + 1;
    const m = group.matrix;
    m.fill(0);
    let anchored = group.railed;
    for (let r = 0; r < n; r++) {
      let g = LEAK;
      let i = 0;
      for (const s of group.nets[r].sources) {
        g += s.g;
        i += s.g * s.mv;
      }
      m[r * w + r] = g;
      m[r * w + n] = i;
      if (g > LEAK) anchored = true;
    }
    // Batteries with nothing to say where 0 V is: their minus end is, as
    // people at a bench take it.
    if (!anchored && group.anchorRow >= 0) {
      m[group.anchorRow * w + group.anchorRow] += 1;
    }
    const elems = group.elements;
    for (let ei = 0; ei < elems.length; ei++) {
      const e = elems[ei];
      const a = e.a!;
      const b = e.b!;
      let g: number;
      let vf = 0;
      switch (e.kind) {
        case ElemKind.Diode: {
          const d = e as Diode;
          if (!d.on) continue;
          g = 1 / d.rs;
          vf = d.vf;
          break;
        }
        case ElemKind.Capacitor: {
          g = 1 / ESR;
          vf = (e as Capacitor).mv;
          break;
        }
        case ElemKind.Cell: {
          const c = e as Cell;
          g = 1 / c.ohms;
          vf = c.mv;
          break;
        }
        case ElemKind.Inductor: {
          g = 1 / COIL_OHMS;
          vf = -(e as Inductor).ma * COIL_OHMS;
          break;
        }
        default:
          g = (e as Resistor).g;
          break;
      }
      if (g === 0) continue;
      if (a.rail === null) {
        const ra = a.row * w;
        m[ra + a.row] += g;
        m[ra + n] += g * vf;
        if (b.rail === null) m[ra + b.row] -= g;
        else m[ra + n] += g * b.rail;
      }
      if (b.rail === null) {
        const rb = b.row * w;
        m[rb + b.row] += g;
        m[rb + n] -= g * vf;
        if (a.rail === null) m[rb + a.row] -= g;
        else m[rb + n] += g * a.rail;
      }
    }
    if (group.stamp) {
      const st = group.stamp;
      for (let di = 0; di < group.devices.length; di++) group.devices[di].stamp(st);
    }
    // Controlled sources spoil the diagonal: take the largest pivot.
    const hasDevices = group.devices.length > 0;
    for (let c = 0; c < n; c++) {
      const rc = c * w;
      if (hasDevices) {
        let best = c;
        let bestAbs = Math.abs(m[rc + c]);
        for (let r = c + 1; r < n; r++) {
          const v = Math.abs(m[r * w + c]);
          if (v > bestAbs) {
            bestAbs = v;
            best = r;
          }
        }
        if (best !== c) {
          const rb = best * w;
          for (let k = c; k <= n; k++) {
            const tmp = m[rc + k];
            m[rc + k] = m[rb + k];
            m[rb + k] = tmp;
          }
        }
      }
      const p = m[rc + c];
      for (let r = c + 1; r < n; r++) {
        const rr = r * w;
        const f = m[rr + c] / p;
        if (f === 0) continue;
        for (let k = c; k <= n; k++) m[rr + k] -= f * m[rc + k];
      }
    }
    for (let r = n - 1; r >= 0; r--) {
      const rr = r * w;
      let v = m[rr + n];
      for (let k = r + 1; k < n; k++) v -= m[rr + k] * m[k * w + n];
      m[rr + n] = v / m[rr + r];
    }
  }

  private solveGroup(group: Group): void {
    const n = group.nets.length;
    const w = n + 1;
    const m = group.matrix;
    if (group.caps.length || group.coils.length) this.charge(group);
    const volt = (x: Net) => (x.rail === null ? m[x.row * w + n] : x.rail);
    const passes = group.devices.length ? 300 : 40;
    const diodes = group.diodes;
    const devices = group.devices;
    for (let pass = 0; pass < passes; pass++) {
      this.linear(group);
      if (!group.hasDiode && !devices.length) break;
      // Flip one state at a time, the worst violation first; that converges
      // where flipping all of them can cycle. Devices on Newton's method move
      // their working points all together.
      let flip: (() => void) | null = null;
      let flipDiode: Diode | null = null;
      let by = 1e-3;
      let moved = false;
      for (let di = 0; di < diodes.length; di++) {
        const e = diodes[di];
        const va = e.a!.rail === null ? m[e.a!.row * w + n] : e.a!.rail;
        const vb = e.b!.rail === null ? m[e.b!.row * w + n] : e.b!.rail;
        const over = va - vb - e.vf;
        const bad = e.on ? -over : over;
        if (bad > by) {
          by = bad;
          flipDiode = e;
          flip = null;
        }
      }
      for (let di = 0; di < devices.length; di++) {
        const r = devices[di].review(volt);
        if (r.moved) moved = true;
        else if (r.flip && r.bad > by) {
          by = r.bad;
          flip = r.flip;
          flipDiode = null;
        }
      }
      if (flipDiode) flipDiode.on = !flipDiode.on;
      else if (flip) flip();
      else if (!moved) break;
    }
    for (let di = 0; di < devices.length; di++) devices[di].finish(volt);
    const driven = this.reach(group);
    const elems = group.elements;
    for (let ei = 0; ei < elems.length; ei++) {
      const e = elems[ei];
      const va = e.a!.rail === null ? m[e.a!.row * w + n] : e.a!.rail;
      const vb = e.b!.rail === null ? m[e.b!.row * w + n] : e.b!.rail;
      let ma: number;
      switch (e.kind) {
        case ElemKind.Capacitor:
          ma = (va - vb - (e as Capacitor).mv) / ESR;
          break;
        case ElemKind.Cell:
          ma = (va - vb - (e as Cell).mv) / (e as Cell).ohms;
          break;
        case ElemKind.Diode: {
          const d = e as Diode;
          ma = d.on ? Math.max(0, (va - vb - d.vf) / d.rs) : 0;
          break;
        }
        case ElemKind.Inductor: {
          const l = e as Inductor;
          ma = l.ma + (va - vb) / COIL_OHMS;
          l.mv = va - vb;
          if (Math.abs(l.mv) > Math.max(KICK_MV, l.worst)) {
            l.worst = Math.abs(l.mv);
            l.onKick(l.mv);
          }
          break;
        }
        default:
          ma = (va - vb) * (e as Resistor).g;
          break;
      }
      e.setCurrent(ma, this.now);
    }
    const values = group.values;
    for (let r = 0; r < n; r++) values[r] = m[r * w + n];
    const moving = group.caps.length + group.coils.length > 0 && this.plan(group);
    for (let r = 0; r < n; r++) {
      const net = group.nets[r];
      this.update(net, driven[r] ? values[r] : 0, !driven[r]);
      // The rush into a capacitor is short.
      if (!moving) this.check(net);
    }
  }

  /** Bring a group's coils and capacitors up to now. */
  private charge(group: Group): void {
    const dt = (this.now - group.since) / this.hz();
    group.since = this.now;
    if (dt <= 0) return;
    // Capacitors feel what the coils have just become: that keeps the energy
    // of the two ringing together from growing.
    if (group.coils.length === 0) {
      for (let i = 0; i < group.caps.length; i++) {
        const c = group.caps[i];
        if (c.seen > 0) c.mv += c.current * c.seen * (1 - Math.exp(-dt / c.tau));
      }
      return;
    }
    const extra = group.caps.map(() => 0);
    for (const l of group.coils) {
      const d = l.gap * (1 - Math.exp(-dt / l.tau));
      l.ma += d;
      l.couple.forEach((k, i) => (extra[i] += k * d));
    }
    group.caps.forEach((c, i) => {
      if (c.seen > 0) c.mv += (c.current + extra[i]) * c.seen * (1 - Math.exp(-dt / c.tau));
    });
  }

  /** Work out how coils and capacitors go on from here, and when to look again. */
  private plan(group: Group): boolean {
    const w = group.nets.length + 1;
    const m = group.matrix;
    const at = (c: Element) => (c.a!.rail ?? m[c.a!.row * w + w - 1]) - (c.b!.rail ?? m[c.b!.row * w + w - 1]);
    if (group.step) group.step.dead = true;
    group.step = null;
    const big = this.vcc / 200;
    let wait = Infinity;
    for (const c of group.caps) {
      // What a little more charge would change tells the resistance around it.
      const v = c.mv;
      c.mv = v + 1000;
      this.linear(group);
      c.seen = 1000 / Math.max(1e-9, c.current - (at(c) - c.mv) / ESR);
      c.mv = v;
      const gap = Math.abs(c.gap);
      if (gap < 1 || (group.coils.length && Math.abs(c.current) < 1e-3)) continue;
      wait = Math.min(wait, gap > big ? -c.tau * Math.log(1 - big / gap) : 0.5 * c.tau);
    }
    for (const l of group.coils) {
      const ma = l.ma;
      l.ma = ma + 1;
      this.linear(group);
      l.ma = ma;
      l.seen = Math.max(0, l.mv - at(l));
      l.couple = group.caps.map((c) => (at(c) - c.mv) / ESR - c.current);
      const gap = Math.abs(l.gap);
      if (gap < 0.01 || Math.abs(l.mv - l.ma * l.ohms) < 1) continue;
      // Where a diode or a transistor changes state on the way, the target is
      // not where the current ends: with those about, go a little at a time.
      const states = group.hasDiode || group.devices.length > 0;
      const step = states ? Math.max(0.5, Math.min(gap / 40, Math.abs(ma) / 20)) : Math.max(0.5, Math.abs(ma) / 50, gap / 40);
      wait = Math.min(wait, gap > step ? -l.tau * Math.log(1 - step / gap) : 0.5 * l.tau);
    }
    if (wait === Infinity) return false;
    if (group.coils.length && group.caps.length) {
      const least = Math.min(...group.coils.map((l) => Math.max(l.henries, l.floor)));
      wait = Math.min(wait, 0.15 * Math.sqrt(least * Math.min(...group.caps.map((c) => c.farads))));
    }
    const net = group.nets[0];
    group.step = this.later(Math.max(1, wait * 1e6), () => this.touch(net));
    return true;
  }

  /** Which nets of a group have a conducting path to some source. */
  private reach(group: Group): Uint8Array {
    const ok = group.driven;
    const nets = group.nets;
    for (let r = 0; r < nets.length; r++) {
      let has = 0;
      const srcs = nets[r].sources;
      for (let si = 0; si < srcs.length; si++) {
        if (srcs[si].g > 0) {
          has = 1;
          break;
        }
      }
      ok[r] = has;
    }
    // A cell drives what it touches, whether or not anything else does.
    for (let ci = 0; ci < group.cells.length; ci++) {
      const e = group.cells[ci];
      if (e.a!.rail === null) ok[e.a!.row] = 1;
      if (e.b!.rail === null) ok[e.b!.row] = 1;
    }
    const links = group.devices.length ? group.devices.flatMap((d) => d.links()) : null;
    const elems = group.elements;
    for (let again = true; again; ) {
      again = false;
      if (links) {
        for (let li = 0; li < links.length; li++) {
          const x = links[li][0];
          const y = links[li][1];
          const a = x.rail !== null || ok[x.row] !== 0;
          const b = y.rail !== null || ok[y.row] !== 0;
          if (a === b) continue;
          if (x.rail === null) ok[x.row] = 1;
          if (y.rail === null) ok[y.row] = 1;
          again = true;
        }
      }
      for (let ei = 0; ei < elems.length; ei++) {
        const e = elems[ei];
        if (e.kind === ElemKind.Diode ? !(e as Diode).on : e.kind === ElemKind.Resistor && (e as Resistor).g === 0) continue;
        const a = e.a!.rail !== null || ok[e.a!.row] !== 0;
        const b = e.b!.rail !== null || ok[e.b!.row] !== 0;
        if (a === b) continue;
        if (e.a!.rail === null) ok[e.a!.row] = 1;
        if (e.b!.rail === null) ok[e.b!.row] = 1;
        again = true;
      }
    }
    return ok;
  }
}
