// Full emulator audit matrix:
// - All 14 boards (metadata, pin integrity, engine WASM boot & reset)
// - All 122 library parts (instantiation, frame, snapshot/restore, dispose)
// - Dedicated functional tests for all 15 previously uncovered components
// - Regression tests for all audited SDK & peripheral fixes

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Bench, type BenchEngine } from "../src/bench.ts";
import { BOARDS, chipOf, type BoardDef } from "../src/boards.ts";
import { CHIPS, type BusRole } from "../src/chips.ts";
import { Engine, type EngineHost } from "../src/engine.ts";
import { Drive, I2c } from "../src/layout.ts";
import { LIBRARY } from "../src/library/index.ts";
import type { Project } from "../src/parts.ts";
import { ObjectCopy } from "../src/snapshot.ts";

const webRoot = new URL("../../../apps/web/public/", import.meta.url);
const wasmCache = new Map<string, Uint8Array>();
function loadWasm(family: string): Uint8Array {
  let buf = wasmCache.get(family);
  if (!buf) {
    buf = new Uint8Array(readFileSync(new URL(`engines/${family}.wasm`, webRoot)));
    wasmCache.set(family, buf);
  }
  return buf;
}

/** Lightweight deterministic BenchEngine for direct pin, I2C, SPI, and timing tests. */
class MockEngine implements BenchEngine {
  readonly vcc: number;
  readonly clockHz = 1_000_000; // 1 cycle == 1 us
  cycles = 0;
  host: EngineHost = { pin() {}, wake() {}, i2c: () => 0, spi: () => 0xff, uart() {} };
  readonly chip: BenchEngine["chip"];
  readonly ext = new Map<number, { kind: number; mv: number }>();
  readonly uartRx: { bus: number; byte: number }[] = [];
  private readonly padState = new Map<number, number>();
  private wakeAt = Infinity;
  private peekFn: (addr: number) => number;

  constructor(opts?: {
    vcc?: number;
    family?: string;
    bus?: (pin: number, func: number) => BusRole | null;
    inputs?: BenchEngine["chip"]["inputs"];
    peek?: (addr: number) => number;
  }) {
    this.vcc = opts?.vcc ?? 5000;
    this.peekFn = opts?.peek ?? (() => 0);
    this.chip = {
      family: opts?.family ?? "mock",
      bus: opts?.bus ?? ((pin, func) => {
        if (func === 1) {
          if (pin === 0) return { kind: "i2c", bus: 0, role: "sda" };
          if (pin === 1) return { kind: "i2c", bus: 0, role: "scl" };
        }
        if (func === 2) {
          if (pin === 2) return { kind: "spi", bus: 0, role: "clk" };
          if (pin === 3) return { kind: "spi", bus: 0, role: "mosi" };
          if (pin === 4) return { kind: "spi", bus: 0, role: "miso" };
        }
        return null;
      }),
      inputs: opts?.inputs,
    };
  }

  timeUs = (c: number) => c;
  mailWake = (c: number) => { this.wakeAt = c; };
  mailExt = (pad: number, kind: number, mv: number) => { this.ext.set(pad, { kind, mv }); };
  mailWatch = () => {};
  mailUart = (bus: number, byte: number) => { this.uartRx.push({ bus, byte }); return true; };
  peek32 = (addr: number) => this.peekFn(addr);
  pinDrive = (pad: number) => this.padState.get(pad) ?? Drive.None;

  /** Drive a board pad digitally (or release when level is null). */
  setPad(pad: number, level: 0 | 1 | null, func = 0): void {
    const drive = level === null ? Drive.None : level ? Drive.High : Drive.Low;
    const state = drive | (func << 8);
    this.padState.set(pad, state);
    this.host.pin(pad, state, this.cycles);
  }

  /** Advance virtual time in microseconds, firing scheduled wakes in order. */
  stepUs(us: number): void {
    const target = this.cycles + us;
    while (this.wakeAt <= target) {
      const next = Math.max(this.cycles, this.wakeAt);
      this.wakeAt = Infinity;
      this.cycles = next;
      this.host.wake(this.cycles);
    }
    this.cycles = target;
    this.host.wake(this.cycles);
  }

  /** Enable hardware I2C on pads 0 (SDA) & 1 (SCL) and run a transaction. */
  i2cStart(addrRw: number): boolean {
    this.setPad(0, null, 1);
    this.setPad(1, null, 1);
    return this.host.i2c(0, I2c.Start, addrRw, this.cycles) !== 0;
  }
  i2cWrite(byte: number): boolean {
    return this.host.i2c(0, I2c.Write, byte, this.cycles) !== 0;
  }
  i2cRead(): number {
    return this.host.i2c(0, I2c.Read, 1, this.cycles);
  }
  i2cStop(): void {
    this.host.i2c(0, I2c.Stop, 0, this.cycles);
  }

  /** Enable hardware SPI on pads 2 (SCK), 3 (MOSI), 4 (MISO) and exchange bytes with CS on `csPad`. */
  spiTransfer(csPad: number, tx: number[]): number[] {
    this.setPad(2, null, 2);
    this.setPad(3, null, 2);
    this.setPad(4, null, 2);
    this.setPad(csPad, 0);
    const rx: number[] = [];
    for (const b of tx) {
      rx.push(this.host.spi(0, b, 8, this.cycles) & 0xff);
      this.stepUs(2);
    }
    this.setPad(csPad, 1);
    return rx;
  }
}

const TEST_BOARD: BoardDef = {
  id: "test",
  name: "Test Board",
  chip: "atmega328p",
  width: 100,
  height: 100,
  svg: "",
  serial: 0,
  demos: [],
  network: false,
  fixed: [],
  pins: [
    { name: "5V", x: 0, y: 0, out: "up", rail: 5000 },
    { name: "3V3", x: 0, y: 5, out: "up", rail: 3300 },
    { name: "GND", x: 0, y: 10, out: "up", rail: 0 },
    ...Array.from({ length: 16 }, (_, i) => ({ name: `P${i}`, x: 10 + i * 5, y: 0, out: "up" as const, pad: i })),
  ],
};

function makeBench(project: Partial<Project>, engineOpts?: ConstructorParameters<typeof MockEngine>[0]) {
  const eng = new MockEngine(engineOpts);
  const bench = new Bench(
    eng,
    TEST_BOARD,
    { version: 2, board: "test", parts: project.parts ?? [], wires: project.wires ?? [], customParts: project.customParts ?? [] },
    LIBRARY,
  );
  return { eng, bench };
}

// =========================================================================
// 1. ALL 14 BOARDS: Structural Integrity + Engine WASM Boot & Reset
// =========================================================================

test("audit: all 31 boards have valid metadata, unique pins, and instantiate their WASM engines", async () => {
  const ids = Object.keys(BOARDS);
  assert.equal(ids.length, 31, `expected 31 boards, got ${ids.length}: ${ids.join(", ")}`);

  for (const id of ids) {
    const board = BOARDS[id];
    assert.ok(board.name.length > 0, `${id}: missing name`);
    const seenPins = new Set<string>();
    for (const p of board.pins) {
      assert.ok(!seenPins.has(p.name), `${id}: duplicate pin ${p.name}`);
      seenPins.add(p.name);
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `${id}.${p.name}: invalid coords`);
    }

    if (id === "none") continue; // Breadboard-only virtual board (no MCU)

    const chip = chipOf(board);
    assert.ok(chip, `${id}: chipOf(board) must resolve`);
    const wasm = loadWasm(chip.family);
    const rom = chip.romFile ? new Uint8Array(readFileSync(new URL(`roms/${chip.romFile}`, webRoot))) : undefined;
    const engine = await Engine.instantiate(wasm, chip, { rom });
    assert.ok(engine.clockHz > 0, `${id}: clockHz must be > 0`);
    assert.ok(engine.regions.length >= 1, `${id}: must expose memory regions`);
    assert.ok(engine.regs().length >= chip.regs.length, `${id}: regs count mismatch`);

    // Verify Bench attaches and updates cleanly on every board (including built-in soldered parts like CYD)
    const bench = new Bench(engine, board, { version: 2, board: id, parts: [], wires: [], customParts: [] }, LIBRARY);
    const u = bench.takeUpdate();
    assert.ok(u && typeof u.shown === "object", `${id}: bench.takeUpdate failed`);
    bench.dispose();
  }
});

// =========================================================================
// 2. ALL 122 LIBRARY PARTS: Instantiation, Frame, Snapshot/Restore, Dispose
// =========================================================================

test("audit: all 122 library parts instantiate, step frames, snapshot/restore, and dispose cleanly", () => {
  const types = Object.keys(LIBRARY);
  assert.ok(types.length >= 122, `expected >= 122 library parts, got ${types.length}`);

  for (const type of types) {
    const def = LIBRARY[type];
    assert.ok(def.pins.length > 0, `${type}: must declare pins`);
    const pinNames = new Set(def.pins.map((p) => p.name));
    assert.equal(pinNames.size, def.pins.length, `${type}: duplicate pin names`);

    const wires: { from: string; to: string }[] = [];
    for (const p of def.pins) {
      if (p.kind === "vcc") wires.push({ from: `u.${p.name}`, to: "board.5V" });
      if (p.kind === "gnd") wires.push({ from: `u.${p.name}`, to: "board.GND" });
    }
    const { eng, bench } = makeBench({ parts: [{ id: "u", type, x: 0, y: 0 }], wires });
    eng.stepUs(500);
    bench.takeUpdate();
    const kept = bench.keptValues();
    const copy = new ObjectCopy([bench, ...kept], new Set([eng, ...bench.immutableObjects()]));
    eng.stepUs(500);
    copy.restore();
    bench.keptRestore(kept);
    bench.takeUpdate();
    bench.dispose();
  }
});

// =========================================================================
// 3. ALL 15 PREVIOUSLY UNCOVERED PARTS: Dedicated Functional Tests
// =========================================================================

test("audit part: battery & multimeter (V, mA, Ω modes)", () => {
  // Voltage mode: 9V battery across 1k + 1k divider -> ~4.5V at midpoint
  {
    const { bench } = makeBench({
      parts: [
        { id: "bat", type: "battery", x: 0, y: 0, props: { kind: "9 V" } },
        { id: "r1", type: "resistor", x: 0, y: 0, props: { ohms: 1000 } },
        { id: "r2", type: "resistor", x: 0, y: 0, props: { ohms: 1000 } },
        { id: "dmm", type: "multimeter", x: 0, y: 0, props: { mode: "V" } },
      ],
      wires: [
        { from: "bat.-", to: "board.GND" },
        { from: "bat.+", to: "r1.1" },
        { from: "r1.2", to: "r2.1" },
        { from: "r2.2", to: "board.GND" },
        { from: "dmm.V", to: "r1.2" },
        { from: "dmm.COM", to: "board.GND" },
      ],
    });
    const u = bench.takeUpdate();
    const v = Number(u.shown.dmm?.volts);
    assert.ok(v > 4.3 && v < 4.6, `expected ~4.5V divider reading, got ${v}`);
    bench.dispose();
  }

  // Current mode: 9V battery through 100 ohm resistor + ammeter -> ~90 mA
  {
    const { eng, bench } = makeBench({
      parts: [
        { id: "bat", type: "battery", x: 0, y: 0, props: { kind: "9 V" } },
        { id: "r", type: "resistor", x: 0, y: 0, props: { ohms: 100 } },
        { id: "dmm", type: "multimeter", x: 0, y: 0, props: { mode: "mA" } },
      ],
      wires: [
        { from: "bat.-", to: "board.GND" },
        { from: "bat.+", to: "r.1" },
        { from: "r.2", to: "dmm.A" },
        { from: "dmm.COM", to: "board.GND" },
      ],
    });
    eng.stepUs(1000);
    const u = bench.takeUpdate();
    const ma = Number(u.shown.dmm?.ma);
    assert.ok(ma > 80 && ma < 95, `expected ~88 mA, got ${ma}`);
    bench.dispose();
  }

  // Resistance mode: measure 2.2 kΩ resistor
  {
    const { bench } = makeBench({
      parts: [
        { id: "r", type: "resistor", x: 0, y: 0, props: { ohms: 2200 } },
        { id: "dmm", type: "multimeter", x: 0, y: 0, props: { mode: "Ω" } },
      ],
      wires: [
        { from: "dmm.V", to: "r.1" },
        { from: "dmm.COM", to: "r.2" },
      ],
    });
    const u = bench.takeUpdate();
    const r = Number(u.shown.dmm?.ohms);
    assert.ok(r > 2100 && r < 2300, `expected ~2200 ohms, got ${r}`);
    bench.dispose();
  }
});

test("audit part: zener diode reverse clamp & 7805 voltage regulator", () => {
  // 9V battery -> 220Ω -> 5.1V Zener to GND => cathode clamps near 5.1V
  {
    const { bench } = makeBench({
      parts: [
        { id: "bat", type: "battery", x: 0, y: 0, props: { kind: "9 V" } },
        { id: "r", type: "resistor", x: 0, y: 0, props: { ohms: 220 } },
        { id: "z", type: "zener", x: 0, y: 0, props: { vz: "5.1" } },
        { id: "dmm", type: "multimeter", x: 0, y: 0, props: { mode: "V" } },
      ],
      wires: [
        { from: "bat.-", to: "board.GND" },
        { from: "bat.+", to: "r.1" },
        { from: "r.2", to: "z.K" },
        { from: "z.A", to: "board.GND" },
        { from: "dmm.V", to: "z.K" },
        { from: "dmm.COM", to: "board.GND" },
      ],
    });
    const u = bench.takeUpdate();
    const v = Number(u.shown.dmm?.volts);
    assert.ok(v > 4.9 && v < 5.4, `expected Zener clamp ~5.1V, got ${v}`);
    bench.dispose();
  }

  // 9V battery -> 7805 regulator -> 100Ω load => steady 5.0V output
  {
    const { bench } = makeBench({
      parts: [
        { id: "bat", type: "battery", x: 0, y: 0, props: { kind: "9 V" } },
        { id: "reg", type: "regulator", x: 0, y: 0, props: { volts: "05" } },
        { id: "load", type: "resistor", x: 0, y: 0, props: { ohms: 100 } },
        { id: "dmm", type: "multimeter", x: 0, y: 0, props: { mode: "V" } },
      ],
      wires: [
        { from: "bat.-", to: "board.GND" },
        { from: "bat.+", to: "reg.IN" },
        { from: "reg.GND", to: "board.GND" },
        { from: "reg.OUT", to: "load.1" },
        { from: "load.2", to: "board.GND" },
        { from: "dmm.V", to: "reg.OUT" },
        { from: "dmm.COM", to: "board.GND" },
      ],
    });
    const u = bench.takeUpdate();
    const v = Number(u.shown.dmm?.volts);
    assert.ok(v > 4.9 && v < 5.1, `expected 7805 output ~5.0V, got ${v}`);
    bench.dispose();
  }
});

test("audit part: lm358 op-amp comparator swings high and low", () => {
  const { eng, bench } = makeBench({
    parts: [
      { id: "op", type: "lm358", x: 0, y: 0 },
      { id: "r1", type: "resistor", x: 0, y: 0, props: { ohms: 10000 } },
      { id: "r2", type: "resistor", x: 0, y: 0, props: { ohms: 10000 } },
      { id: "dmm", type: "multimeter", x: 0, y: 0, props: { mode: "V" } },
    ],
    wires: [
      { from: "op.VCC", to: "board.5V" },
      { from: "op.GND", to: "board.GND" },
      // 2.5V reference on IN1-
      { from: "board.5V", to: "r1.1" },
      { from: "r1.2", to: "r2.1" },
      { from: "r2.2", to: "board.GND" },
      { from: "op.IN1-", to: "r1.2" },
      { from: "op.IN1+", to: "board.P0" },
      { from: "dmm.V", to: "op.OUT1" },
      { from: "dmm.COM", to: "board.GND" },
    ],
  });

  eng.setPad(0, 1); // IN1+ = 5V > 2.5V -> OUT1 swings high (~3.5V)
  const hi = Number(bench.takeUpdate().shown.dmm?.volts);
  assert.ok(hi > 3.0, `LM358 output high should exceed 3V, got ${hi}`);

  eng.setPad(0, 0); // IN1+ = 0V < 2.5V -> OUT1 swings low (~0V)
  const lo = Number(bench.takeUpdate().shown.dmm?.volts);
  assert.ok(lo < 0.3, `LM358 output low should be near 0V, got ${lo}`);
  bench.dispose();
});

test("audit part: logic-table, logic-dff, logic-counter, logic-shift (with OE tri-state), logic-schmitt", () => {
  // 1. logic-table (2-input XOR: table "0110")
  {
    const { eng, bench } = makeBench({
      parts: [{ id: "lut", type: "logic-table", x: 0, y: 0, props: { inputs: 2, table: "0110" } }],
      wires: [
        { from: "lut.VCC", to: "board.5V" }, { from: "lut.GND", to: "board.GND" },
        { from: "lut.I0", to: "board.P0" }, { from: "lut.I1", to: "board.P1" },
        { from: "lut.Y", to: "board.P2" },
      ],
    });
    for (const [a, b, expect] of [[0, 0, 0], [1, 0, 1], [0, 1, 1], [1, 1, 0]] as const) {
      eng.setPad(0, a);
      eng.setPad(1, b);
      eng.stepUs(10);
      assert.equal(eng.ext.get(2)?.mv! > 2500 ? 1 : 0, expect, `XOR(${a},${b}) != ${expect}`);
    }
    bench.dispose();
  }

  // 2. logic-dff (D flip-flop: latches on rising CLK, CLR resets)
  {
    const { eng, bench } = makeBench({
      parts: [{ id: "ff", type: "logic-dff", x: 0, y: 0 }],
      wires: [
        { from: "ff.VCC", to: "board.5V" }, { from: "ff.GND", to: "board.GND" },
        { from: "ff.D", to: "board.P0" }, { from: "ff.CLK", to: "board.P1" },
        { from: "ff.CLR", to: "board.P2" }, { from: "ff.Q", to: "board.P3" }, { from: "ff.QN", to: "board.P4" },
      ],
    });
    eng.setPad(2, 1); eng.setPad(1, 0); eng.setPad(0, 1); // CLR=HIGH (inactive)
    eng.stepUs(10);
    eng.setPad(1, 1); // rising edge clocks D=1
    eng.stepUs(10);
    assert.ok(eng.ext.get(3)!.mv > 2500, "DFF Q must latch 1");
    assert.ok(eng.ext.get(4)!.mv < 500, "DFF QN must be 0");
    eng.setPad(2, 0); // async active-low CLR
    eng.stepUs(10);
    assert.ok(eng.ext.get(3)!.mv < 500, "DFF CLR must reset Q=0");
    bench.dispose();
  }

  // 3. logic-counter (binary mod-4)
  {
    const { eng, bench } = makeBench({
      parts: [{ id: "cnt", type: "logic-counter", x: 0, y: 0, props: { mode: "binary", modulo: 4 } }],
      wires: [
        { from: "cnt.VCC", to: "board.5V" }, { from: "cnt.GND", to: "board.GND" },
        { from: "cnt.CLK", to: "board.P0" }, { from: "cnt.EN", to: "board.5V" }, { from: "cnt.RST", to: "board.GND" },
        { from: "cnt.Q0", to: "board.P1" }, { from: "cnt.Q1", to: "board.P2" }, { from: "cnt.CO", to: "board.P3" },
      ],
    });
    const readVal = () => (eng.ext.get(1)!.mv > 2500 ? 1 : 0) | (eng.ext.get(2)!.mv > 2500 ? 2 : 0);
    eng.setPad(0, 0); eng.stepUs(10);
    for (const want of [1, 2, 3, 0]) {
      eng.setPad(0, 1); eng.stepUs(10);
      assert.equal(readVal(), want);
      assert.equal(eng.ext.get(3)!.mv > 2500 ? 1 : 0, want === 3 ? 1 : 0);
      eng.setPad(0, 0); eng.stepUs(10);
    }
    bench.dispose();
  }

  // 4. logic-shift (74HC595): shift 0xA5, latch, verify Q0..Q7 + Q7S, then OE=HIGH tri-states Q0..Q7 while Q7S stays driven!
  {
    const { eng, bench } = makeBench({
      parts: [
        { id: "sr", type: "logic-shift", x: 0, y: 0 },
        // Weak pull-down on Q0 to detect tri-state when OE goes HIGH
        { id: "pd", type: "resistor", x: 0, y: 0, props: { ohms: 10000 } },
      ],
      wires: [
        { from: "sr.VCC", to: "board.5V" }, { from: "sr.GND", to: "board.GND" },
        { from: "sr.DS", to: "board.P0" }, { from: "sr.SH", to: "board.P1" },
        { from: "sr.ST", to: "board.P2" }, { from: "sr.MR", to: "board.5V" },
        { from: "sr.OE", to: "board.P3" },
        { from: "sr.Q0", to: "board.P4" }, { from: "sr.Q0", to: "pd.1" }, { from: "pd.2", to: "board.GND" },
        { from: "sr.Q7", to: "board.P5" }, { from: "sr.Q7S", to: "board.P6" },
      ],
    });
    eng.setPad(1, 0); eng.setPad(2, 0); eng.setPad(3, 0); // OE=LOW (enabled)
    eng.stepUs(10);
    // Shift 0b1010_0101 MSB first -> Q7=1, Q0=1, Q7S=1
    for (let bit = 7; bit >= 0; bit--) {
      eng.setPad(0, ((0xa5 >> bit) & 1) as 0 | 1);
      eng.stepUs(5);
      eng.setPad(1, 1); eng.stepUs(5);
      eng.setPad(1, 0); eng.stepUs(5);
    }
    eng.setPad(2, 1); eng.stepUs(10); // latch
    assert.ok(eng.ext.get(4)!.mv > 4000, "Q0 must be HIGH when OE=0");
    assert.ok(eng.ext.get(5)!.mv > 4000, "Q7 must be HIGH when OE=0");
    assert.ok(eng.ext.get(6)!.mv > 4000, "Q7S must be HIGH");

    // Drive OE=HIGH -> Q0..Q7 tri-stated (pulled low by 10k resistor), Q7S remains driven HIGH!
    eng.setPad(3, 1);
    eng.stepUs(10);
    assert.ok(eng.ext.get(4)!.mv < 200, `OE=HIGH must tri-state Q0 (got ${eng.ext.get(4)!.mv}mV)`);
    assert.ok(eng.ext.get(6)!.mv > 4000, "OE=HIGH must NOT tri-state Q7S");
    bench.dispose();
  }

  // 5. logic-schmitt (inverting hysteresis: 40% / 60% of 5V = 2.0V / 3.0V)
  {
    const { eng, bench } = makeBench({
      parts: [
        { id: "st", type: "logic-schmitt", x: 0, y: 0, props: { invert: true } },
        { id: "pot", type: "potentiometer", x: 0, y: 0 },
      ],
      wires: [
        { from: "st.VCC", to: "board.5V" }, { from: "st.GND", to: "board.GND" },
        { from: "pot.1", to: "board.GND" }, { from: "pot.2", to: "board.5V" },
        { from: "st.A", to: "pot.W" }, { from: "st.Y", to: "board.P0" },
      ],
    });
    bench.setControl("pot", "pos", 20); eng.stepUs(10); // 1.0V (< 2V) -> Y = HIGH
    assert.ok(eng.ext.get(0)!.mv > 4000);
    bench.setControl("pot", "pos", 50); eng.stepUs(10); // 2.5V (in deadband) -> holds Y = HIGH
    assert.ok(eng.ext.get(0)!.mv > 4000);
    bench.setControl("pot", "pos", 70); eng.stepUs(10); // 3.5V (> 3V) -> switches Y = LOW
    assert.ok(eng.ext.get(0)!.mv < 500);
    bench.setControl("pot", "pos", 50); eng.stepUs(10); // 2.5V (in deadband) -> holds Y = LOW
    assert.ok(eng.ext.get(0)!.mv < 500);
    bench.dispose();
  }
});

test("audit part: onboard-led & onboard-button", () => {
  const { eng, bench } = makeBench({
    parts: [
      { id: "oled", type: "onboard-led", x: 0, y: 0 },
      { id: "obtn", type: "onboard-button", x: 0, y: 0, props: { label: "BOOT" } },
      { id: "pu", type: "resistor", x: 0, y: 0, props: { ohms: 10000 } },
    ],
    wires: [
      { from: "oled.A", to: "board.P0" }, { from: "oled.K", to: "board.GND" },
      { from: "pu.1", to: "board.5V" }, { from: "pu.2", to: "obtn.A" },
      { from: "obtn.A", to: "board.P1" }, { from: "obtn.B", to: "board.GND" },
    ],
  });
  eng.setPad(0, 1);
  eng.stepUs(500);
  const u1 = bench.takeUpdate();
  assert.equal(u1.shown.oled?.on, 1, "onboard-led must light when anode is HIGH");
  assert.ok(eng.ext.get(1)!.mv > 4000, "onboard-button released -> pulled HIGH");

  bench.setControl("obtn", "press", 1);
  eng.stepUs(100);
  assert.ok(eng.ext.get(1)!.mv < 200, "onboard-button pressed -> pulled LOW");
  bench.dispose();
});

test("audit part: st7789-320 draws pixels via SPI", () => {
  const { eng, bench } = makeBench({
    parts: [{ id: "tft", type: "st7789-320", x: 0, y: 0 }],
    wires: [
      { from: "tft.VCC", to: "board.3V3" }, { from: "tft.GND", to: "board.GND" },
      { from: "tft.SCK", to: "board.P2" }, { from: "tft.SDA", to: "board.P3" },
      { from: "tft.CS", to: "board.P5" }, { from: "tft.DC", to: "board.P6" },
      { from: "tft.RST", to: "board.3V3" }, { from: "tft.BL", to: "board.3V3" },
    ],
  }, { vcc: 3300 });

  const cmd = (c: number, data: number[] = []) => {
    eng.setPad(6, 0); // DC=0 (cmd)
    eng.spiTransfer(5, [c]);
    if (data.length) {
      eng.setPad(6, 1); // DC=1 (data)
      eng.spiTransfer(5, data);
    }
  };
  cmd(0x11); // SLPOUT
  cmd(0x21); // INVON (IPS panel inversion, standard ST7789 init)
  cmd(0x36, [0xc0]); // MADCTL MY|MX (top-left origin)
  cmd(0x29); // DISPON
  cmd(0x2a, [0, 0, 0, 1]); // CASET x=0..1
  cmd(0x2b, [0, 0, 0, 1]); // RASET y=0..1
  cmd(0x2c, [0xf8, 0x00, 0xf8, 0x00, 0xf8, 0x00, 0xf8, 0x00]); // RAMWR 4 red RGB565 pixels

  const u = bench.takeUpdate();
  const img = u.pixels.find((p) => p.part === "tft");
  assert.ok(img && img.width === 240 && img.height === 320, `expected 240x320 framebuffer, got ${img?.width}x${img?.height}`);
  assert.ok(img.rgba[0] > 200 && img.rgba[1] < 20 && img.rgba[2] < 20, "pixel (0,0) must be red");
  bench.dispose();
});

test("audit part: cyd-sdcard SPI init (CMD0/CMD8/ACMD41) and sector read (CMD17)", () => {
  const { eng, bench } = makeBench({
    parts: [{ id: "sd", type: "cyd-sdcard", x: 0, y: 0, props: { file: "TEST.TXT", text: "AUDIT_OK" } }],
    wires: [
      { from: "sd.VCC", to: "board.3V3" }, { from: "sd.GND", to: "board.GND" },
      { from: "sd.SCK", to: "board.P2" }, { from: "sd.MOSI", to: "board.P3" },
      { from: "sd.MISO", to: "board.P4" }, { from: "sd.CS", to: "board.P5" },
    ],
  }, { vcc: 3300 });

  const sdCmd = (cmdIdx: number, arg: number, crc: number, extra = 4) =>
    eng.spiTransfer(5, [
      0x40 | cmdIdx,
      (arg >> 24) & 0xff, (arg >> 16) & 0xff, (arg >> 8) & 0xff, arg & 0xff,
      crc,
      ...Array(extra).fill(0xff),
    ]);

  // CMD0 -> R1 = 0x01 (in idle state)
  assert.ok(sdCmd(0, 0, 0x95).includes(0x01), "CMD0 must return R1=0x01");
  // CMD8 -> R7 ends with 0xAA
  assert.ok(sdCmd(8, 0x1aa, 0x87, 8).includes(0xaa), "CMD8 must echo 0xAA");
  // CMD55 + ACMD41 -> R1 = 0x00 (ready)
  sdCmd(55, 0, 0x65);
  assert.ok(sdCmd(41, 0x4000_0000, 0x77).slice(6).includes(0x00), "ACMD41 must return R1=0x00");
  // CMD17 block 0 (MBR/boot sector): ends with 0x55, 0xAA signature after 0xFE data token
  const blk = sdCmd(17, 0, 0xff, 524);
  const tok = blk.indexOf(0xfe, 6);
  assert.ok(tok >= 6, "CMD17 must return 0xFE data token");
  assert.equal(blk[tok + 511], 0x55);
  assert.equal(blk[tok + 512], 0xaa);
  bench.dispose();
});

test("audit part: nrf24l01 live radio exchange, snapshot/restore, and dispose cleanup", () => {
  const { eng, bench } = makeBench({
    parts: [
      { id: "tx", type: "nrf24l01", x: 0, y: 0 },
      { id: "rx", type: "nrf24l01", x: 100, y: 0 },
    ],
    wires: [
      { from: "tx.VCC", to: "board.3V3" }, { from: "tx.GND", to: "board.GND" },
      { from: "tx.SCK", to: "board.P2" }, { from: "tx.MOSI", to: "board.P3" }, { from: "tx.MISO", to: "board.P4" },
      { from: "tx.CSN", to: "board.P5" }, { from: "tx.CE", to: "board.3V3" },
      { from: "rx.VCC", to: "board.3V3" }, { from: "rx.GND", to: "board.GND" },
      { from: "rx.SCK", to: "board.P2" }, { from: "rx.MOSI", to: "board.P3" }, { from: "rx.MISO", to: "board.P4" },
      { from: "rx.CSN", to: "board.P6" }, { from: "rx.CE", to: "board.3V3" }, { from: "rx.IRQ", to: "board.P7" },
    ],
  }, { vcc: 3300 });

  // Put rx into PWR_UP | PRIM_RX (CONFIG 0x00 = 0x0B) on channel 42 (RF_CH 0x05 = 42)
  eng.spiTransfer(6, [0x20 | 0x05, 42]);
  eng.spiTransfer(6, [0x20 | 0x00, 0x0b]);
  // Put tx into PWR_UP TX mode on channel 42
  eng.spiTransfer(5, [0x20 | 0x05, 42]);
  eng.spiTransfer(5, [0x20 | 0x00, 0x0a]);

  const keptBeforeTx = bench.keptValues();
  const copyBeforeTx = new ObjectCopy([bench, ...keptBeforeTx], new Set([eng, ...bench.immutableObjects()]));

  // Transmit "PING" via W_TX_PAYLOAD (0xA0)
  eng.spiTransfer(5, [0xa0, 0x50, 0x49, 0x4e, 0x47]);
  assert.ok(eng.ext.get(7)!.mv < 500, "rx IRQ must go LOW on packet receipt");

  // Read STATUS (0x07) -> RX_DR (0x40) set, then R_RX_PAYLOAD (0x61)
  const st = eng.spiTransfer(6, [0x07, 0xff]);
  assert.ok((st[1] & 0x40) !== 0, `expected RX_DR in STATUS, got 0x${st[1].toString(16)}`);
  const rx = eng.spiTransfer(6, [0x61, 0xff, 0xff, 0xff, 0xff]);
  assert.deepEqual(rx.slice(1, 5), [0x50, 0x49, 0x4e, 0x47]);

  // Verify snapshot/restore works on nrf24l01 state
  copyBeforeTx.restore();
  bench.keptRestore(keptBeforeTx);
  const stRestored = eng.spiTransfer(6, [0x07, 0xff]);
  assert.equal(stRestored[1] & 0x40, 0, "snapshot restore must clear RX_DR");

  // Dispose removes both radios from NRF_AIR (no stale receivers in future benches)
  bench.dispose();
});

// =========================================================================
// 4. REGRESSION TESTS FOR FIXED BUGS
// =========================================================================

test("regression: max30102 I2C register write + repeated-START read + FIFO read", () => {
  const { eng, bench } = makeBench({
    parts: [{ id: "ox", type: "max30102", x: 0, y: 0 }],
    wires: [
      { from: "ox.VIN", to: "board.3V3" }, { from: "ox.GND", to: "board.GND" },
      { from: "ox.SDA", to: "board.P0" }, { from: "ox.SCL", to: "board.P1" },
    ],
  }, { vcc: 3300 });

  // Write register 0x0C (LED1_PA) = 0x24
  assert.ok(eng.i2cStart(0x57 << 1));
  assert.ok(eng.i2cWrite(0x0c));
  assert.ok(eng.i2cWrite(0x24));
  eng.i2cStop();

  // Repeated-START read of register 0x0C -> must return 0x24
  assert.ok(eng.i2cStart(0x57 << 1));
  assert.ok(eng.i2cWrite(0x0c));
  assert.ok(eng.i2cStart((0x57 << 1) | 1));
  assert.equal(eng.i2cRead(), 0x24, "MAX30102 must persist written register values");
  eng.i2cStop();

  // Read Part ID (0xFF) -> 0x15
  assert.ok(eng.i2cStart(0x57 << 1));
  assert.ok(eng.i2cWrite(0xff));
  assert.ok(eng.i2cStart((0x57 << 1) | 1));
  assert.equal(eng.i2cRead(), 0x15);
  eng.i2cStop();

  // Read FIFO (0x07) 6 bytes -> non-zero 18-bit RED & IR samples, then read 0x0C again cleanly
  assert.ok(eng.i2cStart(0x57 << 1));
  assert.ok(eng.i2cWrite(0x07));
  assert.ok(eng.i2cStart((0x57 << 1) | 1));
  const f = Array.from({ length: 6 }, () => eng.i2cRead());
  eng.i2cStop();
  const red = ((f[0] & 3) << 16) | (f[1] << 8) | f[2];
  const ir = ((f[3] & 3) << 16) | (f[4] << 8) | f[5];
  assert.ok(red > 50000 && ir > 50000, `expected PPG samples, got red=${red} ir=${ir}`);

  // Immediately write 0x0D = 0x33 after FIFO read (previously broken when reg stayed 0x07!)
  assert.ok(eng.i2cStart(0x57 << 1));
  assert.ok(eng.i2cWrite(0x0d));
  assert.ok(eng.i2cWrite(0x33));
  eng.i2cStop();
  assert.ok(eng.i2cStart(0x57 << 1));
  assert.ok(eng.i2cWrite(0x0d));
  assert.ok(eng.i2cStart((0x57 << 1) | 1));
  assert.equal(eng.i2cRead(), 0x33, "write after FIFO read must write register 0x0D properly");
  eng.i2cStop();
  bench.dispose();
});

test("regression: ds18b20 0x4E Write Scratchpad & 0x44 Convert T state transitions", () => {
  const { eng, bench } = makeBench({
    parts: [
      { id: "ds", type: "ds18b20", x: 0, y: 0 },
      { id: "pu", type: "resistor", x: 0, y: 0, props: { ohms: 4700 } },
    ],
    wires: [
      { from: "ds.VCC", to: "board.5V" }, { from: "ds.GND", to: "board.GND" },
      { from: "pu.1", to: "board.5V" }, { from: "pu.2", to: "ds.DQ" },
      { from: "ds.DQ", to: "board.P0" },
    ],
  });
  bench.setControl("ds", "temp", 25.5);

  const resetPulse = () => {
    eng.setPad(0, 0);
    eng.stepUs(480);
    eng.setPad(0, null);
    eng.stepUs(60);
    const present = (eng.ext.get(0)?.mv ?? 5000) < 1000;
    eng.stepUs(420);
    return present;
  };
  const writeBit = (b: number) => {
    eng.setPad(0, 0);
    eng.stepUs(b ? 6 : 60);
    eng.setPad(0, null);
    eng.stepUs(b ? 64 : 10);
  };
  const writeByte = (v: number) => {
    for (let i = 0; i < 8; i++) writeBit((v >> i) & 1);
  };
  const readBit = () => {
    eng.setPad(0, 0);
    eng.stepUs(3);
    eng.setPad(0, null);
    eng.stepUs(10);
    const v = (eng.ext.get(0)?.mv ?? 5000) > 2500 ? 1 : 0;
    eng.stepUs(55);
    return v;
  };
  const readByte = () => {
    let v = 0;
    for (let i = 0; i < 8; i++) v |= readBit() << i;
    return v;
  };

  // Write Scratchpad (0x4E): TH=0x55, TL=0x12, CFG=0x3F (10-bit)
  assert.ok(resetPulse(), "DS18B20 presence pulse");
  writeByte(0xcc); // Skip ROM
  writeByte(0x4e); // Write Scratchpad
  writeByte(0x55);
  writeByte(0x12);
  writeByte(0x3f);

  // Convert T (0x44) + poll done bit
  assert.ok(resetPulse());
  writeByte(0xcc);
  writeByte(0x44);
  assert.equal(readBit(), 1, "Convert T status bit must read 1 (done)");

  // Read Scratchpad (0xBE) -> 9 bytes with updated TH/TL/CFG & temp=25.5*16=408 (0x0198)
  assert.ok(resetPulse());
  writeByte(0xcc);
  writeByte(0xbe);
  const sp = Array.from({ length: 9 }, () => readByte());
  assert.equal(sp[0] | (sp[1] << 8), Math.round(25.5 * 16));
  assert.equal(sp[2], 0x55, "TH must reflect written value");
  assert.equal(sp[3], 0x12, "TL must reflect written value");
  assert.equal(sp[4], 0x3f, "CFG must reflect written resolution");
  bench.dispose();
});

test("regression: mcp2515 LOAD TX BUFFER, TXB0CTRL TXREQ trigger, READ RX BUFFER auto-clear", () => {
  const { eng, bench } = makeBench({
    parts: [
      { id: "c1", type: "mcp2515", x: 0, y: 0, props: { bus: 2 } },
      { id: "c2", type: "mcp2515", x: 100, y: 0, props: { bus: 2 } },
    ],
    wires: [
      { from: "c1.VCC", to: "board.5V" }, { from: "c1.GND", to: "board.GND" },
      { from: "c1.SCK", to: "board.P2" }, { from: "c1.SI", to: "board.P3" }, { from: "c1.SO", to: "board.P4" },
      { from: "c1.CS", to: "board.P5" },
      { from: "c2.VCC", to: "board.5V" }, { from: "c2.GND", to: "board.GND" },
      { from: "c2.SCK", to: "board.P2" }, { from: "c2.SI", to: "board.P3" }, { from: "c2.SO", to: "board.P4" },
      { from: "c2.CS", to: "board.P6" }, { from: "c2.INT", to: "board.P7" },
    ],
  });

  // Switch both to Normal mode (CANCTRL 0x0F = 0x00)
  eng.spiTransfer(5, [0x02, 0x0f, 0x00]);
  eng.spiTransfer(6, [0x02, 0x0f, 0x00]);

  // Load TXB0 via LOAD TX BUFFER (0x40 -> starts at 0x31: SIDH, SIDL, EID8, EID0, DLC, D0..D2)
  // Standard ID 0x123 -> SIDH = 0x123 >> 3 = 0x24, SIDL = (0x123 & 7) << 5 = 0x60
  eng.spiTransfer(5, [0x40, 0x24, 0x60, 0x00, 0x00, 3, 0xca, 0xfe, 0x42]);
  // Trigger transmit by setting TXREQ (bit 3 = 0x08) in TXB0CTRL (0x30) via BIT_MODIFY (0x05)
  eng.spiTransfer(5, [0x05, 0x30, 0x08, 0x08]);

  // c2 INT must assert LOW
  assert.ok(eng.ext.get(7)!.mv < 500, "c2 INT must assert LOW on frame reception");

  // Read RXB0 via READ RX BUFFER (0x90 -> starts at 0x61) and verify auto-clear of RX0IF on CS release
  const rx = eng.spiTransfer(6, [0x90, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const rxId = ((rx[1] << 3) | (rx[2] >> 5)) & 0x7ff;
  assert.equal(rxId, 0x123, `expected CAN ID 0x123, got 0x${rxId.toString(16)}`);
  assert.equal(rx[5], 3, "DLC must be 3");
  assert.deepEqual(rx.slice(6, 9), [0xca, 0xfe, 0x42]);
  assert.ok(eng.ext.get(7)!.mv > 4000, "READ RX BUFFER must auto-clear RX0IF and release INT");

  bench.dispose();
});

test("regression: ESP32-S3 SPI3 & ESP32-C6/H2/P4 input matrix routing + dynamic UART pollInputs", () => {
  // Verify ESP32-S3 SPI3 (bus 1) signal roles in chips.ts
  assert.deepEqual(CHIPS.esp32s3.bus(10, 66), { kind: "spi", bus: 1, role: "clk" });
  assert.deepEqual(CHIPS.esp32s3.bus(11, 67), { kind: "spi", bus: 1, role: "miso" });
  assert.deepEqual(CHIPS.esp32s3.bus(12, 68), { kind: "spi", bus: 1, role: "mosi" });
  assert.deepEqual(CHIPS.esp32s3.bus(13, 71), { kind: "spi", bus: 1, role: "cs" });

  // Verify ESP32-C6/H2/P4 all define input matrix decoders
  for (const id of ["esp32c6", "esp32h2", "esp32p4"] as const) {
    assert.ok(CHIPS[id].inputs, `${id} must define inputs matrix`);
    const base = id === "esp32p4" ? 0x500e_0154 : 0x6009_1154;
    const selBit = id === "esp32p4" ? 7 : 6;
    const routed = CHIPS[id].inputs!((a) => (a === base + 6 * 4 ? (1 << selBit) | 12 : 0));
    assert.deepEqual(routed[0], [12, { kind: "uart", bus: 0, role: "rx" }]);
  }

  // Verify UART part dynamically sees newly routed ESP UART RX pin (pollInputs on send)
  let routedPin = 0;
  const { eng, bench } = makeBench(
    {
      parts: [{ id: "gps", type: "gps", x: 0, y: 0 }],
      wires: [
        { from: "gps.VCC", to: "board.5V" }, { from: "gps.GND", to: "board.GND" },
        { from: "gps.TX", to: "board.P9" },
      ],
    },
    {
      family: "esp",
      inputs: () => (routedPin ? [[routedPin, { kind: "uart", bus: 1, role: "rx" }]] : []),
    },
  );
  // Route UART1 RX to pad 9 AFTER bench construction (simulating runtime firmware GPIO matrix config)
  routedPin = 9;
  eng.stepUs(1_100_000); // GPS emits NMEA sentence after 1s
  assert.ok(
    eng.uartRx.some((m) => m.bus === 1),
    "UART sender must pollInputs() and deliver bytes to dynamically routed hardware UART1",
  );
  bench.dispose();
});

// =========================================================================
// 5. TIER 1-3 NEW BOARDS & NEW SOC WASM ENGINES (ATtiny85, Black Pill F411, micro:bit V2, OV2640, E-Paper, Matrix)
// =========================================================================

test("tier 2/3 WASM engines: ATtiny85, STM32F411 Black Pill, and nRF52833 micro:bit V2 execute firmware", async () => {
  // 1. ATtiny85 (avr.wasm variant 2): PB0 HIGH via DDRB(0x17)/PORTB(0x18)
  {
    const chip = chipOf(BOARDS.attiny85);
    const eng = await Engine.instantiate(loadWasm(chip.family), chip);
    assert.equal(eng.regions[0].length, 8 * 1024);
    assert.equal(eng.regions[1].length, 512);
    const img = new Uint8Array([0x01, 0xe0, 0x07, 0xbb, 0x08, 0xbb, 0xff, 0xcf]);
    eng.loadFirmware(img);
    eng.run(200);
    assert.equal(eng.pins()[0].level, 1, "ATtiny85 PB0 must be driven HIGH");
  }

  // 2. STM32F411 Black Pill (stm32.wasm variant 1): 512KB flash, 128KB SRAM, 100MHz, PC13 LED toggle
  {
    const chip = chipOf(BOARDS.blackpill);
    const eng = await Engine.instantiate(loadWasm(chip.family), chip);
    assert.equal(eng.regions[0].length, 512 * 1024);
    assert.equal(eng.regions[1].length, 128 * 1024);
    assert.equal(eng.clockHz, 100_000_000);
    // Vector table + WFI loop
    const img = new Uint8Array(0x60);
    const dv = new DataView(img.buffer);
    dv.setUint32(0, 0x2002_0000, true);
    dv.setUint32(4, 0x0800_0041, true);
    dv.setUint16(0x40, 0xbf30, true);
    dv.setUint16(0x42, 0xe7fd, true);
    eng.loadFirmware(img);
    eng.run(500);
    assert.equal(eng.peek32(0x1fff_7a20) >>> 16, 512, "STM32F411 flash size register must report 512 KB");
  }

  // 3. BBC micro:bit V2 (nrf52.wasm): 512KB flash, 128KB SRAM, 64MHz, FICR INFO.PART = 0x52833, P0.21 HIGH + P0.28 LOW lights matrix pixel (0,0)
  {
    const chip = chipOf(BOARDS.microbit);
    const eng = await Engine.instantiate(loadWasm(chip.family), chip);
    assert.equal(eng.regions[0].length, 512 * 1024);
    assert.equal(eng.regions[1].length, 128 * 1024);
    assert.equal(eng.clockHz, 64_000_000);
    assert.equal(eng.peek32(0x1000_0100), 0x0005_2833, "nRF52833 FICR INFO.PART");
    // Firmware: write P0.DIRSET = (1<<21)|(1<<28), P0.OUTSET = (1<<21), WFI
    const img = new Uint8Array(0x80);
    const dv = new DataView(img.buffer);
    dv.setUint32(0, 0x2002_0000, true);
    dv.setUint32(4, 0x0000_0041, true);
    let pc = 0x40;
    const u16 = (w: number) => { dv.setUint16(pc, w, true); pc += 2; };
    const u32 = (h: number, l: number) => { u16(h); u16(l); };
    // r0 = 0x5000_0500
    u32(0xf240, 0x5000); u32(0xf2c5, 0x0000);
    // r1 = (1<<21)|(1<<28) = 0x1020_0000
    u32(0xf240, 0x0100); u32(0xf2c1, 0x0120);
    u16(0x6181); // STR r1, [r0, #0x18] -> P0.DIRSET
    // r2 = (1<<21) = 0x0020_0000
    u32(0xf240, 0x0200); u32(0xf2c0, 0x0220);
    u16(0x6082); // STR r2, [r0, #0x08] -> P0.OUTSET
    u16(0xbf30); // WFI
    u16(0xe7fd); // B -2
    eng.loadFirmware(img);
    const bench = new Bench(eng, BOARDS.microbit, { version: 2, board: "microbit", parts: [], wires: [], customParts: [] }, LIBRARY);
    eng.run(500);
    const u = bench.takeUpdate();
    assert.equal(u.shown["mb-matrix"]?.lit, 1, "micro:bit V2 5x5 matrix pixel (0,0) must light up");
    assert.equal(String(u.shown["mb-matrix"]?.bits)[0], "1");
    bench.dispose();
  }
});

test("tier 1/3 onboard fixed peripherals: OV2640 camera SCCB, Badger 2350 E-Paper, Cardputer keyboard, Galactic Unicorn matrix", () => {
  // 1. OV2640 SCCB I2C at 0x30 returns PID=0x26, VER=0x42 in bank 1
  {
    const { eng, bench } = makeBench({
      parts: [{ id: "cam", type: "ov2640-cam", x: 0, y: 0 }],
      wires: [
        { from: "cam.VCC", to: "board.3V3" }, { from: "cam.GND", to: "board.GND" },
        { from: "cam.SIOD", to: "board.P0" }, { from: "cam.SIOC", to: "board.P1" },
      ],
    }, { vcc: 3300 });
    assert.ok(eng.i2cStart(0x30 << 1));
    assert.ok(eng.i2cWrite(0xff)); // bank select register
    assert.ok(eng.i2cWrite(0x01)); // bank 1 (sensor)
    eng.i2cStop();
    assert.ok(eng.i2cStart(0x30 << 1));
    assert.ok(eng.i2cWrite(0x0a)); // PID
    assert.ok(eng.i2cStart((0x30 << 1) | 1));
    assert.equal(eng.i2cRead(), 0x26, "OV2640 PID must be 0x26");
    assert.equal(eng.i2cRead(), 0x42, "OV2640 VER must be 0x42");
    eng.i2cStop();
    bench.dispose();
  }

  // 2. Badger 2350 E-Paper (epaper-29): SPI DTM2 (0x13) draws black pixels
  {
    const { eng, bench } = makeBench({
      parts: [{ id: "epd", type: "epaper-29", x: 0, y: 0 }],
      wires: [
        { from: "epd.VCC", to: "board.3V3" }, { from: "epd.GND", to: "board.GND" },
        { from: "epd.SCK", to: "board.P2" }, { from: "epd.MOSI", to: "board.P3" },
        { from: "epd.CS", to: "board.P5" }, { from: "epd.DC", to: "board.P6" },
        { from: "epd.RST", to: "board.3V3" },
      ],
    }, { vcc: 3300 });
    eng.setPad(6, 0); eng.spiTransfer(5, [0x13]); // DTM2 command
    eng.setPad(6, 1); eng.spiTransfer(5, [0x00, 0x00]); // 16 black pixels
    eng.setPad(6, 0); eng.spiTransfer(5, [0x12]); // DISPLAY REFRESH
    const u = bench.takeUpdate();
    assert.equal(u.shown.epd?.lit, 16, "E-Paper must report 16 black pixels");
    const img = u.pixels.find((p) => p.part === "epd");
    assert.ok(img && img.width === 296 && img.height === 128);
    bench.dispose();
  }

  // 3. Cardputer 56-key matrix: selecting col 1 (A0=1,A1=0,A2=0) and pressing keyA pulls R2 LOW
  {
    const { eng, bench } = makeBench({
      parts: [
        { id: "kb", type: "cardputer-kb", x: 0, y: 0 },
        { id: "pu", type: "resistor", x: 0, y: 0, props: { ohms: 10000 } },
      ],
      wires: [
        { from: "kb.A0", to: "board.P0" }, { from: "kb.A1", to: "board.P1" }, { from: "kb.A2", to: "board.P2" },
        { from: "pu.1", to: "board.3V3" }, { from: "pu.2", to: "kb.R2" }, { from: "kb.R2", to: "board.P3" },
      ],
    }, { vcc: 3300 });
    eng.setPad(0, 1); eng.setPad(1, 0); eng.setPad(2, 0); // col 1
    assert.ok(eng.ext.get(3)!.mv > 2800, "R2 idle HIGH");
    bench.setControl("kb", "keyA", 1);
    assert.ok(eng.ext.get(3)!.mv < 300, "keyA pressed in col 1 must pull R2 LOW");
    bench.dispose();
  }
});
