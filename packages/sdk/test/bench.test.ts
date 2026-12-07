// Real firmware on every board against the parts bench.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

import { partsTour } from "../src/demos.ts";
import { LIBRARY } from "../src/library/index.ts";
import type { PartDef } from "../src/parts.ts";
import { Rig, file, web } from "./rig.ts";

const tours: [string, string][] = [
  ["uno", "parts-uno.hex"], ["mega", "parts-mega.hex"], ["esp32", "parts-esp32.bin"], ["esp32c3", "parts-esp32c3.bin"],
  ["esp32s3", "parts-esp32s3.bin"], ["pico", "parts-pico.bin"], ["pico", "parts-pico.uf2"], ["rpi3", "parts-rpi3.img"],
  ["bluepill", "parts-stm32.bin"], ["bluepill", "parts-bluepill.bin"],
];
for (const [board, name] of tours) {
  const path = `demos/${name}`;
  const pot = board !== "rpi3";
  test(`${board}: parts tour (${name})`, { skip: !existsSync(new URL(path, web)) }, async () => {
    const rig = await Rig.make(board, file(path), partsTour(board)!);
    rig.run(400);
    assert.match(rig.text, /oled=yes/);
    assert.match(rig.text, pot ? /button=0 pot=(49|50)% distance=(39|40)cm/ : /button=0 distance=(39|40)cm/);
    const dim = Number(rig.shown("led1", "lens.fill-opacity"));
    assert.ok(dim > (pot ? 0.4 : 0.02), `LED lit by PWM: ${dim}`);

    if (pot) rig.bench.setControl("pot1", "pos", 25);
    rig.bench.setControl("button1", "press", 1);
    rig.bench.setControl("sonar1", "cm", 120);
    rig.text = "";
    rig.run(name.endsWith(".uf2") ? 700 : 400);
    assert.match(rig.text, pot ? /button=1 pot=2[456]% distance=1(19|20)cm/ : /button=1 distance=1(19|20)cm/);
    assert.ok(Number(rig.shown("led1", "lens.fill-opacity")) > dim);
    const frame = rig.all.flatMap((u) => u.pixels).filter((p) => p.part === "oled1").pop();
    assert.ok(frame && frame.width === 128, "OLED drew");
    // Page 5 is the button bar, full while pressed.
    const lit = (x: number, y: number) => frame!.rgba[(y * 128 + x) * 4 + 2] > 0;
    assert.ok(lit(64, 43) && (!pot || !lit(100, 11)));
    assert.deepEqual(rig.warnings(), []);
    assert.deepEqual(rig.faults, []);
  });
}

for (const [board, name] of [["pico", "selftest-pico.uf2"], ["bluepill", "selftest-bluepill.bin"]]) {
  test(`${board}: Arduino core self-test`, async () => {
    const rig = await Rig.make(board, file(`demos/${name}`));
    rig.run(200);
    for (const line of ["pullup=1", "delay10=ok", "float=1414.214", "ready"]) assert.ok(rig.text.includes(line), rig.text);
  });
}

test("rpi3: self-test passes and the display shows a picture", async () => {
  const rig = await Rig.make("rpi3", file("demos/selftest-rpi3.img"));
  rig.run(60);
  assert.match(rig.text, /ALL OK/);
  assert.equal(rig.engine.screen(), null);
  const g = await Rig.make("rpi3", file("demos/graphics-rpi3.img"));
  g.run(60);
  const s = g.engine.screen()!;
  assert.deepEqual([s.width, s.height], [320, 240]);
  assert.ok(new Set(new Uint32Array(s.rgba.buffer)).size > 50, "a picture with many colours");
});

// Expected hashes come from QEMU's Cortex-M3 running the same image.
test("bluepill: self-test and random instructions", async () => {
  const rig = await Rig.make("bluepill", file("demos/selftest-stm32.bin"));
  rig.run(100);
  assert.match(rig.text, /ALL OK/);
  const isa = await Rig.make("bluepill", file("demos/isa-stm32.bin"));
  isa.run(34_000);
  const want = `5cbe25ed a64d0c5d 7f7be18e eea38a84 271c5c13 808b350c 43944f6e 293c5fca bbc50601 e8f87350 87b5ec22 1de6a8af
    58510eec e45468cf 9288d083 f45caac6 62f1d17f 277d24ac b37f8cd0 78486010 32142c6d 079dae11 9f918cdf`.split(/\s+/);
  assert.deepEqual([...isa.text.matchAll(/class \d+ (\w+)/g)].map((m) => m[1]), want);
});

test("uno: wiring mistakes are reported", async () => {
  const rig = await Rig.make("uno", file("demos/parts-uno.hex"), {
    parts: [{ id: "led", type: "led", x: 0, y: 0 }, { id: "b", type: "button", x: 0, y: 0 }],
    wires: [
      // LED straight from the pin, and the LED pin shorted to ground by a button.
      { from: "led.A", to: "board.D9" }, { from: "led.K", to: "board.GND" },
      { from: "b.1a", to: "board.D7" }, { from: "b.2a", to: "board.5V" },
      { from: "board.D2", to: "board.GND" },
    ],
  });
  rig.run(100);
  assert.ok(rig.warnings().some((w) => /led: .*series resistor/.test(w)), rig.warnings().join());
  rig.bench.setControl("b", "press", 1);
  rig.run(100);
  assert.ok(rig.warnings().some((w) => /D7: too much current/.test(w)), rig.warnings().join());
});

test("custom parts: signal, timer, I2C and errors", async () => {
  const custom: PartDef = {
    type: "my-chip", name: "My chip", category: "Custom", width: 20, height: 20, svg: "<rect id='r'/>",
    pins: [{ name: "SDA", x: 0, y: 0 }, { name: "SCL", x: 0, y: 10 }, { name: "IRQ", x: 0, y: 20 }],
    props: [{ key: "n", label: "n", type: "number", default: 3 }],
    logic: `
      let reads = 0;
      part.pin("IRQ").drive(1);
      part.i2c({ sda: "SDA", scl: "SCL", address: 0x3C, onRead: () => 0xA1 + reads++ });
      part.after(50000, () => { part.pin("IRQ").drive(0); part.show("r", "fill", "n" + part.prop("n")); });
      part.after(60000, () => { throw new Error("boom"); });`,
  };
  const rig = await Rig.make("uno", file("demos/selftest-uno.hex"), {
    customParts: [custom],
    parts: [{ id: "c", type: "my-chip", x: 0, y: 0 }],
    wires: [{ from: "c.SDA", to: "board.SDA" }, { from: "c.SCL", to: "board.SCL" }, { from: "c.IRQ", to: "board.D2" }],
  });
  rig.run(200);
  assert.match(rig.text, /i2c3c=0/);
  assert.match(rig.text, /i2cread=A1A2/);
  assert.equal(rig.shown("c", "r.fill"), "n3");
  assert.deepEqual(rig.warnings(), ["c: Error: boom"]);
});

test("esp32c3 and esp32s3: on-board RGB LED follows the sketch", async () => {
  for (const board of ["esp32c3", "esp32s3"]) {
    const rig = await Rig.make(board, file(`demos/blink-${board}.bin`));
    rig.run(1500);
    const seen = new Set(rig.all.map((u) => u.shown["board-rgb"]?.["led.fill"]).filter(Boolean));
    assert.ok(seen.size >= 2 && seen.has("#bbb"), `${board}: ${[...seen]}`);
  }
});

test("parts of every built-in type start without errors", async () => {
  const parts = Object.values(LIBRARY).map((d, i) => ({ id: `p${i}`, type: d.type, x: 0, y: 0 }));
  const wires = parts.flatMap((p) => LIBRARY[p.type].pins.filter((x) => x.kind).map((x) => ({ from: `${p.id}.${x.name}`, to: `board.${x.kind === "gnd" ? "GND" : "5V"}` })));
  const rig = await Rig.make("uno", file("demos/blink-uno.hex"), { parts, wires });
  for (const p of parts) {
    for (const c of LIBRARY[p.type].controls ?? []) {
      rig.bench.setControl(p.id, c.key, c.max ?? 1);
      rig.bench.setControl(p.id, c.key, c.default);
    }
  }
  rig.run(200);
  assert.deepEqual(rig.warnings(), []);
});

test("bluepill: I2C OLED & BME280 wired through a breadboard (power rails + vertical strips)", async () => {
  const rig = await Rig.make("bluepill", file("demos/parts-stm32.bin"), {
    parts: [
      { id: "bb1", type: "breadboard", x: 150, y: 30 },
      { id: "oled1", type: "ssd1306", x: 290, y: -120 },
      { id: "bme1", type: "bme280", x: 340, y: 270 },
    ],
    wires: [
      { from: "board.3V3", to: "bb1.p1" },
      { from: "board.GND", to: "bb1.n1" },
      { from: "board.PB6", to: "bb1.t5a" },
      { from: "board.PB7", to: "bb1.t6a" },
      { from: "bb1.p5", to: "oled1.VCC" },
      { from: "bb1.n5", to: "oled1.GND" },
      { from: "bb1.t5b", to: "oled1.SCL" },
      { from: "bb1.t6b", to: "oled1.SDA" },
      { from: "bb1.p10", to: "bme1.VCC" },
      { from: "bb1.n10", to: "bme1.GND" },
      { from: "bb1.t5c", to: "bme1.SCL" },
      { from: "bb1.t6c", to: "bme1.SDA" },
    ],
  });
  rig.run(400);
  assert.match(rig.text, /oled=yes/, `Expected OLED ACK through breadboard, got: ${rig.text}`);
  const frame = rig.all.flatMap((u) => u.pixels).filter((p) => p.part === "oled1").pop();
  assert.ok(frame && frame.width === 128, "OLED should draw pixels when wired through breadboard");
  assert.deepEqual(rig.warnings(), []);
  assert.deepEqual(rig.faults, []);
});
