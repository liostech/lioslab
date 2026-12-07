// Writing programs to real boards, against real boot loaders that run in the
// emulator (their own ROMs on the ESPs, Arduino's on AVR), or stand-ins.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { flashMega, flashUno } from "../src/deploy/avr.ts";
import { EspLoader } from "../src/deploy/esp.ts";
import { deployMethod, deployParts } from "../src/deploy/index.ts";
import { md5 } from "../src/deploy/md5.ts";
import { flashPico } from "../src/deploy/picoboot.ts";
import { units, type Part, type Port } from "../src/deploy/port.ts";
import { flashStm32 } from "../src/deploy/stm32.ts";
import { parseFirmware } from "../src/firmware.ts";
import { BOARD_LIST, chipOf } from "../src/boards.ts";
import { EventKind } from "../src/layout.ts";
import { Rig, file } from "./rig.ts";

/** A cable to an emulated board: time passes while someone waits for it. */
class Cable implements Port {
  readonly rig: Rig;
  baudRate = 0;
  private jitter = 1;
  private got: number[] = [];
  private low = { dtr: false, rts: false };
  private readonly lines: (was: { dtr: boolean; rts: boolean }, now: { dtr: boolean; rts: boolean }, rig: Rig) => void;

  constructor(rig: Rig, lines: Cable["lines"]) {
    this.rig = rig;
    this.lines = lines;
    rig.bench.dispose();
    // Only the wire is of interest from here on.
    rig.run = () => {
      throw new Error("use pass()");
    };
  }
  pass(ms: number): void {
    const e = this.rig.engine;
    // No two clocks agree to the cycle: the ESP32's ROM misses characters that
    // keep arriving at the same point of its loop.
    this.jitter = (this.jitter * 1103515245 + 12345) & 0x7fffffff;
    const end = e.cycles + Math.round((e.clockHz / 1000) * ms) + (this.jitter >> 16) % 2000;
    while (e.cycles < end) e.run(end - e.cycles);
    for (const x of e.drainEvents()) if (x.kind === EventKind.UartTx && x.a === this.rig.serial) this.got.push(x.data & 255);
  }
  async write(data: Uint8Array): Promise<void> {
    // The line is no faster than the chip's buffer is emptied.
    for (let i = 0; i < data.length; i += 64) {
      this.rig.engine.uartReceive(this.rig.serial, data.subarray(i, i + 64));
      this.pass(Math.max(0.5, (64 * 10_000) / this.baudRate));
    }
  }
  async read(ms: number): Promise<Uint8Array> {
    for (let t = 0; t < ms && !this.got.length; t++) this.pass(1);
    return Uint8Array.from(this.got.splice(0));
  }
  async signals(s: { dtr: boolean; rts: boolean }): Promise<void> {
    this.lines(this.low, s, this.rig);
    this.low = s;
  }
  async baud(rate: number): Promise<void> {
    this.baudRate = rate;
  }
  async sleep(ms: number): Promise<void> {
    this.pass(ms);
  }
}

const text = (rig: Rig, ms: number) => {
  let out = "";
  const e = rig.engine;
  for (let i = 0; i < ms; i++) {
    e.run(e.clockHz / 1000);
    for (const x of e.drainEvents()) if (x.kind === EventKind.UartTx && x.a === rig.serial) out += String.fromCharCode(x.data);
  }
  return out;
};

test("what to write, in whole units", () => {
  const f = (n: number, v: number) => new Uint8Array(n).fill(v);
  const u = units([{ address: 10, data: f(5, 1) }, { address: 64, data: f(64, 2) }, { address: 100, data: f(300, 255) }, { address: 1000, data: f(1, 0) }], 64);
  assert.deepEqual(u.map((p) => [p.address, p.data.length]), [[0, 128], [960, 64]]);
  assert.deepEqual([u[0].data[9], u[0].data[10], u[0].data[15], u[0].data[64]], [255, 1, 255, 2]);
  assert.equal(u[0].data[100], 255, "later parts win, blank or not");
});

const ESP: [string, number][] = [["esp32", 0], ["esp32c3", 9], ["esp32s3", 0]];
for (const [id, boot] of ESP) {
  test(`${id}: its boot ROM takes a new program`, async () => {
    const rig = await Rig.make(id, file(`demos/parts-${id}.bin`));
    const { segments } = parseFirmware(file(`demos/blink-${id}.bin`), rig.engine.chip);
    if (!segments.some((s) => s.address === 0)) segments.unshift({ address: 0, data: file(`boot/${rig.engine.chip.bootFile}`).subarray(0, 0x10000) });
    const cable = new Cable(rig, (was, now, r) => {
      r.engine.setInput(boot, now.dtr && !now.rts ? 0 : null);
      if (was.rts && !now.rts) r.engine.reset();
    });
    const said = new Set<string>();
    await new EspLoader(cable, { chip: id, flash: rig.engine.regionView(0).length }).flash(segments, (t) => said.add(t));
    assert.deepEqual([...said], ["Connecting", "Erasing", "Writing", "Checking", "Done"]);
    const flash = rig.engine.regionView(0);
    for (const s of units(segments, 4096)) assert.deepEqual(flash.slice(s.address, s.address + s.data.length), s.data);
    assert.match(text(rig, 1500), /blink|Blink|lioslab|hello|on/i);
    // Another chip's program is not written.
    const other = new Cable(await Rig.make(id, file(`demos/blink-${id}.bin`)), (was, now, r) => {
      r.engine.setInput(boot, now.dtr && !now.rts ? 0 : null);
      if (was.rts && !now.rts) r.engine.reset();
    });
    await assert.rejects(new EspLoader(other, { chip: id === "esp32" ? "esp32s3" : "esp32" }).flash(segments, () => {}), /not an/);
  });
}

for (const [id, loader, flash] of [["uno", "optiboot-uno", flashUno], ["mega", "stk500v2-mega", flashMega]] as const) {
  test(`${id}: Arduino's boot loader takes a new program`, async () => {
    const rig = await Rig.make(id, new Uint8Array(readFileSync(new URL(`fixtures/boot/${loader}.hex`, import.meta.url))));
    const { segments } = parseFirmware(file(`demos/blink-${id}.hex`), rig.engine.chip);
    const cable = new Cable(rig, (was, now, r) => {
      if (!was.dtr && now.dtr) r.engine.reset();
    });
    await flash(cable, segments, () => {});
    const view = rig.engine.regionView(0);
    for (const s of segments) assert.deepEqual(view.slice(s.address, s.address + s.data.length), s.data);
    assert.ok(text(rig, 3000).length > 0, "the program runs");
    // A second time, over the first.
    const next = parseFirmware(file(`demos/parts-${id}.hex`), rig.engine.chip).segments;
    await flash(cable, next, () => {});
    for (const s of next) assert.deepEqual(view.slice(s.address, s.address + s.data.length), s.data);
    // The wrong board.
    const wrong = id === "uno" ? "mega" : "uno";
    const w = new Cable(await Rig.make(wrong, file(`demos/blink-${wrong}.hex`)), (was, now, r) => {
      if (!was.dtr && now.dtr) r.engine.reset();
    });
    await assert.rejects(flash(w, segments, () => {}), /does not answer|not an/);
  });
}

/** Answers by a function from everything received so far to (used bytes, reply). */
class Answering implements Port {
  private got: number[] = [];
  private out: number[] = [];
  private readonly answer: (got: number[]) => [number, number[]] | null;
  constructor(answer: (got: number[]) => [number, number[]] | null) {
    this.answer = answer;
  }
  async write(d: Uint8Array): Promise<void> {
    this.got.push(...d);
    for (let r = this.answer(this.got); r; r = this.answer(this.got)) {
      this.got.splice(0, r[0]);
      this.out.push(...r[1]);
    }
  }
  async read(): Promise<Uint8Array> {
    return Uint8Array.from(this.out.splice(0, 100));
  }
  async signals(): Promise<void> {}
  async baud(): Promise<void> {}
  async sleep(): Promise<void> {}
}

test("STM32: a boot loader by the book takes a program", async () => {
  const mem = new Uint8Array(65536).fill(0x55);
  let awake = false, cmd = -1, addr = -1, erased = 0, started = -1;
  const xor = (b: number[]) => b.reduce((s, x) => s ^ x, 0);
  const port = new Answering((g) => {
    if (!g.length) return null;
    if (!awake) {
      awake = g[0] === 0x7f;
      return [1, awake ? [0x79] : []];
    }
    if (cmd < 0) {
      if (g.length < 2) return null;
      assert.equal(g[0] ^ g[1], 255);
      if (g[0] === 2) return [2, [0x79, 1, 4, 0x10, 0x79]];
      cmd = g[0];
      return [2, [0x79]];
    }
    if (cmd === 0x43) {
      const n = g[0] + 1;
      if (g.length < n + 2) return null;
      assert.equal(xor(g.slice(0, n + 2)), 0);
      for (const p of g.slice(1, n + 1)) mem.fill(255, p * 1024, (p + 1) * 1024);
      erased += n;
      cmd = -1;
      return [n + 2, [0x79]];
    }
    if (addr < 0) {
      if (g.length < 5) return null;
      assert.equal(xor(g.slice(0, 5)), 0);
      addr = (((g[0] << 24) | (g[1] << 16) | (g[2] << 8) | g[3]) >>> 0) - 0x0800_0000;
      if (cmd === 0x21) {
        started = addr;
        cmd = -1;
      }
      return [5, [0x79]];
    }
    const at = addr;
    if (cmd === 0x31) {
      const n = g[0] + 1;
      if (g.length < n + 2) return null;
      assert.equal(xor(g.slice(0, n + 2)), 0);
      for (let i = 0; i < n; i++) {
        assert.equal(mem[at + i], 255, "erased before");
        mem[at + i] = g[1 + i];
      }
      [cmd, addr] = [-1, -1];
      return [n + 2, [0x79]];
    }
    if (g.length < 2) return null;
    [cmd, addr] = [-1, -1];
    return [2, [0x79, ...mem.subarray(at, at + g[0] + 1)]];
  });
  const program: Part[] = [{ address: 0, data: new Uint8Array(70 * 1024 / 2).map((_, i) => i * 7) }];
  await flashStm32(port, program, () => {});
  assert.deepEqual(mem.slice(0, program[0].data.length), program[0].data);
  assert.equal(erased, 35);
  assert.equal(started, 0);
  assert.equal(mem[40_000], 0x55, "the rest stays");
});

test("Pico: the boot ROM's USB commands", async () => {
  const mem = new Uint8Array(2 << 20).fill(0x55);
  const log: number[] = [];
  let pending: { id: number; at: number; n: number } | null = null;
  await flashPico({
    async reset() {},
    async out(d) {
      if (pending && pending.id === 5 && d.length) {
        assert.equal(d.length, pending.n);
        for (let i = 0; i < d.length; i++) {
          assert.equal(mem[pending.at + i], 255, "erased before");
          mem[pending.at + i] = d[i];
        }
        pending = null;
        return;
      }
      if (!d.length) return;
      const v = new DataView(d.buffer, d.byteOffset);
      assert.equal(d.length, 32);
      assert.equal(v.getUint32(0, true), 0x431fd10b);
      const id = d[8];
      log.push(id);
      const at = v.getUint32(16, true) - 0x1000_0000;
      const n = v.getUint32(20, true);
      if (id === 3) mem.fill(255, at, at + n);
      if (id === 5 || id === 0x84) pending = { id, at, n };
    },
    async in(n) {
      if (!n) return new Uint8Array(0);
      const p = pending!;
      pending = null;
      return mem.slice(p.at, p.at + n);
    },
  }, [{ address: 0, data: new Uint8Array(10_000).map((_, i) => i) }, { address: 1 << 20, data: Uint8Array.of(1, 2, 3) }], () => {});
  assert.equal(mem[9_999], 9_999 & 255);
  assert.deepEqual([...mem.slice(1 << 20, (1 << 20) + 4)], [1, 2, 3, 255]);
  assert.equal(mem[20_000], 0x55);
  assert.deepEqual([log[0], log[1], log.at(-1)], [1, 6, 2]);
});

test("MD5", () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 1000]) {
    const d = new Uint8Array(n).map((_, i) => i * 31);
    assert.equal(md5(d), createHash("md5").update(d).digest("hex"));
  }
});

test("what each board takes", () => {
  for (const b of BOARD_LIST) {
    // Only an idle CPU keeps the time there; nothing is written to it.
    if (b.id === "none") continue;
    const chip = chipOf(b);
    if (!deployMethod(chip)) {
      assert.ok(["rpi3", "attiny85", "microbit"].includes(b.id), `unexpected board without deployMethod: ${b.id}`);
      continue;
    }
    const demo = b.demos.find((d) => /Arduino/.test(d.name)) ?? b.demos[0];
    if (!demo) continue;
    const boot = chip.bootFile ? file(`boot/${chip.bootFile}`) : undefined;
    const parts = deployParts(chip, file(`demos/${demo.file}`), boot);
    assert.equal(Math.min(...parts.map((p) => p.address)), 0, b.id);
  }
  const c3 = chipOf(BOARD_LIST.find((b) => b.id === "esp32c3")!);
  const app = file("demos/blink-esp32c3.bin").subarray(0x10000);
  assert.throws(() => deployParts(c3, app), /boot loader/);
  assert.deepEqual(deployParts(c3, app, file("boot/esp32c3.bin")).map((p) => p.address), [0, 0x10000]);
  const pico = chipOf(BOARD_LIST.find((b) => b.id === "pico")!);
  assert.throws(() => deployParts(pico, new Uint8Array(1000).fill(1)), /second-stage/);
});
