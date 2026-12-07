// More parts driven by the Arduino libraries people use for them
// (firmware/test/modules2, on a Mega).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";

import type { PartInstance, Wire } from "../src/parts.ts";
import { Rig } from "./rig.ts";

const hex = new Uint8Array(readFileSync(new URL("fixtures/modules2-mega.hex", import.meta.url)));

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
const spi = "MOSI:D51 MISO:D50 SCK:D52";
put("bme", "bme280", i2c);
put("bmp", "bmp280", `${i2c} SDO:5V`);
put("aht", "aht20", i2c);
put("sht", "sht31", i2c);
put("light", "bh1750", i2c);
put("ina", "ina219", `${i2c} VIN+:5V VIN-:load.1`);
put("load", "resistor", "2:GND", { ohms: 100 });
put("pot", "potentiometer", "1:GND 2:5V");
put("ads", "ads1115", "VDD:5V GND:GND SDA:SDA SCL:SCL A0:pot.W A1:3V3");
put("mcp", "mcp23017", `${i2c} RST:5V PB1:mcp.PA0`);
put("key", "button", "1a:mcp.PB0 2a:GND");
put("pcf", "pcf8574", `${i2c} A0:5V P1:pcf.P0`);
put("pwm", "pca9685", `${i2c} A0:5V V+:5V`);
// Powered through the header of its channel, as it plugs in.
put("servo", "servo", "PWM:pwm.CH0 V+:pwm.V+0 GND:pwm.GND0");
put("meter", "logic-probe", "+:pwm.CH1 -:GND");
put("tcs", "tcs34725", i2c);
put("mag", "hmc5883", i2c);
put("mlx", "mlx90614", i2c);
put("rtc", "ds3231", i2c);
put("oled", "sh1106", i2c);
put("lcd", "lcd2004-i2c", i2c);
put("scale", "hx711", `${power} DT:D22 SCK:D23`);
put("thermo", "max6675", `${power} SCK:D24 CS:D25 SO:D26`);
put("adc", "mcp3008", "VDD:5V VREF:5V AGND:GND GND:GND CLK:D52 DOUT:D50 DIN:D51 CS:D27 CH2:pot.W CH7:3V3");
put("adc2", "mcp3008", "VDD:5V VREF:5V AGND:GND GND:GND CLK:D28 DOUT:D29 DIN:D30 CS:D31 CH2:pot.W CH5:3V3");
put("rfid", "rfid", `${power} SDA:D53 SCK:D52 MOSI:D51 MISO:D50 RST:D32`);
put("sd", "sdcard", `${power} ${spi} CS:D33`);
put("flash", "w25q32", `${power} CS:D34 CLK:D52 DO:D50 DI:D51`);
put("tft", "st7735", `${power} SCK:D52 SDA:D51 RST:D37 DC:D36 CS:D35`);
put("tft2", "st7789", `${power} SCK:D52 SDA:D51 RST:D40 DC:D39 CS:D38`);
put("nokia", "pcd8544", `${power} CLK:D41 DIN:D42 DC:D43 CE:D44 RST:D45`);
put("clock", "tm1637", `${power} CLK:D46 DIO:D47`);
put("remote", "ir-remote", `${power} OUT:D2`);
put("gps", "gps", `${power} TX:D19 RX:D18`);
put("nema", "a4988", `${power} STEP:D3 DIR:D4 RST:nema.SLP`);
put("supply", "supply", "+:l298.VS -:GND");
put("l298", "l298n", "GND:GND ENA:D5 IN1:D48 IN2:D49 OUT1:motor.+ OUT2:motor.-");
put("motor", "motor", "+:vm.+ -:vm.-");
put("vm", "logic-probe", "+:l298.OUT1 -:l298.OUT2");
put("fet", "mosfet", "G:D7 S:GND D:fan.-");
put("fan", "motor", "+:5V");
put("in", "74hc165", `${power} PL:D8 CP:D9 Q7:D10 CE:GND D0:5V D2:5V D7:5V D1:GND D3:GND D4:GND D5:GND D6:GND DS:GND`);
put("mux", "4051", `${power} VEE:GND E:GND A:D11 B:D12 C:D13 Z:A0 Y3:3V3 Y5:pot.W`);
put("timer", "ne555", `${power} RST:5V OUT:D14 DIS:ra.2 THR:rb.2 TRG:rb.2`);
put("ra", "resistor", "1:5V 2:rb.1", { ohms: 10000 });
put("rb", "resistor", "2:ct.+", { ohms: 10000 });
put("ct", "capacitor", "-:GND", { uf: 0.1 });
put("rc", "resistor", "1:D15 2:A1", { ohms: 10000 });
put("cc", "capacitor", "+:A1 -:GND", { uf: 10 });
put("gate", "gate", "A:A13 B:5V Y:A14", { kind: "NAND" });
put("tmp", "tmp36", `${power} OUT:A15`);
put("soil", "soil", `${power} AO:A3`);
put("ring", "neoring", "VDD:5V GND:GND DIN:D16");
put("digits", "four-digit", "D1:A11 D2:A12");
["A", "B", "C", "D", "E", "F", "G"].forEach((s, i) => put(`s${s}`, "resistor", `1:A${4 + i} 2:digits.${s}`, { ohms: 330 }));

let rig: Rig;
const seen = new Set<string>();
/** Run one check of the sketch and give what it printed. */
function check(letter: string, limit = 2000): Record<string, string[]> {
  rig.warnings().forEach((w) => seen.add(w));
  rig.text = "";
  rig.all = [];
  rig.engine.uartReceive(0, new TextEncoder().encode(letter));
  for (let t = 0; t < limit && !rig.text.includes("ok\r\n"); t += 10) rig.run(10);
  assert.ok(rig.text.includes("ok\r\n"), `check ${letter} did not finish: ${rig.text}`);
  const found: Record<string, string[]> = {};
  for (const l of rig.text.split("\r\n")) {
    const [k, v] = l.split("=");
    if (v !== undefined) (found[k] ??= []).push(v);
  }
  return found;
}
const control = (part: string, key: string, v: number) => rig.bench.setControl(part, key, v);
const close = (a: string | number, b: number, by: number) => assert.ok(Math.abs(Number(a) - b) <= by, `${a}, not ${b}: ${rig.text}`);
function picture(part: string): (x: number, y: number) => number[] {
  const p = rig.all.flatMap((u) => u.pixels).filter((x) => x.part === part).pop();
  assert.ok(p, `${part} drew`);
  return (x, y) => [...p.rgba.subarray((y * p.width + x) * 4, (y * p.width + x) * 4 + 3)];
}
const angle = (part: string, id: string) => Number(/rotate\((-?[\d.]+)/.exec(String(rig.shown(part, `${id}.transform`)))![1]);

before(async () => {
  rig = await Rig.make("mega", hex, { parts, wires });
  rig.run(100);
  assert.match(rig.text, /ready/);
});

test("weather sensors", () => {
  control("bme", "temp", -12.5);
  control("bme", "hpa", 985.4);
  control("bme", "hum", 71.5);
  const w = check("w", 4000);
  assert.deepEqual([w.bme[0], w.bmp[0]], ["1.00", "1.00"]);
  close(w.t[0], -12.5, 0.02);
  close(w.p[0], 985.4, 0.1);
  close(w.h[0], 71.5, 0.1);
  close(w.t2[0], 22, 0.02);
  close(w.p2[0], 1013.2, 0.1);
  control("aht", "hum", 33);
  control("sht", "temp", -3.3);
  const h = check("h", 4000);
  assert.deepEqual([h.aht[0], h.sht[0]], ["1.00", "1.00"]);
  close(h.t[0], 23, 0.02);
  close(h.h[0], 33, 0.02);
  close(h.t2[0], -3.3, 0.02);
  close(h.h2[0], 45, 0.02);
});

test("light, colour, compass and infrared temperature", () => {
  control("light", "lux", 1234);
  close(check("l").lux[0], 1234, 1);
  control("tcs", "red", 200);
  control("tcs", "blue", 100);
  const c = check("c", 4000);
  assert.equal(c.tcs[0], "1.00");
  close(c.r[0], 0.5, 0.01);
  close(c.g[0], 0.25, 0.01);
  control("mag", "heading", 200);
  close(check("k").heading[0], 200, 0.5);
  control("mlx", "object", 88.8);
  const o = check("o");
  assert.equal(o.mlx[0], "1.00");
  close(o.object[0], 88.8, 0.02);
  close(o.ambient[0], 24, 0.02);
});

test("current, voltage, weight and thermocouple", () => {
  const i = check("i");
  close(i.ma[0], 49.95, 0.3);
  close(i.bus[0], 5, 0.01);
  const a = check("a");
  close(a.a0[0], 2.5, 0.002);
  close(a.diff[0], -0.8, 0.002);
  const x = () => check("x").g[0];
  close(x(), 0, 0.01);
  control("scale", "g", 750);
  close(x(), 750, 0.01);
  close(check("t").thermo[0], 180, 0);
  const s = check("8");
  for (const [v, want] of [[s.ch2, 512], [s.ch7, 675], [s.soft2, 512], [s.soft5, 675]] as const) close(v[0], want, 1);
});

test("port expanders", () => {
  assert.deepEqual(check("m").b1, ["1.00", "0.00"]);
  assert.match(rig.text, /mcp=1.00\r\nb0=1.00/);
  check("M");
  control("key", "press", 1);
  rig.run(5);
  assert.equal(check("n").last[0], "8.00");
  control("key", "press", 0);
  const f = check("f");
  assert.deepEqual([f.pcf, f.p1, f.p2], [["1.00"], ["0.00", "1.00"], ["1.00"]]);
});

test("PWM outputs of the PCA9685", () => {
  check("p");
  rig.run(500);
  close(angle("servo", "horn"), 90, 2);
  check("P");
  rig.run(50);
  close(parseFloat(String(rig.shown("meter", "v.text"))), 1.25, 0.05);
});

test("the precise clock", () => {
  const r = check("r", 5000);
  assert.deepEqual([r.rtc[0], r.lost, r.now[0], r.temp[0]], ["1.00", ["1.00", "0.00"], "2029-01-01T00:00:01", "25.00"]);
});

test("an RFID card", () => {
  const none = check("R");
  assert.deepEqual([none.version[0], none.card[0]], ["146.00", "0.00"]);
  control("rfid", "card", 1);
  const r = check("R", 4000);
  assert.deepEqual([r.card[0], r.uid[0], r.type[0], r.early[0], r.auth[0], r.write[0], r.read[0], r.text[0]],
    ["1.00", "DEADBEEF", "4.00", "0.00", "1.00", "1.00", "1.00", "lioslab card!!!"]);
});

test("a memory card and flash", () => {
  const s = check("S", 8000);
  assert.deepEqual([s.sd[0], s.text[0], s.size[0], s.removed[0]], ["1.00", "Hello from the card", "3490.00", "1.00"]);
  assert.match(rig.text, /299,sample/);
  // What the sketch left on the card goes to the page once writing stops.
  rig.run(600);
  const sent = rig.all.flatMap((u) => u.data).filter((d) => d.part === "sd").at(-1)?.value as { files: { name: string; data: Uint8Array }[] } | undefined;
  assert.deepEqual(sent?.files.map((f) => [f.name, new TextDecoder().decode(f.data)]), [["HELLO.TXT", "Hello from the card"]]);
  // The files of a folder, put on the card from the page.
  rig.bench.sendData("sd", { files: [{ name: "hello.txt", data: new TextEncoder().encode("From the folder") }, { name: "notes.md", data: new Uint8Array(10) }] });
  const again = check("S", 8000);
  assert.deepEqual([again.sd[0], again.text[0], again.removed[0]], ["1.00", "From the folder", "1.00"]);
  const f = check("F");
  assert.deepEqual([f.id[0], f.end[0], f.start[0], f.erased[0]], ["15679510", "4.00", "8.00", "255.00"]);
});

test("displays", () => {
  check("d", 20_000);
  rig.run(50);
  const a = picture("tft");
  assert.deepEqual([a(0, 0), a(9, 4), a(10, 4), a(127, 159)], [[255, 0, 0], [255, 0, 0], [0, 0, 255], [0, 0, 255]]);
  const b = picture("tft2");
  assert.deepEqual([b(0, 0), b(10, 5), b(239, 239), b(230, 235)], [[255, 0, 0], [0, 255, 0], [0, 0, 255], [0, 0, 255]]);
  check("N");
  rig.run(50);
  const n = picture("nokia");
  assert.ok(n(83, 47)[0] < 50 && n(80, 40)[0] < 50 && n(79, 40)[0] > 100);
  assert.equal(check("O").oled[0], "1.00");
  rig.run(50);
  const o = picture("oled");
  assert.ok(o(0, 0)[2] > 100 && o(3, 3)[2] > 100 && o(4, 3)[2] === 0 && o(127, 63)[2] > 100 && o(123, 63)[2] === 0);
  check("L");
  rig.run(50);
  const l = picture("lcd");
  for (let r = 0; r < 4; r++) assert.ok(l(r * 6, r * 9)[0] < 50 && l(r * 6 + 12, r * 9)[0] > 50, `row ${r}`);
  check("4");
  rig.run(50);
  const lit = (d: number) => [..."ABCDEFG"].filter((s) => Number(rig.shown("clock", `d${d}${s}.opacity`) ?? 0) > 0.5).join("");
  assert.deepEqual([0, 1, 2, 3].map(lit), ["BC", "ABDEG", "ABCDG", "BCFG"]);
  assert.ok(Number(rig.shown("clock", "colonA.opacity")) > 0.5);
  assert.equal(rig.shown("clock", "text"), "12:34");
  check("q");
  rig.run(50);
  assert.equal(rig.shown("ring", "p15.fill"), "#ff0000");
  assert.match(String(rig.shown("ring", "led15")), /^#[1-9a-f][0-9a-f]0000$/);
  check("Q");
  const on = (d: number) => [..."ABCDEFG"].filter((s) => Number(rig.shown("digits", `d${d}${s}.opacity`) ?? 0) > 0.5).join("");
  assert.deepEqual([on(0), on(1)], ["BC", "ABDEG"]);
  assert.equal(String(rig.shown("digits", "text")).slice(0, 2), "12");
});

test("infrared remote", () => {
  check("I");
  control("remote", "k45", 1);
  rig.run(250);
  control("remote", "k45", 0);
  const first = check("J");
  assert.equal(first.key?.[0] ?? first.rep?.[0], "45");
  rig.run(300);
  check("J");
  control("remote", "k18", 1);
  control("remote", "k18", 0);
  rig.run(150);
  assert.deepEqual(check("J").key, ["18"]);
});

test("GPS", () => {
  control("gps", "kmh", 72);
  rig.run(2500);
  const g = check("G");
  assert.deepEqual([g.valid[0], g.lat[0], g.lon[0], g.year[0], g.alt[0], g.bad[0]], ["1.00", "-6.2088", "106.8456", "2026.00", "8.00", "0.00"]);
  close(g.kmh[0], 72, 0.02);
});

test("stepper and motors", () => {
  check("s");
  rig.run(50);
  close(angle("nema", "shaft"), 90, 0.1);
  check("H");
  rig.run(50);
  close(parseFloat(String(rig.shown("vm", "v.text"))), 7.0, 0.3);
  /** Degrees in a moment, once it has run up. */
  const speed = (part = "fan") => {
    rig.run(600);
    const from = angle(part, "rotor");
    rig.run(16);
    return ((angle(part, "rotor") - from + 540) % 360) - 180;
  };
  const ahead = speed("motor");
  check("j");
  close(speed("motor") / ahead, -0.5, 0.05);
  check("g");
  const full = speed();
  check("v");
  const quarter = speed();
  check("V");
  const still = speed();
  assert.ok(full > 40 && still === 0, `${full} ${still}`);
  close(quarter / full, 0.25, 0.08);
});

test("logic: shift register, multiplexer, gate", () => {
  // 0x85, less the bit that shiftIn's first clock pushes out.
  assert.equal(check("5").in[0], "10.00");
  const m = check("6");
  close(m.y3[0], 675, 1);
  close(m.y5[0], 512, 1);
  assert.deepEqual(check("z").nand, ["1.00", "0.00"]);
  const t = check("T");
  close(t.tmp36[0], 24, 0.3);
  close(t.soil[0], 614, 2);
});

test("capacitors: an RC delay and a 555", () => {
  const c = check("C");
  const at = (ms: number) => 1024 * (1 - Math.exp(-ms / 100));
  close(c.rc1[0], at(100), 8);
  close(c.rc2[0], at(200), 8);
  close(c.rc7[0], 1022, 2);
  const t = check("7");
  close(t.high[0], 0.693 * 20000 * 0.1, 50);
  close(t.low[0], 0.693 * 10000 * 0.1, 25);
});

test("nothing is complained about", () => {
  assert.deepEqual([...seen], []);
});
