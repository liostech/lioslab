// Boards: a chip, its headers, and what is soldered on.

import { boardPin } from "./pin-info.ts";
import {
  attiny85Art, badger2350Art, blackpillArt, bluepillArt, esp32Art, esp32c3Art, esp32c3SuperMiniArt, esp32c6Art,
  esp32camArt, esp32cydArt, esp32s3cydArt, esp32h2Art, esp32p4Art, esp32s3Art, galacticUnicornArt, m5CardputerArt, m5CoreArt,
  megaArt, microbitArt, nanoArt, nanoEsp32Art, pi3Art, pico2Art, picoArt, picowArt, strip, unoArt, xiaoArt,
  xiaoRp2040Art, xiaoSenseArt, type Strip,
} from "./board-art.ts";
import { CHIPS, type ChipDef } from "./chips.ts";
import type { PartInstance, PartPin } from "./parts.ts";

export interface BoardPin extends PartPin {
  /** MCU pad, or undefined for supply and unconnected pins. */
  pad?: number;
  rail?: number;
  /** Where wires leave. */
  out: Strip["out"];
}

export interface BoardDef {
  id: string;
  name: string;
  chip: string;
  width: number;
  height: number;
  /** Drawing of the board, to scale: ten units are 2.54 mm. */
  svg: string;
  pins: BoardPin[];
  /** Soldered-on parts. Pin values are board pin names, pads (`#25`) or rails (`GND`). */
  fixed: { part: PartInstance; pins: Record<string, string> }[];
  /** UART shown first in the serial monitor. */
  serial: number;
  demos: { name: string; file: string }[];
  /** Has Wi-Fi or Ethernet that the engine emulates. */
  network: boolean;
  /** True for user- or plugin-registered boards rather than built-ins. */
  custom?: boolean;
}

const RAILS: Record<string, number> = { GND: 0, AGND: 0, "3V3": 3300, "5V": 5000, VBUS: 5000, VSYS: 5000, VIN: 5000, IOREF: 5000 };
const PITCH = 10;

/** Pins of the header rows. Repeated names get `.2`-style suffixes without the dot. */
function pinsOf(strips: Strip[], pads: (name: string) => number | undefined, chip: string): BoardPin[] {
  const vcc = CHIPS[chip].vcc;
  const seen = new Map<string, number>();
  return strips.flatMap((s) => s.names.map((raw, i): BoardPin => {
    const n = (seen.get(raw) ?? 0) + 1;
    seen.set(raw, n);
    const rail = raw === "IOREF" ? vcc : RAILS[raw];
    const step = s.pitch ?? PITCH;
    return {
      name: n === 1 ? raw : `${raw}_${n}`, x: s.x + (s.run === "right" ? i * step : 0), y: s.y + (s.run === "down" ? i * step : 0),
      pad: rail === undefined ? pads(raw) : undefined, rail, out: s.out,
      kind: rail === undefined ? "io" : rail === 0 ? "gnd" : "vcc", ...(s.tagged ? { tag: raw } : {}),
      info: boardPin(chip, raw, rail === undefined ? pads(raw) : undefined, rail),
    };
  }));
}

function board(
  id: string, name: string, chip: string, size: [number, number], art: string, strips: Strip[],
  pads: (name: string) => number | undefined, opts: Partial<BoardDef> = {},
): BoardDef {
  return {
    id, name, chip, width: size[0], height: size[1], svg: art + strips.map(strip).join(""), pins: pinsOf(strips, pads, chip),
    fixed: opts.fixed ?? [], serial: opts.serial ?? 0, demos: opts.demos ?? [],
    network: opts.network ?? (CHIPS[chip].family === "esp" || CHIPS[chip].family === "bcm"),
  };
}

const list = (s: string) => s.split(" ");
const numeric = (n: string) => (/^\d+$/.test(n) ? Number(n) : undefined);
const gp = (n: string) => (n.startsWith("GP") ? Number(n.slice(2)) : undefined);
const demos = (id: string, ext: string, extra: { name: string; file: string }[] = []) => [
  { name: "Blink", file: `blink-${id}.${ext}` },
  { name: "Parts tour", file: `parts-${id}.${ext}` },
  { name: "Self-test", file: `selftest-${id}.${ext}` },
  ...extra,
];

/** The same sketches built with the Arduino core, next to bare-metal demos. */
const sketches = (id: string, ext: string) => demos(id, ext).map((d) => ({ ...d, name: `${d.name} (Arduino)` }));

/** The middle of the LED is at x, y. */
const led = (pad: number, x: number, y: number, color = "#39d353", low = false) => ({
  part: { id: "board-led", type: "onboard-led", x: x - 4, y: y - 2.5, props: { color } },
  pins: low ? { A: "3V3", K: `#${pad}` } : { A: `#${pad}`, K: "GND" },
});
const rgb = (pad: number, x: number, y: number) => ({
  part: { id: "board-rgb", type: "onboard-rgb", x: x - 6, y: y - 6 },
  pins: { DIN: `#${pad}`, VDD: "3V3", GND: "GND" },
});
const bootButton = (pad: number, x: number, y: number) => ({
  part: { id: "board-boot", type: "onboard-button", x: x - 12, y: y - 5 },
  pins: { A: `#${pad}`, B: "GND" },
});
const boardBtn = (id: string, pad: number, x: number, y: number, label = "") => ({
  part: { id, type: "onboard-button", x: x - 12, y: y - 5, props: { label } },
  pins: { A: `#${pad}`, B: "GND" },
});

const nanoPad = (n: string): number | undefined => {
  if (n === "TX") return 17;
  if (n === "RX") return 16;
  if (n === "A6") return 24;
  if (n === "A7") return 25;
  return unoPad(n);
};
const mapPad = (table: Record<string, number>) => (n: string): number | undefined => table[n];

// Arduino digital pin → pad.
const UNO = [16, 17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3, 4, 5];
const unoPad = (n: string): number | undefined => {
  if (n === "SDA") return 12;
  if (n === "SCL") return 13;
  if (/^A\d$/.test(n)) return 8 + Number(n[1]);
  const d = numeric(n.replace(/^D/, ""));
  return d === undefined ? undefined : UNO[d];
};
const MEGA = [
  32, 33, 36, 37, 53, 35, 59, 60, 61, 62, 12, 13, 14, 15, 65, 64, 57, 56, 27, 26, 25, 24,
  0, 1, 2, 3, 4, 5, 6, 7, 23, 22, 21, 20, 19, 18, 17, 16, 31, 50, 49, 48,
  87, 86, 85, 84, 83, 82, 81, 80, 11, 10, 9, 8,
];
const megaPad = (n: string): number | undefined => {
  if (n === "SDA") return 25;
  if (n === "SCL") return 24;
  if (/^A\d+$/.test(n)) {
    const a = Number(n.slice(1));
    return a < 8 ? 40 + a : 72 + a - 8;
  }
  const d = numeric(n.replace(/^D/, ""));
  return d === undefined ? undefined : MEGA[d];
};
const down = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => `D${from - i}`);
const up = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `D${from + i}`);
const espPad = (alias: Record<string, number>) => (n: string) => alias[n] ?? (/^IO\d+$/.test(n) ? Number(n.slice(2)) : undefined);

const column = (x: number, y: number, names: string[], out: "left" | "right", look: Strip["look"], label?: Strip["label"], more: Partial<Strip> = {}): Strip => ({ names, x, y, run: "down", out, look, label, ...more });
const line = (x: number, y: number, names: string[], out: "up" | "down", look: Strip["look"], label?: Strip["label"], more: Partial<Strip> = {}): Strip => ({ names, x, y, run: "right", out, look, label, ...more });
const PWM: Record<string, RegExp> = { uno: /^(3|5|6|9|10|11)$/, mega: /^([2-9]|1[0-3])$/ };
/** What an Arduino has printed at a pin. */
const printed = (id: string) => (n: string) => {
  if (n === "NC") return "";
  const d = n.replace(/^D(?=\d)/, "");
  return PWM[id].test(d) && n[0] === "D" ? `~${d}` : d;
};
const io = (n: string) => n.replace(/^IO(?=\d)/, "");
const pill = (n: string) => ({ GND: "G", "3V3": "3.3", RESET: "R", VBAT: "VB" })[n] ?? n.replace(/^P/, "");

const defs: BoardDef[] = [
  board("uno", "Arduino Uno R3", "atmega328p", [300, 210], unoArt(), [
    line(140, 200, ["NC", "IOREF", "RESET", "3V3", "5V", "GND", "GND", "VIN"], "down", "socket", printed("uno")),
    line(230, 200, ["A0", "A1", "A2", "A3", "A4", "A5"], "down", "socket"),
    line(104, 10, ["SCL", "SDA", "AREF", "GND", ...down(13, 8)], "up", "socket", (n) => (/^S/.test(n) ? "" : printed("uno")(n))),
    line(210, 10, down(7, 0), "up", "socket", printed("uno")),
  ], unoPad, { fixed: [led(5, 140, 41, "#f5a623")], demos: demos("uno", "hex") }),
  board("mega", "Arduino Mega 2560", "atmega2560", [430, 210], megaArt(), [
    line(140, 200, ["NC", "IOREF", "RESET", "3V3", "5V", "GND", "GND", "VIN"], "down", "socket", printed("mega")),
    line(230, 200, Array.from({ length: 8 }, (_, i) => `A${i}`), "down", "socket", undefined, { size: 4.5 }),
    line(320, 200, Array.from({ length: 8 }, (_, i) => `A${i + 8}`), "down", "socket", undefined, { size: 4.5 }),
    line(105, 10, ["SCL", "SDA", "AREF", "GND", ...down(13, 8)], "up", "socket", (n) => (/^S/.test(n) ? "" : printed("mega")(n))),
    line(210, 10, down(7, 0), "up", "socket", printed("mega")),
    line(300, 10, up(14, 21), "up", "socket", printed("mega")),
    column(400, 10, ["5V", ...up(22, 53).filter((_, i) => i % 2 === 0), "GND"], "right", "socket", (n) => (n === "5V" ? "" : printed("mega")(n))),
    column(410, 10, ["5V", ...up(22, 53).filter((_, i) => i % 2 === 1), "GND"], "right", "socket", printed("mega"), { outside: true, size: 4 }),
  ], megaPad, { fixed: [led(15, 140, 41, "#f5a623")], demos: demos("mega", "hex") }),
  board("pico", "Raspberry Pi Pico", "rp2040", [90, 206], picoArt(), [
    column(10, 10, list("GP0 GP1 GND GP2 GP3 GP4 GP5 GND GP6 GP7 GP8 GP9 GND GP10 GP11 GP12 GP13 GND GP14 GP15"), "left", "edge", () => "", { tagged: true }),
    column(80, 10, list("VBUS VSYS GND 3V3_EN 3V3 AREF GP28 AGND GP27 GP26 RUN GP22 GND GP21 GP20 GP19 GP18 GND GP17 GP16"), "right", "edge", () => "", { tagged: true }),
  ], gp,
    {
      fixed: [led(25, 22.5, 25.5)], serial: 0,
      demos: [{ name: "Blink", file: "blink-pico.bin" }, { name: "Parts tour", file: "parts-pico.bin" }, ...sketches("pico", "uf2")],
    }),
  board("pico2", "Raspberry Pi Pico 2", "rp2350", [90, 206], pico2Art(), [
    column(10, 10, list("GP0 GP1 GND GP2 GP3 GP4 GP5 GND GP6 GP7 GP8 GP9 GND GP10 GP11 GP12 GP13 GND GP14 GP15"), "left", "edge", () => "", { tagged: true }),
    column(80, 10, list("VBUS VSYS GND 3V3_EN 3V3 AREF GP28 AGND GP27 GP26 RUN GP22 GND GP21 GP20 GP19 GP18 GND GP17 GP16"), "right", "edge", () => "", { tagged: true }),
  ], gp,
    {
      fixed: [led(25, 22.5, 25.5)], serial: 0,
      demos: [{ name: "Blink", file: "blink-pico.bin" }],
    }),
  board("bluepill", "STM32 Blue Pill", "stm32f103", [100, 238], bluepillArt(), [
    column(20, 20, list("PB12 PB13 PB14 PB15 PA8 PA9 PA10 PA11 PA12 PA15 PB3 PB4 PB5 PB6 PB7 PB8 PB9 5V GND 3V3"), "left", "pads", pill, { outside: true, size: 4.5 }),
    column(80, 20, list("GND GND 3V3 RESET PB11 PB10 PB1 PB0 PA7 PA6 PA5 PA4 PA3 PA2 PA1 PA0 PC15 PC14 PC13 VBAT"), "right", "pads", pill, { outside: true, size: 4.5 }),
  ],
    (n) => (/^P[A-D]\d+$/.test(n) ? "ABCD".indexOf(n[1]) * 16 + Number(n.slice(2)) : undefined),
    {
      fixed: [led(45, 36, 188, "#39d353", true)],
      demos: [{ name: "Blink", file: "blink-stm32.bin" }, { name: "Parts tour", file: "parts-stm32.bin" }, { name: "Self-test", file: "selftest-stm32.bin" }, { name: "CPU test", file: "isa-stm32.bin" }, ...sketches("bluepill", "bin")],
    }),
  board("rpi3", "Raspberry Pi 3 B", "bcm2837", [352, 233], pi3Art(), [
    line(40, 20, list("3V3 GPIO2 GPIO3 GPIO4 GND GPIO17 GPIO27 GPIO22 3V3 GPIO10 GPIO9 GPIO11 GND GPIO0 GPIO5 GPIO6 GPIO13 GPIO19 GPIO26 GND"), "up", "pins", (n) => n.replace("GPIO", "")),
    line(40, 10, list("5V 5V GND GPIO14 GPIO15 GPIO18 GND GPIO23 GPIO24 GND GPIO25 GPIO8 GPIO7 GPIO1 GND GPIO12 GND GPIO16 GPIO20 GPIO21"), "up", "pins", (n) => n.replace("GPIO", ""), { past: 24 }),
  ],
    (n) => (n.startsWith("GPIO") ? Number(n.slice(4)) : undefined),
    {
      fixed: [led(54, 13, 177)], serial: 0,
      demos: [
        { name: "Blink", file: "blink-rpi3.img" }, { name: "Parts tour", file: "parts-rpi3.img" },
        { name: "HDMI graphics", file: "graphics-rpi3.img" }, { name: "Self-test", file: "selftest-rpi3.img" },
      ],
    }),
  board("esp32", "ESP32 DevKitC", "esp32", [120, 219], esp32Art(), [
    column(10, 30, list("3V3 EN IO36 IO39 IO34 IO35 IO32 IO33 IO25 IO26 IO27 IO14 IO12 GND IO13 IO9 IO10 IO11 5V"), "left", "pads", (n) => ({ IO36: "VP", IO39: "VN", IO9: "D2", IO10: "D3", IO11: "CMD" })[n] ?? io(n), { along: true, size: 4.2 }),
    column(110, 30, list("GND IO23 IO22 TX RX IO21 GND IO19 IO18 IO5 IO17 IO16 IO4 IO0 IO2 IO15 IO8 IO7 IO6"), "right", "pads", (n) => ({ IO8: "D1", IO7: "D0", IO6: "CLK" })[n] ?? io(n), { along: true, size: 4.2 }),
  ],
    espPad({ TX: 1, RX: 3 }),
    { fixed: [led(2, 92, 124, "#4da3ff"), bootButton(0, 88, 202)], demos: demos("esp32", "bin", [{ name: "Wi-Fi", file: "wifi-esp32.bin" }, { name: "Bluetooth server", file: "ble-esp32.bin" }, { name: "Bluetooth client", file: "blescan-esp32.bin" }]) }),
  board("esp32cyd", "ESP32 Cheap Yellow Display (2.8\")", "esp32", [340, 200], esp32cydArt(), [
    column(328, 30, list("3V3 GND IO22 IO27 IO35 IO21 IO26 TX RX 5V"), "right", "pads", io, { along: true, size: 3.8 }),
  ],
    espPad({ TX: 1, RX: 3 }),
    {
      fixed: [
        {
          part: { id: "cyd-tft", type: "cyd-display", x: 18, y: 8 },
          pins: {
            VCC: "3V3", GND: "GND",
            MOSI: "#13", MISO: "#12", SCK: "#14", CS: "#15", DC: "#2", LED: "#21",
            T_CLK: "#25", T_CS: "#33", T_DIN: "#32", T_DO: "#39", T_IRQ: "#36",
          },
        },
        {
          part: { id: "cyd-rgb", type: "cyd-rgb", x: 282, y: 17 },
          pins: { VCC: "3V3", GND: "GND", R: "#4", G: "#16", B: "#17" },
        },
        {
          part: { id: "cyd-ldr", type: "cyd-ldr", x: 281, y: 41 },
          pins: { VCC: "3V3", GND: "GND", AO: "#34" },
        },
        bootButton(0, 289, 73),
        {
          part: { id: "cyd-spk", type: "cyd-speaker", x: 277, y: 92 },
          pins: { IN: "#26", GND: "GND" },
        },
        {
          part: { id: "cyd-sd", type: "cyd-sdcard", x: 278, y: 166 },
          pins: { VCC: "3V3", GND: "GND", CS: "#5", SCK: "#18", MISO: "#19", MOSI: "#23" },
        },
      ],
      demos: [],
    }),
  board("esp32s3cyd", "ESP32-S3 2.8\" Display (ES3C28P / CYD)", "esp32s3", [340, 200], esp32s3cydArt(), [
    column(328, 22, list("3V3 GND IO2 IO3 IO9 IO14 IO15 IO16 IO21 TX RX 5V"), "right", "pads", io, { along: true, size: 3.6 }),
  ],
    espPad({ TX: 43, RX: 44 }),
    {
      fixed: [
        {
          part: { id: "cyd-tft", type: "cyd-display", x: 18, y: 8 },
          pins: {
            VCC: "3V3", GND: "GND",
            MOSI: "#11", MISO: "#13", SCK: "#12", CS: "#10", DC: "#46", LED: "#45",
            T_CLK: "#15", T_CS: "#17", T_DIN: "#16", T_DO: "#16", T_IRQ: "#17",
          },
        },
        rgb(42, 289, 24),
        bootButton(0, 289, 73),
        {
          part: { id: "cyd-spk", type: "cyd-speaker", x: 277, y: 92 },
          pins: { IN: "#8", GND: "GND" },
        },
        {
          part: { id: "cyd-sd", type: "cyd-sdcard", x: 278, y: 166 },
          pins: { VCC: "3V3", GND: "GND", CS: "#47", SCK: "#38", MISO: "#39", MOSI: "#40" },
        },
      ],
      demos: [],
    }),
  board("esp32c3", "ESP32-C3 DevKitM", "esp32c3", [110, 179], esp32c3Art(), [
    column(10, 30, list("GND 3V3 3V3 IO2 IO3 GND RST GND IO0 IO1 IO10 GND 5V 5V GND"), "left", "pads", io, { along: true, size: 3.8 }),
    column(100, 30, list("GND TX RX GND IO9 IO8 GND IO7 IO6 IO5 IO4 GND IO18 IO19 GND"), "right", "pads", io, { along: true, size: 3.8 }),
  ],
    espPad({ TX: 21, RX: 20 }),
    { fixed: [rgb(8, 77, 87.5), bootButton(9, 29, 163)], demos: demos("esp32c3", "bin", [{ name: "Wi-Fi", file: "wifi-esp32c3.bin" }, { name: "Bluetooth server", file: "ble-esp32c3.bin" }, { name: "Bluetooth client", file: "blescan-esp32c3.bin" }]) }),
  board("esp32s3", "ESP32-S3 DevKitC", "esp32s3", [110, 276], esp32s3Art(), [
    column(10, 30, list("3V3 3V3 RST IO4 IO5 IO6 IO7 IO15 IO16 IO17 IO18 IO8 IO3 IO46 IO9 IO10 IO11 IO12 IO13 IO14 5V GND"), "left", "pads", (n) => (n === "GND" ? "G" : io(n)), { along: true, size: 4 }),
    column(100, 30, list("GND TX RX IO1 IO2 IO42 IO41 IO40 IO39 IO38 IO37 IO36 IO35 IO0 IO45 IO48 IO47 IO21 IO20 IO19 GND GND"), "right", "pads", (n) => (n === "GND" ? "G" : io(n)), { along: true, size: 4 }),
  ],
    espPad({ TX: 43, RX: 44 }),
    { fixed: [rgb(48, 35, 157), bootButton(0, 35, 217)], demos: demos("esp32s3", "bin", [{ name: "Wi-Fi", file: "wifi-esp32s3.bin" }, { name: "Bluetooth server", file: "ble-esp32s3.bin" }, { name: "Bluetooth client", file: "blescan-esp32s3.bin" }]) }),
  board("esp32c6", "ESP32-C6 DevKitC", "esp32c6", [110, 179], esp32c6Art(), [
    column(10, 30, list("GND 3V3 3V3 IO0 IO1 IO2 IO3 IO4 IO5 IO6 IO7 GND 5V 5V GND"), "left", "pads", io, { along: true, size: 3.8 }),
    column(100, 30, list("GND TX RX GND IO8 IO9 IO10 IO11 IO15 IO18 IO19 IO20 IO21 IO22 GND"), "right", "pads", io, { along: true, size: 3.8 }),
  ],
    espPad({ TX: 16, RX: 17 }),
    { fixed: [rgb(8, 77, 87.5), bootButton(9, 29, 163)], demos: [] }),
  board("esp32h2", "ESP32-H2 DevKitM", "esp32h2", [110, 179], esp32h2Art(), [
    column(10, 30, list("GND 3V3 3V3 IO0 IO1 IO2 IO3 IO4 IO5 IO10 IO11 GND 5V 5V GND"), "left", "pads", io, { along: true, size: 3.8 }),
    column(100, 30, list("GND TX RX GND IO8 IO9 IO12 IO13 IO14 IO22 IO25 IO26 IO27 GND GND"), "right", "pads", io, { along: true, size: 3.8 }),
  ],
    espPad({ TX: 24, RX: 23 }),
    { fixed: [rgb(8, 77, 87.5), bootButton(9, 29, 163)], demos: [] }),
  board("esp32p4", "ESP32-P4 Function EV", "esp32p4", [110, 276], esp32p4Art(), [
    column(10, 30, list("3V3 3V3 RST IO0 IO1 IO2 IO3 IO4 IO5 IO6 IO7 IO8 IO9 IO10 IO11 IO12 IO13 IO14 IO15 IO16 5V GND"), "left", "pads", (n) => (n === "GND" ? "G" : io(n)), { along: true, size: 4 }),
    column(100, 30, list("GND TX RX IO20 IO21 IO22 IO23 IO24 IO25 IO26 IO27 IO28 IO29 IO30 IO31 IO32 IO33 IO34 IO35 IO36 GND GND"), "right", "pads", (n) => (n === "GND" ? "G" : io(n)), { along: true, size: 4 }),
  ],
    espPad({ TX: 37, RX: 38 }),
    { fixed: [led(2, 35, 157, "#4da3ff"), bootButton(35, 35, 217)], demos: [] }),
  // ---- Tier 1 boards (reuse existing CPU/SoC WASM engines) ----
  board("nano", "Arduino Nano", "atmega328p", [178, 78], nanoArt(), [
    line(20, 8, ["D12", "D11", "D10", "D9", "D8", "D7", "D6", "D5", "D4", "D3", "D2", "GND", "RESET", "RX", "TX"], "up", "pins", printed("uno"), { size: 3.4 }),
    line(20, 70, ["D13", "3V3", "AREF", "A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "5V", "RESET", "GND", "VIN"], "down", "pins", (n) => (n === "RESET" ? "RST" : n), { size: 3.4 }),
  ], nanoPad, { fixed: [led(5, 51, 39, "#f5a623")], demos: demos("uno", "hex") }),
  board("esp32c3supermini", "ESP32-C3 SuperMini", "esp32c3", [90, 110], esp32c3SuperMiniArt(), [
    column(10, 18, list("IO5 IO6 IO7 IO8 IO9 IO10 IO20 IO21"), "left", "pads", io, { along: true, size: 3.5 }),
    column(80, 18, list("5V GND 3V3 IO4 IO3 IO2 IO1 IO0"), "right", "pads", io, { along: true, size: 3.5 }),
  ], espPad({}), { fixed: [led(8, 58, 29, "#4da3ff", true), bootButton(9, 56, 80)], demos: demos("esp32c3", "bin") }),
  board("xiao-esp32c3", "Seeed XIAO ESP32-C3", "esp32c3", [84, 96], xiaoArt("ESP32C3"), [
    column(10, 22, list("D0 D1 D2 D3 D4 D5 D6"), "left", "edge", undefined, { along: true, size: 3.4 }),
    column(74, 22, list("5V GND 3V3 D10 D9 D8 D7"), "right", "edge", undefined, { along: true, size: 3.4 }),
  ], mapPad({ D0: 2, D1: 3, D2: 4, D3: 5, D4: 6, D5: 7, D6: 21, D7: 20, D8: 8, D9: 9, D10: 10 }), { fixed: [bootButton(9, 49, 75)], demos: demos("esp32c3", "bin") }),
  board("xiao-esp32s3", "Seeed XIAO ESP32-S3", "esp32s3", [84, 96], xiaoArt("ESP32S3"), [
    column(10, 22, list("D0 D1 D2 D3 D4 D5 D6"), "left", "edge", undefined, { along: true, size: 3.4 }),
    column(74, 22, list("5V GND 3V3 D10 D9 D8 D7"), "right", "edge", undefined, { along: true, size: 3.4 }),
  ], mapPad({ D0: 1, D1: 2, D2: 3, D3: 4, D4: 5, D5: 6, D6: 43, D7: 44, D8: 7, D9: 8, D10: 9 }), { fixed: [led(21, 51, 21, "#f5a623", true), bootButton(0, 49, 75)], demos: demos("esp32s3", "bin") }),
  board("xiao-esp32c6", "Seeed XIAO ESP32-C6", "esp32c6", [84, 96], xiaoArt("ESP32C6"), [
    column(10, 22, list("D0 D1 D2 D3 D4 D5 D6"), "left", "edge", undefined, { along: true, size: 3.4 }),
    column(74, 22, list("5V GND 3V3 D10 D9 D8 D7"), "right", "edge", undefined, { along: true, size: 3.4 }),
  ], mapPad({ D0: 0, D1: 1, D2: 2, D3: 21, D4: 22, D5: 23, D6: 16, D7: 17, D8: 19, D9: 20, D10: 18 }), { fixed: [led(15, 51, 21, "#f5a623", true), bootButton(9, 49, 75)], demos: [] }),
  board("xiao-rp2040", "Seeed XIAO RP2040", "rp2040", [84, 96], xiaoRp2040Art(), [
    column(10, 22, list("D0 D1 D2 D3 D4 D5 D6"), "left", "edge", undefined, { along: true, size: 3.4 }),
    column(74, 22, list("5V GND 3V3 D10 D9 D8 D7"), "right", "edge", undefined, { along: true, size: 3.4 }),
  ], mapPad({ D0: 26, D1: 27, D2: 28, D3: 29, D4: 6, D5: 7, D6: 0, D7: 1, D8: 2, D9: 4, D10: 3 }), { fixed: [rgb(12, 56, 26)], demos: [{ name: "Blink", file: "blink-pico.bin" }, ...sketches("pico", "uf2")] }),
  board("nano-esp32", "Arduino Nano ESP32", "esp32s3", [178, 78], nanoEsp32Art(), [
    line(20, 8, ["D12", "D11", "D10", "D9", "D8", "D7", "D6", "D5", "D4", "D3", "D2", "GND", "RST", "D0", "D1"], "up", "pins", undefined, { size: 3.4 }),
    line(20, 70, ["D13", "3V3", "B0", "A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "VBUS", "RST", "GND", "VIN"], "down", "pins", undefined, { size: 3.4 }),
  ], mapPad({
    D0: 44, D1: 43, D2: 5, D3: 6, D4: 7, D5: 8, D6: 9, D7: 10, D8: 17, D9: 18, D10: 21, D11: 38, D12: 47, D13: 48, B0: 46,
    A0: 1, A1: 2, A2: 3, A3: 4, A4: 11, A5: 12, A6: 13, A7: 14,
  }), { fixed: [led(48, 154, 39, "#f5a623")], demos: demos("esp32s3", "bin") }),
  board("m5stack-core", "M5Stack Core (ESP32)", "esp32", [212, 206], m5CoreArt(), [
    column(200, 26, list("3V3 GND IO21 IO22 IO26 IO36 IO35 IO16 IO17 5V"), "right", "pads", io, { along: true, size: 3.5 }),
  ], espPad({}), {
    fixed: [
      {
        part: { id: "m5-tft", type: "m5-display", x: 14, y: 18 },
        pins: { VCC: "3V3", GND: "GND", CS: "#14", DC: "#27", RST: "#33", MOSI: "#23", SCK: "#18", MISO: "#19", LED: "#32" },
      },
      boardBtn("btn-a", 39, 44, 152, "A"),
      boardBtn("btn-b", 38, 94, 152, "B"),
      boardBtn("btn-c", 37, 144, 152, "C"),
      { part: { id: "m5-spk", type: "cyd-speaker", x: 18, y: 172 }, pins: { IN: "#25", GND: "GND" } },
      { part: { id: "m5-sd", type: "cyd-sdcard", x: 138, y: 169 }, pins: { VCC: "3V3", GND: "GND", CS: "#4", SCK: "#18", MISO: "#19", MOSI: "#23" } },
    ],
    demos: [],
  }),
  board("m5stack-cardputer", "M5Stack Cardputer (ESP32-S3)", "esp32s3", [214, 186], m5CardputerArt(), [
    column(204, 42, list("GND 5V IO2 IO1"), "right", "pads", io, { along: true, size: 3.6 }),
  ], espPad({}), {
    fixed: [
      {
        part: { id: "cp-tft", type: "cardputer-display", x: 12, y: 16 },
        pins: { VCC: "3V3", GND: "GND", CS: "#37", DC: "#34", RST: "#33", MOSI: "#35", SCK: "#36", BL: "#38" },
      },
      {
        part: { id: "cp-kb", type: "cardputer-kb", x: 12, y: 108 },
        pins: { A0: "#8", A1: "#9", A2: "#11", R0: "#13", R1: "#15", R2: "#3", R3: "#4", R4: "#5", R5: "#6", R6: "#7" },
      },
      { part: { id: "cp-spk", type: "cyd-speaker", x: 164, y: 18 }, pins: { IN: "#42", GND: "GND" } },
      { part: { id: "cp-sd", type: "cyd-sdcard", x: 160, y: 42 }, pins: { VCC: "3V3", GND: "GND", CS: "#12", SCK: "#40", MISO: "#39", MOSI: "#14" } },
    ],
    demos: [],
  }),
  board("badger2350", "Pimoroni Badger 2350", "rp2350", [268, 164], badger2350Art(), [
    column(256, 44, list("3V3 GND GP4 GP5 GP0 GP1"), "right", "pads", undefined, { along: true, size: 3.5 }),
  ], gp, {
    fixed: [
      {
        part: { id: "badger-epd", type: "epaper-29", x: 16, y: 22 },
        pins: { VCC: "3V3", GND: "GND", CS: "#17", DC: "#20", RST: "#21", MOSI: "#19", SCK: "#18", BUSY: "#26" },
      },
      boardBtn("btn-a", 12, 48, 139, "A"),
      boardBtn("btn-b", 13, 88, 139, "B"),
      boardBtn("btn-c", 14, 128, 139, "C"),
      boardBtn("btn-up", 15, 168, 139, "UP"),
      boardBtn("btn-dn", 11, 208, 139, "DN"),
      led(25, 254, 22),
    ],
    demos: [],
  }),
  board("galactic-unicorn", "Pimoroni Galactic Unicorn", "rp2350", [304, 112], galacticUnicornArt(), [
    column(294, 30, list("3V3 GND GP4 GP5"), "right", "pads", undefined, { along: true, size: 3.5 }),
  ], gp, {
    fixed: [
      {
        part: { id: "gu-matrix", type: "led-matrix-53x11", x: 12, y: 18 },
        pins: { VCC: "3V3", GND: "GND", CLK: "#18", DATA: "#19", LATCH: "#20", BLANK: "#21" },
      },
      boardBtn("btn-a", 0, 82, 91, "A"),
      boardBtn("btn-b", 1, 132, 91, "B"),
      boardBtn("btn-c", 3, 182, 91, "C"),
      boardBtn("btn-d", 6, 232, 91, "D"),
      { part: { id: "gu-spk", type: "cyd-speaker", x: 16, y: 85 }, pins: { IN: "#22", GND: "GND" } },
    ],
    demos: [],
  }),
  // ---- Tier 2 boards ----
  board("attiny85", "ATtiny85 (DIP-8)", "attiny85", [78, 72], attiny85Art(), [
    line(24, 16, ["5V", "PB2", "PB1", "PB0"], "up", "dip", (n) => (n === "5V" ? "VCC" : n), { outside: true, size: 3.4 }),
    line(24, 56, ["PB5", "PB3", "PB4", "GND"], "down", "dip", undefined, { outside: true, size: 3.4 }),
  ], mapPad({ PB0: 0, PB1: 1, PB2: 2, PB3: 3, PB4: 4, PB5: 5 }), { demos: [] }),
  board("blackpill", "STM32 Black Pill (F411)", "stm32f411", [100, 238], blackpillArt(), [
    column(20, 20, list("PB12 PB13 PB14 PB15 PA8 PA9 PA10 PA11 PA12 PA15 PB3 PB4 PB5 PB6 PB7 PB8 PB9 5V GND 3V3"), "left", "pads", pill, { outside: true, size: 4.5 }),
    column(80, 20, list("GND GND 3V3 RESET PB10 PB2 PB1 PB0 PA7 PA6 PA5 PA4 PA3 PA2 PA1 PA0 PC15 PC14 PC13 VBAT"), "right", "pads", pill, { outside: true, size: 4.5 }),
  ],
    (n) => (/^P[A-D]\d+$/.test(n) ? "ABCD".indexOf(n[1]) * 16 + Number(n.slice(2)) : undefined),
    { fixed: [led(45, 36, 188, "#4da3ff", true), boardBtn("board-key", 0, 50, 159, "KEY")], demos: [] }),
  board("picow", "Raspberry Pi Pico W", "rp2040", [90, 206], picowArt(), [
    column(10, 10, list("GP0 GP1 GND GP2 GP3 GP4 GP5 GND GP6 GP7 GP8 GP9 GND GP10 GP11 GP12 GP13 GND GP14 GP15"), "left", "edge", () => "", { tagged: true }),
    column(80, 10, list("VBUS VSYS GND 3V3_EN 3V3 AREF GP28 AGND GP27 GP26 RUN GP22 GND GP21 GP20 GP19 GP18 GND GP17 GP16"), "right", "edge", () => "", { tagged: true }),
  ], gp, {
    fixed: [led(25, 22.5, 25.5)], serial: 0, network: true,
    demos: [{ name: "Blink", file: "blink-pico.bin" }, ...sketches("pico", "uf2")],
  }),
  // ---- Tier 3 boards ----
  board("microbit", "BBC micro:bit V2 (nRF52833)", "nrf52833", [204, 162], microbitArt(), [
    line(30, 145, ["P0", "P1", "P2", "3V3", "GND"], "down", "ring", () => "", { pitch: 36, tagged: true }),
    line(146, 12, ["SCL", "SDA", "TX", "RX"], "up", "pads", undefined, { size: 3.1 }),
  ], mapPad({ P0: 2, P1: 3, P2: 4, SCL: 26, SDA: 32, TX: 6, RX: 40 }), {
    fixed: [
      {
        part: { id: "mb-matrix", type: "microbit-matrix", x: 67, y: 34 },
        pins: { R0: "#21", R1: "#22", R2: "#15", R3: "#24", R4: "#19", C0: "#28", C1: "#11", C2: "#31", C3: "#37", C4: "#30" },
      },
      boardBtn("btn-a", 14, 28, 82, ""),
      boardBtn("btn-b", 23, 176, 82, ""),
      { part: { id: "mb-spk", type: "cyd-speaker", x: 16, y: 98 }, pins: { IN: "#0", GND: "GND" } },
    ],
    demos: [],
  }),
  board("esp32cam", "ESP32-CAM (AI-Thinker OV2640)", "esp32", [120, 166], esp32camArt(), [
    column(10, 40, list("5V GND IO12 IO13 IO15 IO14 IO2 IO4"), "left", "pads", io, { along: true, size: 3.5 }),
    column(110, 40, list("3V3 IO16 IO0 GND 3V3 RX TX GND"), "right", "pads", io, { along: true, size: 3.5 }),
  ], espPad({ TX: 1, RX: 3 }), {
    fixed: [
      { part: { id: "cam-sd", type: "cyd-sdcard", x: 30, y: 28 }, pins: { VCC: "3V3", GND: "GND", CS: "#13", SCK: "#14", MISO: "#2", MOSI: "#15" } },
      led(4, 83, 40, "#fff4b8"), // High-brightness flash LED on IO4 inside reflector
      {
        part: { id: "cam-ov2640", type: "ov2640-cam", x: 44, y: 62 },
        pins: { VCC: "3V3", GND: "GND", SIOD: "#26", SIOC: "#27", VSYNC: "#25", HREF: "#23", PCLK: "#22", XCLK: "#0" },
      },
    ],
    demos: demos("esp32", "bin"),
  }),
  board("xiao-esp32s3-sense", "Seeed XIAO ESP32-S3 Sense", "esp32s3", [84, 118], xiaoSenseArt(), [
    column(10, 22, list("D0 D1 D2 D3 D4 D5 D6"), "left", "edge", undefined, { along: true, size: 3.4 }),
    column(74, 22, list("5V GND 3V3 D10 D9 D8 D7"), "right", "edge", undefined, { along: true, size: 3.4 }),
  ], mapPad({ D0: 1, D1: 2, D2: 3, D3: 4, D4: 5, D5: 6, D6: 43, D7: 44, D8: 7, D9: 8, D10: 9 }), {
    fixed: [
      led(21, 56, 29, "#f5a623", true),
      {
        part: { id: "sense-cam", type: "ov2640-cam", x: 26, y: 39 },
        pins: { VCC: "3V3", GND: "GND", SIOD: "#40", SIOC: "#39", VSYNC: "#38", HREF: "#47", PCLK: "#13", XCLK: "#10" },
      },
      { part: { id: "sense-sd", type: "cyd-sdcard", x: 25, y: 76 }, pins: { VCC: "3V3", GND: "GND", CS: "#21", SCK: "#7", MISO: "#8", MOSI: "#9" } },
    ],
    demos: demos("esp32s3", "bin"),
  }),
];

/**
 * No board: only the circuit. An idle AVR keeps the time, so batteries, chips
 * and meters run as they do beside a board. It has no pins and is not drawn.
 */
export const NO_BOARD: BoardDef = { id: "none", name: "No board (circuit only)", chip: "atmega328p", width: 0, height: 0, svg: "", pins: [], fixed: [], serial: 0, demos: [], network: false };
defs.push(NO_BOARD);
/** Firmware for the idle AVR: `rjmp .`, forever. */
export const IDLE_HEX = ":02000000FFCF30\n:00000001FF\n";

const BUILTIN_BOARDS = new Set(defs.map((b) => b.id));

export const BOARDS: Record<string, BoardDef> = Object.fromEntries(defs.map((b) => [b.id, b]));
export const BOARD_LIST: BoardDef[] = defs;

export function chipOf(b: BoardDef): ChipDef {
  return CHIPS[b.chip];
}

/** Register a custom board definition at runtime. Built-in boards cannot be overwritten. */
export function registerBoard(def: BoardDef): void {
  if (!def.id || !/^[a-z0-9][a-z0-9_-]*$/i.test(def.id)) {
    throw new Error(`invalid board id "${def.id}"`);
  }
  if (BUILTIN_BOARDS.has(def.id)) {
    throw new Error(`cannot overwrite built-in board "${def.id}"`);
  }
  if (!CHIPS[def.chip]) {
    throw new Error(`board "${def.id}" references unknown chip "${def.chip}"`);
  }
  const entry: BoardDef = { ...def, custom: true };
  BOARDS[entry.id] = entry;
  const idx = BOARD_LIST.findIndex((b) => b.id === entry.id);
  if (idx >= 0) {
    BOARD_LIST[idx] = entry;
  } else {
    const noneIdx = BOARD_LIST.findIndex((b) => b.id === NO_BOARD.id);
    if (noneIdx >= 0) BOARD_LIST.splice(noneIdx, 0, entry);
    else BOARD_LIST.push(entry);
  }
}

/** Remove a previously registered custom board. Returns false for built-in or unknown ids. */
export function unregisterBoard(id: string): boolean {
  if (BUILTIN_BOARDS.has(id) || !(id in BOARDS)) return false;
  delete BOARDS[id];
  const idx = BOARD_LIST.findIndex((b) => b.id === id);
  if (idx >= 0) BOARD_LIST.splice(idx, 1);
  return true;
}
