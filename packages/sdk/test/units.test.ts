// Pieces that need no engine.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { bytesCard } from "../src/card.ts";
import { BOARDS } from "../src/boards.ts";
import { CHIPS } from "../src/chips.ts";
import { Bjt, Cell, Circuit, Diode, Fet, OpAmp, Regulator, Resistor, STRONG, Source, Switch, type Net } from "../src/circuit.ts";
import { parseFirmware } from "../src/firmware.ts";
import { GattClient, GattServer, Prop, uuid, uuidBytes, uuidFrom, uuidText, type ServiceDef } from "../src/gatt.ts";
import { LIBRARY } from "../src/library/index.ts";
import { codeFreeProblem, plugged, seat, validatePart, type PartInstance } from "../src/parts.ts";
import { drawPackage } from "../src/ic.ts";

const text = (s: string) => new TextEncoder().encode(s);

// ---- firmware images

const record = (addr: number, type: number, data: number[]) => {
  const b = [data.length, addr >> 8, addr & 255, type, ...data];
  b.push(-b.reduce((x, y) => x + y, 0) & 255);
  return `:${b.map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
};

test("Intel HEX: segments, linear addresses, EEPROM, damage", () => {
  const hex = [record(0x10, 0, [1, 2, 3]), record(0, 4, [0, 1]), record(0, 0, [4]), record(0, 4, [0, 0x81]), record(2, 0, [9]), record(0, 1, [])].join("\r\n");
  const fw = parseFirmware(text(hex), CHIPS.atmega2560);
  assert.equal(fw.format, "hex");
  assert.deepEqual(fw.segments.map((s) => [s.address, [...s.data]]), [[0x10, [1, 2, 3]], [0x10000, [4]]]);
  assert.deepEqual(fw.eeprom.map((s) => [s.address, [...s.data]]), [[2, [9]]]);
  assert.equal(fw.bytes, 4);
  assert.throws(() => parseFirmware(text(hex.replace("010203", "010204")), CHIPS.atmega2560), /checksum/);
  assert.throws(() => parseFirmware(text(":10000000AAxx"), CHIPS.atmega2560), /bad HEX/);
  // Cut off in the middle: the end record is missing.
  assert.throws(() => parseFirmware(text(record(0, 0, [1, 2])), CHIPS.atmega2560), /end/);
});

function elf(wide: boolean, machine: number, address: number, code: number[], claim = code.length): Uint8Array {
  const b = new Uint8Array(512);
  const v = new DataView(b.buffer);
  b.set([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, 1, 1]);
  v.setUint16(18, machine, true);
  const num = (o: number, n: number) => (wide ? v.setBigUint64(o, BigInt(n), true) : v.setUint32(o, n, true));
  num(wide ? 32 : 28, 64);
  v.setUint16(wide ? 54 : 42, wide ? 56 : 32, true);
  v.setUint16(wide ? 56 : 44, 1, true);
  v.setUint32(64, 1, true);
  num(64 + (wide ? 8 : 4), 256);
  num(64 + (wide ? 24 : 12), address);
  num(64 + (wide ? 32 : 16), claim);
  b.set(code, 256);
  return b;
}

test("ELF: 32 and 64 bit, wrong machine, damage", () => {
  const a = parseFirmware(elf(false, 40, 0x0800_0000, [1, 2]), CHIPS.stm32f103);
  assert.deepEqual([a.format, a.segments[0].address, [...a.segments[0].data]], ["elf", 0, [1, 2]]);
  const b = parseFirmware(elf(true, 183, 0x80000, [3]), CHIPS.bcm2837);
  assert.deepEqual([...b.segments[0].data], [3]);
  assert.throws(() => parseFirmware(elf(false, 83, 0, [1]), CHIPS.stm32f103), /not ARM/);
  assert.throws(() => parseFirmware(elf(false, 243, 0, [1]), CHIPS.esp32c3), /flash images/);
  assert.throws(() => parseFirmware(elf(false, 40, 0x0800_0000, [1], 5000), CHIPS.stm32f103), /cut off|damaged/);
  const bad = elf(false, 40, 0x0800_0000, [1]);
  new DataView(bad.buffer).setUint32(28, 0x7fff_ffff, true);
  assert.throws(() => parseFirmware(bad, CHIPS.stm32f103), /cut off|damaged/);
});

test("other images: raw, empty, UF2 that is cut off, not an ESP image", () => {
  assert.equal(parseFirmware(new Uint8Array(8), CHIPS.stm32f103).format, "bin");
  assert.throws(() => parseFirmware(new Uint8Array(0), CHIPS.stm32f103), /empty/);
  const uf2 = new Uint8Array(1024);
  const v = new DataView(uf2.buffer);
  for (const o of [0, 512]) {
    v.setUint32(o, 0x0a324655, true);
    v.setUint32(o + 4, 0x9e5d5157, true);
    v.setUint32(o + 12, 0x10000000 + o / 2, true);
    v.setUint32(o + 16, 256, true);
    v.setUint32(o + 508, 0x0ab16f30, true);
  }
  assert.equal(parseFirmware(uf2, CHIPS.rp2040).segments.length, 2);
  assert.throws(() => parseFirmware(uf2.subarray(0, 900), CHIPS.rp2040), /cut off/);
  assert.throws(() => parseFirmware(new Uint8Array(4096), CHIPS.esp32), /not an ESP image/);
});

// ---- circuits

class Bed {
  c = new Circuit();
  faults: string[] = [];
  constructor() {
    this.c.onFault = (_n, m) => void (m && this.faults.push(m));
  }
  net(rail: number | null = null): Net {
    const n = this.c.net();
    n.rail = rail;
    n.names.push(`n${n.id}`);
    return n;
  }
  drive(n: Net, mv: number, ohms: number): Source {
    const s = new Source();
    this.c.attach(s, n);
    this.c.set(s, mv, 1 / ohms);
    return s;
  }
  solve(): void {
    this.c.build();
    this.c.settle(0);
  }
}
const near = (a: number, b: number, by: number) => assert.ok(Math.abs(a - b) <= by, `${a}, not ${b}`);

test("circuit: divider, floating nets, a switch that opens", () => {
  const b = new Bed();
  const [gnd, vcc, mid, loose] = [b.net(0), b.net(5000), b.net(), b.net()];
  const top = new Switch(true);
  b.c.add(new Resistor(1000), vcc, mid);
  b.c.add(new Resistor(3000), mid, gnd);
  b.c.add(top, mid, loose);
  b.solve();
  near(mid.mv, 3750, 1);
  near(loose.mv, 3750, 1);
  top.setClosed(false);
  b.c.settle(1);
  assert.equal(loose.floating, true);
  assert.equal(mid.floating, false);
});

test("circuit: diodes in series, reversed and in a bridge", () => {
  const b = new Bed();
  const [gnd, vcc, a, m, r] = [b.net(0), b.net(5000), b.net(), b.net(), b.net()];
  const [d1, d2, back] = [new Diode(2000, 10), new Diode(2000, 10), new Diode(700, 1)];
  b.c.add(new Resistor(100), vcc, a);
  b.c.add(d1, a, m);
  b.c.add(d2, m, gnd);
  b.c.add(new Resistor(1000), gnd, r);
  b.c.add(back, r, vcc);
  b.solve();
  // 1 V over 100 + 10 + 10 ohm.
  near(d1.current, 1000 / 120, 0.05);
  near(d2.current, d1.current, 0.01);
  assert.equal(back.current, 0);

  const w = new Bed();
  const [x, y, plus, minus] = [w.net(), w.net(), w.net(), w.net()];
  w.drive(x, 5000, 1);
  const other = w.drive(y, 0, 1);
  for (const [p, q] of [[x, plus], [y, plus], [minus, x], [minus, y]]) w.c.add(new Diode(700, 1), p, q);
  const load = new Resistor(1000);
  w.c.add(load, plus, minus);
  w.solve();
  near(load.current, 3600 / 1004, 0.02);
  w.c.set(other, 10000, 1);
  w.c.settle(1);
  near(load.current, 3600 / 1004, 0.02);
});

test("circuit: a fight and an overload are told apart", () => {
  const b = new Bed();
  const n = b.net();
  b.drive(n, 5000, STRONG);
  b.drive(n, 0, STRONG);
  b.solve();
  near(n.mv, 2500, 1);
  assert.match(b.faults[0], /fight/);
  const o = new Bed();
  const p = o.net();
  o.drive(p, 5000, STRONG);
  o.c.add(new Resistor(10), p, o.net(0));
  o.solve();
  assert.match(o.faults[0], /too much current/);
});

test("circuit: the average current follows a PWM", () => {
  const b = new Bed();
  const n = b.net();
  const s = b.drive(n, 5000, STRONG);
  const r = new Resistor(975);
  b.c.add(r, n, b.net(0));
  b.solve();
  for (let t = 0; t < 100; t++) {
    b.c.settle(t * 100);
    b.c.set(s, t % 4 ? 0 : 5000, 1 / STRONG);
    b.c.settle(t * 100);
  }
  near(r.average(10000), 1.25, 0.1);
});

test("circuit: cells float, add up in series and sag under load", () => {
  // Two cells in series and an LED with its resistor, nothing tied to ground.
  const b = new Bed();
  const [p1, mid, k, a] = [b.net(), b.net(), b.net(), b.net()];
  const [c1, c2] = [new Cell(1500, 0.2), new Cell(1500, 0.2)];
  const led = new Diode(1900, 10);
  const r = new Resistor(100);
  b.c.add(c1, p1, mid);
  b.c.add(c2, mid, k);
  b.c.add(r, p1, a);
  b.c.add(led, a, k);
  b.solve();
  assert.equal(p1.floating, false);
  // 3 V less 1.9 V over 100 + 10 + 0.4 ohm.
  near(r.current, 1100 / 110.4, 0.02);
  near(p1.mv - k.mv, 3000 - r.current * 0.4, 1);
  near(c1.current, -r.current, 0.01);

  // A cell on a ground: the minus end follows it.
  const g = new Bed();
  const [plus, gnd] = [g.net(), g.net(0)];
  const cell = new Cell(9000, 1.5);
  g.c.add(cell, plus, gnd);
  const load = new Resistor(148.5);
  g.c.add(load, plus, gnd);
  g.solve();
  near(plus.mv, 9000 * 148.5 / 150, 1);
  cell.set(4500);
  g.c.settle(1);
  near(plus.mv, 4500 * 148.5 / 150, 1);
});

test("circuit: a BJT amplifies, then saturates", () => {
  // 5 V supply, 1 k from collector, base fed through 100 k from a variable source.
  const b = new Bed();
  const [gnd, vcc, base, c] = [b.net(0), b.net(5000), b.net(), b.net()];
  const drive = b.drive(base, 0, 100_000);
  const q = new Bjt(100);
  b.c.add(new Resistor(1000), vcc, c);
  b.c.addDevice(q, [c, base, gnd]);
  b.solve();
  assert.equal(q.ic, 0);
  // 1.65 V: 10 uA into the base, 1 mA out of the collector, 1 V across the resistor.
  b.c.set(drive, 1650, 1 / 100_000);
  b.c.settle(1);
  near(q.ib, 0.01, 0.0002);
  near(q.ic, 1, 0.02);
  near(c.mv, 4000, 20);
  // 5 V: 43.5 uA, 4.35 mA, still short of what 1 k allows.
  b.c.set(drive, 5000, 1 / 100_000);
  b.c.settle(2);
  near(q.ic, 4.35, 0.02);
  // Through 10 k it would be 43.5 mA: saturated, with 0.1 V left.
  b.c.set(drive, 5000, 1 / 10_000);
  b.c.settle(3);
  near(c.mv, 100, 10);
  near(q.ic, 4.9, 0.02);

  // A PNP the other way up.
  const p = new Bed();
  const [g2, v2, b2, c2] = [p.net(0), p.net(5000), p.net(), p.net()];
  const pnp = new Bjt(100, true);
  p.drive(b2, 3350, 100_000);
  p.c.add(new Resistor(1000), c2, g2);
  p.c.addDevice(pnp, [c2, b2, v2]);
  p.solve();
  near(pnp.ic, 1, 0.02);
  near(c2.mv, 1000, 20);
});

test("circuit: a MOSFET by the square law", () => {
  const b = new Bed();
  const [gnd, vcc, g, d] = [b.net(0), b.net(5000), b.net(), b.net()];
  const gate = b.drive(g, 0, 1000);
  // 2 V threshold, 1 mA/V² (1e-6 mA/mV²), 10 k load.
  const f = new Fet(2000, 1e-6);
  b.c.add(new Resistor(10_000), vcc, d);
  b.c.addDevice(f, [d, g, gnd]);
  b.solve();
  near(f.id, 0, 1e-6);
  // 2.5 V: saturated, 0.5 × 1 × 0.5² = 0.125 mA, 1.25 V across the load.
  b.c.set(gate, 2500, 1e-3);
  b.c.settle(1);
  near(f.id, 0.125, 0.001);
  near(d.mv, 3750, 5);
  // 5 V: in the linear region, a few hundred ohms: most of 5 V is on the load.
  b.c.set(gate, 5000, 1e-3);
  b.c.settle(2);
  const vds = d.mv / 1000;
  near(f.id, 1 * (3 * vds - vds * vds / 2), 0.001);
  assert.ok(d.mv < 300, `${d.mv}`);
});

test("circuit: op-amps follow, amplify and saturate", () => {
  // Non-inverting, gain 1 + 9k/1k = 10, on a 9 V supply.
  const b = new Bed();
  const [gnd, vcc, inp, out, fb] = [b.net(0), b.net(9000), b.net(), b.net(), b.net()];
  const src = b.drive(inp, 300, 10);
  const a = new OpAmp();
  b.c.addDevice(a, [out, inp, fb, vcc, gnd]);
  b.c.add(new Resistor(9000), out, fb);
  b.c.add(new Resistor(1000), fb, gnd);
  b.c.add(new Resistor(2000), out, gnd);
  b.solve();
  near(out.mv, 3000, 2);
  // 1 V in would want 10 V: it stops 1.5 V below the supply, less what its
  // 50 ohms lose to the 1.67 k of load.
  b.c.set(src, 1000, 1 / 10);
  b.c.settle(1);
  near(out.mv, (7500 * 1666.7) / 1716.7, 2);
  b.c.set(src, 200, 1 / 10);
  b.c.settle(2);
  near(out.mv, 2000, 2);
  near(a.out, 2000 / 2000 + 2000 / 10_000, 0.01);

  // As a comparator, with no feedback.
  const k = new Bed();
  const [g0, v0, plus, minus, o] = [k.net(0), k.net(5000), k.net(), k.net(), k.net()];
  const s = k.drive(plus, 2400, 10);
  k.drive(minus, 2500, 10);
  k.c.addDevice(new OpAmp(), [o, plus, minus, v0, g0]);
  k.c.add(new Resistor(10_000), o, g0);
  k.solve();
  assert.ok(o.mv < 50, `${o.mv}`);
  k.c.set(s, 2600, 1 / 10);
  k.c.settle(1);
  near(o.mv, 3500, 20);
});

test("circuit: a 7805 holds 5 V, then drops out", () => {
  const b = new Bed();
  const [gnd, vin, out] = [b.net(0), b.net(), b.net()];
  const src = b.drive(vin, 9000, 0.5);
  const r = new Regulator(5000);
  b.c.addDevice(r, [vin, gnd, out]);
  b.c.add(new Resistor(100), out, gnd);
  b.solve();
  near(out.mv, 5000, 5);
  near(r.out, 50, 0.1);
  near(r.in, 50 + vin.mv / 2000, 0.1);
  // 6 V in: 2 V short of what it needs, so it follows the input.
  b.c.set(src, 6000, 2);
  b.c.settle(1);
  near(out.mv, vin.mv - 2000, 10);
  // Nothing in: nothing out, and no current backwards.
  b.c.set(src, 0, 2);
  b.c.settle(2);
  near(out.mv, 0, 1);
  near(r.out, 0, 0.01);
});

// ---- card

test("card: reads across chunks, writes stay out of the image, the end is zeros", () => {
  const image = new Uint8Array(512 * 130 + 100).map((_, i) => i * 7);
  const keep = image.slice();
  const c = bytesCard(image);
  assert.equal(c.sectors, 131);
  const b = new Uint8Array(512 * 4);
  c.read(127, b);
  assert.deepEqual(b.subarray(0, 512 * 3), image.subarray(127 * 512, 130 * 512));
  assert.deepEqual([...b.subarray(512 * 3 + 100)].filter(Boolean), []);
  c.write(127, new Uint8Array(1024).fill(5));
  c.read(127, b);
  assert.ok(b.subarray(0, 1024).every((x) => x === 5) && b[1024] === image[129 * 512]);
  assert.deepEqual(image, keep);
});

// ---- GATT

/** A client and a server, each with the other's PDUs on its way. */
function pair(services: ServiceDef[], limit = 600) {
  let client: GattClient;
  const later = (f: (b: Uint8Array) => void) => (pdu: ArrayLike<number>) => {
    assert.ok(pdu.length <= limit, `PDU of ${pdu.length}`);
    const b = Uint8Array.from(pdu);
    queueMicrotask(() => f(b));
  };
  const server = new GattServer(services, later((b) => assert.ok(client.receive(b))));
  client = new GattClient(later((b) => server.receive(b)));
  return { client, server };
}

test("GATT: explore, long values, writes, errors, notifications", async () => {
  const long = Array.from({ length: 400 }, (_, i) => i & 255);
  const wrote: number[][] = [];
  const asked: boolean[] = [];
  const services: ServiceDef[] = [
    { uuid: "1800", chars: [{ uuid: "2a00", props: Prop.Read, read: () => [65] }] },
    ...Array.from({ length: 12 }, (_, k) => ({
      uuid: `6e40${k.toString(16).padStart(4, "0")}-b5a3-f393-e0a9-e50e24dcca9e`,
      chars: [
        { uuid: "ffe1", props: Prop.Read | Prop.Notify, read: async () => long, subscribe: (on: boolean) => void asked.push(on) },
        { uuid: `12345678-0000-0000-0000-${k.toString().padStart(12, "0")}`, props: Prop.Write, write: async (v: Uint8Array) => void wrote.push([...v]) },
        { uuid: "ffe3", props: Prop.WriteCommand, write: (v: Uint8Array) => void wrote.push([...v]) },
        { uuid: "ffe4", props: Prop.Read | Prop.Write, read: () => Promise.reject(new Error("gone")), write: () => Promise.reject(new Error("no")) },
        { uuid: "ffe5", props: Prop.Indicate, read: () => [] },
      ],
    })),
  ];
  const { client, server } = pair(services);
  await client.explore();
  assert.deepEqual(client.services.map((s) => [s.uuid, s.chars.map((c) => [c.uuid, c.props])]), services.map((s) => [uuid(s.uuid), s.chars.map((c) => [uuid(c.uuid), c.props])]));
  const [a, w, cmd, bad, ind] = client.services[5].chars;
  assert.ok(a.cccd === a.handle + 1 && ind.cccd === ind.handle + 1 && w.cccd === 0);
  await client.read(a.handle);
  assert.deepEqual(a.value, long);
  await client.write(w.handle, [1, 2, 3]);
  await client.write(cmd.handle, [4]);
  await client.read(a.handle);
  assert.deepEqual(wrote, [[1, 2, 3], [4]]);
  await assert.rejects(client.read(w.handle), /not readable/);
  await assert.rejects(client.read(bad.handle), /error 0xe/);
  await assert.rejects(client.write(bad.handle, [1]), /error 0xe/);
  await assert.rejects(client.write(a.handle, [1]), /./);
  await assert.rejects(client.read(999), /no such handle/);
  await assert.rejects(client.write(w.handle, new Uint8Array(300)), /longer/);
  server.notify(5, 0, [1]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(a.value, long, "not subscribed yet");
  await client.subscribe(a.handle, true);
  await client.subscribe(ind.handle, true);
  server.notify(5, 0, [7, 8]);
  server.notify(5, 4, [9]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([a.value, ind.value, asked], [[7, 8], [9], [true]]);
  await client.subscribe(a.handle, false);
  server.notify(5, 0, [1]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([a.value, asked], [[7, 8], [true, false]]);
});

test("GATT: a server that answers nonsense, and one that goes away", async () => {
  for (const reply of [[], [0x11], [0x11, 6], [0x09, 7], [0x11, 6, 5, 0, 1, 0, 0, 0x18], [0x11, 0, 1, 0, 9, 0, 0, 0x18]]) {
    let n = 0;
    const client: GattClient = new GattClient(() => {
      assert.ok(++n < 200, `endless with ${reply}`);
      queueMicrotask(() => client.receive(Uint8Array.from(reply.length ? reply : [0x03, 23, 0])));
    });
    await client.explore();
  }
  // Characteristics that do not advance.
  let n = 0;
  const stuck: GattClient = new GattClient((p) => {
    assert.ok(++n < 200, "endless");
    const r = p[0] === 0x10 ? (p[1] === 1 ? [0x11, 6, 1, 0, 9, 0, 0, 0x18] : [1, 0x10, 0, 0, 10]) : p[0] === 8 ? [9, 7, 1, 0, 2, 2, 0, 0, 0x2a] : [1, p[0], 0, 0, 10];
    queueMicrotask(() => stuck.receive(Uint8Array.from(r)));
  });
  await stuck.explore();
  const gone = new GattClient(() => {});
  const p = gone.read(3);
  gone.close();
  await assert.rejects(p, /disconnected/);
  await assert.rejects(gone.read(3), /disconnected/);
});

test("UUIDs", () => {
  assert.equal(uuid("0000FFE0-0000-1000-8000-00805F9B34FB"), "ffe0");
  const long = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
  assert.equal(uuidText(uuid(long)), long);
  assert.equal(uuidFrom(uuidBytes(uuid(long))), uuid(long));
  assert.deepEqual(uuidBytes("ffe0"), [0xe0, 0xff]);
});

// ---- definitions

test("parts match what they are modelled on", () => {
  const r = spawnSync(process.execPath, [new URL("../../../.claude/skills/real-part/scripts/check.mjs", import.meta.url).pathname], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("boards and parts are consistent", () => {
  for (const b of Object.values(BOARDS)) {
    const names = b.pins.map((p) => p.name);
    for (const p of b.pins) assert.ok(p.info && !/undefined|NaN/.test(p.info), `${b.id}: what ${p.name} is for`);
    assert.equal(new Set(names).size, names.length, `${b.id}: pin names`);
    const pads = b.pins.flatMap((p) => (p.pad === undefined ? [] : [p.pad]));
    for (const p of pads) assert.ok(Number.isInteger(p) && CHIPS[b.chip].pad(p), `${b.id}: pad ${p}`);
    for (const f of b.fixed) {
      const def = LIBRARY[f.part.type];
      for (const pin of Object.keys(f.pins)) assert.ok(def.pins.some((p) => p.name === pin), `${b.id}: ${f.part.type}.${pin}`);
    }
  }
  for (const d of Object.values(LIBRARY)) {
    validatePart({ ...d, setup: undefined });
    for (const p of d.pins) assert.ok(p.x >= 0 && p.x <= d.width && p.y >= 0 && p.y <= d.height, `${d.type}.${p.name} is off the drawing`);
    const ids = new Set([...d.svg.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    for (const [, c] of d.svg.matchAll(/data-control="([^"]+)"/g)) {
      const ok = d.controls?.some((x) => x.key === c) || (c === "touchpad" && d.controls?.some((x) => x.key === "touch"));
      assert.ok(ok, `${d.type}: control ${c}`);
    }
    for (const [, id] of String(d.setup).matchAll(/part\.show\("([^"]+)"/g)) assert.ok(ids.has(id), `${d.type} draws on ${id}`);
  }
  assert.throws(() => validatePart({ type: "Bad Name" }), /type/);
  assert.throws(() => validatePart({ type: "a", name: "a", width: 1, height: 1, svg: "", pins: [{ name: "x", x: 0, y: 0 }, { name: "x", x: 0, y: 0 }] }), /twice/);
  assert.throws(() => validatePart(null), /./);
});

// ---- custom chips and the breadboard

const chip = (more: object = {}) => validatePart({
  type: "ic-x", name: "IC-X", package: { kind: "DIP", pins: 8 },
  pins: [{ name: "A", no: 1 }, { name: "GND", no: 4, kind: "gnd" }, { name: "Y", no: 5 }, { name: "VCC", no: 8, kind: "vcc" }],
  circuit: { parts: [{ id: "g", type: "logic-gate", x: 0, y: 0, props: { kind: "NOT" } }], wires: [{ from: "self.A", to: "g.A" }, { from: "g.Y", to: "self.Y" }] },
  ...more,
});

test("a chip is drawn from its package, pin 1 at the bottom left", () => {
  const d = chip();
  assert.deepEqual([d.width, d.height], [50, 30]);
  assert.deepEqual(d.pins.map((p) => [p.name, p.x, p.y]), [["A", 10, 30], ["GND", 40, 30], ["Y", 40, 0], ["VCC", 10, 0]]);
  assert.match(d.svg, /IC-X/);
  assert.deepEqual(drawPackage({ kind: "TO220", pins: 3 }, "L7805", [{ name: "IN", no: 1, x: 0, y: 0 }]).pins[0], { name: "IN", no: 1, x: 10, y: 80 });
  assert.throws(() => chip({ package: { kind: "DIP", pins: 7 } }), /DIP has/);
  assert.throws(() => chip({ pins: [{ name: "A", no: 9 }] }), /from 1 to 8/);
  assert.throws(() => chip({ pins: [{ name: "A", no: 1 }, { name: "B", no: 1 }] }), /two pins have number 1/);
});

test("only chips without code may go to the grader", () => {
  const builtIn = (t: string) => Object.hasOwn(LIBRARY, t);
  assert.equal(codeFreeProblem(chip(), builtIn), null);
  assert.match(codeFreeProblem(chip({ logic: "1" }), builtIn)!, /runs JavaScript/);
  const inner = chip({ type: "ic-in", logic: "while(1);" });
  assert.match(codeFreeProblem(chip({ circuit: { parts: [{ id: "i", type: "ic-in", x: 0, y: 0 }], wires: [], defs: [inner] } }), builtIn)!, /runs JavaScript/);
  const many = Array.from({ length: 201 }, (_, i) => ({ id: `r${i}`, type: "resistor", x: 0, y: 0 }));
  assert.match(codeFreeProblem(chip({ circuit: { parts: many, wires: [] } }), builtIn)!, /more than 200/);
});

test("legs that land in breadboard holes are joined to them", () => {
  const defOf = (t: string) => (t === "ic-x" ? chip() : LIBRARY[t]);
  const bb: PartInstance = { id: "bb", type: "breadboard", x: 0, y: 0 };
  const u: PartInstance = { id: "u", type: "ic-x", x: 10, y: 95 };
  assert.deepEqual(plugged([bb, u], defOf), [
    { from: "u.A", to: "bb.b1a" }, { from: "u.GND", to: "bb.b4a" }, { from: "u.Y", to: "bb.t4e" }, { from: "u.VCC", to: "bb.t1e" },
  ]);
  // Away from the board, nothing; a little off, it drops into the holes.
  assert.deepEqual(plugged([bb, { ...u, y: 400 }], defOf), []);
  assert.deepEqual(seat({ ...u, x: 13, y: 92 }, chip(), [bb, u], defOf), { dx: -3, dy: 3 });
  assert.equal(seat({ ...u, y: 400 }, chip(), [bb, u], defOf), null);
  // A resistor lying along a row spans five columns; stood on end it joins two rows.
  assert.deepEqual(plugged([bb, { id: "r", type: "resistor", x: 20, y: 65 }], defOf), [{ from: "r.1", to: "bb.t1c" }, { from: "r.2", to: "bb.t5c" }]);
  assert.deepEqual(plugged([bb, { id: "r", type: "resistor", x: 10, y: 65, rotate: 90 }], defOf), [{ from: "r.1", to: "bb.t2a" }, { from: "r.2", to: "bb.t2e" }]);
});
