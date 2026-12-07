// Parts driven by the Arduino libraries people use for them
// (firmware/test/modules, on a Mega).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";

import type { PartInstance, Wire } from "../src/parts.ts";
import { Rig } from "./rig.ts";

const hex = new Uint8Array(readFileSync(new URL("fixtures/modules-mega.hex", import.meta.url)));

const parts: PartInstance[] = [];
const wires: Wire[] = [];
/** "PIN:target ..."; a target without a dot is a board pin. */
function put(id: string, type: string, pins: string, props?: PartInstance["props"]): void {
  parts.push({ id, type, x: 0, y: 0, props });
  for (const p of pins.split(" ")) {
    const [pin, to] = p.split(":");
    wires.push({ from: `${id}.${pin}`, to: to.includes(".") ? to : `board.${to}` });
  }
}
const power = "VCC:5V GND:GND";
const i2c = `${power} SDA:SDA SCL:SCL`;
put("dht22", "dht22", `${power} DATA:D14`);
put("dht11", "dht11", `${power} DATA:D15`);
put("probe", "ds18b20", `${power} DQ:D4`);
put("pull", "resistor", "1:D4 2:5V", { ohms: 4700 });
put("servo", "servo", "PWM:D5 V+:5V GND:GND");
put("strip", "ws2812", "DIN:D6 VDD:5V GND:GND");
put("strip2", "ws2812", "DIN:strip.DOUT VDD:5V GND:GND");
put("matrix", "neomatrix", "DIN:D7 VDD:5V GND:GND");
put("stepper", "stepper", `${power} IN1:D8 IN2:D9 IN3:D10 IN4:D11`);
put("buzzer", "buzzer", "+:D12 -:GND");
put("relay", "relay", `${power} IN:D13 COM:A4 NO:5V NC:GND`);
put("npn", "transistor", "C:A5 E:GND");
put("rb", "resistor", "1:D45 2:npn.B", { ohms: 1000 });
put("rc", "resistor", "1:A5 2:5V", { ohms: 10000 });
put("lcd", "lcd1602", "VSS:GND VDD:5V RS:D22 RW:GND E:D23 D4:D24 D5:D25 D6:D26 D7:D27");
put("lcd2", "lcd1602-i2c", i2c);
put("leds", "max7219", `${power} DIN:D28 CLK:D29 CS:D30`);
put("reg", "74hc595", `${power} DS:D31 SHCP:D32 STCP:D33 OE:GND MR:5V`);
put("digit", "seven-segment", "COM:GND");
["A", "B", "C", "D", "E", "F", "G"].forEach((s) => put(`r${s}`, "resistor", `1:reg.Q${s} 2:digit.${s}`, { ohms: 330 }));
put("keypad", "keypad", "R1:D34 R2:D35 R3:D36 R4:D37 C1:D38 C2:D39 C3:D40 C4:D41");
put("encoder", "encoder", `${power} CLK:D2 DT:D3`);
put("stick", "joystick", `${power} VRX:A0 VRY:A1 SW:D42`);
put("ldr", "photoresistor", "1:5V 2:A2");
put("rl", "resistor", "1:A2 2:GND", { ohms: 10000 });
put("ntc", "thermistor", "1:5V 2:A3");
put("rt", "resistor", "1:A3 2:GND", { ohms: 10000 });
put("slide", "slide-switch", "C:D47 2:GND");
put("pir", "pir", `${power} OUT:D43`);
put("motor", "motor", "+:D44 -:GND");
put("rgb", "rgb-led", "K:GND");
put("rg", "resistor", "1:D46 2:rgb.G", { ohms: 220 });
put("mpu", "mpu6050", `${i2c} AD0:5V`);
put("rtc", "ds1307", i2c);
put("eeprom", "eeprom", i2c);
put("tft", "ili9341", `${power} CS:D53 RST:D48 DC:D49 MOSI:D51 SCK:D52 MISO:D50`);
put("oled", "ssd1306", i2c);
put("term", "terminal", "RX:D16 TX:D17", { baud: 9600, echo: true });

let rig: Rig;
const seen = new Set<string>();
/** Run one check of the sketch and give what it printed. */
function check(letter: string, limit = 2000): Record<string, string> {
  rig.warnings().forEach((w) => seen.add(w));
  rig.text = "";
  rig.all = [];
  rig.engine.uartReceive(0, new TextEncoder().encode(letter));
  for (let t = 0; t < limit && !rig.text.includes("ok\r\n"); t += 10) rig.run(10);
  assert.ok(rig.text.includes("ok\r\n"), `check ${letter} did not finish: ${rig.text}`);
  return Object.fromEntries(rig.text.split("\r\n").filter((l) => l.includes("=")).map((l) => l.split("=") as [string, string]));
}
const control = (part: string, key: string, v: number) => rig.bench.setControl(part, key, v);
function picture(part: string): (x: number, y: number) => number[] {
  const p = rig.all.flatMap((u) => u.pixels).filter((x) => x.part === part).pop();
  assert.ok(p, `${part} drew`);
  return (x, y) => [...p.rgba.subarray((y * p.width + x) * 4, (y * p.width + x) * 4 + 3)];
}

before(async () => {
  rig = await Rig.make("mega", hex, { parts, wires });
  rig.run(100);
  assert.match(rig.text, /ready/);
});

test("climate sensors", () => {
  control("dht22", "temp", -7.3);
  control("dht22", "hum", 81.4);
  assert.deepEqual(check("h"), { t22: "-7.30", h22: "81.40" });
  assert.deepEqual(check("H"), { t11: "24.00", h11: "55.00" });
  control("probe", "temp", -10.5);
  assert.deepEqual(check("w"), { probes: "1.00", probe: "-10.50" });
});

test("addressable LEDs, chained", () => {
  check("p");
  rig.run(50);
  assert.equal(rig.shown("strip", "p0.fill"), "#ff0000");
  assert.equal(rig.shown("strip", "p1.fill"), "#bbb");
  assert.equal(rig.shown("strip", "p7.fill"), "#0000ff");
  assert.equal(rig.shown("strip2", "p0.fill"), "#00ff00");
  assert.equal(rig.shown("strip2", "p1.fill"), "#bbb");
  assert.deepEqual([picture("matrix")(1, 1), picture("matrix")(0, 0)], [[255, 255, 255], [0, 0, 0]]);
});

test("buzzer, relay, transistor, motor, RGB LED", () => {
  check("b");
  rig.run(100);
  assert.ok(rig.all.some((u) => Object.values(u.tones ?? {}).some((t) => Math.abs((typeof t === "number" ? t : (t as { hz: number }).hz) - 440) < 3)), "tone");
  check("B");
  const relay = check("r");
  assert.equal(relay.relay, "0.00");
  assert.match(rig.text, /relay=102\d/);
  check("q");
  // Saturated, about 0.1 V is left between collector and emitter.
  assert.match(rig.text, /npn=[0-9]{1,2}\.00[\s\S]*npn=102\d/);
  check("M");
  rig.run(1000);
  const still = rig.shown("motor", "rotor.transform");
  check("m");
  rig.run(400);
  assert.notEqual(rig.shown("motor", "rotor.transform"), still);
  assert.ok(Math.abs(Number(rig.shown("motor", "speed"))) > 0.1, `speed ${rig.shown("motor", "speed")}`);
  check("g");
  rig.run(50);
  const [r, g] = /rgb\((\d+),(\d+)/.exec(String(rig.shown("rgb", "halo.fill")))!.slice(1).map(Number);
  assert.ok(g > 150 && r === 40, `rgb ${r} ${g}`);
  assert.ok(Number(rig.shown("rgb", "g")) > 0.5 && !rig.shown("rgb", "r") && rig.shown("rgb", "on") === 1, JSON.stringify(["r", "g", "b", "on"].map((k) => rig.shown("rgb", k))));
});

// After the motor: the Servo library takes its PWM timer.
test("servo and stepper", () => {
  check("S");
  rig.run(400);
  assert.equal(Number(/rotate\((-?[\d.]+)/.exec(String(rig.shown("servo", "horn.transform")))![1]).toFixed(0), "-60");
  assert.ok(Math.abs(Number(rig.shown("servo", "angle")) - 30) < 0.5, `angle ${rig.shown("servo", "angle")}`);
  check("t", 4000);
  rig.run(50);
  const turned = Math.abs(Number(/rotate\((-?[\d.]+)/.exec(String(rig.shown("stepper", "shaft.transform")))![1]));
  // 512 full steps of 2048 a turn; the first pattern only sets the rotor.
  assert.ok(Math.abs(turned - 90) < 1, `turned ${turned}`);
  assert.ok(Math.abs(Math.abs(Number(rig.shown("stepper", "angle"))) - 90) < 1);
});

test("character displays", () => {
  check("l");
  rig.run(50);
  for (const part of ["lcd", "lcd2"]) {
    const at = picture(part);
    const dark = (x: number, y: number) => at(x, y)[0] < 50;
    // "H": both outer columns; the bar only in the middle row.
    assert.ok(dark(0, 0) && dark(4, 6) && dark(2, 3) && !dark(2, 0), part);
    assert.ok(dark(15 * 6, 9) && dark(15 * 6 + 4, 16) && !dark(14 * 6, 9), part);
  }
});

test("MAX7219 and a 7-segment digit on a 74HC595", () => {
  check("x");
  rig.run(100);
  assert.ok(picture("leds")(3, 2)[0] > 200 && picture("leds")(2, 2)[0] < 60);
  const on = ["A", "B", "C", "D", "E", "F", "G"].filter((s) => Number(rig.shown("digit", `${s}.opacity`) ?? 0) > 0.5);
  assert.deepEqual(on, ["B", "C"]);
  assert.equal(rig.shown("digit", "text"), "1");
  assert.equal((rig.shown("leds", "rows") as string).split("/")[2].slice(2, 4), "01");
});

test("keypad, encoder, joystick and other inputs", () => {
  check("k");
  for (const key of ["5", "D", "*"]) {
    control("keypad", `k${key}`, 1);
    rig.run(60);
    control("keypad", `k${key}`, 0);
    rig.run(60);
  }
  assert.deepEqual([...rig.text.matchAll(/key=(.)/g)].map((m) => m[1]), ["5", "D", "*"]);
  const turns = (key: string, n: number) => {
    const from = Number(check("e").enc);
    for (let i = 0; i < n; i++) {
      control("encoder", key, 1);
      control("encoder", key, 0);
      rig.run(20);
    }
    return Number(check("e").enc) - from;
  };
  assert.equal(Math.abs(turns("cw", 3)), 12);
  assert.equal(Math.sign(turns("cw", 1)), -Math.sign(turns("ccw", 1)));
  control("stick", "x", 100);
  control("stick", "y", -50);
  control("stick", "press", 1);
  const j = check("j");
  assert.ok(Number(j.x) > 1015 && Math.abs(Number(j.y) - 256) < 5 && j.sw === "0.00", rig.text);
  const a = check("a");
  // 300 lx is about 925 ohm; the thermistor is 10k at 25 °C.
  assert.ok(Math.abs(Number(a.ldr) - 936) < 8 && Math.abs(Number(a.ntc) - 512) < 4, rig.text);
  assert.deepEqual([a.slide, a.pir], ["1.00", "0.00"]);
  control("slide", "on", 1);
  control("pir", "motion", 1);
  control("pir", "motion", 0);
  control("ldr", "lux", 2000);
  const b = check("a");
  assert.deepEqual([b.slide, b.pir], ["0.00", "1.00"]);
  assert.ok(Number(b.ldr) > Number(a.ldr));
  rig.run(2100);
  assert.equal(check("a").pir, "0.00");
});

test("I2C: accelerometer, clock, EEPROM", () => {
  control("mpu", "ax", 0.5);
  control("mpu", "gy", -100);
  const m = check("i", 3000);
  assert.equal(m.mpu, "1.00");
  assert.ok(Math.abs(Number(m.ax) - 4.9) < 0.1 && Math.abs(Number(m.az) - 9.8) < 0.1, rig.text);
  assert.ok(Math.abs(Number(m.gy) + 100) < 1 && Math.abs(Number(m.mt) - 25) < 0.2, rig.text);
  // Over the end of a leap day's eve.
  assert.equal(check("c", 5000).rtc, "2024-02-29T00:00:01");
  assert.equal(check("E").ee, "3412");
});

test("graphic displays", () => {
  check("f", 8000);
  rig.run(100);
  const at = picture("tft");
  assert.deepEqual(at(100, 200), [0, 0, 255]);
  assert.deepEqual([at(10, 20), at(39, 59), at(40, 59)], [[255, 0, 0], [255, 0, 0], [0, 0, 255]]);
  // Rotated, the origin is the panel's top right corner.
  assert.deepEqual([at(239, 0), at(235, 4), at(234, 0)], [[0, 255, 0], [0, 255, 0], [0, 0, 255]]);
  assert.equal(check("o").oled, "1.00");
  rig.run(50);
  const o = picture("oled");
  assert.ok(o(100, 10)[2] > 100 && o(104, 14)[2] > 100 && o(105, 14)[2] === 0);
});

test("serial terminal", () => {
  check("s");
  rig.run(50);
  assert.equal(rig.shown("term", "l0.text"), "hello");
  assert.match(rig.text, /hello/);
});

test("only the motor, straight on a pin, is complained about", () => {
  assert.ok(seen.size === 1 && /D44: too much current \(5\d mA\)/.test([...seen][0]), [...seen].join());
});
