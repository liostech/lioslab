// The same sketch (firmware/arduino/selftest) on every Arduino core.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { PartDef } from "../src/parts.ts";
import { Rig, file } from "./rig.ts";

/** An I2C device, an SPI device, a button and a supply for the analog input. */
const jig: PartDef = {
  type: "jig", name: "jig", category: "Custom", width: 10, height: 10, svg: "",
  pins: ["SDA", "SCL", "CLK", "MOSI", "MISO", "IRQ", "AN", "PWM"].map((name) => ({ name, x: 0, y: 0 })),
  controls: [{ key: "press", label: "press", type: "button", default: 0 }],
  logic: `
    let n = 0, high = 0, rise = 0, start = -1, edges = 0;
    part.i2c({ sda: "SDA", scl: "SCL", address: 0x3C, onRead: () => 0xA1 + n++ });
    part.spi({ clk: "CLK", mosi: "MOSI", miso: "MISO", onByte: (b) => b ^ 0xFF });
    part.pin("AN").analog(1650, 100);
    part.onControl("press", (v) => v ? part.pin("IRQ").drive(0) : part.pin("IRQ").release());
    part.pin("PWM").onEdge((l, us) => {
      if (l) { if (start < 0) start = us; rise = us; edges++; }
      else if (start >= 0) { high += us - rise; part.show("pwm", "duty", high / (us - start)); part.show("pwm", "hz", edges / (us - start) * 1e6); }
    });`,
};

interface Pins { SDA: string; SCL: string; CLK: string; MOSI: string; MISO: string; IRQ: string; AN: string; PWM: string }
// AVR has no double; 32-bit arithmetic rounds the other way.
const boards: Record<string, { file: string; pins: Pins; analog: number; hz: number; float?: string }> = {
  uno: { file: "uno.hex", analog: 1650 / 5000 * 1023, hz: 490, float: "1414.213", pins: { SDA: "SDA", SCL: "SCL", CLK: "D13", MOSI: "D11", MISO: "D12", IRQ: "D2", AN: "A0", PWM: "D9" } },
  mega: { file: "mega.hex", analog: 1650 / 5000 * 1023, hz: 490, float: "1414.213", pins: { SDA: "SDA", SCL: "SCL", CLK: "D52", MOSI: "D51", MISO: "D50", IRQ: "D2", AN: "A0", PWM: "D9" } },
  pico: { file: "pico.uf2", analog: 512, hz: 1000, pins: { SDA: "GP4", SCL: "GP5", CLK: "GP18", MOSI: "GP19", MISO: "GP16", IRQ: "GP15", AN: "GP26", PWM: "GP14" } },
  bluepill: { file: "bluepill.bin", analog: 512, hz: 1000, pins: { SDA: "PB7", SCL: "PB6", CLK: "PA5", MOSI: "PA7", MISO: "PA6", IRQ: "PB12", AN: "PA0", PWM: "PA6" } },
  esp32: { file: "esp32.bin", analog: 2048, hz: 1000, pins: { SDA: "IO21", SCL: "IO22", CLK: "IO18", MOSI: "IO23", MISO: "IO19", IRQ: "IO4", AN: "IO36", PWM: "IO25" } },
  esp32c3: { file: "esp32c3.bin", analog: 2048, hz: 1000, pins: { SDA: "IO8", SCL: "IO9", CLK: "IO4", MOSI: "IO6", MISO: "IO5", IRQ: "IO3", AN: "IO0", PWM: "IO6" } },
  esp32s3: { file: "esp32s3.bin", analog: 2048, hz: 1000, pins: { SDA: "IO8", SCL: "IO9", CLK: "IO12", MOSI: "IO11", MISO: "IO13", IRQ: "IO4", AN: "IO1", PWM: "IO6" } },
};

for (const [board, b] of Object.entries(boards)) {
  test(`${board}: Arduino self-test`, async () => {
    const pins: Partial<Pins> = { ...b.pins };
    const rig = await Rig.make(board, file(`demos/selftest-${b.file}`), {
      customParts: [jig], parts: [{ id: "j", type: "jig", x: 0, y: 0 }],
      wires: Object.entries(pins).map(([from, to]) => ({ from: `j.${from}`, to: `board.${to}` })),
    });
    rig.run(700);
    const got = Object.fromEntries([...rig.text.matchAll(/^(\w+)=(.*?)\r?$/gm)].map((m) => [m[1], m[2]]));
    assert.deepEqual(
      { ...got, analog: undefined, i2c3d: undefined },
      { pullup: "1", delay10: "ok", float: b.float ?? "1414.214", i2c3c: "0", i2cread: "A1A2", spi: "A5", analog: undefined, i2c3d: undefined }, rig.text,
    );
    assert.ok(Math.abs(Number(got.analog) - b.analog) < b.analog * 0.04, `analog ${got.analog}, not ${b.analog}`);
    assert.notEqual(got.i2c3d, "0", "no device there");
    assert.match(rig.text, /ready/);
    assert.ok(Math.abs(Number(rig.shown("j", "pwm.duty")) - 0.25) < 0.01, `duty ${rig.shown("j", "pwm.duty")}`);
    const hz = Number(rig.shown("j", "pwm.hz"));
    assert.ok(Math.abs(hz - b.hz) < b.hz * 0.05, `${hz} Hz`);
    for (let i = 1; i <= 3; i++) {
      rig.bench.setControl("j", "press", 1);
      rig.run(10);
      rig.bench.setControl("j", "press", 0);
      rig.run(10);
      assert.ok(rig.text.includes(`irq=${i}`) && !rig.text.includes(`irq=${i + 1}`), rig.text);
    }
    rig.engine.uartReceive(rig.serial, new TextEncoder().encode("xy"));
    rig.run(30);
    assert.match(rig.text, /echo=x\r?\necho=y/);
    assert.deepEqual(rig.faults, []);
  });
}
