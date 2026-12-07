// One part on its own, without a chip: pins are set by hand and bus transfers
// are made one at a time. The part editor runs this while a part is written.

import { Bench, type BenchEngine, type BenchUpdate } from "./bench.ts";
import type { BoardDef } from "./boards.ts";
import type { BusRole } from "./chips.ts";
import type { EngineHost } from "./engine.ts";
import { Drive, I2c } from "./layout.ts";
import { LIBRARY } from "./library/index.ts";
import type { PartDef } from "./parts.ts";

export type TrialPin = "open" | "low" | "high" | "pull-up" | "pull-down";

const DRIVE: Record<TrialPin, number> = { open: Drive.None, low: Drive.Low, high: Drive.High, "pull-up": Drive.PullUp, "pull-down": Drive.PullDown };

/** Counts microseconds and holds pins where they were put. */
class Hands implements BenchEngine {
  readonly vcc: number;
  readonly clockHz = 1e6;
  cycles = 0;
  wake = Infinity;
  host!: EngineHost;
  readonly drives = new Map<number, number>();
  readonly roles = new Map<number, BusRole>();
  readonly received: number[] = [];
  readonly chip = { family: "hands", bus: (pad: number) => this.roles.get(pad) ?? null } as unknown as BenchEngine["chip"];

  constructor(vcc: number) {
    this.vcc = vcc;
  }
  timeUs(cycle: number): number {
    return cycle;
  }
  mailWake(cycle: number): void {
    this.wake = cycle;
  }
  mailExt(): void {}
  mailWatch(): void {}
  mailUart(_uart: number, byte: number): boolean {
    this.received.push(byte);
    return true;
  }
  peek32(): number {
    return 0;
  }
  pinDrive(pad: number): number {
    return this.drives.get(pad) ?? Drive.None;
  }
}

export class PartTrial {
  private readonly hands: Hands;
  private readonly bench: Bench;
  private readonly pads = new Map<string, number>();

  constructor(def: PartDef, opts: { vcc?: number; powered?: boolean; customParts?: PartDef[] } = {}) {
    const vcc = opts.vcc ?? 5000;
    this.hands = new Hands(vcc);
    const pins = def.pins.filter((p) => !p.hidden);
    pins.forEach((p, i) => {
      if (p.kind !== "vcc" && p.kind !== "gnd") this.pads.set(p.name, i);
    });
    const board = {
      id: "trial", fixed: [],
      pins: pins.map((p, i) => ({ name: p.name, x: 0, y: 0, ...(p.kind === "vcc" ? { rail: vcc } : p.kind === "gnd" ? { rail: 0 } : { pad: i }) })),
    } as unknown as BoardDef;
    const on = opts.powered ?? true;
    this.bench = new Bench(this.hands, board, {
      version: 1, board: "trial", parts: [{ id: "part", type: def.type, x: 0, y: 0 }], customParts: [def, ...(opts.customParts ?? [])],
      wires: pins.filter((p) => on || p.kind !== "vcc").map((p) => ({ from: `part.${p.name}`, to: `board.${p.name}` })),
    }, Object.hasOwn(LIBRARY, def.type) && LIBRARY[def.type] !== def ? Object.fromEntries(Object.entries(LIBRARY).filter(([k]) => k !== def.type)) : LIBRARY);
    const { i2c, spi, uart } = this.bench.buses;
    const role = (pin: string | null, r: BusRole) => {
      const pad = pin === null ? undefined : this.pads.get(pin);
      if (pad !== undefined) this.hands.roles.set(pad, r);
    };
    i2c.forEach((d, bus) => {
      role(d.sda, { kind: "i2c", bus, role: "sda" });
      role(d.scl, { kind: "i2c", bus, role: "scl" });
    });
    spi.forEach((d, bus) => {
      role(d.clk, { kind: "spi", bus, role: "clk" });
      role(d.mosi, { kind: "spi", bus, role: "mosi" });
      role(d.miso, { kind: "spi", bus, role: "miso" });
    });
    uart.forEach((d, bus) => {
      role(d.rx, { kind: "uart", bus, role: "tx" });
      role(d.tx, { kind: "uart", bus, role: "rx" });
    });
    // Buses at rest are high.
    for (const d of i2c) for (const p of [d.sda, d.scl]) this.drive(p, "pull-up");
    for (const d of spi) if (d.cs) this.drive(d.cs, "high");
  }

  get timeUs(): number {
    return this.hands.cycles;
  }
  /** What the part talks over. */
  get buses(): { i2c: number[]; spi: boolean; uart: boolean } {
    const b = this.bench.buses;
    return { i2c: b.i2c.flatMap((d) => d.addresses()), spi: b.spi.length > 0, uart: b.uart.length > 0 };
  }

  run(us: number): void {
    const end = this.hands.cycles + us;
    for (let n = 0; this.hands.wake <= end && n < 200_000; n++) {
      this.hands.cycles = Math.max(this.hands.cycles, this.hands.wake);
      this.hands.wake = Infinity;
      this.hands.host.wake(this.hands.cycles);
    }
    this.hands.cycles = end;
    this.bench.sync();
  }

  drive(pin: string, to: TrialPin): void {
    const pad = this.pads.get(pin);
    if (pad === undefined) return;
    this.hands.drives.set(pad, DRIVE[to]);
    this.hands.host.pin(pad, DRIVE[to], this.hands.cycles);
  }

  /** `id`: a part inside, as in "part/led1". */
  control(key: string, value: number, id = "part"): void {
    this.bench.setControl(id, key, value);
  }

  /** Write bytes to an address, then read some; null where nobody answers. */
  i2c(address: number, write: number[], read = 0): (number | null)[] {
    const at = this.bench.buses.i2c.findIndex((d) => d.addresses().includes(address));
    const bus = Math.max(0, at);
    const h = this.hands.host;
    const op = (o: number, v = 0) => h.i2c(bus, o, v, this.hands.cycles);
    const out: (number | null)[] = [];
    let ok = true;
    if (write.length || !read) {
      ok = op(I2c.Start, address << 1) !== 0;
      for (const b of write) if (ok && !op(I2c.Write, b)) ok = false;
    }
    if (ok && read) {
      ok = op(I2c.Start, (address << 1) | 1) !== 0;
      for (let i = 0; i < read && ok; i++) out.push(op(I2c.Read));
    }
    op(I2c.Stop);
    return ok ? out : [null];
  }

  /** Select the part, exchange bytes, let go of it. */
  spi(bytes: number[]): number[] {
    const cs = this.bench.buses.spi[0]?.cs;
    if (cs) this.drive(cs, "low");
    const out = bytes.map((b) => this.hands.host.spi(0, b, 8, this.hands.cycles));
    if (cs) this.drive(cs, "high");
    return out;
  }

  uart(bytes: Iterable<number>): void {
    for (const b of bytes) this.hands.host.uart(0, b, this.hands.cycles);
  }

  /** What changed, with bytes the part sent on its serial line. */
  update(): BenchUpdate & { received: number[] } {
    return { ...this.bench.takeUpdate(), received: this.hands.received.splice(0) };
  }

  pin(name: string): number | null | undefined {
    return this.bench.voltage(`part.${name}`);
  }
}
