// Parts on their own, and parts made of parts.

import assert from "node:assert/strict";
import { test } from "node:test";

import { LIBRARY } from "../src/library/index.ts";
import { expand, validatePart, type PartDef, type PartInstance, type Wire } from "../src/parts.ts";
import { History } from "../src/snapshot.ts";
import { PartTrial } from "../src/trial.ts";
import { Rig, file } from "./rig.ts";

const custom = (logic: string, pins: string, more: Partial<PartDef> = {}): PartDef => ({
  type: "mine", name: "Mine", category: "Custom", width: 10, height: 10, svg: "<g/>", custom: true, logic,
  pins: pins.split(" ").map((name) => ({ name, x: 0, y: 0, ...(name === "VCC" ? { kind: "vcc" as const } : name === "GND" ? { kind: "gnd" as const } : {}) })), ...more,
});
const wire = (s: string): Wire[] => s.split(" ").map((w) => ({ from: w.split("=")[0], to: w.split("=")[1] }));

test("pins by hand, time, power and errors", () => {
  const def = custom("const o = part.pin('OUT'); part.pin('IN').onEdge((l) => o.drive(!l)); part.every(1000, () => part.show('x', 'text', part.now())); part.onPower((on) => on || o.release()); part.after(5000, () => nothing());", "VCC GND IN OUT");
  const t = new PartTrial(def);
  t.drive("IN", "high");
  assert.ok(t.pin("OUT")! < 10);
  t.drive("IN", "low");
  assert.ok(t.pin("OUT")! > 4900);
  t.run(3500);
  assert.equal(t.update().shown.part["x.text"], 3000);
  t.run(2000);
  assert.match(t.update().warnings.part!, /ReferenceError/);
  const off = new PartTrial(custom("part.pin('OUT').drive(part.powered() ? 1 : 0)", "VCC GND OUT"), { powered: false });
  assert.equal(off.pin("OUT"), 0);
  assert.throws(() => new PartTrial({ ...def, pins: null as never }));
});

test("I2C, SPI and serial by hand", () => {
  const i = new PartTrial(LIBRARY.eeprom);
  assert.deepEqual(i.buses, { i2c: [0x50], spi: false, uart: false });
  assert.deepEqual(i.i2c(0x50, [0, 16, 1, 2, 3]), []);
  assert.deepEqual(i.i2c(0x50, [0, 17], 2), [2, 3]);
  assert.deepEqual(i.i2c(0x51, [0], 1), [null]);
  const s = new PartTrial(LIBRARY.w25q32);
  assert.deepEqual(s.spi([0x9f, 0, 0, 0]), [0xff, 0xef, 0x40, 0x16]);
  const u = new PartTrial(custom("const p = part.uart({ rx: 'RX', tx: 'TX', baud: 9600, onByte: (b) => p.send([b + 1]) });", "VCC GND RX TX"));
  u.uart([65, 66]);
  u.run(10_000);
  assert.deepEqual(u.update().received, [66, 67]);
});

test("a custom part that builds on a built-in one", () => {
  const t = new PartTrial(custom("part.use('bh1750'); part.after(10, () => part.log('also this'));", "VCC GND SCL SDA ADDR", { controls: LIBRARY.bh1750.controls }));
  t.control("lux", 100);
  t.i2c(0x23, [0x10]);
  assert.deepEqual(t.i2c(0x23, [], 2), [0, 120]);
  t.run(100);
  assert.deepEqual(t.update().logs.map((l) => l.text), ["also this"]);
  const none = new PartTrial(custom("part.use('nosuch')", "A"));
  assert.match(none.update().warnings.part!, /no built-in part nosuch/);
});

test("switches, touch, obstacle and lights", () => {
  for (const [type, key, pin, at] of [["touch", "touch", "IO", 5000], ["obstacle", "near", "OUT", 0]] as const) {
    const t = new PartTrial(LIBRARY[type]);
    const before = t.pin(pin)!;
    t.control(key, 1);
    assert.ok(Math.abs(t.pin(pin)! - at) < 20 && Math.abs(before - (5000 - at)) < 20, type);
  }
  for (const [type, key, a, b] of [["dip-switch", "s3", "3a", "3b"], ["tilt", "closed", "1", "2"]]) {
    const t = new PartTrial(LIBRARY[type]);
    t.drive(a, "high");
    assert.equal(t.pin(b), null, type);
    t.control(key, 1);
    assert.ok(t.pin(b)! > 4900, type);
  }
  const lit = (type: string, drive: [string, "high" | "low"][], id: string) => {
    const t = new PartTrial(LIBRARY[type]);
    for (const [p, to] of drive) t.drive(p, to);
    t.run(1000);
    return Number(t.update().shown.part[`${id}.opacity`]);
  };
  assert.ok(lit("traffic-light", [["Y", "high"], ["GND", "low"]], "Y") > 0.8);
  assert.ok(lit("traffic-light", [["Y", "low"], ["GND", "low"]], "Y") < 0.2);
  assert.ok(lit("led-bar", [["A4", "high"], ["K4", "low"]], "s4") > 0.8);
  for (const m of ["mq2", "flame", "sound", "rain", "hall", "soil"]) {
    const t = new PartTrial(LIBRARY[m]);
    const key = LIBRARY[m].controls![0].key;
    t.control(key, 80);
    assert.ok(t.pin("DO")! < 10 && Math.abs(t.pin("AO")! - (m === "flame" || m === "soil" ? 1000 : 4000)) < 10, m);
    t.control(key, 20);
    assert.ok(t.pin("DO")! > 4900, m);
  }
});

test("transistors as switches", () => {
  const pnp = new PartTrial(LIBRARY.pnp);
  pnp.drive("E", "high");
  pnp.drive("B", "pull-down");
  assert.ok(pnp.pin("C")! > 4000);
  pnp.drive("B", "high");
  assert.equal(pnp.pin("C"), null);
  const fet = new PartTrial(LIBRARY.mosfet);
  fet.drive("S", "low");
  fet.drive("D", "pull-up");
  fet.drive("G", "low");
  assert.ok(fet.pin("D")! > 4900);
  fet.drive("G", "high");
  assert.ok(fet.pin("D")! < 100);
});

const inverter = (): PartDef => ({
  ...custom("", "IN OUT V G"), logic: undefined, type: "inverter",
  circuit: { parts: [{ id: "q", type: "transistor", x: 0, y: 0 }, { id: "rb", type: "resistor", x: 0, y: 0, props: { ohms: 1000 } }, { id: "rc", type: "resistor", x: 0, y: 0, props: { ohms: 4700 } }], wires: wire("self.IN=rb.1 rb.2=q.B q.C=rc.1 rc.2=self.V q.C=self.OUT q.E=self.G") },
});

test("a part made of parts, also inside another", () => {
  const t = new PartTrial(inverter());
  t.drive("V", "high");
  t.drive("G", "low");
  t.drive("IN", "low");
  assert.ok(t.pin("OUT")! > 4900);
  t.drive("IN", "high");
  // Saturated: a little over 0.1 V from collector to emitter.
  assert.ok(t.pin("OUT")! - t.pin("G")! < 200);
  const two: PartDef = { ...custom("", "IN OUT V G"), logic: undefined, type: "twice", circuit: { parts: [{ id: "a", type: "inverter", x: 0, y: 0 }, { id: "b", type: "inverter", x: 0, y: 0 }], wires: wire("self.IN=a.IN a.OUT=b.IN b.OUT=self.OUT a.V=self.V b.V=self.V a.G=self.G b.G=self.G"), defs: [inverter()] } };
  const b = new PartTrial(validatePart(JSON.parse(JSON.stringify(two))));
  for (const [p, to] of [["V", "high"], ["G", "low"], ["IN", "high"]] as const) b.drive(p, to);
  assert.ok(b.pin("OUT")! > 3000);
  b.drive("IN", "low");
  assert.ok(b.pin("OUT")! < 200);
  // Inner parts show and take controls under their own id.
  const lamp: PartDef = { ...custom("", "P G"), logic: undefined, type: "lamp", circuit: { parts: [{ id: "k", type: "button", x: 0, y: 0 }, { id: "d", type: "led", x: 0, y: 0 }], wires: wire("self.P=k.1a k.2a=d.A d.K=self.G") } };
  const l = new PartTrial(lamp);
  l.drive("P", "high");
  l.drive("G", "low");
  l.run(1000);
  const dark = Number(l.update().shown["part/d"]["lens.fill-opacity"]);
  l.control("press", 1, "part/k");
  l.run(1000);
  assert.ok(dark < 0.4 && Number(l.update().shown["part/d"]["lens.fill-opacity"]) > 0.8);
});

test("parts inside themselves, broken circuits", () => {
  const self: PartDef = { ...custom("", "A"), logic: undefined, type: "self", circuit: { parts: [{ id: "x", type: "self", x: 0, y: 0 }], wires: [] } };
  assert.throws(() => expand({ id: "p", type: "self", x: 0, y: 0 }, self, () => self), /too deep/);
  assert.ok(new PartTrial(self).update().logs.some((l) => /too deep/.test(l.text)));
  assert.throws(() => validatePart({ ...self, circuit: { parts: 3 } }), /circuit/);
  const cleaned = validatePart({ ...self, circuit: { parts: [{ id: "a/b", type: "led", x: 0, y: 0 }, { id: "ok", type: "led", x: 0, y: 0 }, null], wires: [{ from: 1 }] } });
  assert.deepEqual([cleaned.circuit!.parts.map((p) => p.id), cleaned.circuit!.wires], [["ok"], []]);
  let nested: unknown = self;
  for (let i = 0; i < 20; i++) nested = { ...self, circuit: { parts: [], wires: [], defs: [nested] } };
  assert.throws(() => validatePart(nested), /too deep/);
});

test("bit-banged and hardware SPI give a part's reply alike", () => {
  // Mode 0 and 3, by hand: the reply's bits are there when they are sampled.
  for (const mode of [0, 1, 2, 3]) {
    const t = new PartTrial(custom(`let n = 0; part.spi({ clk: 'C', mosi: 'I', miso: 'O', cs: 'S', mode: ${mode}, onSelect: (on) => on && (n = 0), onByte: (b) => [0xa5, 0x3c][n++], reply: () => [0xa5, 0x3c][n] });`, "VCC GND C I O S"));
    const idle = mode >> 1 ? "high" : "low";
    const active = mode >> 1 ? "low" : "high";
    t.drive("C", idle);
    (t as unknown as { hands: { roles: Map<number, unknown> } }).hands.roles.clear();
    t.drive("S", "low");
    const bytes: number[] = [];
    for (let b = 0; b < 2; b++) {
      let v = 0;
      for (let i = 0; i < 8; i++) {
        t.drive("I", "low");
        const sample = () => (v = (v << 1) | (t.pin("O")! > 2500 ? 1 : 0));
        // Sampled just before the edge on which the part samples.
        if (mode & 1) {
          t.drive("C", active);
          sample();
          t.drive("C", idle);
        } else {
          sample();
          t.drive("C", active);
          t.drive("C", idle);
        }
      }
      bytes.push(v);
    }
    assert.deepEqual(bytes, [0xa5, 0x3c], `mode ${mode}`);
    t.drive("S", "high");
    assert.equal(t.pin("O"), null);
  }
});

/** A pulse train on a pin, as fast PWM arrives. */
const pulse = (t: PartTrial, pin: string, duty: number) => {
  const raw = t as unknown as { pads: Map<string, number>; hands: { cycles: number; drives: Map<number, number>; host: { pin(p: number, s: number, c: number): void } } };
  const state = 1 | (Math.round(duty * 255) << 16);
  raw.hands.drives.set(raw.pads.get(pin)!, state);
  raw.hands.host.pin(raw.pads.get(pin)!, state, raw.hands.cycles);
};
/** Share of 100 ms a pin is high. */
const share = (t: PartTrial, pin: string) => {
  let n = 0;
  for (let i = 0; i < 2700; i++) {
    t.run(37);
    if (t.pin(pin)! > 2500) n++;
  }
  return n / 2700;
};

test("fast PWM chops transistors and scales bridges", () => {
  const fet = new PartTrial(LIBRARY.mosfet);
  fet.drive("S", "low");
  fet.drive("D", "pull-up");
  for (const d of [0.25, 0.8]) {
    pulse(fet, "G", d);
    assert.ok(Math.abs(share(fet, "D") - (1 - d)) < 0.03, `${d}`);
  }
  fet.drive("G", "low");
  assert.equal(share(fet, "D"), 1);
  for (const type of ["drv8833", "l298n"]) {
    const t = new PartTrial(LIBRARY[type]);
    const top = type === "l298n" ? 3200 : 5000;
    for (const p of ["ENA", "ENB"]) t.drive(p, "high");
    for (const p of ["IN1", "IN2", "IN3", "IN4"]) t.drive(p, "low");
    t.drive("IN1", "high");
    assert.ok(Math.abs(t.pin("OUT1")! - top) < 20 && t.pin("OUT2")! < 20, type);
    t.drive("IN1", "low");
    t.drive("IN2", "high");
    assert.ok(t.pin("OUT1")! < 20 && Math.abs(t.pin("OUT2")! - top) < 20, type);
    pulse(t, "IN4", 0.4);
    assert.ok(Math.abs(t.pin("OUT4")! - top * 0.4) < 30, type);
  }
  const off = new PartTrial(LIBRARY.drv8833, { powered: false });
  off.drive("IN1", "high");
  assert.equal(off.pin("OUT1"), null);
});

const made = (pins: string, parts: [string, string, PartInstance["props"]?][], wires: string): PartTrial => new PartTrial({
  ...custom("", pins), logic: undefined, circuit: { parts: parts.map(([id, type, props]) => ({ id, type, x: 0, y: 0, props })), wires: wire(wires) },
});

test("a coil's current rises and falls", () => {
  // 100 mH behind 100 ohms with 25 of the driver: 0.8 ms.
  const t = made("IN M G", [["r", "resistor", { ohms: 100 }], ["l", "inductor", { mh: 100, ohms: 0.01 }]], "self.IN=r.1 r.2=l.1 l.1=self.M l.2=self.G");
  t.drive("G", "low");
  t.drive("IN", "high");
  // Both drivers count: 150 ohms, 667 us.
  for (const us of [0, 300, 400, 800]) {
    t.run(us);
    const ma = (5000 - t.pin("IN")!) / 25;
    const want = (5000 / 150) * (1 - Math.exp(-t.timeUs / (0.1 / 150 * 1e6)));
    assert.ok(Math.abs(ma - want) < 0.7, `${t.timeUs}: ${ma} ${want}`);
  }
  t.run(10_000);
  t.drive("IN", "low");
  t.run(667);
  const ma = t.pin("G")! / 25;
  assert.ok(Math.abs(ma - 33.3 / Math.E) < 0.7, `${ma}`);
});

test("cutting a coil off kicks, unless a diode takes it", () => {
  const relay = (diode: boolean) => {
    const t = made("V B G", [["q", "transistor"], ["l", "inductor", { mh: 50, ohms: 100 }], ["rb", "resistor", { ohms: 1000 }], ...(diode ? [["d", "diode"] as [string, string]] : [])], `self.V=l.1 l.2=q.C self.B=rb.1 rb.2=q.B q.E=self.G${diode ? " d.A=l.2 d.K=l.1" : ""}`);
    t.drive("V", "high");
    t.drive("G", "low");
    t.drive("B", "high");
    t.run(10_000);
    t.drive("B", "low");
    t.run(10_000);
    return t.update().warnings["part/l"];
  };
  assert.match(relay(false)!, /kick of \d{3} V/);
  assert.equal(relay(true), undefined);
});

test("a coil and a capacitor ring at their frequency and die down", () => {
  // 10 mH and 1 uF: 1592 Hz.
  const t = made("IN OUT G", [["l", "inductor", { mh: 10, ohms: 1 }], ["c", "capacitor", { uf: 1 }]], "self.IN=l.1 l.2=c.+ c.+=self.OUT c.-=self.G");
  t.drive("G", "low");
  t.drive("IN", "high");
  const peaks: [number, number][] = [];
  let top: [number, number] = [0, 0];
  for (let i = 0; i < 1500; i++) {
    t.run(2);
    const v = t.pin("OUT")!;
    if (v > 5000 && v > top[1]) top = [t.timeUs, v];
    if (v < 5000 && top[1]) {
      peaks.push(top);
      top = [0, 0];
    }
  }
  assert.ok(peaks.length >= 2, JSON.stringify(peaks));
  const period = peaks[1][0] - peaks[0][0];
  // 51.2 ohms in series damp it: omega_d^2 = 1/LC - (R/2L)^2.
  const w = Math.sqrt(1e8 - (51.2 / 0.02) ** 2);
  assert.ok(Math.abs(period / ((2 * Math.PI * 1e6) / w) - 1) < 0.03, `${period}`);
  // Overshoot of a second order step, at the capacitor above G's drop.
  const over = peaks[0][1] / 5000 - 1;
  assert.ok(Math.abs(over - Math.exp((-51.2 / 0.02) * (Math.PI / w))) < 0.05, `${over}`);
  t.run(20_000);
  assert.ok(Math.abs(t.pin("OUT")! - 5000) < 10, `${t.pin("OUT")}`);
  // Even without any resistance to speak of it does not grow, whatever the sizes.
  for (const [mh, uf] of [[0.001, 0.0001], [0.1, 0.1], [1000, 1000]]) {
    const x = made("IN OUT G", [["l", "inductor", { mh, ohms: 0.01 }], ["c", "capacitor", { uf }]], "self.IN=l.1 l.2=c.+ c.+=self.OUT c.-=self.G");
    x.drive("G", "low");
    x.drive("IN", "high");
    for (let i = 0; i < 3000; i++) {
      x.run(7);
      assert.ok(Math.abs(x.pin("OUT")!) < 11_000, `${mh} ${uf}: ${x.pin("OUT")}`);
    }
  }
});

test("a buck converter", () => {
  const t = made("V S OUT G", [["l", "inductor", { mh: 1, ohms: 0.1 }], ["c", "capacitor", { uf: 100 }], ["d", "diode"], ["r", "resistor", { ohms: 1000 }], ["f", "pnp"]], "self.V=f.E f.C=l.1 d.A=self.G d.K=l.1 l.2=c.+ c.-=self.G c.+=r.1 r.2=self.G l.2=self.OUT self.S=f.B");
  t.drive("V", "high");
  t.drive("G", "low");
  let sum = 0;
  for (let i = 0; i < 4000; i++) {
    t.drive("S", "pull-down");
    t.run(20);
    t.drive("S", "high");
    t.run(80);
    if (i >= 3000) sum += t.pin("OUT")! - t.pin("G")!;
  }
  // Light load, so anything from the 20 % of continuous conduction up to the input.
  assert.ok(sum / 1000 > 800 && sum / 1000 < 5000, `${sum / 1000}`);
});

test("a coil goes back in time", async () => {
  const parts: PartInstance[] = [{ id: "r", type: "resistor", x: 0, y: 0, props: { ohms: 10 } }, { id: "l", type: "inductor", x: 0, y: 0, props: { mh: 1000, ohms: 0.01 } }];
  const rig = await Rig.make("uno", file("demos/blink-uno.hex"), { parts, wires: wire("r.1=board.5V r.2=l.1 l.2=board.GND") });
  const h = new History(rig.engine, rig.bench);
  rig.run(100);
  const at = rig.bench.voltage("l.1")!;
  assert.ok(Math.abs(at - 5000 / Math.E) < 60, `${at}`);
  h.take();
  rig.run(100);
  const later = rig.bench.voltage("l.1")!;
  h.restore(h.at(Infinity)!);
  assert.equal(rig.bench.voltage("l.1"), at);
  rig.run(100);
  assert.equal(rig.bench.voltage("l.1"), later);
});

test("a charging capacitor goes back in time", async () => {
  const parts: PartInstance[] = [{ id: "r", type: "resistor", x: 0, y: 0, props: { ohms: 10000 } }, { id: "c", type: "capacitor", x: 0, y: 0, props: { uf: 10 } }];
  const rig = await Rig.make("uno", file("demos/blink-uno.hex"), { parts, wires: wire("r.1=board.5V r.2=c.+ c.-=board.GND") });
  const h = new History(rig.engine, rig.bench);
  rig.run(50);
  const at = rig.bench.voltage("c.+")!;
  assert.ok(Math.abs(at - 5000 * (1 - Math.exp(-0.5))) < 40, `${at}`);
  h.take();
  rig.run(100);
  const later = rig.bench.voltage("c.+")!;
  assert.ok(Math.abs(later - 5000 * (1 - Math.exp(-1.5))) < 40, `${later}`);
  h.restore(h.at(Infinity)!);
  assert.equal(rig.bench.voltage("c.+"), at);
  rig.run(100);
  assert.equal(rig.bench.voltage("c.+"), later);
});
