// End-to-end check of the real wasm build through the SDK, without a browser.
// Run `npm run build:wasm` first if the engine changed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { CHIPS } from "../src/chips.ts";
import { Engine } from "../src/engine.ts";
import { EventKind, Fault, Level, Mode, Pull, Stop } from "../src/layout.ts";
import { Bluetooth } from "../src/bt.ts";
import { Net } from "../src/net.ts";
import { isUf2, parseUf2 } from "../src/uf2.ts";

const root = new URL("../../../", import.meta.url);
const wasm = readFileSync(new URL("apps/web/public/engines/rp2040.wasm", root));
const chip = CHIPS.rp2040;
const files = { rom: new Uint8Array(readFileSync(new URL("apps/web/public/roms/rp2040.bin", root))) };
const REG_NAMES = chip.regs;
const blink = readFileSync(new URL("firmware/blink/blink.bin", root));

async function boot(): Promise<Engine> {
  const engine = await Engine.instantiate(wasm, chip, files);
  engine.loadFirmware(blink);
  return engine;
}

test("blink toggles GP25 every 500 ms and prints over UART0", async () => {
  const engine = await boot();
  const second = engine.clockHz;
  let text = "";
  const edges: { cycle: number; level: number }[] = [];
  for (let ms = 0; ms < 2100; ms += 10) {
    assert.equal(engine.run(second / 100), Stop.Budget);
    for (const e of engine.drainEvents()) {
      if (e.kind === EventKind.UartTx) text += String.fromCharCode(e.data);
      if (e.kind === EventKind.Pin && e.a === 25) edges.push({ cycle: e.cycle, level: e.b });
    }
  }
  assert.deepEqual(edges.map((e) => e.level), [1, 0, 1, 0]);
  for (let i = 0; i < edges.length; i++) {
    const expected = (i + 1) * 0.5 * second;
    assert.ok(Math.abs(edges[i].cycle - expected) < second / 2000, `edge ${i} at cycle ${edges[i].cycle}`);
  }
  assert.ok(text.startsWith("lioslab blink\r\n"), text);
  assert.ok(text.includes("tick 4\r\n"), text);
  assert.equal(engine.stats().unmodelledCount, 0);
});

test("pin table reflects firmware configuration and outside inputs", async () => {
  const engine = await boot();
  engine.run(engine.clockHz / 100);
  let pins = engine.pins();
  assert.equal(pins.length, 30);
  assert.equal(pins[25].mode, Mode.Output);
  assert.equal(pins[0].mode, Mode.Alt);
  assert.equal(pins[15].pull, Pull.Up);
  assert.equal(pins[15].level, Level.High);
  assert.equal(pins[16].level, Level.Low);

  engine.setInput(15, 0);
  engine.run(engine.clockHz / 100);
  pins = engine.pins();
  assert.equal(pins[15].level, Level.Low);
  assert.equal(pins[16].level, Level.High);
  assert.equal(pins[16].millivolts, 3300);

  // Shorting a pad that drives high to ground is flagged, not silently accepted.
  engine.setInput(16, 0);
  assert.equal(engine.pins()[16].fault, Fault.Contention);
  assert.ok(engine.drainEvents().some((e) => e.kind === EventKind.Fault && e.a === 16));
  engine.setInput(16, null);
  assert.equal(engine.pins()[16].fault, Fault.None);
});

test("memory, registers and breakpoints are inspectable", async () => {
  const engine = await boot();
  const flashBase = engine.regions[0].base;
  assert.equal(flashBase, 0x1000_0000);

  // The vector table is readable both as a region copy and through peek.
  const head = engine.readMemory(flashBase, 8);
  const sp = new DataView(head.buffer).getUint32(0, true);
  assert.equal(sp, 0x2004_0000);
  assert.equal(engine.peek32(flashBase), sp);
  const regs = engine.regs();
  assert.equal(Number(regs[REG_NAMES.indexOf("sp")]), sp);
  assert.equal(Number(regs[REG_NAMES.indexOf("pc")]), engine.peek32(flashBase + 4) & ~1);

  // Single step executes exactly one instruction.
  const pc0 = engine.regs()[15];
  engine.step();
  assert.notEqual(engine.regs()[15], pc0);

  // Break on the SysTick handler: it is entered once per millisecond.
  const handler = engine.peek32(flashBase + 15 * 4);
  assert.ok(engine.addBreakpoint(handler));
  assert.equal(engine.run(engine.clockHz), Stop.Breakpoint);
  assert.equal(Number(engine.regs()[15]), handler & ~1);
  assert.equal(Number(engine.regs()[REG_NAMES.indexOf("xpsr")] & 0x3fn), 15);
  const t0 = engine.cycles;
  assert.equal(engine.run(engine.clockHz), Stop.Breakpoint);
  assert.ok(Math.abs(engine.cycles - t0 - engine.clockHz / 1000) < 200);

  // Peripheral and core registers read without side effects: SysTick reload value.
  assert.equal(engine.peek32(0xe000_e014), 125000 - 1);
  // RAM is live: the tick counter in .bss has been incremented.
  const ram = engine.readMemory(0x2000_0000, 4);
  assert.ok(new DataView(ram.buffer).getUint32(0, true) >= 1);
});

test("UF2 images load at their target addresses", async () => {
  // Wrap blink.bin in UF2 blocks, the way the Pico's bootloader receives it.
  const payload = 256;
  const count = Math.ceil(blink.length / payload);
  const uf2 = new Uint8Array(count * 512);
  const view = new DataView(uf2.buffer);
  for (let i = 0; i < count; i++) {
    const o = i * 512;
    const chunk = blink.subarray(i * payload, (i + 1) * payload);
    view.setUint32(o, 0x0a324655, true);
    view.setUint32(o + 4, 0x9e5d5157, true);
    view.setUint32(o + 8, 0x2000, true);
    view.setUint32(o + 12, 0x1000_0000 + i * payload, true);
    view.setUint32(o + 16, chunk.length, true);
    view.setUint32(o + 20, i, true);
    view.setUint32(o + 24, count, true);
    view.setUint32(o + 28, 0xe48bff56, true);
    uf2.set(chunk, o + 32);
    view.setUint32(o + 508, 0x0ab16f30, true);
  }
  assert.ok(isUf2(uf2));
  assert.equal(parseUf2(uf2).length, count);

  const engine = await Engine.instantiate(wasm, chip, files);
  const result = engine.loadFirmware(uf2);
  assert.equal(result.format, "uf2");
  assert.equal(result.bytes, blink.length);
  engine.run(engine.clockHz / 100);
  const text = engine.drainEvents().filter((e) => e.kind === EventKind.UartTx).map((e) => String.fromCharCode(e.data)).join("");
  assert.equal(text, "lioslab blink\r\n");
});

test("ESP Wi-Fi: scan, join, DHCP, DNS, TCP both ways", async () => {
  for (const id of ["esp32", "esp32c3", "esp32s3"]) {
    const c = CHIPS[id];
    const engine = await Engine.instantiate(readFileSync(new URL("apps/web/public/engines/esp.wasm", root)), c, {
      rom: new Uint8Array(readFileSync(new URL(`apps/web/public/roms/${c.romFile}`, root))),
    });
    const net = new Net();
    engine.net = net;
    engine.loadFirmware(new Uint8Array(readFileSync(new URL(`apps/web/public/demos/wifi-${id}.bin`, root))));
    let text = "";
    const until = async (done: () => boolean, seconds: number) => {
      for (let i = 0; i < seconds * 100 && !done(); i++) {
        engine.run(engine.clockHz / 100);
        for (const e of engine.drainEvents()) if (e.kind === EventKind.UartTx) text += String.fromCharCode(e.data);
        await Promise.resolve();
      }
      assert.ok(done(), `${id}: ${text}`);
    };
    await until(() => text.includes("ready"), 12);
    assert.match(text, /networks=2\r?\n  lioslab -40\r?\n  lioslab-wpa -/);
    assert.match(text, /status=3 ip=192\.168\.77\.50/);
    assert.match(text, /hello from the lab: GET \/hello/);
    assert.equal(net.status().address, "192.168.77.50");
    let page = "";
    void net.http({ path: "/" }).then((r) => (page = String.fromCharCode(...r.body)), (e) => (page = String(e)));
    await until(() => page !== "", 3);
    assert.match(page, /Hello from the board/);
  }
});

test("ESP Bluetooth: server used by the phone, client of a device", async () => {
  for (const id of ["esp32", "esp32c3", "esp32s3"]) {
    const c = CHIPS[id];
    const wasm = readFileSync(new URL("apps/web/public/engines/esp.wasm", root));
    const rom = new Uint8Array(readFileSync(new URL(`apps/web/public/roms/${c.romFile}`, root)));
    const start = async (demo: string) => {
      const engine = await Engine.instantiate(wasm, c, { rom });
      const bt = new Bluetooth("esp");
      engine.bt = bt;
      const r = engine.loadFirmware(new Uint8Array(readFileSync(new URL(`apps/web/public/demos/${demo}-${id}.bin`, root))));
      assert.equal(r.note, undefined);
      const rig = { bt, text: "", until: async (done: () => boolean, seconds: number) => {
        for (let i = 0; i < seconds * 100 && !done(); i++) {
          engine.run(engine.clockHz / 100);
          for (const e of engine.drainEvents()) if (e.kind === EventKind.UartTx) rig.text += String.fromCharCode(e.data);
          await new Promise((r) => setImmediate(r));
        }
        assert.ok(done(), `${id} ${demo}: ${rig.text} ${bt.status().log}`);
      } };
      return rig;
    };
    const server = await start("ble");
    await server.until(() => server.bt.status().advertising !== null, 8);
    assert.equal(server.bt.status().advertising!.name, "lioslab board");
    server.bt.connectPhone();
    const find = (u: string) => server.bt.status().services.flatMap((s) => s.chars).find((x) => x.uuid.startsWith(u));
    await server.until(() => !!find("beb5483f"), 4);
    let done = 0;
    void server.bt.phoneClient().subscribe(find("beb5483e")!.handle, true).then(() => done++);
    void server.bt.phoneClient().write(find("beb5483f")!.handle, new TextEncoder().encode("on")).then(() => done++);
    await server.until(() => done === 2 && Number(String.fromCharCode(...(find("beb5483e")!.value ?? []))) >= 2, 4);
    assert.match(server.text, /connected\r?\nled on/);
    server.bt.disconnectPhone();
    await server.until(() => /disconnected/.test(server.text) && server.bt.status().advertising !== null, 2);

    const client = await start("blescan");
    await client.until(() => /notified: hello 1/.test(client.text), 10);
    assert.match(client.text, /lioslab -50[\s\S]*battery 87%/);
  }
});

test("a device whose answers take time", async () => {
  const bt = new Bluetooth("esp");
  let written: number[] = [];
  bt.addDevice({ id: "x", name: "x", services: [{ uuid: "fff0", chars: [{
    uuid: "12345678-1234-1234-1234-123456789abc", props: 0x1a,
    read: async () => [1, 2, 3], write: async (v) => void (written = [...v]),
  }] }] });
  const got: number[][] = [];
  const recv = () => {
    const b = new Uint8Array(1100);
    for (let i = 0; i < 200; i++) {
      const n = bt.handle(1, b);
      if (n) got.push([...b.subarray(0, n)]);
    }
  };
  const at = bt.status().devices.find((d) => d.id === "x")!.address.split(":").map((x) => parseInt(x, 16)).reverse();
  bt.handle(0, Uint8Array.from([1, 0x0d, 0x20, 25, 0, 0, 0, 0, 0, 1, ...at, ...new Array(13).fill(0)]));
  recv();
  const att = (...p: number[]) => bt.handle(0, Uint8Array.from([2, 0x40, 0x20, p.length + 4, 0, p.length, 0, 4, 0, ...p]));
  att(0x0a, 3, 0);
  att(0x12, 3, 0, 9);
  await new Promise((r) => setImmediate(r));
  recv();
  const answers = got.filter((p) => p[0] === 2).map((p) => p.slice(9));
  assert.deepEqual(answers, [[0x0b, 1, 2, 3], [0x13]]);
  assert.deepEqual(written, [9]);
  bt.removeDevice("x");
  recv();
  assert.deepEqual(got.at(-1), [4, 5, 4, 0, 0x40, 0, 0x13]);
});
