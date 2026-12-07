// How the parts look, drawn to scale: ten units are 2.54 mm. What each is
// modelled on is in .claude/skills/real-part/references. Behaviour is with the
// parts; what it moves or colours has an id here.

import type { PartPin } from "../parts.ts";

export interface Look {
  width: number;
  height: number;
  pins: PartPin[];
  svg: string;
  /** The drawing shows where the pins are. */
  marked?: boolean;
}

// ---- pieces ----

const f = (v: number) => Math.round(v * 100) / 100;
const rect = (x: number, y: number, w: number, h: number, fill: string, rx = 0, more = "") =>
  `<rect x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" fill="${fill}"${rx ? ` rx="${rx}"` : ""}${more ? ` ${more}` : ""}/>`;
const circle = (x: number, y: number, r: number, fill: string, more = "") => `<circle cx="${f(x)}" cy="${f(y)}" r="${f(r)}" fill="${fill}"${more ? ` ${more}` : ""}/>`;
const path = (d: string, fill = "none", more = "") => `<path d="${d}" fill="${fill}"${more ? ` ${more}` : ""}/>`;
const text = (x: number, y: number, t: string, size = 4.5, fill = "#eef2f5", more = "") => `<text x="${f(x)}" y="${f(y)}" font-size="${size}" text-anchor="middle" fill="${fill}"${more ? ` ${more}` : ""}>${t}</text>`;
const turned = (x: number, y: number, t: string, size = 4.5, fill = "#eef2f5", anchor = "middle") => `<text transform="translate(${f(x)} ${f(y)}) rotate(-90)" font-size="${size}" text-anchor="${anchor}" fill="${fill}">${t}</text>`;
/** Moves what behaviour turns about a point to where it is drawn. */
const moved = (dx: number, dy: number, inner: string, scale = 1) => `<g transform="translate(${f(dx)} ${f(dy)})${scale === 1 ? "" : ` scale(${scale})`}">${inner}</g>`;
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

const METAL = "#c3c8cd";
const LEAD = "#a9afb5";
const PAD = "#d8c27a";
const CHIP = "#2b2f34";
const HOLE = "#23262a";
const BLUE = "#17468f";

const kind = (n: string) => (/^(VCC|VDD|VIN|5V|3V3|V\+|VS)$/.test(n) ? { kind: "vcc" as const } : /^(GND|VSS)$/.test(n) ? { kind: "gnd" as const } : {});
/** Pins in a line; an empty name leaves a place free. */
const line = (names: string, x: number, y: number, dx = 10, dy = 0): PartPin[] =>
  names.split(" ").flatMap((name, i) => (name === "." ? [] : [{ name, x: x + i * dx, y: y + i * dy, ...kind(name) }]));
/** Leads of parts that stand on their legs. */
const leads = (from: [number, number][], to: [number, number][]) => path(from.map(([x, y], i) => `M${x} ${y}L${f((x * 0.5 + to[i][0] * 0.5))} ${y + 8}L${to[i][0]} ${y + 12}V${to[i][1]}`).join(""), "none", `stroke="${LEAD}" stroke-width="2"`);
const straight = (xs: number[], y0: number, y1: number) => path(xs.map((x) => `M${x} ${y0}V${y1}`).join(""), "none", `stroke="${LEAD}" stroke-width="2"`);

const pcb = (x: number, y: number, w: number, h: number, color: string, holes: [number, number][] = [], r = 5) =>
  rect(x, y, w, h, color, 2, `stroke="#0004"`) + holes.map(([a, b]) => circle(a, b, r + 1.6, PAD) + circle(a, b, r, HOLE)).join("");
/** Through-hole pads with what is printed beside them: above (-), below (+) or to the side. */
const pads = (pins: PartPin[], dx: number, dy: number, size = 4, names: Record<string, string> = {}) =>
  pins.map((p) => {
    const t = names[p.name] ?? p.name;
    // Long names get smaller letters: there are ten units for each.
    const small = Math.min(size, 9.2 / (t.length * 0.68));
    const label = !t ? "" : dx ? `<text x="${p.x + dx}" y="${p.y + size * 0.36}" font-size="${size}" text-anchor="${dx > 0 ? "start" : "end"}" fill="#eef2f5">${t}</text>` : text(p.x, p.y + dy + (dy > 0 ? size * 0.4 : 0), t, f(small));
    return pad(p.x, p.y) + label;
  }).join("");
const pad = (x: number, y: number) => circle(x, y, 3.7, PAD) + circle(x, y, 1.9, HOLE);
/** A chip with legs on two sides (`v`: left and right). */
const soic = (x: number, y: number, w: number, h: number, n: number, name = "", v = false) => {
  const step = (v ? h : w) / n;
  return path(range(n).map((i) => (v ? `M${f(x - 3)} ${f(y + (i + 0.5) * step)}h${w + 6}` : `M${f(x + (i + 0.5) * step)} ${f(y - 3)}v${h + 6}`)).join(""), "none", `stroke="${METAL}" stroke-width="${f(step * 0.42)}"`) +
    rect(x, y, w, h, CHIP, 0.8) + circle(x + 2.5, y + h - 2.5, 0.9, "#666") + (name ? text(x + w / 2, y + h / 2 + 1.5, name, Math.min(4.5, (w * 1.5) / name.length), "#a8b0b8") : "");
};
const smd = (x: number, y: number, w = 8, h = 4, fill = "#b69a6f") => rect(x - w / 2, y - h / 2, w, h, METAL, 0.3) + (w >= h ? rect(x - w / 4, y - h / 2, w / 2, h, fill) : rect(x - w / 2, y - h / 4, w, h / 2, fill));
const smds = (list: [number, number][]) => list.map(([x, y]) => smd(x, y)).join("");
const trimmer = (x: number, y: number) => rect(x - 13, y - 13, 26, 26, "#2468b8", 1) + circle(x, y, 9, "#e8eaec") + path(`M${x - 6} ${y}h12M${x} ${y - 6}v12`, "none", `stroke="#8a9096" stroke-width="2"`);
const terminal = (x: number, y: number, n: number, v = false, color = "#2468b8") => rect(x - 10, y - 15, v ? 30 : n * 20, v ? n * 20 + 10 : 30, color, 1) + range(n).map((i) => (v ? circle(x + 5, y + i * 20, 6.5, METAL) + path(`M${x} ${y + i * 20}h10`, "none", `stroke="#777" stroke-width="1.6"`) : circle(x + i * 20, y, 6.5, METAL) + path(`M${x + i * 20 - 5} ${y}h10`, "none", `stroke="#777" stroke-width="1.6"`))).join("");
const led = (id: string, x: number, y: number, w = 8, h = 5, off = "#311") => rect(x - w / 2, y - h / 2, w, h, METAL, 0.4) + `<rect id="${id}" x="${f(x - w / 4)}" y="${f(y - h / 2)}" width="${f(w / 2)}" height="${h}" fill="${off}"/>`;
const lit = (x: number, y: number, fill: string) => smd(x, y, 8, 5, fill);
const screen = (x: number, y: number, w: number, h: number) => `<image id="px" x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" style="image-rendering:pixelated"/>`;

/** A DIP, pin 1 at the bottom left. `bottom` and `top` from left to right; "." is a leg without a terminal. */
function dip(name: string, bottom: string, top: string, names: Record<string, string> = {}): Look {
  const n = bottom.split(" ").length;
  const w = n * 10 + 10;
  const pins = [...line(bottom, 10, 30), ...line(top, 10, 0)];
  const label = (p: PartPin) => names[p.name] ?? p.name;
  return {
    width: w, height: 30, pins,
    svg: path(range(n).map((i) => `M${10 + i * 10} 0V30`).join(""), "none", `stroke="${METAL}" stroke-width="4.5"`) + rect(5, 3.5, w - 10, 23, CHIP, 1) + path("M5 11a4 4 0 0 1 0 8z", "#14171a") + circle(11, 19.5, 1, "#777") +
      text(w / 2 + 2, 17, name, Math.min(6.5, ((w - 20) * 1.5) / name.length), "#c8ced4") + pins.map((p) => text(p.x, p.y ? 25.6 : 7.6, label(p), 2.9, "#9aa3ab")).join(""),
  };
}

/** TO-92 from its flat side. */
function to92(names: string, name: string): Look {
  return {
    width: 40, height: 50, pins: line(names, 10, 50),
    svg: leads([[15, 22], [20, 22], [25, 22]], [[10, 50], [20, 50], [30, 50]]) + path("M11 5q0-3 3-3h12q3 0 3 3v18H11z", "#222528") + path("M11 23h18v-3H11z", "#16181a") + text(20, 13, name, name.length > 4 ? 4 : 5, "#c8ced4"),
  };
}

/** The usual small analog sensor board: a comparator, a trimmer, four pins. */
function comparator(w: number, color: string, art: string, h = 126): string {
  const c = w / 2;
  return pcb(c - 27.5, 0, 55, h - 4, color, [[c, h - 35]], 5.5) + art + trimmer(c + 12, h - 62) + soic(c - 25, h - 70, 19, 16, 4, "LM393") + lit(c + 18, h - 35, "#8fd6a0") + led("led", c - 18, h - 35, 8, 5) + smds([[c - 16, h - 90], [c, h - 90], [c + 16, h - 90]]);
}

/** The red boards of sensor kits: a notch holds the sensor. */
function notched(art: string): Look {
  const pins = line("AO GND VCC DO", 15, 150);
  return { width: 60, height: 160, pins, svg: path("M0.5 18h15v22h29v-22h15v141h-59z", "#b3282d", `stroke="#0004"`) + circle(8, 24, 2, HOLE) + circle(52, 24, 2, HOLE) + circle(30, 124, 8, PAD) + circle(30, 124, 6, HOLE) + rect(4, 60, 18, 38, "#2468b8", 1) + circle(13, 64, 3, "#d8a24a") + soic(32, 72, 19, 16, 4, "LM393") + led("led", 48, 118, 8, 5) + lit(12, 118, "#8fd6a0") + smds([[46, 104], [12, 108]]) + art + pads(pins, 0, -6, 4, { AO: "A0", GND: "G", VCC: "+", DO: "D0" }) };
}
const ANALOG = { VCC: "VCC", GND: "GND", DO: "DO", AO: "AO" };

// ---- parts ----

const KEYS = [..."123A456B789C*0#D"];

const make: Record<string, () => Look> = {
  led: () => ({
    width: 30, height: 60, pins: [{ name: "A", x: 10, y: 60 }, { name: "K", x: 20, y: 60 }],
    svg: path("M10 60V48L11 44V36M20 60V36", "none", `stroke="${LEAD}" stroke-width="2"`) + circle(15, 17, 17, "#fff", `id="halo" opacity="0"`) +
      path("M5.2 33V12a9.8 9.8 0 0 1 19.6 0v21z", "#ff3b30", `id="lens" fill-opacity=".45" stroke="#0003" stroke-width=".6"`) + path("M3.6 33h22.8v4H3.6z", "#8889") + path("M10.5 33V20l4 3v10M19 33V19h-5l3 5v9", "none", `stroke="#0003" stroke-width="1.2"`) + path("M9 8q3-4 7-4", "none", `stroke="#fff8" stroke-width="1.5" stroke-linecap="round"`) + text(5, 46, "+", 6, "currentColor"),
  }),
  "rgb-led": () => ({
    width: 50, height: 60, pins: line("R K G B", 10, 60),
    svg: path("M10 60V48L17.5 42V36M20 60V48L22.5 43V36M30 60V48L27.5 43V36M40 60V48L32.5 42V36", "none", `stroke="${LEAD}" stroke-width="2"`) + circle(25, 17, 17, "#fff", `id="halo" opacity="0"`) +
      path("M15.2 33V12a9.8 9.8 0 0 1 19.6 0v21z", "#ddd", `id="lens" fill-opacity=".85" stroke="#8888" stroke-width=".6"`) + path("M13.6 33h22.8v4H13.6z", "#8889") + path("M19 8q3-4 7-4", "none", `stroke="#fff8" stroke-width="1.5" stroke-linecap="round"`) + text(6, 53, "R", 4.5, "currentColor") + text(34.5, 53, "G", 4.5, "currentColor") + text(44.5, 53, "B", 4.5, "currentColor"),
  }),
  resistor: () => ({
    width: 40, height: 20, pins: [{ name: "1", x: 0, y: 10 }, { name: "2", x: 40, y: 10 }],
    svg: path("M0 10H40", "none", `stroke="${LEAD}" stroke-width="2"`) + path("M7.5 10q0-5 3.5-5 2 0 3 1h12q1-1 3-1 3.5 0 3.5 5t-3.5 5q-2 0-3-1H14q-1 1-3 1-3.5 0-3.5-5z", "#d9bb8c") +
      path("M11.5 5.1v9.8", "none", `id="b0" stroke-width="2.2"`) + path("M16 6v8", "none", `id="b1" stroke-width="2.2"`) + path("M20.5 6v8", "none", `id="b2" stroke-width="2.2"`) + path("M28.5 5.1v9.8", "none", `stroke="#b8860b" stroke-width="2"`),
  }),
  button: () => ({
    width: 30, height: 30, pins: [{ name: "1a", x: 0, y: 5 }, { name: "1b", x: 30, y: 5 }, { name: "2a", x: 0, y: 25 }, { name: "2b", x: 30, y: 25 }],
    svg: path("M0 5H30M0 25H30", "none", `stroke="${LEAD}" stroke-width="2.5"`) + rect(3.2, 3.2, 23.6, 23.6, "#33373c", 1.5) + rect(4.6, 4.6, 20.8, 20.8, "#b9bec4", 1) + [[6.5, 6.5], [23.5, 6.5], [6.5, 23.5], [23.5, 23.5]].map(([x, y]) => circle(x, y, 1.3, "#555")).join("") + moved(3, 3, circle(20, 20, 11, "#25282c", `id="cap" data-control="press"`), 0.6),
  }),
  "slide-switch": () => ({
    width: 40, height: 30, pins: line("1 C 2", 10, 30),
    svg: straight([10, 20, 30], 20, 30) + rect(3.3, 6, 33.4, 14, METAL, 1, `data-control="on" stroke="#8d949b"`) + rect(13, 9.6, 14.2, 6.6, "#222") + moved(10, 6.4, rect(6, 7, 13, 12, "#e8eaec", 1, `id="knob" data-control="on"`), 0.5),
  }),
  potentiometer: () => ({
    width: 40, height: 60, pins: line("1 W 2", 10, 60),
    svg: straight([10, 20, 30], 46, 60) + rect(0.6, 0, 38.8, 47, "#4c5258", 2) + rect(3, 2, 34, 36, "#2f7d4f", 1.5) + circle(20, 20, 14, "#b9bec4") + circle(20, 20, 11.8, "#e3e6e9", `stroke="#8d949b" stroke-dasharray="1.5 1.2"`) + path("M20 20V9.5", "none", `id="mark" stroke="#33373c" stroke-width="2.5"`) + text(20, 44.5, "B10K", 4.5, "#ccd"),
  }),
  photoresistor: () => ({
    width: 30, height: 50, pins: line("1 2", 10, 50),
    svg: path("M10 50V34L8.3 28V20M20 50V34L21.7 28V20", "none", `stroke="${LEAD}" stroke-width="2"`) + `<ellipse cx="15" cy="13" rx="10.2" ry="8.6" fill="#e9dcc0" stroke="#b8a988"/>` + path("M8 8h3v10h3V8h3v10h3V8h2.5", "none", `stroke="#b5482f" stroke-width="1.4"`) + circle(7.5, 13, 1, "#888") + circle(22.5, 13, 1, "#888"),
  }),
  thermistor: () => ({ width: 30, height: 50, pins: line("1 2", 10, 50), svg: path("M10 50V32L13 24V14M20 50V32L17 24V14", "none", `stroke="${LEAD}" stroke-width="1.5"`) + `<ellipse cx="15" cy="12" rx="6" ry="8" fill="#26292d"/>` + path("M13 7q1-2 3-2", "none", `stroke="#667" stroke-width="1"`) }),
  diode: () => ({ width: 40, height: 20, pins: [{ name: "A", x: 0, y: 10 }, { name: "K", x: 40, y: 10 }], svg: path("M0 10H40", "none", `stroke="${LEAD}" stroke-width="2"`) + rect(12, 6, 16, 8, "#d2691e", 2, `fill-opacity=".92"`) + rect(23, 6, 3, 8, "#16181a") }),
  buzzer: () => ({
    width: 50, height: 60, pins: [{ name: "+", x: 10, y: 60 }, { name: "-", x: 40, y: 60 }],
    svg: straight([10, 40], 40, 60) + circle(25, 24, 23.6, "#1c1e21", `stroke="#0006"`) + circle(25, 24, 19, "#24272b") + circle(25, 24, 4, "#555", `id="dot"`) + text(10, 40, "+", 8, "#fff"),
  }),
  max98357a: () => {
    const pins = line("LRC BCLK DIN GAIN SD GND VIN", 15, 114);
    const vuColors = ["#1c2d20", "#1c2d20", "#2f2c16", "#332216", "#331919"];
    const vuBars = vuColors.map((off, i) => rect(17 + i * 11.5, 68, 9, 4.5, off, 1, `id="vu${i + 1}"`)).join("");
    return {
      width: 90, height: 122, pins,
      svg: pcb(2, 4, 86, 114, "#4b2478", [[10, 12], [80, 12]], 3.4) +
        circle(45, 36, 23, "#1a1e24", `id="ring" stroke="#7c8794" stroke-width="2"`) +
        circle(45, 36, 17.5, "#252b34") +
        circle(45, 36, 10.5, "#171b20", `stroke="#3b4654" stroke-width="1"`) +
        circle(45, 36, 5.2, "#4b5563", `id="cone"`) +
        vuBars +
        soic(16, 78, 22, 13, 4, "98357A") +
        text(62, 85, "I2S 3W", 5, "#e9d5ff") +
        led("led", 76, 92) +
        pads(pins, 0, -6, 3.2, { BCLK: "BCK", GAIN: "GN" }),
    };
  },
  relay: () => ({
    width: 170, height: 70, pins: [...line("VCC GND IN", 10, 25, 0, 10), ...line("NC COM NO", 160, 15, 0, 20)],
    svg: pcb(0, 1.5, 170, 67, BLUE) + pads(line("VCC GND IN", 10, 25, 0, 10), 5.5, 0, 4) + rect(48, 4.5, 75.6, 61, "#2f6fd0", 1) + rect(51, 7.5, 69.6, 55, "#3b7de0") + text(86, 28, "SRD-05VDC-SL-C", 7, "#dfeaff") + text(86, 40, "10A 250VAC", 6, "#dfeaff") + text(86, 50, "5V coil", 6, "#dfeaff") +
      rect(140, 2, 28, 66, "#2468b8", 1) + [15, 35, 55].map((y) => circle(151, y, 6, METAL) + path(`M146 ${y}h10`, "none", `stroke="#777" stroke-width="1.6"`)).join("") + ["NC", "COM", "NO"].map((t, i) => turned(137, 15 + i * 20, t, 4.5)).join("") + lit(11, 10, "#8fd6a0") + led("led", 11, 59) + rect(34, 12, 10, 9, CHIP, 0.6) + smds([[38, 32], [38, 44], [38, 56]]) + rect(22, 6, 5, 11, "#c98a5a", 1),
  }),
  transistor: () => to92("C B E", "BC547"),
  pnp: () => to92("C B E", "BC557"),
  mosfet: () => ({
    width: 40, height: 90, pins: line("G D S", 10, 90),
    svg: path("M10 90V56M20 90V56M30 90V56", "none", `stroke="${LEAD}" stroke-width="2.5"`) + path("M10 62V56M20 62V56M30 62V56", "none", `stroke="${LEAD}" stroke-width="5"`) + path("M2 0H38L39.7 3V26H.3V3z", "#b9bec4") + circle(20, 11, 7, HOLE, `stroke="#8d949b"`) + rect(0.3, 25, 39.4, 34, "#222528", 1) + text(20, 41, "IRLZ44N", 6.5, "#c8ced4") + text(20, 50, "NMOS", 5, "#9aa3ab"),
  }),
  regulator: () => ({
    width: 40, height: 90, pins: line("IN GND OUT", 10, 90),
    svg: path("M10 90V56M20 90V56M30 90V56", "none", `stroke="${LEAD}" stroke-width="2.5"`) + path("M10 62V56M20 62V56M30 62V56", "none", `stroke="${LEAD}" stroke-width="5"`) + path("M2 0H38L39.7 3V26H.3V3z", "#b9bec4") + circle(20, 11, 7, HOLE, `stroke="#8d949b"`) + rect(0.3, 25, 39.4, 34, "#222528", 1) + text(20, 41, "L78{{volts}}", 6.5, "#c8ced4"),
  }),
  capacitor: () => ({
    width: 30, height: 60, pins: line("+ -", 10, 60),
    svg: straight([10, 20], 44, 60) + rect(2.6, 2, 24.8, 43, "#1d2f52", 3) + rect(20, 2, 5, 43, "#b9c4d6") + text(22.5, 12, "−", 5, "#1d2f52") + text(22.5, 26, "−", 5, "#1d2f52") + text(22.5, 40, "−", 5, "#1d2f52") + path("M2.6 5q12-5 24.8 0", "none", `stroke="#fff4"`) + `<text id="t" x="11.5" y="26" font-size="5.5" text-anchor="middle" fill="#fff">{{uf}}µ</text>`,
  }),
  inductor: () => ({
    width: 60, height: 30, pins: [{ name: "1", x: 0, y: 10 }, { name: "2", x: 60, y: 10 }],
    svg: path("M0 10H60", "none", `stroke="${LEAD}" stroke-width="2"`) + rect(8.3, 1, 43.4, 18, "#7fb08a", 8) + path("M19 2v16M26 2v16M33 2v16M42 2v16", "none", `stroke="#7b4b21" stroke-width="2.5"`) + text(30, 27, "{{mh}} mH", 6, "currentColor"),
  }),
  motor: () => ({
    width: 80, height: 100, pins: [{ name: "+", x: 20, y: 100 }, { name: "-", x: 60, y: 100 }],
    svg: straight([20, 60], 68, 100) + path("M13.6 10.4H66.4A39.5 39.5 0 0 1 66.4 69.6H13.6A39.5 39.5 0 0 1 13.6 10.4z", "#b9bec4", `stroke="#8d949b"`) + circle(40, 40, 19.7, "#e3e6e9", `stroke="#8d949b"`) + moved(15, 18, `<g id="rotor"><path d="M25 8V36M11 22H39" stroke="#555b61" stroke-width="4"/></g>`) + circle(40, 40, 4, "#33373c") + rect(23, 69.5, 34, 5.5, "#f1f1ee") + rect(16, 66, 8, 9, "#d8a24a") + rect(56, 66, 8, 9, "#d8a24a") + text(10, 94, "+", 8, "currentColor") + text(70, 94, "−", 8, "currentColor"),
  }),
  "dip-switch": () => ({
    width: 60, height: 40, pins: [1, 2, 3, 4].flatMap((n) => [{ name: `${n}a`, x: 5 + n * 10, y: 5 }, { name: `${n}b`, x: 5 + n * 10, y: 35 }]),
    svg: rect(5.7, 0.75, 48.6, 38.5, "#c0392b", 1.5) + turned(10.5, 20, "ON", 4, "#fff") + [1, 2, 3, 4].map((n) => rect(1.8 + n * 10, 11, 6.4, 18, "#7d1f15", 0.6, `data-control="s${n}"`) + `<g transform="translate(${n * 10} 3) scale(1 .6)">${rect(2.2, 26, 5.6, 9, "#fff", 0.8, `id="k${n}" data-control="s${n}"`)}</g>`).join(""),
  }),
  tilt: () => ({
    width: 30, height: 70, pins: line("1 2", 10, 70),
    svg: path("M10 70V46M20 70V46", "none", `stroke="${LEAD}" stroke-width="1.5"`) + rect(4.8, 2, 20.4, 46, "#c99a2e", 5, `data-control="closed"`) + rect(4.8, 40, 20.4, 8, "#1f2225", 1) + path("M9 6v30", "none", `stroke="#fff5" stroke-width="2"`) + circle(15, 12, 5, "#f2f3f4", `id="ball" pointer-events="none"`),
  }),
  "traffic-light": () => ({
    width: 84, height: 230, pins: line("G Y R GND", 27, 230),
    svg: straight([27, 37, 47, 57], 210, 230) + path("M16 0H68V150Q68 156 60 157L54 182H83V220H1V182H30L24 157Q16 156 16 150z", "#1c1e21", `stroke="#0004"`) + circle(12, 201, 5.5, HOLE) + circle(72, 201, 5.5, HOLE) + ["R", "Y", "G"].map((n, i) => circle(42, 27 + i * 48, 19, "#f3f4f5", `fill-opacity=".14"`) + circle(42, 27 + i * 48, 15.7, "#3a3d41") + circle(42, 27 + i * 48, 15.7, ["#ff3b30", "#ffcc00", "#34c759"][i], `id="${n}" opacity=".12"`) + path(`M34 ${20 + i * 48}q3-4 8-4`, "none", `stroke="#fff6" stroke-width="2"`)).join("") + pads(line("G Y R GND", 27, 212), 0, -6, 5),
  }),
  "led-bar": () => ({
    width: 110, height: 40, pins: range(10).flatMap((i) => [{ name: `A${i + 1}`, x: 10 + i * 10, y: 35 }, { name: `K${i + 1}`, x: 10 + i * 10, y: 5 }]),
    svg: rect(5, 0, 100, 40, "#26292d", 1) + range(10).map((i) => rect(7 + i * 10, 10, 6, 20, "#ff3b30", 0.5, `id="s${i + 1}" opacity=".15"`)).join(""),
  }),
  breadboard: () => {
    const rail = (i: number) => 25 + i * 10 + Math.floor(i / 5) * 10;
    const rows = range(30).flatMap((c) => [0, 1, 2, 3, 4].flatMap((r) => [{ name: `t${c + 1}${"abcde"[r]}`, x: 20 + c * 10, y: 55 + r * 10 }, { name: `b${c + 1}${"abcde"[r]}`, x: 20 + c * 10, y: 125 + r * 10 }]));
    const rails = range(25).flatMap((i) => [["n", 15], ["p", 25], ["m", 195], ["q", 205]].map(([n, y]) => ({ name: `${n}${i + 1}`, x: rail(i), y: y as number })));
    return {
      width: 330, height: 220, pins: [...rows, ...rails], marked: true,
      svg: rect(0, 0, 330, 220, "#f4f2ec", 3, `stroke="#c9c6bc"`) + path("M18 8H312M18 188H312", "none", `stroke="#3a6fd8" stroke-width="1.2"`) + path("M18 32H312M18 212H312", "none", `stroke="#d8443a" stroke-width="1.2"`) + rect(0, 105, 330, 10, "#ddd9cd") + path("M0 38H330M0 182H330", "none", `stroke="#d5d1c5"`) +
        [["+", 25, "#d8443a"], ["−", 15, "#3a6fd8"], ["−", 195, "#3a6fd8"], ["+", 205, "#d8443a"]].map(([t, y, c]) => text(10, (y as number) + 2.5, t as string, 8, c as string) + text(320, (y as number) + 2.5, t as string, 8, c as string)).join("") + [1, 5, 10, 15, 20, 25, 30].map((n) => text(10 + n * 10, 47, String(n), 5, "#888") + text(10 + n * 10, 177, String(n), 5, "#888")).join("") + [..."jihgf"].map((c, i) => text(9, 57 + i * 10, c, 5, "#888") + text(9, 127 + i * 10, "edcba"[i], 5, "#888")).join("") + path([...rows, ...rails].map((p) => `M${p.x - 2.6} ${p.y - 2.6}h5.2v5.2h-5.2z`).join(""), "#cfccc2") + path([...rows, ...rails].map((p) => `M${p.x - 1.8} ${p.y - 1.8}h3.6v3.6h-3.6z`).join(""), "#3a3a38"),
    };
  },

  ws2812: () => ({
    width: 200, height: 40, pins: [{ name: "GND", x: 5, y: 5, kind: "gnd" }, { name: "DIN", x: 5, y: 15 }, { name: "VDD", x: 5, y: 25, kind: "vcc" }, { name: "DOUT", x: 195, y: 15 }],
    svg: pcb(0, 0, 200, 40, "#1c1e21", [[55, 5.5], [145, 5.5]], 3.2) + [5, 15, 25, 35].map((y) => pad(5, y) + pad(195, y)).join("") + range(8).map((i) => rect(11.8 + i * 22.6, 15, 19.7, 19.7, "#f1f1ee", 1) + circle(21.65 + i * 22.6, 24.8, 8, "#bbb", `id="p${i}"`)).join(""),
  }),
  neoring: () => {
    const at = (deg: number, rr: number) => [f(88 + rr * Math.sin((deg * Math.PI) / 180)), f(88 - rr * Math.cos((deg * Math.PI) / 180))];
    const spots: [string, string, number][] = [["DOUT", "OUT", 11.25], ["GND", "G", 123.75], ["VDD", "V+", 213.75], ["DIN", "IN", 303.75]];
    const pins = spots.map(([name, , deg]) => ({ name, x: Math.round(at(deg, 81)[0]), y: Math.round(at(deg, 81)[1]), ...kind(name) }));
    return {
      width: 176, height: 176, pins,
      svg: circle(88, 88, 75, "none", `stroke="#1c1e21" stroke-width="25.5"`) + range(16).map((i) => { const [x, y] = at(i * 22.5, 75); return `<g transform="rotate(${i * 22.5} ${x} ${y})">${rect(x - 9.85, y - 9.85, 19.7, 19.7, "#f1f1ee", 1)}</g>` + circle(x, y, 8, "#bbb", `id="p${i}"`); }).join("") + [...spots.map((x) => x[2]), 146.25, 236.25].map((deg) => circle(at(deg, 81)[0], at(deg, 81)[1], 4, PAD)).join("") + spots.map(([, t, deg]) => text(at(deg, 69)[0], at(deg, 69)[1] + 1.5, t, 4.5)).join(""),
    };
  },
  neomatrix: () => ({
    width: 256, height: 256, pins: line("GND VDD DIN", 32, 226, 0, 10),
    svg: pcb(0, 0, 256, 256, "#1c1e21") + screen(0, 0, 256, 256) + path(range(9).map((i) => (i % 8 ? `M${i * 32} 0v256M0 ${i * 32}h256` : "")).join(""), "none", `stroke="#1c1e21" stroke-width="11"`) + path("M2.8 2.8h250.4v250.4H2.8z", "none", `stroke="#1c1e21" stroke-width="5.6"`) + path(range(64).map((i) => `M${7.2 + (i % 8) * 32} ${7.2 + (i >> 3) * 32}h17.6v17.6h-17.6z`).join(""), "none", `stroke="#f1f1ee" stroke-width="2.4"`) + line("GND VDD DIN", 32, 226, 0, 10).map((p, i) => pad(p.x, p.y) + pad(224, 10 + i * 10)).join(""),
  }),
  ssd1306: () => oledLook(108, 110, "#14335f", "GND VCC SCL SDA", [0.5, 20, 107, 73], [11, 28, 86, 43]),
  sh1106: () => oledLook(140, 132, "#14335f", "GND VCC SCL SDA", [1, 22, 138, 92], [12, 36, 116, 58]),
  lcd1602: () => lcdLook(16, 2, false),
  "lcd1602-i2c": () => lcdLook(16, 2, true),
  "lcd2004-i2c": () => lcdLook(20, 4, true),
  ili9341: () => {
    const pins = line("VCC GND CS RST DC MOSI SCK LED MISO", 19, 296);
    return { width: 168, height: 304, pins, svg: pcb(0, 0, 168, 304, "#b3282d", [[12, 12], [156, 12], [12, 277], [156, 277]], 6) + rect(0.5, 26, 167, 237, "#e9eaec", 1) + rect(8, 33, 152, 200, "#0c0d0f") + screen(12, 36.5, 144, 192) + path("M54 262h60v12H54z", "#c79a4b") + pads(pins, 0, -6, 4) + range(5).map((i) => pad(109 + i * 10, 296)).join("") + range(4).map((i) => pad(68 + i * 10, 8)).join("") };
  },
  "ili9341-touch": () => {
    const pins = line("VCC GND CS RST DC MOSI SCK LED MISO T_CLK T_CS T_DIN T_DO T_IRQ", 19, 296);
    return {
      width: 168, height: 304, pins,
      svg: pcb(0, 0, 168, 304, "#b3282d", [[12, 12], [156, 12], [12, 277], [156, 277]], 6)
        + rect(0.5, 26, 167, 237, "#e9eaec", 1)
        + rect(8, 33, 152, 200, "#0c0d0f")
        + screen(12, 36.5, 144, 192)
        + `<rect data-control="touchpad" x="12" y="36.5" width="144" height="192" fill="transparent" style="cursor:crosshair"/>`
        + `<circle id="tdot" cx="84" cy="132.5" r="4" fill="none" stroke="#ffeb3b" stroke-width="1.5" opacity="0" pointer-events="none"/>`
        + path("M54 262h60v12H54z", "#c79a4b")
        + text(84, 250, "2.8\" TFT + XPT2046 TOUCH", 4.6, "#444")
        + pads(pins, 0, -6, 3.3, { T_CLK: "TCLK", T_CS: "TCS", T_DIN: "TDIN", T_DO: "TDO", T_IRQ: "TIRQ" })
        + range(4).map((i) => pad(68 + i * 10, 8)).join(""),
    };
  },
  st7735: () => tftLook(136, 228, "#b3282d", 13, 36, 110, 138, 33, false),
  st7789: () => tftLook(110, 154, "#17233c", 9, 25, 92, 92, 20, true),
  "st7789-320": () => tftLook(144, 240, "#17233c", 12, 29, 120, 160, 37, true),
  pcd8544: () => {
    const pins = line("RST CE DC DIN CLK VCC LIGHT GND", 51, 160);
    return { width: 172, height: 170, pins, svg: pcb(0, 0, 172, 170, BLUE, [[9, 9], [163, 9], [9, 161], [163, 161]], 5) + rect(14, 22, 144, 112, "#d5d9dc", 2, `stroke="#8d949b"`) + rect(20, 28, 132, 96, "#7f9280", 1) + screen(26, 36, 120, 80) + pads(pins, 0, -6.5, 4, { LIGHT: "BL" }) + range(8).map((i) => pad(51 + i * 10, 11)).join("") };
  },
  tm1637: () => {
    const pins = line("CLK DIO VCC GND", 155, 32, 0, 10);
    return { width: 165, height: 95, pins, svg: pcb(0, 0, 165, 95, "#1b4fa0", [[8, 8], [157, 8], [8, 87], [157, 87]], 5) + rect(10, 20, 120, 55, "#26292d", 1) + range(4).map((d) => segmentsAt(`d${d}`, 17 + d * 28 + (d > 1 ? 3 : 0), 29, 1.15)).join("") + `<circle id="colonA" cx="71" cy="40" r="2.2" fill="#ff3b30" opacity=".12"/><circle id="colonB" cx="71" cy="55" r="2.2" fill="#ff3b30" opacity=".12"/>` + pads(pins, -5.5, 0, 4) };
  },
  "four-digit": () => {
    const pins = [...line("E D DP C G D4", 80, 70), ...line("D1 A F D2 D3 B", 80, 10)];
    return { width: 210, height: 80, pins, svg: rect(6, 2.5, 198, 75, "#26292d", 1) + pins.map((p) => circle(p.x, p.y, 3, "#4a4f55")).join("") + range(4).map((d) => segmentsAt(`d${d}`, 10 + d * 50, 12, 1.8) + `<circle id="d${d}DP" cx="${50 + d * 50}" cy="66" r="3" fill="#ff3b30" opacity=".12"/>`).join("") };
  },
  "seven-segment": () => ({
    width: 60, height: 80, pins: [...line("E D COM C DP", 10, 70), ...line("G F COM2 A B", 10, 10)],
    svg: rect(5, 2.5, 50, 75, "#d9dbdd", 1) + rect(7, 4.5, 46, 71, "#26292d", 1) + `<g transform="translate(13 14.5) scale(.9 .86)" fill="{{color}}"><path id="A" d="M4 0h24l-4 5H8z" opacity=".12"/><path id="B" d="M29 2v26l-5-4V6z" opacity=".12"/><path id="C" d="M29 32v26l-5-4V36z" opacity=".12"/><path id="D" d="M4 60h24l-4-5H8z" opacity=".12"/><path id="E" d="M3 32v26l5-4V36z" opacity=".12"/><path id="F" d="M3 2v26l5-4V6z" opacity=".12"/><path id="G" d="M5 30l4-3h14l4 3-4 3H9z" opacity=".12"/><circle id="DP" cx="35" cy="58" r="3" opacity=".12"/></g>`,
  }),
  max7219: () => {
    const pins = line("VCC GND DIN CS CLK", 5, 43, 0, 10);
    return { width: 146, height: 126, pins, svg: path(range(5).map((i) => `M5 ${43 + i * 10}H12M134 ${43 + i * 10}h10`).join(""), "none", `stroke="${PAD}" stroke-width="2.5"`) + rect(8, 37, 6, 52, "#1a1c1f") + rect(134, 37, 5, 52, "#1a1c1f") + rect(11, 0, 126, 126, "#1a1c1f", 1) + screen(12, 1, 124, 124) + path(range(9).map((i) => `M${12 + i * 15.5} 1v124M12 ${1 + i * 15.5}h124`).join(""), "none", `stroke="#1a1c1f" stroke-width="3"`) };
  },

  servo: () => ({
    width: 170, height: 60, pins: [{ name: "GND", x: 0, y: 20, kind: "gnd" }, { name: "V+", x: 0, y: 30, kind: "vcc" }, { name: "PWM", x: 0, y: 40 }],
    svg: path("M0 20H10Q26 20 30 24H60", "none", `stroke="#6b4a2b" stroke-width="4"`) + path("M0 30H60", "none", `stroke="#c8372d" stroke-width="4"`) + path("M0 40H10Q26 40 30 36H60", "none", `stroke="#e8962e" stroke-width="4"`) + rect(0, 14, 14, 32, "#2e3238", 1, `stroke="#555c63"`) + rect(41, 6, 127, 48, "#2f74d0", 2) + circle(49, 30, 4, HOLE) + circle(160, 30, 4, HOLE) + rect(60, 6, 89, 48, "#3b82e0", 2, `stroke="#1d54a3"`) + circle(125, 30, 23, "#4a90ea", `stroke="#1d54a3"`) + circle(103, 30, 12, "#4a90ea") + text(76, 33, "SG90", 8, "#e4efff") +
      moved(71, 0, `<g id="horn"><path d="M47 30A7 7 0 0 1 61 30L58 -20A4 4 0 0 1 50 -20z" fill="#f4f5f6" stroke="#b9bec4" stroke-width=".8"/><circle cx="54" cy="-15" r="1.2" fill="#b9bec4"/><circle cx="54" cy="-8" r="1.2" fill="#b9bec4"/><circle cx="54" cy="-1" r="1.2" fill="#b9bec4"/></g>`) + circle(125, 30, 3.5, "#9aa0a6"),
  }),
  stepper: () => {
    const pins = [...line("IN1 IN2 IN3 IN4", 14, 30, 0, 10), ...line("GND VCC", 42, 112)];
    return {
      width: 310, height: 166, pins,
      svg: path("M92 45C140 45 140 70 180 72M92 55C140 55 140 76 180 78M92 65C140 65 140 83 180 83M92 75C140 75 140 89 180 89M92 85C140 85 140 95 180 95", "none", `stroke-width="3" stroke="#d98a2b"`) + pcb(0, 4, 138, 126, "#1f8a4c", [[10, 14], [128, 14], [10, 120], [128, 120]], 6) + [70, 80, 90].map((y, i) => pad(14, y) + `<text x="19.5" y="${y + 1.4}" font-size="4" fill="#eef2f5">IN${i + 5}</text>`).join("") + rect(40, 20, 25, 78, "#1a1c1f", 1) + path(range(8).map((i) => `M36 ${25 + i * 10}h4M65 ${25 + i * 10}h4`).join(""), "none", `stroke="${METAL}" stroke-width="4"`) + turned(55, 59, "ULN2003AN", 6, "#a8b0b8") + rect(78, 24, 22, 72, "#f1f1ee", 1) + rect(86, 30, 8, 60, "#d5d6d2") + ["A", "B", "C", "D"].map((t, i) => circle(119, 34 + i * 18, 7, "#f3f4f5", `stroke="#bbb"`) + text(107, 36 + i * 18, t, 5)).join("") + [84, 94, 104, 114].map((x) => rect(x - 2, 104, 4, 18, "#d9bb8c", 1.5)).join("") + pads(pins.slice(0, 4), 5.5, 0, 4) + pads(pins.slice(4), 0, -6, 4, { GND: "−", VCC: "+" }) + rect(57, 107, 16, 10, "#1a1c1f") +
        rect(224, 10, 28, 146, "#b9bec4", 14) + circle(238, 14, 8, HOLE) + circle(238, 152, 8, HOLE) + rect(171, 54.5, 40, 57, "#2f74d0", 2) + circle(238, 83, 55, "#c9cdd1", `stroke="#8d949b"`) + circle(238, 83, 48, "#d4d8db") + circle(269, 83, 17.7, "#c3c8cd", `stroke="#8d949b"`) + moved(224, 55, `<g id="shaft"><path d="M43 28V4h4v24z" fill="#d4a017"/></g><circle cx="45" cy="28" r="9.8" fill="#d9b24a"/>`) + text(216, 87, "28BYJ-48", 7, "#70767c"),
    };
  },
  "hc-sr04": () => {
    const pins = line("VCC TRIG ECHO GND", 75, 72);
    return { width: 180, height: 80, pins, svg: pcb(1, 0, 178, 80, BLUE, [[7, 6], [173, 6], [7, 74], [173, 74]], 3) + [39, 141].map((x) => circle(x, 37, 31.5, "#c3c8cd", `stroke="#8d949b"`) + circle(x, 37, 26, "#9aa0a6") + circle(x, 37, 22, "#3a3e43") + path(range(7).map((i) => `M${x - 20} ${22 + i * 5}h40M${x - 15 + i * 5} 17v40`).join(""), "none", `stroke="#555b61" stroke-width=".8"`)).join("") + crystal(77, 8, 26, 11) + pads(pins, 0, -6, 3.8, { VCC: "Vcc", TRIG: "Trig", ECHO: "Echo", GND: "Gnd" }) + text(18, 76, "T", 6) + text(162, 76, "R", 6) + text(90, 46, "HC-SR04", 6) };
  },
  dht22: () => dhtLook(59, 79, "#f2f2ee", "#c9c9c4", 20, 70),
  dht11: () => dhtLook(47, 61, "#3a8fd8", "#2a6fae", 0, 50),
  ds18b20: () => to92("GND DQ VCC", "18B20"),
  tmp36: () => to92("VCC OUT GND", "{{model}}"),
  pir: () => {
    const pins = line("GND OUT VCC", 60, 90);
    return { width: 140, height: 96, pins, svg: pcb(7, 0, 126, 95, "#1f8a4c", [[15, 44], [125, 44]], 4) + rect(26, 1, 88, 84, "#f1f2f0", 4) + circle(70, 43, 42, "#fafaf8", `data-control="motion" stroke="#d5d6d2"`) + path("M38 23q32-22 64 0M31 38q39-20 78 0M31 53q39-15 78 0M38 68q32-10 64 0M55 8l-7 66M70 2v82M85 8l7 66", "none", `stroke="#dcdcd8" stroke-width="1.5" pointer-events="none"`) + pins.map((p) => pad(p.x, p.y)).join("") };
  },
  mpu6050: () => {
    const pins = line("VCC GND SCL SDA . . AD0 INT", 10, 57);
    return { width: 90, height: 66, pins, svg: pcb(3.5, 0, 83, 66, BLUE, [[13, 9], [77, 9]], 6) + pads(pins, 0, -5.5, 3.6) + pad(50, 57) + pad(60, 57) + text(50, 51.5, "XDA", 3.6) + text(60, 51.5, "XCL", 3.6) + rect(37, 20, 16, 16, CHIP, 0.6) + text(45, 30, "6050", 5, "#a8b0b8") + rect(62, 22, 11, 8, CHIP, 0.5) + lit(24, 24, "#8fd6a0") + smds([[26, 36], [64, 38], [32, 14], [58, 14]]) + text(45, 11, "GY-521", 5) };
  },
  ds1307: () => {
    const pins = line(". GND VCC SDA SCL", 24, 98);
    return { width: 108, height: 106, pins, svg: pcb(0, 0, 108, 106, BLUE, [[9, 9], [9, 97]], 5.5) + pads(pins, 0, -5.5, 3.8) + [["BAT", 24], ["DS", 74], ["SQ", 84]].map(([t, x]) => pad(x as number, 98) + text(x as number, 92.5, t as string, 3.8)).join("") + [["GND", 34], ["VCC", 44], ["SDA", 54], ["SCL", 64], ["DS", 74]].map(([t, x]) => pad(x as number, 8) + text(x as number, 16.5, t as string, 3.8)).join("") + soic(30, 30, 20, 16, 4, "DS1307") + soic(34, 62, 20, 16, 4, "24C32") + crystal(66, 46, 30, 12, "32.768") + [72, 82, 92].map((x) => pad(x, 28)).join("") + smds([[20, 56], [20, 64], [66, 70], [78, 70]]) };
  },
  ds3231: () => {
    const pins = line("SQW SCL SDA VCC GND", 10, 34, 0, 10);
    return { width: 150, height: 88, pins, svg: pcb(0, 0, 150, 88, BLUE, [[140, 10], [140, 78], [10, 10]], 5) + pad(10, 24) + `<text x="15.5" y="25.5" font-size="4" fill="#eef2f5">32K</text>` + pads(pins, 5.5, 0, 4) + soic(44, 28, 41, 30, 8, "DS3231SN") + soic(100, 34, 20, 16, 4, "24C32") + [0, 1, 2].map((i) => pad(102 + i * 10, 66)).join("") + text(112, 77, "A0 A1 A2", 4) + lit(60, 72, "#e06b5f") + smds([[44, 72], [78, 72], [60, 14], [78, 14]]) + text(112, 16, "ZS-042", 5) };
  },
  eeprom: () => dip("24C256", ". . . GND", "VCC . SCL SDA", {}),
  keypad: () => ({
    width: 272, height: 350, pins: "R1 R2 R3 R4 C1 C2 C3 C4".split(" ").map((name, i) => ({ name, x: 101 + i * 10, y: 350 })),
    svg: rect(95, 298, 82, 40, "#e7e8ea") + path(range(8).map((i) => `M${101 + i * 10} 298v52`).join(""), "none", `stroke="#b9bec4" stroke-width="2"`) + rect(95, 332, 82, 14, "#1a1c1f") + rect(0, 0, 272, 300, "#26292d", 5) + rect(6, 6, 260, 288, "#1b1d20", 4) + KEYS.map((k, i) => { const [x, y] = [14 + (i % 4) * 63, 14 + (i >> 2) * 70]; return rect(x, y, 55, 62, i % 4 === 3 || "*#".includes(k) ? "#c0392b" : "#2f6fd0", 6, `data-control="k${k}"`) + text(x + 27.5, y + 40, k, 24, "#fff", `pointer-events="none"`); }).join(""),
  }),
  encoder: () => {
    const pins = line("GND VCC SW DT CLK", 20, 110);
    return { width: 80, height: 120, pins, svg: pcb(4, 0, 72, 120, "#1c1e21", [[11, 14], [11, 92]], 5) + rect(17, 18, 49, 49, "#c3c8cd", 2, `stroke="#8d949b"`) + circle(41, 42, 24, "#e3e6e9", `stroke="#8d949b"`) + moved(11, 18, `<circle cx="30" cy="24" r="15" fill="#9aa0a6"/><g id="knob"><path d="M30 10v10" stroke="#33373c" stroke-width="3"/></g><circle data-control="press" cx="30" cy="24" r="8" fill="#b9bec4"/>`) + path("M6 42l9-7v14z", "#fc3", `data-control="ccw"`) + path("M76 42l-9-7v14z", "#fc3", `data-control="cw"`) + smds([[40, 82], [52, 82], [64, 82]]) + pads(pins, 0, -6, 4, { VCC: "+" }) };
  },
  joystick: () => {
    const pins = line("GND VCC VRX VRY SW", 30, 125);
    return { width: 100, height: 135, pins, svg: pcb(0, 0, 100, 135, "#1c1e21", [[9, 9], [91, 9], [9, 108], [91, 108]], 5.5) + rect(14, 14, 72, 82, "#33373c", 3) + circle(50, 54, 36, "#23262a", `stroke="#44494f" stroke-width="2"`) + moved(20, 24, `<circle id="stick" data-control="press" cx="30" cy="30" r="22" fill="#5a6067"/>`) + pads(pins, 0, -6, 3.8, { VCC: "+5V" }) };
  },
  "74hc595": () => dip("74HC595", "QB QC QD QE QF QG QH GND", "VCC QA DS OE STCP SHCP MR Q7S", { STCP: "ST", SHCP: "SH", Q7S: "7S", VCC: "V", GND: "G" }),

  soil: () => {
    const pins = line("AO DO GND VCC", 15, 246);
    return { width: 160, height: 256, pins, svg: path("M30 132C30 60 60 18 112 18", "none", `stroke="#555" stroke-width="3"`) + moved(0, 130, comparator(60, BLUE, rect(22, 2, 16, 10, "#1a1c1f"), 126)) + pads(pins, 0, -6, 4, ANALOG) + path("M79 4H157V40H157V228L147 240L137 228V80H99V228L89 240L79 228z", "#1c1e21") + circle(88, 14, 5, HOLE) + circle(148, 14, 5, HOLE) + path("M85 226V60H92V226zM144 226V60H151V226z", PAD) + rect(108, 8, 20, 12, "#111") + text(118, 46, "YL-69", 7) };
  },
  mq2: () => {
    const pins = line("VCC GND DO AO", 25, 117);
    return { width: 80, height: 126, pins, svg: pcb(0, 0, 80, 126, BLUE, [[8, 8], [72, 8], [8, 118], [72, 118]], 4.5) + circle(40, 46, 39, "#c3c8cd", `stroke="#8d949b"`) + circle(40, 46, 31, "#9aa0a6") + path(range(11).map((i) => `M${15 + i * 5} 18v56M12 ${21 + i * 5}h56`).join(""), "none", `stroke="#6f757b" stroke-width="1"`) + text(40, 50, "MQ-2", 9, "#26292d") + led("led", 64, 98) + lit(16, 98, "#8fd6a0") + pads(pins, 0, -6, 4, ANALOG) };
  },
  flame: () => analogLook(BLUE, path("M30 -4v20", "none", `stroke="${LEAD}" stroke-width="6"`) + path("M20.2 10V-6a9.8 9.8 0 0 1 19.6 0V10z", "#15171a"), 16),
  sound: () => notched(circle(30, 30, 11.8, "#c3c8cd", `stroke="#8d949b"`) + circle(30, 30, 9.5, "#2a2d31")),
  microphone: () => {
    const pins = line("VCC GND AO DO", 19, 104);
    const vuColors = ["#1c2d20", "#1c2d20", "#2f2c16", "#332216", "#331919"];
    const vuBars = vuColors.map((off, i) => rect(11 + i * 9.5, 58, 7.5, 5, off, 1, `id="vu${i + 1}"`)).join("");
    return {
      width: 68, height: 112, pins,
      svg: pcb(2, 10, 64, 98, "#3b2366", [[10, 18], [58, 18]], 3.6) +
        circle(34, 28, 16, "#b8bec5", `id="ring" stroke="#7f8790" stroke-width="1.8"`) +
        circle(34, 28, 12.2, "#1f2328") +
        path("M26 24h16M25 28h18M26 32h16M30 20v16M34 19v18M38 20v16", "none", `stroke="#3b4048" stroke-width="0.9"`) +
        text(34, 52, "MAX4466", 5.2, "#d8d4f2") +
        vuBars +
        soic(12, 70, 18, 13, 4, "AMP") +
        trimmer(48, 76) +
        led("led", 34, 88) +
        pads(pins, 0, -6, 3.8, ANALOG),
    };
  },
  inmp441: () => {
    const pins = line("VDD GND SD WS SCK L/R", 15, 104);
    const vuColors = ["#1c2d20", "#1c2d20", "#2f2c16", "#332216", "#331919"];
    const vuBars = vuColors.map((off, i) => rect(12 + i * 11.5, 66, 9, 4.5, off, 1, `id="vu${i + 1}"`)).join("");
    return {
      width: 80, height: 112, pins,
      svg: pcb(2, 4, 76, 104, "#1e2229", [[10, 12], [70, 12]], 3.4) +
        circle(40, 34, 21, "#c8a951", `id="ring" stroke="#8a7435" stroke-width="1.8"`) +
        circle(40, 34, 15.5, "#23272e") +
        circle(40, 34, 4.5, "#111317", `stroke="#c8a951" stroke-width="1.2"`) +
        text(40, 61, "INMP441 I2S", 5, "#e5e7eb") +
        vuBars +
        led("led", 40, 82) +
        pads(pins, 0, -6, 3.4),
    };
  },
  hall: () => notched(path("M26 14v34M30 14v34M34 14v34", "none", `stroke="${LEAD}" stroke-width="1.5"`) + rect(22, 2, 16, 14, "#26292d")),
  rain: () => {
    const pins = line("AO DO GND VCC", 15, 206);
    return { width: 230, height: 220, pins, svg: path("M30 94C30 10 60 -6 150 6", "none", `stroke="#555" stroke-width="3"`) + moved(0, 90, comparator(60, BLUE, rect(22, 2, 16, 10, "#1a1c1f"), 126)) + pads(pins, 0, -6, 4, ANALOG) + pcb(72, 2, 157, 213, "#1c1e21", [[80, 10], [221, 10], [80, 207], [221, 207]], 5) + path(range(17).map((i) => `M${i % 2 ? 88 : 80} ${30 + i * 10}H${i % 2 ? 221 : 213}`).join("") + "M80 30V190M221 40V180", "none", `stroke="#c9ced3" stroke-width="4"`) + rect(140, 2, 20, 12, "#111") + text(105, 18, "FC-37", 6) };
  },
  touch: () => {
    const pins = line("GND IO VCC", 40, 90);
    return { width: 100, height: 98, pins, svg: pcb(3, 2, 94, 94, BLUE, [[12, 11], [88, 11], [12, 87], [88, 87]], 5) + circle(50, 40, 33, "#1d56ad", `data-control="touch" stroke="#dfe6ee" stroke-width="1.5"`) + circle(50, 40, 24, "none", `stroke="#dfe6ee" stroke-width="1" pointer-events="none"`) + text(50, 43, "TOUCH", 8, "#fff", `pointer-events="none"`) + rect(24, 78, 8, 6, CHIP, 0.5) + lit(72, 80, "#e06b5f") + pads(pins, 0, -6, 4, { IO: "SIG" }) };
  },
  obstacle: () => {
    const pins = line("OUT GND VCC", 20, 138);
    return { width: 60, height: 146, pins, svg: pcb(2.5, 20, 55, 126, BLUE, [[30, 116]], 5.5) + path("M14 30V20M22 30V20M38 30V20M46 30V20", "none", `stroke="${LEAD}" stroke-width="2"`) + path("M8.2 22V9a9.8 9.8 0 0 1 19.6 0v13z", "#e6eef2", `data-control="near" stroke="#9ab"`) + path("M32.2 22V9a9.8 9.8 0 0 1 19.6 0v13z", "#17191c", `data-control="near"`) + trimmer(42, 86) + soic(6, 80, 19, 16, 4, "LM393") + smds([[14, 48], [30, 48], [46, 48], [14, 58], [46, 58]]) + lit(48, 114, "#8fd6a0") + lit(12, 114, "#e06b5f") + pads(pins, 0, -6, 3.8) };
  },
  bmp280: () => bmeLook("#5a2d91", "BMP280"),
  bme280: () => bmeLook("#5a2d91", "BME280"),
  aht20: () => {
    const pins = line("SDA SCL GND VCC", 7, 56);
    return { width: 44, height: 64, pins, svg: pcb(0, 0, 44, 64, BLUE, [[33, 11]], 6.5) + rect(4, 5, 16, 15, METAL, 1) + rect(7, 8, 10, 9, "#8d949b", 0.6) + soic(28, 27, 11, 7, 2, "") + rect(10, 28, 10, 8, CHIP, 0.6) + smds([[12, 24]]) + pads(pins, 0, -5.5, 3.6, { VCC: "VIN" }) + text(22, 45, "AHT20", 4.5) };
  },
  sht31: () => {
    const pins = [...line("VCC GND SCL SDA", 5, 45), { name: "ADR", x: 35, y: 5 }];
    return { width: 40, height: 52, pins, svg: pcb(0, 0, 40, 52, "#5a2d91", [[10, 11]], 6) + pad(25, 5) + pad(35, 5) + text(25, 13.6, "AL", 3.2) + text(35, 13.6, "AD", 3.2) + rect(25, 16, 9, 9, CHIP, 0.6) + circle(29.5, 20.5, 2, "#6a7077") + text(16, 31, "SHT3X", 5) + pads(pins.slice(0, 4), 0, -5.5, 3.6, { VCC: "VIN" }) };
  },
  bh1750: () => i2cLook("ADDR SDA SCL GND VCC", BLUE, "GY-302", 56, 73, rect(22, 22, 12, 14, "#f2f2ee", 0.6, `stroke="#bbb"`) + rect(25, 25, 6, 8, "#33373c") + smds([[12, 36], [44, 36]]) + rect(38, 40, 9, 7, CHIP, 0.6), [[10, 10], [46, 10]]),
  ina219: () => {
    const pins = [...line("VCC GND SCL SDA", 25, 78), { name: "VIN-", x: 40, y: 12 }, { name: "VIN+", x: 60, y: 12 }];
    return { width: 100, height: 88, pins, svg: pcb(0, 0, 100, 88, BLUE, [[9, 10], [91, 10], [9, 78], [91, 78]], 5) + rect(29, 0, 42, 28, "#2468b8", 1) + circle(40, 12, 6.5, METAL) + circle(60, 12, 6.5, METAL) + text(40, 35, "VIN−", 4) + text(61, 35, "VIN+", 4) + rect(42, 40, 16, 10, "#2a2d31") + text(50, 46.5, "R100", 4, "#ddd") + soic(20, 46, 14, 14, 4, "219") + pads(pins.slice(0, 4), 0, -6, 4) + pad(65, 78) + pad(75, 78) + text(78, 60, "INA219", 5) };
  },
  ads1115: () => {
    const pins = line("VDD GND SCL SDA ADDR . A0 A1 A2 A3", 10, 60);
    return { width: 110, height: 68, pins, svg: pcb(0, 0, 110, 68, BLUE, [[9, 9], [101, 9]], 5) + rect(45, 16, 20, 20, CHIP, 0.8) + path(range(5).map((i) => `M41 ${18 + i * 4}h4M65 ${18 + i * 4}h4`).join(""), "none", `stroke="${METAL}" stroke-width="1.6"`) + text(55, 28, "ADS1115", 4, "#a8b0b8") + pads(pins, 0, -5.5, 3.6) + pad(60, 60) + turned(61.3, 55.5, "ALRT", 3.6, undefined, "start") + smds([[30, 24], [30, 32], [82, 24], [82, 32]]) };
  },
  tcs34725: () => {
    const pins = line("SDA SCL . GND VCC", 30, 71);
    return { width: 80, height: 80, pins, svg: pcb(0, 0, 80, 80, "#5a2d91", [[10, 10], [70, 10]], 5.5) + rect(36, 28, 14, 14, "#26292d", 1) + rect(38.5, 30.5, 9, 9, "#646464", 0, `id="seen"`) + rect(22, 30, 10, 10, "#f6f4da", 1) + rect(56, 46, 10, 7, CHIP, 0.6) + pads(pins, 0, -6, 4, { VCC: "VIN" }) + [["LED", 10], ["INT", 20], ["3V3", 50]].map(([t, x]) => pad(x as number, 71) + text(x as number, 65, t as string, 4)).join("") + text(40, 14, "TCS34725", 5) + smds([[20, 50], [34, 50], [62, 34]]) };
  },
  hmc5883: () => i2cLook("VCC GND SCL SDA DRDY", BLUE, "GY-271", 58, 54, circle(29, 14, 12, "#eef0f1", `stroke="#99a"`) + moved(-1, -3, `<path id="needle" d="M30 6l4 11h-8z" fill="#c0392b" transform="rotate(45 30 17)"/>`) + circle(29, 14, 1.5, "#333")),
  mlx90614: () => i2cLook("VCC GND SCL SDA", BLUE, "", 44, 67, rect(19.5, 8, 5, 8, "#b9bec4") + circle(22, 30, 16, "#c3c8cd", `stroke="#8d949b"`) + circle(22, 30, 10, "#6f757b") + circle(22, 30, 7, "#26292d"), [[7.5, 7.5], [36.5, 7.5]]),
  hx711: () => {
    const pins = line("GND DT SCK VCC", 142, 112, 0, 10);
    return { width: 320, height: 170, pins, svg: path("M60 54C40 80 -4 96 10 106M66 54C46 80 2 100 10 116", "none", `stroke="#c8372d" stroke-width="2"`) + rect(2, 4, 315, 50, "#c9cdd1", 2, `stroke="#8d949b"`) + [16, 36, 284, 304].map((x) => circle(x, 29, 7, HOLE, `stroke="#8d949b"`)).join("") + circle(146, 29, 11, HOLE, `stroke="#8d949b"`) + circle(174, 29, 11, HOLE, `stroke="#8d949b"`) + rect(146, 24, 28, 10, HOLE) + rect(60, 10, 70, 38, "#f5f5f2", 2) + text(230, 33, "5 kg", 9, "#70767c") + pcb(0, 84, 150, 83, "#1f8a4c", [[138, 94], [138, 157]], 5) + rect(58, 110, 18, 40, CHIP, 0.8) + path(range(8).map((i) => `M54 ${113 + i * 5}h4M76 ${113 + i * 5}h4`).join(""), "none", `stroke="${METAL}" stroke-width="2"`) + turned(69, 130, "HX711", 5, "#a8b0b8") + ["E+", "E−", "A−", "A+", "B−", "B+"].map((t, i) => pad(10, 102 + i * 10) + `<text x="15.5" y="${103.5 + i * 10}" font-size="4" fill="#eef2f5">${t}</text>`).join("") + pads(pins, -5.5, 0, 4) + smds([[96, 104], [96, 116], [108, 140], [40, 110], [40, 140]]) };
  },
  max6675: () => {
    const pins = line("GND VCC SCK CS SO", 15, 116);
    return { width: 70, height: 126, pins, svg: pcb(3.5, 0, 63, 126, BLUE, [[35, 52]], 6.5) + terminal(25, 15, 2, false, "#1f8a4c") + text(25, 37, "+", 6) + text(45, 37, "−", 6) + soic(25, 78, 20, 16, 4, "MAX6675") + smds([[14, 82], [56, 82]]) + pads(pins, 0, -6, 4) };
  },
  mcp3008: () => dip("MCP3008", "CH0 CH1 CH2 CH3 CH4 CH5 CH6 CH7", "VDD VREF AGND CLK DOUT DIN CS GND", { VDD: "V", VREF: "REF", AGND: "AG", DOUT: "DO", DIN: "DI", GND: "G" }),
  gps: () => {
    const pins = line("GND TX RX VCC", 35, 240);
    return { width: 100, height: 250, pins, svg: path("M50 100C50 112 28 110 28 126", "none", `stroke="#26292d" stroke-width="4"`) + rect(1, 2, 98, 98, "#c3c8cd", 1) + rect(3, 4, 94, 94, "#d8b98c", 2) + circle(50, 51, 4, "#b9bec4") + path("M8 8L20 8M8 8L8 20", "none", `stroke="#a88" stroke-width="1.5"`) + pcb(0, 112, 100, 138, BLUE, [[9, 121], [91, 121], [9, 241], [91, 241], [50, 122]], 6) + rect(20, 136, 60, 46, "#cdd1d5", 1.5, `stroke="#8f969c"`) + text(50, 162, "NEO-6M", 9, "#555c63") + circle(28, 126, 5, PAD) + circle(78, 214, 11, "#c9cdd1", `stroke="#8d949b"`) + `<circle id="led" cx="22" cy="206" r="3" fill="#311"/>` + soic(50, 194, 14, 10, 4, "") + pads(pins, 0, -6, 4) };
  },
  rfid: () => {
    const pins = line("SDA SCK MOSI MISO IRQ GND RST VCC", 43, 225);
    return { width: 156, height: 236, pins, svg: pcb(0, 0, 156, 236, BLUE, [[13, 60], [143, 60], [20, 206], [136, 206]], 6) + [0, 5, 10].map((d) => rect(24 + d, 10 + d, 108 - 2 * d, 118 - 2 * d, "none", 12, `stroke="#7fb0f0" stroke-width="1.8"`)).join("") + rect(36, 30, 84, 56, "#f2f2ee", 5, `id="card" data-control="card" opacity=".35"`) + text(78, 64, "CARD", 12, "#333", `pointer-events="none"`) + rect(64, 146, 22, 22, CHIP, 0.8) + text(75, 159, "RC522", 5, "#a8b0b8") + crystal(100, 150, 30, 13, "27.12") + smds([[40, 150], [40, 158], [40, 166], [50, 180], [90, 180]]) + lit(112, 180, "#e06b5f") + pads(pins, 0, -6, 4, { VCC: "3.3V" }) };
  },

  l298n: () => {
    const pins = [...line("VS GND", 40, 155, 20), ...line("ENA IN1 IN2 IN3 IN4 ENB", 95, 160), ...line("OUT1 OUT2", 12, 62, 0, 20), ...line("OUT4 OUT3", 160, 62, 0, 20)];
    return {
      width: 172, height: 172, pins,
      svg: pcb(0, 0, 172, 172, "#b3282d", [[10, 10], [162, 10], [10, 162], [162, 162]], 5) + rect(42, 4, 88, 62, "#1a1c1f", 1) + path(range(8).map((i) => `M${48 + i * 11} 4v46`).join(""), "none", `stroke="#33373c" stroke-width="5"`) + rect(47, 58, 78, 20, "#26292d", 1) + text(86, 71, "L298N", 8, "#a8b0b8") + path(range(8).map((i) => `M${52 + i * 10} 78v8`).join(""), "none", `stroke="${METAL}" stroke-width="3"`) +
        rect(0, 50, 28, 44, "#2468b8", 1) + rect(144, 50, 28, 44, "#2468b8", 1) + [62, 82].map((y) => circle(12, y, 6.5, METAL) + circle(160, y, 6.5, METAL)).join("") + [["OUT1", 36, 64], ["OUT2", 36, 84], ["OUT4", 136, 64], ["OUT3", 136, 84]].map(([t, x, y]) => text(x as number, y as number, t as string, 4)).join("") + rect(28, 142, 64, 30, "#2468b8", 1) + [40, 60, 80].map((x) => circle(x, 155, 6.5, METAL)).join("") + text(40, 139, "12V", 4) + text(60, 139, "GND", 4) + text(80, 139, "5V", 4) +
        [50, 122].map((x) => circle(x, 112, 14, "#26292d") + path(`M${x - 13} 108a14 14 0 0 1 8-9v26a14 14 0 0 1-8-9z`, "#b9bec4")).join("") + soic(76, 106, 22, 16, 4, "78M05") + lit(108, 136, "#e06b5f") + pads(pins.slice(2, 8), 0, -6, 3.8),
    };
  },
  drv8833: () => {
    const pins = [...line(". OUT1 OUT2 OUT3 OUT4", 6, 6, 0, 10), ...line("IN4 IN3 GND VCC IN2 IN1", 66, 6, 0, 10)];
    return { width: 72, height: 62, pins, svg: pcb(0, 0, 72, 62, "#1c1e21") + pads(pins.slice(0, 4), 5, 0, 3.2, { OUT1: "O1", OUT2: "O2", OUT3: "O3", OUT4: "O4" }) + pads(pins.slice(4), -5, 0, 3.2) + pad(6, 6) + pad(6, 56) + `<text x="11" y="7.2" font-size="3.2" fill="#eef2f5">EEP</text><text x="11" y="57.2" font-size="3.2" fill="#eef2f5">ULT</text>` + rect(27, 22, 18, 20, CHIP, 0.8, `stroke="#444" stroke-width=".5"`) + path(range(8).map((i) => `M24 ${24 + i * 2.3}h3M45 ${24 + i * 2.3}h3`).join(""), "none", `stroke="${METAL}" stroke-width="1.1"`) + turned(37.5, 32, "DRV8833", 3.6, "#a8b0b8") + lit(36, 10, "#8fd6a0") + rect(30, 49, 12, 8, "#c99a2e", 0.6) };
  },
  a4988: () => {
    const pins = [...line("EN MS1 MS2 MS3 RST SLP STEP DIR", 10, 45, 0, 10), ...line("VCC GND", 60, 105, 0, 10)];
    const spare = ["VMOT", "GND", "2B", "2A", "1A", "1B"];
    return {
      width: 265, height: 170, pins,
      svg: path("M62 65C80 65 82 76 96 76M62 75C80 75 82 82 96 82M62 85C80 85 82 88 96 88M62 95C80 95 82 94 96 94", "none", `stroke="#c8372d" stroke-width="2.5"`) + pcb(5, 40, 60, 80, "#b3282d") + pads(pins.slice(0, 8), 5, 0, 3.4) + pads(pins.slice(8), -5, 0, 3.4, { VCC: "VDD" }) + spare.map((t, i) => pad(60, 45 + i * 10) + `<text x="55" y="${46.2 + i * 10}" font-size="3.4" text-anchor="end" fill="#eef2f5">${t}</text>`).join("") + rect(27, 70, 18, 18, "#b9bec4", 1) + path("M30 70v18M34 70v18M38 70v18M42 70v18", "none", `stroke="#8d949b" stroke-width="1.5"`) + circle(36, 102, 6, "#c9cdd1") + path("M32 102h8", "none", `stroke="#777"`) +
        rect(94, 2, 166, 166, "#1c1e21", 16) + rect(99, 7, 156, 156, "#c3c8cd", 14) + [[116, 24], [238, 24], [116, 146], [238, 146]].map(([x, y]) => circle(x, y, 6, "#33373c")).join("") + circle(177, 85, 43, "#d9dcdf", `stroke="#8d949b"`) + moved(127, 50, `<g id="shaft"><path d="M50 35V9" stroke="#c0392b" stroke-width="4"/></g>`) + circle(177, 85, 9.8, "#8d949b") + rect(92, 70, 10, 30, "#f1f1ee", 1),
    };
  },
  pca9685: () => {
    const at = (i: number) => 46 + i * 10 + (i >> 2) * 8;
    // The red and black rows of each channel are V+ and GND, as on the board, so a servo plugs in with three wires.
    const pins = [...line("GND OE SCL SDA VCC", 10, 25, 0, 10), ...range(16).map((i) => ({ name: `CH${i}`, x: at(i), y: 70 })), ...range(6).map((i) => ({ name: `A${i}`, x: 172 + i * 10, y: 14 })),
      { name: "V+", x: 10, y: 75 },
      ...range(16).flatMap((i) => [{ name: `V+${i}`, tag: "V+", quiet: true, x: at(i), y: 80 }, { name: `GND${i}`, tag: "GND", quiet: true, x: at(i), y: 90 }])];
    const ch = pins.slice(5, 21);
    return {
      width: 246, height: 100, pins,
      svg: pcb(0, 0, 246, 100, BLUE, [[9, 8], [237, 8], [9, 92], [237, 92]], 5) + pads(pins.slice(0, 5), 5.5, 0, 4) + pad(10, 75) + `<text x="15.5" y="76.5" font-size="4" fill="#eef2f5">V+</text>` + ch.map((p) => rect(p.x - 4.5, 65.5, 9, 9, "#f0c92e") + rect(p.x - 4.5, 75.5, 9, 9, "#c8372d") + rect(p.x - 4.5, 85.5, 9, 9, "#1a1c1f") + [80, 90].map((y) => rect(p.x - 1.5, y - 1.5, 3, 3, PAD)).join("") + text(p.x, 62.5, p.name.slice(2), 4)).join("") +
        soic(101, 36, 42, 17, 14, "PCA9685") + terminal(66, 16, 2, false, "#1f8a4c") + pads(pins.slice(21, 27), 0, 6.5, 4) + circle(162, 34, 12, "#26292d", `stroke="#b9bec4" stroke-width="2"`) + lit(184, 50, "#8fd6a0"),
    };
  },
  mcp23017: () => dip("MCP23017", "PB0 PB1 PB2 PB3 PB4 PB5 PB6 PB7 VCC GND . SCL SDA .", "PA7 PA6 PA5 PA4 PA3 PA2 PA1 PA0 INTA INTB RST A2 A1 A0", { VCC: "V", GND: "G", INTA: "IA", INTB: "IB", RST: "R" }),
  pcf8574: () => dip("PCF8574", "A0 A1 A2 P0 P1 P2 P3 GND", "VCC SDA SCL INT P7 P6 P5 P4", { VCC: "V", GND: "G" }),
  "74hc165": () => dip("74HC165", "PL CP D4 D5 D6 D7 Q7N GND", "VCC CE D3 D2 D1 D0 DS Q7", { VCC: "V", GND: "G", Q7N: "/Q7" }),
  "4051": () => dip("CD4051", "Y4 Y6 Z Y7 Y5 E VEE GND", "VCC Y2 Y1 Y0 Y3 A B C", { VCC: "V", GND: "G" }),
  ne555: () => dip("NE555", "GND TRG OUT RST", "VCC DIS THR CTL", { VCC: "V", GND: "G" }),
  lm358: () => dip("LM358", "OUT1 IN1- IN1+ GND", "VCC OUT2 IN2- IN2+", { VCC: "V", GND: "G", OUT1: "O1", OUT2: "O2", "IN1-": "1−", "IN1+": "1+", "IN2-": "2−", "IN2+": "2+" }),
  w25q32: () => dip("25Q32", "CS DO . GND", "VCC . CLK DI", { VCC: "V", GND: "G", CLK: "CK" }),
  sdcard: () => {
    const pins = line("GND VCC MISO MOSI SCK CS", 22, 155);
    return { width: 95, height: 165, pins, svg: pcb(0, 0, 95, 165, BLUE, [[9, 9], [86, 9], [9, 156], [86, 156]], 5) + rect(19, 0, 57, 60, "#c9cdd1", 1.5, `stroke="#8d949b"`) + path("M26 -8H60L66 -2V46H26z", "#1b1d20", `stroke="#444"`) + text(46, 24, "microSD", 7, "#dfe3e6") + soic(22, 78, 22, 15, 3, "3V3") + soic(54, 78, 24, 16, 7, "125") + smds([[30, 118], [46, 118], [62, 118]]) + led("led", 78, 118) + pads(pins, 0, -6, 4) };
  },
  max30102: () => i2cLook("VIN SCL SDA INT GND", "#1e3a5f", "MAX30102", 62, 54, rect(17, 10, 28, 16, "#141619", 2, `stroke="#4b5563"`) + circle(25, 18, 3.5, "#ef4444", `id="led" opacity=".35"`) + circle(37, 18, 3.5, "#3b0764", `stroke="#7e22ce" stroke-width=".7"`)),
  vl53l0x: () => i2cLook("VIN GND SCL SDA XSHUT", "#5b21b6", "VL53L0X", 62, 54, rect(18, 10, 26, 14, "#18181b", 2, `stroke="#6b7280"`) + circle(25, 17, 2.8, "#0f172a", `stroke="#a855f7" stroke-width=".8"`) + circle(37, 17, 2.8, "#0f172a", `stroke="#a855f7" stroke-width=".8"`)),
  "lora-sx1278": () => {
    const pins = line("VCC GND MISO MOSI SCK NSS RST DIO0", 14, 92);
    return {
      width: 98, height: 102, pins,
      svg: pcb(0, 0, 98, 102, "#1f6f50", [[8, 8], [90, 8]], 4)
        + rect(18, 14, 62, 52, "#cfd4da", 2, `stroke="#8d949b" stroke-width="1"`)
        + text(49, 36, "SX1278", 7.5, "#222", `font-weight="700"`)
        + text(49, 46, "LoRa 433/915", 4.6, "#444")
        + circle(88, 22, 4, "#d4a948", `stroke="#7a5c1e" stroke-width="1"`)
        + text(88, 31, "ANT", 3.6, "#eef2f5")
        + led("tx", 10, 26) + led("rx", 10, 38)
        + pads(pins, 0, -7, 3.5),
    };
  },
  nrf24l01: () => {
    const pins = line("GND VCC CE CSN SCK MOSI MISO IRQ", 14, 82);
    return {
      width: 98, height: 92, pins,
      svg: pcb(0, 0, 98, 92, "#181b20", [[8, 8], [90, 8]], 4)
        + path("M16 14h66v12h-12v-6h-12v6h-12v-6h-12v6h-18z", "none", `stroke="#d4a948" stroke-width="2.2"`)
        + rect(30, 34, 24, 24, "#262a30", 1.5, `stroke="#555"`)
        + text(42, 47.5, "24L01", 4.5, "#ddd")
        + crystal(62, 38, 18, 10, "16M")
        + led("tx", 14, 42) + led("rx", 14, 52)
        + pads(pins, 0, -7, 3.5),
    };
  },
  mcp2515: () => {
    const spi = line("VCC GND CS SO SI SCK INT", 14, 86);
    const can = [
      { name: "CANH", x: 98, y: 26, tag: "H", info: "" },
      { name: "CANL", x: 98, y: 40, tag: "L", info: "" },
    ];
    const pins = [...spi, ...can];
    return {
      width: 106, height: 96, pins,
      svg: pcb(0, 0, 96, 96, "#1f4e8c", [[8, 8], [86, 8]], 4)
        + rect(18, 22, 30, 32, "#1b1d20", 1.5, `stroke="#444"`)
        + text(33, 40, "2515", 5.5, "#ddd")
        + rect(56, 26, 20, 22, "#1b1d20", 1.5, `stroke="#444"`)
        + text(66, 39, "TJA", 4.5, "#ddd")
        + crystal(22, 60, 22, 8, "8M")
        + rect(88, 18, 14, 28, "#2563eb", 2, `stroke="#1d4ed8"`)
        + led("tx", 62, 62) + led("rx", 74, 62)
        + pads(spi, 0, -7, 3.6),
    };
  },
  "ir-remote": () => {
    const keys: [string, string][] = [["CH-", "45"], ["CH", "46"], ["CH+", "47"], ["|&lt;&lt;", "44"], [">>|", "40"], [">||", "43"], ["-", "7"], ["+", "15"], ["EQ", "9"], ["0", "16"], ["100+", "19"], ["200+", "d"], ["1", "c"], ["2", "18"], ["3", "5e"], ["4", "8"], ["5", "1c"], ["6", "5a"], ["7", "42"], ["8", "52"], ["9", "4a"]];
    return {
      width: 240, height: 340, pins: line("OUT GND VCC", 195, 120),
      svg: rect(0, 0, 157, 338, "#26292d", 10) + rect(6, 6, 145, 326, "#8d9299", 8) + keys.map(([label, code], i) => { const [x, y] = [34 + (i % 3) * 44.5, 30 + Math.floor(i / 3) * 41]; return circle(x, y, 16, i < 3 ? "#c0392b" : i === 5 ? "#3f9d5a" : i < 5 ? "#58a6d6" : i === 8 ? "#7b4fa3" : i < 8 ? "#2f62b8" : "#1b1d20", `data-control="k${code}"`) + text(x, y + 3.5, label.replace(/>/g, "&gt;"), label.length > 3 && !label.includes("&") ? 8 : 10, "#fff", `pointer-events="none"`); }).join("") +
        path("M195 120V92M205 120V92M215 120V92", "none", `stroke="${LEAD}" stroke-width="2"`) + rect(193, 64, 24, 28, "#17191c", 1.5) + circle(205, 77, 10, "#2c3136", `stroke="#0006"`) + text(205, 60, "VS1838B", 5, "currentColor"),
    };
  },
};

function crystal(x: number, y: number, w: number, h: number, t = ""): string {
  return rect(x, y, w, h, "#c9cdd1", h / 2, `stroke="#8d949b" stroke-width=".8"`) + (t ? text(x + w / 2, y + h / 2 + 2, t, 4.5, "#777") : "");
}

/** Segments of a small digit, in the order of their bits. */
export const SEGMENTS: [string, string][] = [
  ["A", "M3 0h14l-3 3H6z"], ["B", "M18 1v13l-3-2V4z"], ["C", "M18 17v13l-3-3v-8z"], ["D", "M3 31h14l-3-3H6z"], ["E", "M2 17v13l3-3v-8z"], ["F", "M2 1v13l3-2V4z"], ["G", "M4 15.5l2-1.5h8l2 1.5-2 1.5H6z"],
];
function segmentsAt(id: string, x: number, y: number, scale: number): string {
  return `<g transform="translate(${f(x)} ${f(y)}) scale(${scale})" fill="#ff3b30">${SEGMENTS.map(([n, d]) => `<path id="${id}${n}" d="${d}" opacity=".12"/>`).join("")}</g>`;
}

function oledLook(w: number, h: number, color: string, names: string, glass: number[], px: number[]): Look {
  const pins = line(names, w / 2 - 15, 8);
  return { width: w, height: h, pins, svg: pcb(0, 0, w, h, color, [[9, 9], [w - 9, 9], [9, h - 9], [w - 9, h - 9]], 5.5) + rect(glass[0], glass[1], glass[2], glass[3], "#0b0c0e", 1) + rect(glass[0] + 22, glass[1] + glass[3] - 1, glass[2] - 44, 5, "#c79a4b") + screen(px[0], px[1], px[2], px[3]) + pads(pins, 0, 10, 4) };
}

function lcdLook(cols: number, rows: number, backpack: boolean): Look {
  const [w, h, vw, vh] = cols === 16 ? [315, 142, 254, 63] : [386, 236, 303, 99];
  const x = backpack ? 15 : 0;
  const names = backpack ? "GND VCC SDA SCL" : "VSS VDD V0 RS RW E D0 D1 D2 D3 D4 D5 D6 D7 A K";
  const pins = backpack ? line(names, 5, 30, 0, 10) : line(names, cols === 16 ? 30 : 40, 10);
  const [vx, vy] = [x + (w - vw) / 2, (h - vh) / 2];
  return {
    width: w + x, height: h, pins,
    svg: (backpack ? path("M5 30H20M5 40H20M5 50H20M5 60H20", "none", `stroke="${LEAD}" stroke-width="2.5"`) + rect(10, 25, 10, 40, "#1a1c1f") : "") + pcb(x, 0, w, h, "#1f7a43", [[x + 10, 10], [x + w - 10, 10], [x + 10, h - 10], [x + w - 10, h - 10]], 5.9) + rect(cols === 16 ? vx - 13 : x + 2.5, cols === 16 ? vy - 20 : vy - 28, cols === 16 ? vw + 26 : 381, cols === 16 ? vh + 40 : 155, "#1a1c1f", 1.5) + rect(vx - 4, vy - 4, vw + 8, vh + 8, "#546432") + screen(vx, vy, vw, vh) + path(`M${vx + 20} ${vy - 20}v-4h14v4M${vx + vw - 34} ${vy - 20}v-4h14v4M${vx + 20} ${vy + vh + 20}v4h14v-4M${vx + vw - 34} ${vy + vh + 20}v4h14v-4`, "#1a1c1f") +
      (backpack ? pins.map((p) => `<text x="${x + 8}" y="${p.y + 1.5}" font-size="4" fill="#e6f4ea">${p.name}</text>`).join("") + range(16).map((i) => pad(x + 45 + i * 10, 10)).join("") : pads(pins, 0, -5, 3.6)),
  };
}

function tftLook(w: number, h: number, color: string, sx: number, sy: number, sw: number, sh: number, x0: number, top: boolean): Look {
  const pins = line(top ? "GND VCC SCK SDA RST DC CS BL" : "VCC GND CS RST DC SDA SCK BL", x0, top ? 7 : h - 10);
  const c = top ? 9.5 : 12;
  return { width: w, height: h, pins, svg: pcb(0, 0, w, h, color, [[c, c], [w - c, c], [c, h - c], [w - c, h - c]], top ? 4 : 6) + rect(sx - 6, sy - 4, sw + 12, sh + 22, "#e9eaec", 1) + rect(sx - 3, sy - 2, sw + 6, sh + 6, "#0c0d0f") + screen(sx, sy, sw, sh) + pads(pins, 0, top ? 7.5 : -6, top ? 3.6 : 4, top ? {} : { DC: "A0", BL: "LED" }) + (top ? "" : range(4).map((i) => pad(53 + i * 10, 10)).join("")) };
}

function dhtLook(w: number, h: number, color: string, slot: string, tab: number, width: number): Look {
  const c = width / 2;
  const x = c - w / 2;
  const y = tab;
  const bottom = y + h;
  return {
    width, height: bottom + 36, pins: line("VCC DATA NC GND", c - 15, bottom + 36),
    svg: straight([c - 15, c - 5, c + 5, c + 15], bottom - 2, bottom + 36) + (tab ? path(`M${x} ${y + 4}V6Q${x} 0 ${x + 6} 0H${x + w - 6}Q${x + w} 0 ${x + w} 6V${y + 4}z`, color, `stroke="${slot}"`) + circle(c, 10, 6, HOLE, `stroke="${slot}"`) : "") + rect(x, y, w, h, color, 2, `stroke="${slot}"`) +
      [0, 1, 2, 3].map((r) => range(5).map((i) => rect(x + w * 0.12 + i * w * 0.155, y + h * 0.1 + r * h * 0.2, w * 0.11, h * 0.14, slot, 1)).join("")).join(""),
  };
}

function analogLook(color: string, art: string, top: number): Look {
  const pins = line("AO DO GND VCC", 15, top + 118);
  return { width: 60, height: top + 126, pins, svg: moved(0, top, comparator(60, color, art, 130)) + pads(pins, 0, -6, 4, ANALOG) };
}

function i2cLook(names: string, color: string, title: string, w: number, h: number, art: string, holes: [number, number][] = []): Look {
  const n = names.split(" ").length;
  const x0 = w / 2 - (n - 1) * 5;
  const pins = line(names, x0, h - 9);
  return { width: w, height: h, pins, svg: pcb(0, 0, w, h, color, holes, 4.5) + art + pads(pins, 0, -5.5, 3.8) + names.split(" ").map((t, i) => (t === "." ? pad(x0 + i * 10, h - 9) : "")).join("") + text(w / 2, h - 23, title, 5) };
}

function bmeLook(color: string, title: string): Look {
  return i2cLook("VCC GND SCL SDA . SDO", color, title, 60, 46, rect(25, 5, 10, 10, METAL, 0.8) + circle(28, 8, 1.2, "#33373c"), [[9, 10], [51, 10]]);
}

/** Size, pins and drawing of a part. */
// Parts with no room for names at their pins.
const TAGGED = new Set("transistor pnp mosfet regulator ds18b20 tmp36 dht11 dht22 pir servo keypad max7219 ws2812 ir-remote".split(" "));
const QUIET = new Set("led rgb-led resistor button slide-switch potentiometer photoresistor thermistor diode buzzer capacitor inductor dip-switch tilt led-bar neomatrix neoring four-digit seven-segment eeprom 74hc595 mcp3008 mcp23017 pcf8574 74hc165 4051 ne555 lm358 w25q32".split(" "));

export function look(type: string): Look {
  const m = make[type];
  if (!m) throw new Error(`no drawing of ${type}`);
  const l = m();
  // Where a pin is no pad, the end of its lead shows.
  const ends = l.marked ? [] : l.pins.filter((p) => !p.hidden && !l.svg.includes(`cx="${f(p.x)}" cy="${f(p.y)}" r="3.7"`));
  const pins = TAGGED.has(type) || QUIET.has(type) ? l.pins.map((p) => (p.hidden ? p : { ...p, tag: p.name.replace(/_\d$/, ""), ...(QUIET.has(type) ? { quiet: true } : {}) })) : l.pins;
  return { ...l, pins, marked: true, svg: l.svg + ends.map((p) => circle(p.x, p.y, 1.9, "#e3e6e9", `stroke="#4a5057" stroke-width=".6"`)).join("") };
}
