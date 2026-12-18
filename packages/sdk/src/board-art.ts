// How the boards look from above, drawn to scale: ten units are 2.54 mm.
// Where each measure comes from is in .claude/skills/real-part/references.

type Out = "left" | "right" | "up" | "down";

/** A row of header pins. */
export interface Strip {
  names: string[];
  x: number;
  y: number;
  /** Which way the row runs. */
  run: "down" | "right";
  /** The side of the board it is at, and so where wires leave. */
  out: Out;
  /** How the row is made: a socket, pins through the board, pins on top, pads along the edge, DIP IC legs, or alligator rings. */
  look: "socket" | "pins" | "pads" | "edge" | "dip" | "ring";
  /** Pin spacing in board units (default 10 = 2.54 mm). */
  pitch?: number;
  /** Printed beside the pin, on the inner side unless said otherwise; "" prints nothing. */
  label?: (name: string) => string;
  outside?: boolean;
  size?: number;
  /** Printed along the row. */
  along?: boolean;
  /** Nothing is printed on the board: the bench shows the names beside it. */
  tagged?: boolean;
  /** Further in, past the labels of another row. */
  past?: number;
}

const f = (v: number) => Math.round(v * 100) / 100;
const rect = (x: number, y: number, w: number, h: number, fill: string, rx = 0, more = "") =>
  `<rect x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" fill="${fill}"${rx ? ` rx="${rx}"` : ""}${more ? ` ${more}` : ""}/>`;
const circle = (x: number, y: number, r: number, fill: string, more = "") => `<circle cx="${f(x)}" cy="${f(y)}" r="${f(r)}" fill="${fill}"${more ? ` ${more}` : ""}/>`;
const path = (d: string, fill: string, more = "") => `<path d="${d}" fill="${fill}"${more ? ` ${more}` : ""}/>`;
const text = (x: number, y: number, t: string, size = 5, fill = "#f2f5f7", anchor = "middle", turn = 0) =>
  `<text ${turn ? `transform="translate(${f(x)} ${f(y)}) rotate(${turn})"` : `x="${f(x)}" y="${f(y)}"`} font-size="${size}" text-anchor="${anchor}" fill="${fill}">${t}</text>`;

const PAD = "#d8c27a";
const METAL = "#c3c8cd";
const CHIP = "#2c3136";
const BLACK = "#1a1c1f";
const HOLE = "#23262a";

/** A header row as it is on the board, with what is printed beside it. */
export function strip(s: Strip): string {
  const step = s.pitch ?? 10;
  const [dx, dy] = s.run === "right" ? [step, 0] : [0, step];
  const n = s.names.length;
  const [w, h] = [(n - 1) * dx, (n - 1) * dy];
  let out = "";
  if (s.look === "socket" || s.look === "pins") out += rect(s.x - 5, s.y - 5, w + 10, h + 10, BLACK, 0.8);
  for (const [i, name] of s.names.entries()) {
    const [x, y] = [s.x + i * dx, s.y + i * dy];
    if (s.look === "edge") {
      // Half a hole at the edge, a whole one further in; ground is square there.
      const left = s.out === "left";
      const square = /GND/.test(name);
      out += path(left ? `M${f(x - 6.35)} ${y - 3.2}H${x}${square ? "h3.2v6.4h-3.2" : "a3.2 3.2 0 0 1 0 6.4"}H${f(x - 6.35)}z` : `M${f(x + 6.35)} ${y - 3.2}H${x}${square ? "h-3.2v6.4h3.2" : "a3.2 3.2 0 0 0 0 6.4"}H${f(x + 6.35)}z`, PAD) +
        path(left ? `M${f(x - 6.45)} ${y - 1.9}a1.9 1.9 0 0 1 0 3.8z` : `M${f(x + 6.45)} ${y - 1.9}a1.9 1.9 0 0 0 0 3.8z`, HOLE) + circle(x, y, 1.9, HOLE);
    } else if (s.look === "dip") {
      // Metallic PDIP IC leg emerging up or down from the package body.
      const up = s.out === "up";
      out += rect(x - 2.3, up ? y - 2 : y - 5, 4.6, 7, "#c9ced4", 0.5, `stroke="#6e7681" stroke-width=".5"`) +
        rect(x - 1.2, up ? y - 3.2 : y + 0.5, 2.4, 2.8, "#dfe4e8", 0.3);
    } else if (s.look === "ring") {
      // Large gold alligator-clip ring hole (BBC micro:bit edge connector).
      out += circle(x, y, 7.6, "#e0b83c", `stroke="#a68118" stroke-width=".8"`) + circle(x, y, 4.6, HOLE, `stroke="#7a5e0d" stroke-width=".6"`);
    } else if (s.look === "pads") out += circle(x, y, 3.7, PAD) + circle(x, y, 1.9, HOLE);
    else if (s.look === "socket") out += rect(x - 3.1, y - 3.1, 6.2, 6.2, "#33373c", 0.6) + rect(x - 1.9, y - 1.9, 3.8, 3.8, "#050505") + path(`M${x - 1.9} ${y - 0.5}h1.1v1h-1.1zM${x + 1.9} ${y - 0.5}h-1.1v1h1.1z`, "#9aa0a6");
    else out += rect(x - 4, y - 4, 8, 8, "#26292e", 1.2) + rect(x - 1.7, y - 1.7, 3.4, 3.4, "#e0c062", 0, `stroke="#8d7430" stroke-width=".5"`);
    const t = s.label ? s.label(name) : name;
    if (!t) continue;
    const size = s.size ?? 5;
    const d = (s.outside ? (s.look === "dip" ? -7.5 : -5.5) : s.look === "socket" || s.look === "pins" ? 7 : 6) + (s.past ?? 0);
    if (s.along) {
      out += text(x + (s.out === "left" ? 1 : -1) * (s.look === "pads" && size < 4.5 ? 7 : 8.5) + size * 0.36, y, t, size, undefined, "middle", -90);
      continue;
    }
    if (s.out === "left") out += text(x + d, y + size * 0.36, t, size, undefined, s.outside ? "end" : "start");
    else if (s.out === "right") out += text(x - d, y + size * 0.36, t, size, undefined, s.outside ? "start" : "end");
    else if (s.out === "up") out += text(x + size * 0.36, y + d, t, size, undefined, s.outside ? "start" : "end", -90);
    else out += text(x + size * 0.36, y - d, t, size, undefined, s.outside ? "end" : "start", -90);
  }
  return out;
}

const hole = (x: number, y: number, r = 6.3, ring = "") => (ring ? circle(x, y, r * 1.7, ring) : "") + circle(x, y, r, HOLE) + circle(x, y, r, "none", `stroke="#0006"`);

/** A chip with leads on two or four sides; `pins` on each. */
function chip(x: number, y: number, size: number, pins: number, name = "", turn = 0, lead = 4): string {
  const [x0, y0] = [x - size / 2, y - size / 2];
  const step = size / (pins + 1);
  let d = "";
  for (let i = 1; i <= pins; i++) {
    d += `M${f(x0 - lead)} ${f(y0 + i * step)}h${f(size + 2 * lead)}M${f(x0 + i * step)} ${f(y0 - lead)}v${f(size + 2 * lead)}`;
  }
  const art = path(d, "none", `stroke="${METAL}" stroke-width="${f(step * 0.5)}"`) + rect(x0, y0, size, size, CHIP, 1) + circle(x0 + size * 0.15, y0 + size * 0.15, size * 0.05, "#555");
  return (turn ? `<g transform="rotate(${turn} ${f(x)} ${f(y)})">${art}</g>` : art) + (name ? text(x, y + 1.8, name, Math.min(6, (size * 1.5) / name.length), "#aab") : "");
}

/** Legs above and below, as on an SO or SOT package. */
function sot(x: number, y: number, w: number, h: number, pins: number, lead = 3): string {
  const step = w / pins;
  let d = "";
  for (let i = 0; i < pins; i++) d += `M${f(x - w / 2 + (i + 0.5) * step)} ${f(y - h / 2 - lead)}v${f(h + 2 * lead)}`;
  return path(d, "none", `stroke="${METAL}" stroke-width="${f(step * 0.45)}"`) + rect(x - w / 2, y - h / 2, w, h, CHIP, 0.6);
}

const smd = (x: number, y: number, w: number, h: number, fill = "#b69a6f") =>
  w >= h ? rect(x - w / 2, y - h / 2, w, h, METAL, 0.3) + rect(x - w / 4, y - h / 2, w / 2, h, fill) : rect(x - w / 2, y - h / 2, w, h, METAL, 0.3) + rect(x - w / 2, y - h / 4, w, h / 2, fill);
const led = (x: number, y: number, fill: string, upright = false) => smd(x, y, upright ? 4 : 7, upright ? 7 : 4, fill);

/** A small push button that is only drawn. */
const tact = (x: number, y: number, w = 16, h = 12, cap = "#23262a") =>
  rect(x - w / 2 - 3, y - h / 2 + 1, w + 6, 3, METAL) + rect(x - w / 2 - 3, y + h / 2 - 4, w + 6, 3, METAL) + rect(x - w / 2, y - h / 2, w, h, "#b9bec4", 1) + circle(x, y, Math.min(w, h) * 0.32, cap);

/** Micro-USB, its mouth towards `out`. */
function microUsb(x: number, y: number, out: Out, long = 22, tabs = true): string {
  const turn = { down: 0, left: 90, up: 180, right: 270 }[out];
  // Mouth down, its lip at y = 0; the solder tabs lie on the board.
  const t = -long;
  return `<g transform="translate(${f(x)} ${f(y)}) rotate(${turn})">` +
    (tabs ? [t + 3, t + 12.5].map((b) => rect(-17.8, b, 5, 6.5, "#b7a25c", 1) + rect(12.8, b, 5, 6.5, "#b7a25c", 1)).join("") : "") +
    path([-5.2, -2.6, 0, 2.6, 5.2].map((a) => `M${a} ${t - 3.6}v5`).join(""), "none", `stroke="#dfe3e6" stroke-width="1.5"`) +
    path(`M-14.8 ${t + 1}q0-1 1-1h27.6q1 0 1 1V-3l2.4 3h-34.4l2.4-3z`, "#c6cbd0", `stroke="#6d747b" stroke-width=".7"`) +
    rect(-14.2, t + 0.6, 4, long - 4, "#dde1e4") + rect(10.2, t + 0.6, 4, long - 4, "#aeb4ba") +
    path(`M-9.5 ${t + 1}v3.4h3v3h3.6v-1.8h5.8v1.8h3.6v-3h3v-3.4z`, "#343a42") +
    rect(-8.8, -9, 3.4, 5, "#555c63", 0.5) + rect(5.4, -9, 3.4, 5, "#555c63", 0.5) + path("M-14.8-3H14.8", "none", `stroke="#8b9298" stroke-width=".8"`) + path("M-17-.2H17", "none", `stroke="#4d5359" stroke-width="1"`) + "</g>";
}

/** USB Type-C receptacle, its mouth towards `out`. */
function usbC(x: number, y: number, out: Out, long = 24, w = 31): string {
  const turn = { down: 0, left: 90, up: 180, right: 270 }[out];
  const hw = w / 2;
  const t = -long;
  return `<g transform="translate(${f(x)} ${f(y)}) rotate(${turn})">` +
    // Side mounting solder pads
    rect(-hw - 2.6, t + 4, 3.2, 5.5, "#b7a25c", 0.8) + rect(hw - 0.6, t + 4, 3.2, 5.5, "#b7a25c", 0.8) +
    rect(-hw - 2.6, -9.5, 3.2, 5.5, "#b7a25c", 0.8) + rect(hw - 0.6, -9.5, 3.2, 5.5, "#b7a25c", 0.8) +
    // Rounded stainless shell
    rect(-hw, t, w, long, "#c7ccd1", 3.5, `stroke="#6e757c" stroke-width=".8"`) +
    rect(-hw + 1, t + 1, 3.8, long - 2.5, "#e0e4e8", 1.5) +
    rect(hw - 4.8, t + 1, 3.8, long - 2.5, "#adb3b9", 1.5) +
    // Top shield stamping seams & rear pins
    path(`M${f(-hw + 4)} ${f(t + 5)}h${f(w - 8)}M${f(-hw + 6)} ${f(t + 11)}h${f(w - 12)}`, "none", `stroke="#8c939a" stroke-width=".7"`) +
    rect(-hw + 5, -7, 4, 3.2, "#596068", 0.6) + rect(hw - 9, -7, 4, 3.2, "#596068", 0.6) +
    // Front mouth lip
    rect(-hw + 1, -2.2, w - 2, 2.2, "#4a5058", 1) + "</g>";
}

/** Mini-USB Type-B receptacle (classic Arduino Nano), its mouth towards `out`. */
function miniUsb(x: number, y: number, out: Out, long = 27, w = 29): string {
  const turn = { down: 0, left: 90, up: 180, right: 270 }[out];
  const hw = w / 2;
  const t = -long;
  return `<g transform="translate(${f(x)} ${f(y)}) rotate(${turn})">` +
    rect(-hw, t, w, long, "#c5cacf", 1.2, `stroke="#6d747b" stroke-width=".8"`) +
    rect(-hw + 1, t + 1, 4.5, long - 2, "#dfe3e7") +
    rect(hw - 5.5, t + 1, 4.5, long - 2, "#a9afb5") +
    rect(-hw + 5, t + 4, 5.5, 11, "#8d949b", 0.8) + rect(hw - 10.5, t + 4, 5.5, 11, "#8d949b", 0.8) +
    rect(-hw + 6.2, t + 5.5, 3.1, 8, "#4d5359", 0.5) + rect(hw - 9.3, t + 5.5, 3.1, 8, "#4d5359", 0.5) +
    path(`M${f(-hw)} -2H${f(hw)}`, "none", `stroke="#525860" stroke-width="1"`) + "</g>";
}

/** A radio module with its antenna at the top; `can` is the metal cover's height. */
function module(x: number, y: number, w: number, h: number, antenna: number, name: string, pads: number): string {
  const step = (h - antenna - 6) / (pads - 1);
  let d = "";
  for (let i = 0; i < pads; i++) d += `M${f(x)} ${f(y + antenna + 3 + i * step)}h3M${f(x + w - 3)} ${f(y + antenna + 3 + i * step)}h3`;
  for (let i = 0; i < 10; i++) d += `M${f(x + w * 0.18 + (i * w * 0.64) / 9)} ${f(y + h - 3)}v3`;
  const a = antenna - 6;
  const g = (w - 14) / 6;
  let meander = `M${f(x + 7)} ${f(y + antenna)}V${f(y + 4)}`;
  for (let i = 0; i < 3; i++) meander += `h${f(g)}v${f(a)}h${f(g)}v${f(-a)}`;
  return rect(x, y, w, h, "#17191c", 0.8) + path(meander, "none", `stroke="${PAD}" stroke-width="2"`) + path(d, "none", `stroke="${PAD}" stroke-width="${f(step * 0.55)}"`) +
    rect(x + 4, y + antenna + 1, w - 8, h - antenna - 7, "#cdd1d5", 1.5, `stroke="#8f969c" stroke-width=".8"`) + text(x + w / 2, y + antenna + (h - antenna) * 0.5, name, Math.min(5, (w * 1.2) / name.length), "#555c63");
}

const crystal = (x: number, y: number, w: number, h: number, t = "") => rect(x, y, w, h, "#c9cdd1", Math.min(w, h) / 2, `stroke="#8d949b" stroke-width=".8"`) + (t ? text(x + w / 2, y + h / 2 + 2, t, 5, "#777") : "");
const elco = (x: number, y: number) => rect(x - 13, y - 13, 26, 26, "#191b1e", 1) + circle(x, y, 12, "#c7cbcf") + path(`M${f(x - 12)} ${y}A12 12 0 0 1 ${f(x - 4)} ${f(y - 11.3)}V${f(y + 11.3)}A12 12 0 0 1 ${f(x - 12)} ${y}`, "#2a2d31");
const header = (x: number, y: number, cols: number, rows: number) => {
  let d = rect(x - 5, y - 5, cols * 10, rows * 10, BLACK, 0.8);
  for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) d += rect(x + c * 10 - 1.6, y + r * 10 - 1.6, 3.2, 3.2, PAD);
  return d;
};

/** What the Uno and the Mega share: the left end, with USB, power and the serial chip. */
function arduinoEnd(x: number, jack: number): string {
  return rect(x + 30, 33, 7, 5, METAL) + rect(x + 30, 84, 7, 5, METAL) + rect(x - 25, 37, 64, 48, "#c6cacd", 1, `stroke="#6d747b" stroke-width=".8"`) + rect(x - 24.5, 37.5, 63, 6, "#dfe3e6") + rect(x - 24.5, 79, 63, 5.5, "#a9afb5") + rect(x - 25, 37, 4, 48, "#8f969c", 1) +
    [47, 69].map((b) => rect(x - 12, b, 22, 6, "#9ba1a7", 1) + rect(x - 12, b + 1.5, 16, 3, "#555c63", 1)).join("") + path(`M${x + 18} 43.5v35.5`, "none", `stroke="#8f969c" stroke-width="1"`) + text(x + 27, 63, "USB", 5, "#777", "middle", -90) +
    rect(x - jack, 163, 57, 37, "#111", 1) + rect(x - jack, 163, 9, 37, "#2b2d30") +
    rect(x + 6, 2, 36, 24, METAL, 1) + circle(x + 24, 14, 7.5, "#e8e8e8", `stroke="#999"`) + text(x + 16, 33.5, "RESET", 4.5) +
    sot(x + 32, 140, 24, 19, 3, 4) + smd(x + 16, 105, 9, 20, "#3a3227") + sot(x + 28, 105, 8, 7, 2, 3) + elco(x + 72, 174) + elco(x + 100, 174) +
    crystal(x + 56, 98, 45, 17, "16.000") + chip(x + 78, 73, 20, 8, "", 0, 2) + header(x + 63, 24.5, 3, 2) + sot(x + 78, 131, 14, 10, 4) + [46, 56].map((b) => circle(x + 72, b, 3, PAD) + circle(x + 82, b, 3, PAD)).join("") +
    [[58, 125], [58, 140], [100, 128], [95, 89], [60, 88], [47, 95], [47, 108]].map(([a, b]) => smd(x + a, b, 4, 8)).join("") +
    text(x + 74, 4.2, "SCL", 3.6) + text(x + 84, 4.2, "SDA", 3.6) + led(x + 110, 66, "#e9c46a") + led(x + 110, 76, "#e9c46a") + text(x + 119, 68, "TX", 4.5, undefined, "start") + text(x + 119, 78, "RX", 4.5, undefined, "start") + text(x + 119, 42.5, "L", 4.5, undefined, "start");
}

export function unoArt(): string {
  const X = 30;
  const at = (d: string) => `<g transform="translate(${X} 0)">${d}</g>`;
  return at(path("M3 0H255L260 5V51L270 62V190L260 201V207L257 210H3L0 207V3z", "#00788a", `stroke="#0004"`)) +
    [[55, 200], [60, 10], [260, 70], [260, 180]].map(([x, y]) => hole(X + x, y)).join("") + arduinoEnd(X, 6) +
    at(Array.from({ length: 14 }, (_, i) => rect(117 + i * 10 - 2, 125, 4, 40, METAL)).join("") + rect(109, 130, 146, 30, "#1d2024", 1) + path("M255 140a5 5 0 0 0 0 10", "#333") + text(180, 148, "ATMEGA328P-PU", 7, "#9aa3ab")) +
    header(X + 251.5, 90, 2, 3) + led(X + 231, 65, "#7bd88f") + text(X + 240, 67, "ON", 4.5, undefined, "start") +
    text(X + 165, 92, "UNO", 22, "#e8f4f6") + text(X + 165, 105, "R3", 8, "#e8f4f6") + text(X + 182, 47, "DIGITAL (PWM~)", 5.5) + text(X + 150, 178, "POWER", 5) + text(X + 224, 178, "ANALOG IN", 5);
}

export function megaArt(): string {
  const X = 30;
  return `<g transform="translate(${X} 0)">${path("M3 0H384L390 6V52L400 61V190L390 200V207L387 210H3L0 207V3z", "#00788a", `stroke="#0004"`)}</g>` +
    [[55, 200], [60, 10], [260, 70], [260, 180], [355, 10], [380, 200]].map(([x, y]) => hole(X + x, y)).join("") + arduinoEnd(X, 14) +
    chip(X + 200, 98, 56, 25, "ATMEGA2560", 0, 4) + header(X + 251.5, 90, 2, 3) + led(X + 300, 65, "#7bd88f") + text(X + 309, 67, "ON", 4.5, undefined, "start") + smd(X + 130, 150, 14, 18, "#2a2d31") +
    [[140, 120], [150, 75], [165, 145], [240, 75], [235, 140]].map(([a, b]) => smd(X + a, b, 8, 4)).join("") +
    text(X + 318, 108, "MEGA", 17, "#e8f4f6") + text(X + 318, 121, "2560", 9, "#e8f4f6") + text(X + 160, 40, "PWM~", 5.5) + text(X + 305, 45, "COMMUNICATION", 5.5) + text(X + 160, 178, "POWER", 5) + text(X + 280, 175, "ANALOG IN", 5);
}

export function picoArt(): string {
  const [x, y] = [3.65, 4.6];
  const ring = (a: number, b: number) => circle(a, b, 6.2, "#e3c04a") + circle(a, b, 4.1, HOLE);
  return rect(x, y, 82.7, 200.8, "#12693a", 3, `stroke="#0005"`) +
    path("M31 24V40M52 62V78H30M60 92H66V150L58 158M31 110H24V162L30 170M62 50V58M45 120V134", "none", `stroke="#1d7d48" stroke-width="1.4"`) +
    [[22.5, 12.5], [67.5, 12.5], [22.5, 197.5], [67.5, 197.5]].map(([a, b]) => ring(a, b)).join("") + microUsb(45, 0.4, "up", 20.5, false) + text(45, 36, "USB", 4) + text(22.5, 33.5, "LED", 3.6) +
    rect(66, 23.5, 6, 10.5, CHIP, 0.5) + rect(51.5, 41, 10, 10, CHIP, 0.6) + rect(64.6, 41, 8, 10, "#3a3e43", 0.6) + text(20.5, 56, "BOOTSEL", 3.8, undefined, "middle", -90) +
    rect(25.3, 42.4, 12, 16, "#b9bec4", 1.2) + [[25.3, 42.4], [33.8, 42.4], [25.3, 55], [33.8, 55]].map(([a, b]) => rect(a, b, 3.5, 3.4, "#8d949b", 0.5)).join("") + rect(26.3, 43.4, 10, 14, "#fbfbf9", 4.4) +
    sot(30, 78, 8, 11, 4, 2.2) + chip(45.2, 105.2, 28, 14, "RP2040", 0, 1.2) + rect(29.8, 136.4, 12, 8.2, "#c9cdd1", 1, `stroke="#8d949b" stroke-width=".6"`) + text(35.8, 142, "12.0", 3, "#777") +
    [[52, 60], [60, 60], [68, 60], [44, 72], [44, 80], [56, 80], [34, 87], [54, 87], [34, 125], [44, 125], [54, 125], [52, 139], [64, 96], [64, 114]].map(([a, b]) => smd(a, b, 5, 2.8)).join("") +
    text(45, 172, "Pico", 11) + text(45, 180, "RP2040", 4, "#cfe6d8") + [35, 45, 55].map((a) => circle(a, 200, 3.2, PAD) + circle(a, 200, 1.7, HOLE)).join("") + text(45, 193.5, "DEBUG", 3.6) +
    text(16.5, 21.2, "2", 3.6) + text(73.5, 21.2, "39", 3.6);
}

export function bluepillArt(): string {
  const [x, y] = [5, 11];
  return rect(x, y, 90, 208.7, "#17409c", 1, `stroke="#0004"`) + rect(15, 14, 10, 203, "none", 0, `stroke="#e8eefb" stroke-width=".7"`) + rect(75, 14, 10, 203, "none", 0, `stroke="#e8eefb" stroke-width=".7"`) +
    microUsb(50, 7.5, "up", 24) +
    rect(53, 47, 20, 38, "#f0d22e", 0.6) + [58, 68].map((a) => circle(a, 80, 1.5, "#777")).join("") + rect(53.5, 49, 9, 23, "#e8bf4a", 1) + rect(63.5, 49, 9, 23, "#e8bf4a", 1) + text(63, 92, "BOOT", 4.5) +
    tact(39, 69, 16, 18, "#c9a64a") + text(40, 89, "RESET", 4.5) + chip(51, 118, 27.5, 12, "STM32", 45, 5) +
    crystal(28, 144, 44, 18, "8.000") + rect(34, 168, 32, 13, BLACK, 0.8) + text(50, 176.5, "32.768k", 4.5, "#aaa") +
    led(66, 188, "#e88") + text(66, 196, "PWR", 4) + text(36, 196, "PC13", 4) +
    [35, 45, 55, 65].map((a) => circle(a, 206.5, 3.6, PAD)).join("") + rect(30, 208, 40, 9, BLACK, 0.6) + path("M35 205V238M45 205V238M55 205V238M65 205V238", "none", `stroke="${METAL}" stroke-width="2.4"`) +
    ["3V3", "DIO", "CLK", "GND"].map((t, i) => text(35 + i * 10, 202.5, t, 3.4)).join("");
}

export function pi3Art(): string {
  const [x, y] = [7, 1.2];
  return rect(x, y, 334.6, 220.5, "#2e8b3d", 11.8, `stroke="#0004"`) +
    [[13.8, 13.8], [242.1, 13.8], [13.8, 206.7], [242.1, 206.7]].map(([a, b]) => hole(x + a, y + b, 5.4, PAD)).join("") +
    `<g transform="translate(${x} ${y})">` + rect(28, 4, 200, 20, BLACK, 0.8) +
    [11, 81].map((b) => rect(273, b, 69, 50, "#d0d4d8", 1, `stroke="#8d949b"`) + rect(336, b + 3, 6, 19, "#111") + rect(336, b + 28, 6, 19, "#111") + rect(336, b + 10, 6, 4, "#e7e7e7") + rect(336, b + 35, 6, 4, "#e7e7e7")).join("") +
    rect(258, 150, 84, 61, "#d0d4d8", 1, `stroke="#8d949b"`) + rect(337, 160, 5, 40, "#111") + text(300, 184, "ETHERNET", 6, "#777") +
    rect(98, 179, 57, 47, "#cfd3d7", 1, `stroke="#8d949b"`) + text(126, 206, "HDMI", 7, "#777") + microUsb(42, 220, "down", 20) + rect(198, 171, 26, 49, "#16181a", 1) + rect(204, 219, 14, 12, "#16181a") +
    rect(11, 66, 11, 88, "#e9e9e6", 0.6) + rect(11, 66, 4, 88, "#3b3b3b") + text(7, 110, "DISPLAY", 4, undefined, "middle", -90) + rect(171, 131, 11, 89, "#e9e9e6", 0.6) + rect(178, 131, 4, 89, "#3b3b3b") + text(167, 176, "CAMERA", 4, undefined, "middle", -90) +
    rect(80, 69, 55, 55, "#26292d", 1.5) + text(107.5, 99, "BCM2837", 8, "#8d949b") + chip(236, 88, 32, 16, "LAN9514", 0, 2) + rect(2, 33, 9, 21, "#d9d9d4", 0.6) + chip(42, 92, 10, 5, "", 0, 1.5) +
    circle(41, 150, 9, "#8c8f93") + circle(62, 168, 7, "#8c8f93") + rect(50, 181, 17, 14, "#2a2d31", 0.6) + smd(24, 166, 12, 10, "#2a2d31") + led(5, 190, "#e88", true) + text(16, 178, "ACT", 4, undefined, "start") + text(26, 193, "PWR", 4, undefined, "start") +
    [[190, 52], [156, 70], [165, 80], [160, 90], [150, 100], [175, 110], [190, 95], [200, 70], [60, 140], [70, 150], [100, 168], [120, 168], [140, 160], [200, 150], [220, 130], [230, 150]].map(([a, b]) => smd(a, b, 6, 3.4)).join("") + text(120, 62, "Raspberry Pi 3 Model B", 8) + `</g>`;
}

export function esp32Art(): string {
  const y = 25;
  return module(24.6, 0.6, 70.9, 100.4, 24.4, "ESP32-WROOM-32", 14) + rect(5, y, 110, 189.8, "#1c1e21", 2.5, `stroke="#0006"`) +
    rect(22.5, y + 1, 75, 104, "none", 0, `stroke="#ccc" stroke-width=".7"`) + module(24.6, 0.6, 70.9, 100.4, 24.4, "ESP32-WROOM-32", 14) +
    sot(62, 141, 26, 14, 3, 5) + chip(57, 173, 20, 7, "CP2102N", 0, 1.5) + sot(84, 138, 10, 8, 3) + sot(84, 165, 10, 8, 3) +
    [[32, 130], [32, 138], [32, 146], [32, 155], [38, 166], [38, 174], [78, 180], [78, 152], [45, 128]].map(([a, b]) => smd(a, b, 8, 4)).join("") + led(27, 168, "#e88", true) +
    microUsb(60, 217, "down", 26) + tact(33, 202, 14, 10) + text(33, 193, "EN", 4.5) + text(88, 193, "BOOT", 4.5) + text(60, 116, "DevKitC V4", 6);
}

export function esp32c3Art(): string {
  return rect(5, 22, 100, 153.2, "#1c1e21", 4, `stroke="#0006"`) + module(29, 0.7, 52, 65.4, 21.3, "ESP32-C3-MINI-1", 10) +
    sot(50, 94, 24, 14, 3, 5) + rect(68, 81, 18, 13, "#f1f1ee", 1) + text(77, 101, "RGB@IO8", 4) + chip(55.5, 123, 20, 8, "", 0, 1.5) + sot(81, 119, 10, 8, 3) + sot(81, 136, 10, 8, 3) + led(29, 136, "#e88", true) +
    [[28, 84], [28, 91], [28, 104], [28, 116], [28, 124], [71, 111], [71, 119], [71, 136]].map(([a, b]) => smd(a, b, 8, 4)).join("") +
    microUsb(55, 177, "down", 22) + tact(81, 163, 9, 11) + text(29, 152, "BOOT", 4) + text(81, 152, "RST", 4);
}

export function esp32s3Art(): string {
  return rect(5, 24.5, 100, 247, "#1c1e21", 4, `stroke="#0006"`) + module(19.6, -0.2, 70.9, 100.4, 24.4, "ESP32-S3-WROOM-1", 14) +
    sot(60, 129, 28, 22, 3, 6) + led(80, 134, "#e88", true) + rect(26, 151, 18, 13, "#f1f1ee", 1) + text(36, 147.5, "RGB@IO48", 3.4) + sot(56, 157, 10, 8, 3) + sot(76, 157, 10, 8, 3) + chip(58.6, 193, 20, 8, "CP2102N", 0, 1.5) +
    [[31, 112], [38, 112], [34, 126], [34, 138], [40, 171], [52, 171], [68, 171], [80, 171], [34, 184], [31, 192], [31, 200], [79, 192], [57, 214], [57, 221], [42, 236], [70, 236]].map(([a, b]) => smd(a, b, 8, 4)).join("") +
    microUsb(30, 273, "down", 24) + microUsb(80, 273, "down", 24) + text(30, 242, "UART", 4) + text(80, 242, "USB", 4) + tact(75, 217, 15, 11) + text(35, 207, "BOOT", 4.5) + text(75, 207, "RST", 4.5);
}

export function pico2Art(): string {
  return picoArt().replaceAll("RP2040", "RP2350").replace(">Pico<", ">Pico 2<");
}

export function esp32c6Art(): string {
  return esp32c3Art().replace("ESP32-C3-MINI-1", "ESP32-C6-WROOM-1");
}

export function esp32h2Art(): string {
  return esp32c3Art().replace("ESP32-C3-MINI-1", "ESP32-H2-MINI-1");
}

export function esp32p4Art(): string {
  return esp32s3Art().replace("ESP32-S3-WROOM-1", "ESP32-P4-EV").replace("RGB@IO48", "LED@IO2");
}

/** ESP32-2432S028R ("Cheap Yellow Display" 2.8" 240x320 TFT + XPT2046 Touch). */
export function esp32cydArt(): string {
  return (
    `<rect x="0" y="0" width="340" height="200" rx="6" fill="#f0be1b" stroke="#b58900" stroke-width="1.5"/>` +
    // Four corner mounting holes
    [[10, 10], [330, 10], [10, 190], [330, 190]]
      .map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="5" fill="#d9a300"/><circle cx="${cx}" cy="${cy}" r="3.1" fill="#23262a"/>`)
      .join("") +
    // Micro-USB & USB-C side silhouette on right edge
    `<rect x="332" y="138" width="9" height="24" rx="1.5" fill="#b9bec4" stroke="#7d848b" stroke-width=".8"/>` +
    // Silkscreen labels for fixed CYD peripherals
    `<text x="289" y="14" font-size="4.4" font-weight="700" text-anchor="middle" fill="#4a3800">RGB</text>` +
    `<text x="289" y="38" font-size="4.4" font-weight="700" text-anchor="middle" fill="#4a3800">LDR</text>` +
    `<text x="289" y="64" font-size="4.4" font-weight="700" text-anchor="middle" fill="#4a3800">BOOT</text>` +
    `<text x="289" y="90" font-size="4.2" font-weight="700" text-anchor="middle" fill="#4a3800">SPK·26</text>` +
    `<text x="295" y="126" font-size="5" font-weight="700" text-anchor="middle" fill="#4a3800">ESP32</text>` +
    `<text x="295" y="133" font-size="4.2" font-weight="600" text-anchor="middle" fill="#5c4700">2432S028R</text>` +
    `<text x="295" y="140" font-size="4" text-anchor="middle" fill="#6b5400">CYD 2.8"</text>` +
    `<text x="295" y="152" font-size="3.6" text-anchor="middle" fill="#6b5400">CN1 · P3 · P1</text>` +
    `<text x="146" y="196.5" font-size="4" font-weight="600" text-anchor="middle" fill="#5c4700">ILI9341 240×320 · XPT2046 · BL=21 · RGB=4/16/17 · LDR=34 · SD=5/18/19/23 · SPK=26</text>`
  );
}

/** LCDWIKI 2.8" ESP32-S3 Display (ES3C28P / ES3N28P): ILI9341V SPI TFT + FT6336G I2C Touch + WS2812 RGB + I2S Audio + SD. */
export function esp32s3cydArt(): string {
  return (
    `<rect x="0" y="0" width="340" height="200" rx="6" fill="#181c22" stroke="#3b4452" stroke-width="1.5"/>` +
    // Four gold corner mounting holes
    [[10, 10], [330, 10], [10, 190], [330, 190]]
      .map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="5" fill="#c9a23f"/><circle cx="${cx}" cy="${cy}" r="3.1" fill="#12151a"/>`)
      .join("") +
    // USB-C receptacle on right edge
    `<rect x="331" y="138" width="10" height="24" rx="2" fill="#b9bec4" stroke="#7d848b" stroke-width=".8"/>` +
    // Silkscreen labels for fixed ES3C28P peripherals
    `<text x="289" y="14" font-size="4.4" font-weight="700" text-anchor="middle" fill="#cbd5e1">RGB·42</text>` +
    `<text x="289" y="64" font-size="4.4" font-weight="700" text-anchor="middle" fill="#cbd5e1">BOOT</text>` +
    `<text x="289" y="90" font-size="4.2" font-weight="700" text-anchor="middle" fill="#cbd5e1">I2S·SPK</text>` +
    `<text x="295" y="126" font-size="5" font-weight="700" text-anchor="middle" fill="#f8fafc">ESP32-S3</text>` +
    `<text x="295" y="133" font-size="4.2" font-weight="600" text-anchor="middle" fill="#94a3b8">ES3C28P</text>` +
    `<text x="295" y="140" font-size="4" text-anchor="middle" fill="#94a3b8">CYD 2.8"</text>` +
    `<text x="295" y="152" font-size="3.6" text-anchor="middle" fill="#64748b">USB-C · FT6336G</text>` +
    `<text x="146" y="196.5" font-size="3.9" font-weight="600" text-anchor="middle" fill="#94a3b8">ILI9341 240×320 CS=10 DC=46 BL=45 · FT6336G SDA=16 SCL=15 INT=17 · RGB=42 · SD=38-48</text>`
  );
}

export function nanoArt(): string {
  return (
    // Classic Arduino Nano teal PCB (178 x 78) with 4 corner mounting holes
    rect(4, 2, 170, 74, "#00788a", 2.5, `stroke="#004f5c" stroke-width="1"`) +
    [[10, 8], [168, 8], [10, 70], [168, 70]].map(([cx, cy]) => hole(cx, cy, 3.1, PAD)).join("") +
    // Mini-USB receptacle protruding slightly on left
    miniUsb(1, 39, "left", 21, 27) +
    // 4 tiny status LEDs (TX, RX, PWR, L) cleanly inside middle band (y=28..50)
    led(31, 31, "#e9c46a") + text(39, 32.3, "TX", 2.9, undefined, "start") +
    led(31, 39, "#e9c46a") + text(39, 40.3, "RX", 2.9, undefined, "start") +
    led(31, 47, "#7bd88f") + text(39, 48.3, "PWR", 2.9, undefined, "start") +
    text(51, 32.3, "L", 3, undefined, "start") +
    // 16 MHz ceramic resonator & SMD passives
    smd(67, 29, 5, 2.8, "#c8b18a") + smd(67, 49, 5, 2.8) + smd(107, 29, 5, 2.8) + smd(107, 49, 5, 2.8) +
    // Rotated 45-deg TQFP-32 ATmega328P with metallic leads
    chip(87, 39, 21, 8, "328P", 45, 2.8) +
    // White tactile RESET button
    tact(126, 39, 12, 9.5, "#e9ecef") + text(126, 31, "RST", 3.2) +
    // 2x3 ICSP header on right edge
    header(157, 34, 2, 3) +
    text(61, 40, "NANO", 4.4, "#dff4f7", "middle", -90)
  );
}

export function esp32c3SuperMiniArt(): string {
  return (
    // Matte-black compact PCB (90 x 110)
    rect(4, 2, 82, 106, "#181b20", 3, `stroke="#0008"`) +
    // Signature red ceramic 2.4 GHz chip antenna with gold feed pads at top-left
    rect(22, 5, 21, 13, "#111317", 1, `stroke="#525a66" stroke-width=".5" stroke-dasharray="1.5 1"`) +
    rect(24.5, 7, 3.8, 8.5, PAD, 0.4) + rect(36.5, 7, 3.8, 8.5, PAD, 0.4) +
    rect(27.5, 7, 9.8, 8.5, "#c43c2c", 0.8, `stroke="#8f2419" stroke-width=".5"`) +
    // 40 MHz crystal & SMD components
    rect(49, 7.5, 12, 8, "#c8cdd2", 0.8, `stroke="#8a9198" stroke-width=".5"`) + text(55, 12.8, "40M", 2.8, "#555") +
    sot(31, 64, 10, 7.5, 3, 1.8) +
    [[26, 26], [62, 33], [62, 48], [62, 56], [46, 64]].map(([a, b]) => smd(a, b, 4.6, 2.6)).join("") +
    // Bare QFN-32 ESP32-C3 silicon with visible contact leads
    chip(45, 43, 23, 8, "ESP32-C3", 0, 1.8) +
    // PWR red LED + silkscreen for blue IO8 LED
    led(27, 29, "#ef4444") + text(27, 24.5, "PWR", 2.8, "#94a3b8") +
    text(58, 24.5, "IO8", 2.8, "#60a5fa") +
    // Tiny RST (left) & BOOT (right) buttons neatly inside pin columns above USB-C
    tact(32, 80, 8, 7.5, "#e2e8f0") + text(32, 74, "RST", 3) +
    text(56, 74, "BOOT", 3) +
    // Bottom USB Type-C receptacle
    usbC(45, 110, "down", 18, 26)
  );
}

export function xiaoArt(label: string, accent = "#171a1f"): string {
  return (
    // Thumb-sized Seeed Studio XIAO matte-black PCB (84 x 96) with USB-C at top
    rect(4, 6, 76, 86, accent, 3.5, `stroke="#0007"`) +
    // Top USB Type-C port
    usbC(42, 3, "up", 22, 28) +
    // Brushed metallic RF shield can
    rect(21, 27, 42, 36, "#cdd2d7", 1.8, `stroke="#889098" stroke-width=".8"`) +
    rect(23, 29, 38, 32, "none", 1, `stroke="#e4e8ec" stroke-width=".5"`) +
    text(42, 41, "Seeed", 3.8, "#4b525a") +
    text(42, 47.5, "XIAO", 5.6, "#1f2328") +
    text(42, 54.5, label, 3.9, "#363c44") +
    // Gold u.FL / IPEX external Wi-Fi/BLE antenna coax jack (bottom-left)
    rect(22, 70, 10, 10, "#d8c27a", 1, `stroke="#96813e" stroke-width=".6"`) +
    circle(27, 75, 3.2, "#e8d594", `stroke="#8c7733" stroke-width=".6"`) +
    circle(27, 75, 1.2, "#5a4b1e") +
    // Charge LED (red) top-left + micro RST button top-right beside USB-C
    led(23, 13, "#ef4444") +
    tact(62, 13, 6.5, 5.5, "#e2e8f0") +
    text(49, 86.5, "BOOT", 3, "#94a3b8")
  );
}

export function xiaoRp2040Art(): string {
  return (
    // Seeed Studio XIAO RP2040: bare RP2040 silicon (no metal RF shield) + RGB LED + USB-C
    rect(4, 6, 76, 86, "#171a1f", 3.5, `stroke="#0007"`) +
    usbC(42, 3, "up", 23, 29) +
    // Bare QFN-56 RP2040 chip in center
    chip(42, 50, 26, 14, "RP2040", 0, 1.4) +
    // 2 MB QSPI Flash (SOIC-8) + 12 MHz crystal + SMD passives
    sot(27, 29, 9, 8, 4, 1.6) +
    rect(23, 71, 10, 7, "#c9cdd1", 0.8, `stroke="#8a9198" stroke-width=".5"`) +
    [[42, 30], [56, 36], [56, 66], [30, 66]].map(([a, b]) => smd(a, b, 4.5, 2.6)).join("") +
    // Tiny tactile R & B buttons
    tact(42, 76, 7.5, 6.5, "#e2e8f0") + text(42, 84.5, "R", 3.1) +
    tact(57, 76, 7.5, 6.5, "#e2e8f0") + text(57, 84.5, "B", 3.1) +
    text(42, 90, "XIAO RP2040", 3.2, "#cbd5e1")
  );
}

export function xiaoSenseArt(): string {
  return (
    // Seeed XIAO ESP32-S3 Sense (84 x 118): base XIAO + stacked camera/mic/SD daughterboard
    rect(4, 6, 76, 108, "#171a1f", 3.5, `stroke="#0007"`) +
    usbC(42, 3, "up", 22, 29) +
    // Daughterboard silkscreen frame
    rect(18, 22, 48, 86, "#1f2329", 2.5, `stroke="#434b56" stroke-width=".7"`) +
    // Silver PDM digital MEMS microphone on top-left of daughterboard
    rect(22, 25, 11, 7.5, "#cfd4d9", 1, `stroke="#7f8790" stroke-width=".6"`) +
    circle(27.5, 28.8, 1.5, "#23262a") + text(37, 30, "MIC", 2.7, "#94a3b8", "start") +
    // Camera FPC ribbon trace connecting OV2640 to daughterboard
    rect(34, 64, 16, 12, "#b87a28", 0.6, `stroke="#7a4f16" stroke-width=".5"`) +
    text(42, 105, "S3 Sense", 3.4, "#cbd5e1")
  );
}

export function nanoEsp32Art(): string {
  return (
    // Classic Arduino Nano ESP32 teal PCB (178 x 78) with USB-C & u-blox NORA-W106
    rect(4, 2, 170, 74, "#007d8c", 2.5, `stroke="#00525c" stroke-width="1"`) +
    [[10, 8], [168, 8], [10, 70], [168, 70]].map(([cx, cy]) => hole(cx, cy, 3.1, PAD)).join("") +
    // USB-C port on left edge
    usbC(1, 39, "left", 22, 26) +
    // u-blox NORA-W106 module: silver RF shield + distinctive black ceramic antenna tip on right
    rect(68, 22, 34, 34, "#cfd4d9", 1.5, `stroke="#828a92" stroke-width=".8"`) +
    rect(101, 22, 15, 34, "#1d2025", 1.2, `stroke="#454c54" stroke-width=".6"`) +
    path("M105 26h7v4.5h-7v5h7v4.5h-7v5h7v4.5h-7", "none", `stroke="${PAD}" stroke-width="1.2"`) +
    text(85, 35.5, "u-blox", 3.8, "#4b525a") +
    text(85, 41.5, "NORA-W106", 3.6, "#1f2328") +
    text(85, 47, "ESP32-S3", 3.3, "#4b525a") +
    // Power LED, RGB LED silkscreen cleanly inside y=29..49
    led(31, 33, "#7bd88f") + text(38, 34.3, "ON", 2.9, undefined, "start") +
    led(31, 45, "#60a5fa") + text(38, 46.3, "RGB", 2.9, undefined, "start") +
    [[57, 29], [57, 36], [57, 43], [57, 50], [124, 29], [124, 49]].map(([a, b]) => smd(a, b, 4.5, 2.6)).join("") +
    tact(136, 39, 11, 9, "#f0f2f5") + text(136, 31, "RST", 3.2) +
    text(50, 40, "NANO", 4.2, "#e0f6f8", "middle", -90)
  );
}

export function m5CoreArt(): string {
  return (
    // Iconic square matte-black M5Stack Basic/Core enclosure (212 x 206)
    rect(2, 2, 208, 202, "#1f2329", 10, `stroke="#454d58" stroke-width="1.5"`) +
    rect(7, 7, 174, 192, "#14171c", 7, `stroke="#2c333d" stroke-width=".8"`) +
    // Left USB-C & bottom-left red Grove Port A side accent indicators
    rect(0, 74, 5, 24, "#b9bec4", 1.5, `stroke="#6d747b" stroke-width=".6"`) +
    rect(0, 126, 5, 22, "#dc2626", 1.2, `stroke="#991b1b" stroke-width=".6"`) +
    // Recessed screen glass frame & M5 branding
    rect(12, 16, 164, 124, "#0d0f12", 4, `stroke="#30363f" stroke-width="1"`) +
    text(94, 13.5, "M5STACK CORE · ESP32", 4.3, "#9aa5b1") +
    // Flush button touch bezel indicators under screen (A, B, C)
    rect(26, 145, 36, 18, "#1c2026", 3, `stroke="#333b46" stroke-width=".7"`) +
    rect(76, 145, 36, 18, "#1c2026", 3, `stroke="#333b46" stroke-width=".7"`) +
    rect(126, 145, 36, 18, "#1c2026", 3, `stroke="#333b46" stroke-width=".7"`) +
    // Subtle M5 logo & pin legend in bottom band
    text(94, 182, "M5", 9, "#3b424d") +
    text(94, 193, "ILI9341 320×240 · SPK=25 · SD=4", 3.3, "#7c8591") +
    // M-BUS side header label
    text(192, 138, "M-BUS", 3.6, "#9aa5b1", "middle", -90)
  );
}

export function m5CardputerArt(): string {
  return (
    // Iconic two-tone M5Stack Cardputer shell (214 x 186): dark slate upper + orange lower accent
    rect(2, 2, 210, 182, "#242830", 8, `stroke="#f97316" stroke-width="1.8"`) +
    // Orange bottom/side bumper accent strip (signature M5 Cardputer look)
    rect(4, 102, 206, 80, "#2b2f38", 6, `stroke="#fb923c" stroke-width="1"`) +
    // Upper screen bezel
    rect(8, 8, 188, 92, "#15181e", 4, `stroke="#323944" stroke-width=".8"`) +
    // Left USB-C & power switch edge detail
    rect(0, 36, 5, 22, "#c3c8cd", 1.5, `stroke="#6e757c" stroke-width=".6"`) +
    rect(0, 68, 4, 12, "#f97316", 1) +
    // Orange M5 badge & model label
    rect(162, 74, 30, 18, "#f97316", 2.5) +
    text(177, 85, "M5", 6.5, "#15181e") +
    text(177, 90.5, "CARDPUTER", 2.5, "#15181e") +
    text(84, 14, "ST7789 240×135 · ESP32-S3", 3.8, "#fb923c") +
    // Right Grove HY2.0-4P port frame
    rect(198, 34, 12, 46, "#1b1f26", 2, `stroke="#f97316" stroke-width=".7"`) +
    text(96, 179, "56-KEY QWERTY · 74HC138 · microSD · SPK · GROVE", 3.4, "#cbd5e1")
  );
}

export function badger2350Art(): string {
  return (
    // Pimoroni Badger 2350 matte-black E-Ink name badge PCB (268 x 164)
    rect(2, 2, 264, 160, "#171a20", 8, `stroke="#3b424d" stroke-width="1.4"`) +
    // Top oval lanyard cutout slot
    rect(112, 5.5, 44, 7.5, HOLE, 3.7, `stroke="#5b6472" stroke-width=".9"`) +
    // Left USB-C port
    usbC(1, 74, "left", 16, 24) +
    // Crisp white E-Ink display glass bezel around epaper-29 (16, 22, 224x100)
    rect(13, 19, 230, 106, "#f2f1ea", 3.5, `stroke="#9aa09a" stroke-width="1"`) +
    // Top silkscreen badge title & subtle Pimoroni branding
    text(58, 14, "BADGER 2350", 4.6, "#e2e8f0") +
    text(204, 14, "PIMORONI · RP2350", 4, "#94a3b8") +
    // Bottom button silkscreen frames (A, B, C, UP, DN)
    [48, 88, 128, 168, 208].map((bx) => rect(bx - 15, 131, 30, 22, "#1f232b", 3, `stroke="#333b47" stroke-width=".7"`)).join("") +
    // Qwiic/GPIO breakout label on right
    text(255, 114, "QWIIC", 3.2, "#94a3b8", "middle", -90)
  );
}

export function galacticUnicornArt(): string {
  return (
    // Pimoroni Galactic Unicorn wide matte-black LED monolith (304 x 112)
    rect(2, 2, 300, 108, "#14171d", 7, `stroke="#3b424d" stroke-width="1.4"`) +
    // Left USB-C port + volume/brightness tactile strip indicator
    usbC(1, 48, "left", 14, 22) +
    // Recessed 53x11 acrylic LED diffuser frame around gu-matrix (12, 18, 266x60)
    rect(10, 16, 270, 64, "#0a0c10", 3.5, `stroke="#4c1d95" stroke-width="1"`) +
    text(145, 12, "PIMORONI GALACTIC UNICORN · RP2350 · 53×11 RGB", 4.3, "#c084fc") +
    // Bottom control bezel frames for A, B, C, D buttons
    [82, 132, 182, 232].map((bx) => rect(bx - 15, 84, 30, 21, "#1c2028", 3, `stroke="#333b47" stroke-width=".7"`)).join("") +
    text(294, 82, "I²C", 3.2, "#94a3b8", "middle", -90)
  );
}

export function attiny85Art(): string {
  return (
    // Classic 8-pin PDIP-8 black plastic epoxy IC (78 x 72)
    rect(12, 20, 54, 32, "#1c2026", 1.8, `stroke="#4a515a" stroke-width="1"`) +
    // Molded bevel highlight lines along top & bottom edges
    rect(14, 21.5, 50, 2.2, "#2b3038", 0.5) +
    rect(14, 48.3, 50, 2.2, "#121519", 0.5) +
    // Signature semicircular Pin-1 orientation notch on left edge
    path("M12 30.5 a5.5 5.5 0 0 1 0 11 Z", "#0e1013", `stroke="#3c434d" stroke-width=".6"`) +
    // Molded Pin-1 circular dimple dot (bottom-left = PB5/RESET)
    circle(20, 44.5, 2.3, "#2f353e", `stroke="#4a525d" stroke-width=".5"`) +
    // Authentic laser-etched IC markings
    text(42, 32, "ATMEL", 3.6, "#8d96a2") +
    text(42, 39, "ATTINY85", 5, "#dce2ea") +
    text(42, 45.5, "20PU", 3.4, "#8d96a2")
  );
}

export function blackpillArt(): string {
  const [x, y] = [5, 11];
  return (
    // WeAct Studio STM32F411 Black Pill (100 x 238): matte-black PCB with gold trim & top USB-C
    rect(x, y, 90, 208.7, "#16191e", 1.5, `stroke="#d4af37" stroke-width=".8"`) +
    // Crisp gold-accent silkscreen frames around left & right 20-pin headers
    rect(15, 14, 10, 203, "none", 0, `stroke="#d4af37" stroke-width=".6" opacity=".6"`) +
    rect(75, 14, 10, 203, "none", 0, `stroke="#d4af37" stroke-width=".6" opacity=".6"`) +
    // Top USB Type-C port (real WeAct Black Pill orientation!)
    usbC(50, 7.5, "up", 24, 30) +
    // Gold WeAct / Black Pill header marking
    text(50, 39, "WeAct F411", 4.1, "#facc15") +
    // 25 MHz HSE silver crystal + 32.768 kHz LSE crystal
    crystal(30, 44, 40, 12, "25.000") +
    rect(34, 60, 32, 9, "#111317", 0.8, `stroke="#525a66" stroke-width=".5"`) + text(50, 66.2, "32.768k", 3.6, "#9aa5b1") +
    // Rotated 45-deg UFQFPN-48 STM32F411CEU6 with metallic leads
    chip(50, 102, 28, 12, "F411CE", 45, 4) +
    // Three signature WeAct buttons in clean triangle: NRST (left), BOOT0 (right), live KEY (center below)
    tact(38, 140, 10, 8.5, "#e2e8f0") + text(38, 132.5, "NRST", 3.2, "#cbd5e1") +
    tact(62, 140, 10, 8.5, "#e2e8f0") + text(62, 132.5, "BOOT0", 3.2, "#cbd5e1") +
    [[36, 176], [64, 176], [50, 131]].map(([a, b]) => smd(a, b, 5, 2.8)).join("") +
    // PWR red LED + silkscreen for live blue C13 LED
    led(64, 188, "#ef4444") + text(64, 196, "PWR", 3.5, "#cbd5e1") + text(36, 196, "C13", 3.5, "#60a5fa") +
    // Bottom 4-pin SWD right-angle header (3V3 DIO CLK GND) — authentic Black Pill layout
    [35, 45, 55, 65].map((a) => circle(a, 206.5, 3.6, PAD)).join("") +
    rect(30, 208, 40, 9, BLACK, 0.6) +
    path("M35 205V238M45 205V238M55 205V238M65 205V238", "none", `stroke="${PAD}" stroke-width="2.4"`) +
    ["3V3", "DIO", "CLK", "GND"].map((lbl, i) => text(35 + i * 10, 202.5, lbl, 3.3, "#facc15")).join("")
  );
}

export function picowArt(): string {
  const [x, y] = [3.65, 4.6];
  const ring = (a: number, b: number) => circle(a, b, 6.2, "#e3c04a") + circle(a, b, 4.1, HOLE);
  return (
    // Dedicated Raspberry Pi Pico W PCB (90 x 206): DEBUG moved to center, CYW43439 shield, triangular PCB antenna at bottom
    rect(x, y, 82.7, 200.8, "#12693a", 3, `stroke="#0005"`) +
    path("M31 24V40M52 62V72H30M60 92H66V128M31 106H24V132M62 50V58", "none", `stroke="#1d7d48" stroke-width="1.4"`) +
    [[22.5, 12.5], [67.5, 12.5], [22.5, 197.5], [67.5, 197.5]].map(([a, b]) => ring(a, b)).join("") +
    microUsb(45, 0.4, "up", 20.5, false) + text(45, 36, "USB", 4) + text(22.5, 33.5, "LED", 3.6) +
    rect(66, 23.5, 6, 10.5, CHIP, 0.5) + rect(51.5, 41, 10, 10, CHIP, 0.6) + rect(64.6, 41, 8, 10, "#3a3e43", 0.6) +
    text(20.5, 56, "BOOTSEL", 3.8, undefined, "middle", -90) +
    rect(25.3, 42.4, 12, 16, "#b9bec4", 1.2) + [[25.3, 42.4], [33.8, 42.4], [25.3, 55], [33.8, 55]].map(([a, b]) => rect(a, b, 3.5, 3.4, "#8d949b", 0.5)).join("") + rect(26.3, 43.4, 10, 14, "#fbfbf9", 4.4) +
    // QSPI flash & RP2040 positioned cleanly above center DEBUG header
    sot(28, 74, 8, 10, 4, 2) +
    chip(45.2, 95, 26, 14, "RP2040", 0, 1.2) +
    rect(28, 113, 11, 7, "#c9cdd1", 1, `stroke="#8d949b" stroke-width=".6"`) +
    [[52, 60], [60, 60], [44, 70], [56, 74], [64, 92], [64, 104], [54, 114]].map(([a, b]) => smd(a, b, 4.8, 2.6)).join("") +
    // 3-pin SWD DEBUG pads moved to middle (real Pico W layout!)
    [35, 45, 55].map((a) => circle(a, 127, 2.8, PAD) + circle(a, 127, 1.4, HOLE)).join("") +
    text(45, 122.5, "DEBUG", 3.1, "#cfe6d8") +
    // Brushed metallic Infineon CYW43439 Wi-Fi/BLE shield can
    rect(27, 134, 36, 30, "#cfd4d9", 1.8, `stroke="#8a9198" stroke-width=".8"`) +
    rect(29, 136, 32, 26, "none", 1, `stroke="#e5e9ed" stroke-width=".5"`) +
    text(45, 147, "CYW43439", 4.1, "#2a2f36") +
    text(45, 154, "Pico W", 4.6, "#1f2328") +
    // Signature Abracon triangular gold/copper PCB Wi-Fi antenna in bottom keepout zone
    rect(27, 168, 36, 32, "#0d4f2b", 1.5) +
    path("M45 171 L31 196 H59 Z", "none", `stroke="#d8c27a" stroke-width="2"`) +
    path("M45 171 V188 M38 196 V188 H52 V196", "none", `stroke="#d8c27a" stroke-width="1.6"`) +
    text(16.5, 21.2, "2", 3.6) + text(73.5, 21.2, "39", 3.6)
  );
}

export function microbitArt(): string {
  return (
    // BBC micro:bit V2 matte-black PCB (204 x 162) with rounded corners & notched bottom edge
    rect(2, 2, 200, 158, "#181b21", 10, `stroke="#3b424d" stroke-width="1.4"`) +
    // Signature micro:bit V2 colorful diagonal corner stripes (top-left)
    `<g clip-path="inset(2px round 10px)">` +
      path("M2 2 H48 L2 48 Z", "#ef4444", `opacity=".9"`) +
      path("M2 18 L18 2 H34 L2 34 Z", "#f59e0b", `opacity=".9"`) +
      path("M2 34 L34 2 H44 L2 44 Z", "#22c55e", `opacity=".85"`) +
      path("M2 44 L44 2 H52 L2 52 Z", "#3b82f6", `opacity=".85"`) +
    `</g>` +
    // Gold capacitive touch logo pill at top center (authentic V2 face)
    rect(82, 8, 40, 15, "#e6b800", 7.5, `stroke="#b38f00" stroke-width="1"`) +
    circle(94, 15.5, 3.2, "#181b21") + circle(110, 15.5, 3.2, "#181b21") +
    // Tiny microphone indicator icon beside logo
    circle(130, 15.5, 2.2, "#e6b800", `stroke="#967400" stroke-width=".5"`) +
    text(130, 23, "MIC", 2.8, "#9aa5b1") +
    // White corner framing brackets around the 5x5 LED matrix (67, 34, 70x70)
    path("M63 40 V31 H72 M132 31 H141 V40 M63 98 V107 H72 M132 107 H141 V98", "none", `stroke="#525a66" stroke-width="1.2"`) +
    // Authentic triangular silkscreen markers for Button A (left) & Button B (right)
    path("M14 68 L28 54 L42 68 Z", "none", `stroke="#f59e0b" stroke-width="1" opacity=".7"`) +
    text(28, 65, "A", 6.5, "#f59e0b") +
    path("M162 68 L176 54 L190 68 Z", "none", `stroke="#38bdf8" stroke-width="1" opacity=".7"`) +
    text(176, 65, "B", 6.5, "#38bdf8") +
    // Signature BBC micro:bit gold edge connector bar + small gold finger teeth between the 5 large rings (x=30, 66, 102, 138, 174)
    rect(12, 130, 180, 29, "#1c2026", 3) +
    // Small gold edge finger teeth between the 5 alligator rings
    [42, 48, 54, 78, 84, 90, 114, 120, 126, 150, 156, 162].map((fx) => rect(fx - 1.6, 133, 3.2, 25, "#d8b43c", 0.8)).join("") +
    // Silkscreen labels cleanly above the 5 aligned gold rings (pitch 36: 30, 66, 102, 138, 174)
    text(30, 127, "0", 5.5, "#facc15") +
    text(66, 127, "1", 5.5, "#facc15") +
    text(102, 127, "2", 5.5, "#facc15") +
    text(138, 127, "3V", 5.5, "#facc15") +
    text(174, 127, "GND", 5.5, "#facc15") +
    text(102, 117, "micro:bit V2 · nRF52833", 4.1, "#9aa5b1")
  );
}

export function esp32camArt(): string {
  return (
    // AI-Thinker ESP32-CAM matte-black PCB (120 x 166): PCB antenna at top, microSD + Flash LED upper, OV2640 lens center, ESP32-S lower
    rect(4, 2, 112, 162, "#171a20", 3, `stroke="#3b424d" stroke-width="1.2"`) +
    // Authentic top-left PCB meander Wi-Fi antenna
    rect(12, 5, 44, 18, "#111317", 1) +
    path("M16 21 V9 H22 V19 H28 V9 H34 V19 H40 V9 H46 V19 H50", "none", `stroke="${PAD}" stroke-width="1.8"`) +
    // Model branding on top-right
    text(84, 13, "ESP32-CAM", 4.6, "#e2e8f0") +
    text(84, 20, "AI-Thinker", 3.6, "#94a3b8") +
    // Flash LED reflector housing (around live led(4, 83, 40))
    rect(74, 32, 18, 16, "#2c313a", 2, `stroke="#9aa5b1" stroke-width=".8"`) +
    rect(76.5, 34.5, 13, 11, "#fde68a", 1.2, `opacity=".28"`) +
    text(83, 54.5, "FLASH", 3.1, "#fde047") +
    // Camera FPC ribbon connector bar & orange flex ribbon entering center OV2640 module (44, 62)
    rect(47, 96, 26, 7, "#2a2e35", 1, `stroke="#6e7681" stroke-width=".7"`) +
    rect(51, 92, 18, 6, "#c47f24", 0.5) +
    // Lower PCB detail: AMS1117 regulator, PSRAM/ESP32-S outline & RST tactile button (zero overlap with pins/cam/SD)
    rect(32, 108, 56, 36, "#23272f", 1.8, `stroke="#525a66" stroke-width=".7" stroke-dasharray="2 1.5"`) +
    text(60, 123, "ESP32-S", 4.5, "#94a3b8") +
    text(60, 131, "OV2640 · 2MP", 3.5, "#64748b") +
    sot(40, 152, 12, 8, 3, 2) +
    tact(78, 152, 10, 8, "#d4d8dc") + text(63, 153.5, "RST", 3.2, "#94a3b8")
  );
}
