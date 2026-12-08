// Addressable LEDs and displays.

import type { PartApi, PartDef } from "../parts.ts";
import { look, SEGMENTS } from "./looks.ts";
import { FONT5X8 } from "./font.ts";
import { screenStates } from "./screen.ts";

/** Decodes the 800 kHz one-wire stream; calls back with all bytes at each latch. */
function ws2812(part: PartApi, pin: string, onLatch: (bytes: number[]) => unknown, pass?: { pin: string; after: number }): void {
  const p = part.pin(pin);
  // Each LED keeps its own bytes and repeats the rest.
  const next = pass ? part.pin(pass.pin) : null;
  next?.drive(0);
  let rise = 0;
  let bits = 0;
  let acc = 0;
  let bytes: number[] = [];
  let quiet: { cancel(): void } | null = null;
  part.keep(() => [rise, bits, acc, bytes, quiet], (v) => ([rise, bits, acc, bytes, quiet] = v));
  p.onEdge((level, us) => {
    if (pass && bytes.length >= pass.after) next!.drive(level);
    if (level) {
      rise = us;
      return;
    }
    acc = (acc << 1) | (us - rise > 0.55 ? 1 : 0);
    if (++bits === 8) {
      bytes.push(acc & 0xff);
      bits = 0;
      acc = 0;
      quiet?.cancel();
      quiet = part.after(45, () => {
        onLatch(bytes);
        bytes = [];
        bits = 0;
      });
    }
  });
}

const hex = (n: number) => n.toString(16).padStart(2, "0");
/** LED light on a screen: lift dim values so they stay visible. */
const lift = (v: number) => (v === 0 ? 0 : Math.round(255 * Math.pow(v / 255, 0.45)));

export const onboardRgb: PartDef = {
  type: "onboard-rgb", name: "On-board RGB LED", category: "", width: 12, height: 12,
  pins: [{ name: "DIN", x: 0, y: 6, hidden: true }, { name: "VDD", x: 6, y: 0, kind: "vcc", hidden: true }, { name: "GND", x: 6, y: 12, kind: "gnd", hidden: true }],
  svg: `<circle id="halo" cx="6" cy="6" r="14" opacity="0"/><rect width="12" height="12" rx="1" fill="#eee"/><circle id="led" cx="6" cy="6" r="4.5" fill="#bbb"/>`,
  setup(part) {
    ws2812(part, "DIN", (b) => {
      if (b.length < 3) return;
      const on = b[0] + b[1] + b[2] > 0;
      const c = `#${hex(lift(b[1]))}${hex(lift(b[0]))}${hex(lift(b[2]))}`;
      part.show("led", "fill", on ? c : "#bbb");
      part.show("halo", "fill", c);
      part.show("halo", "opacity", on ? 0.45 : 0);
      neoStates(part, b, 1);
      part.state("color", `#${hex(b[1])}${hex(b[0])}${hex(b[2])}`);
    });
  },
};

/** Segments A (bit 0) to G (bit 6) as the character they read as; "?" for a shape that is none. */
const SEG_CHARS: Record<number, string> = {
  0x00: " ", 0x3f: "0", 0x06: "1", 0x5b: "2", 0x4f: "3", 0x66: "4", 0x6d: "5", 0x7d: "6", 0x07: "7", 0x27: "7", 0x7f: "8", 0x6f: "9", 0x67: "9",
  0x77: "A", 0x7c: "b", 0x39: "C", 0x58: "c", 0x5e: "d", 0x79: "E", 0x71: "F", 0x3d: "G", 0x76: "H", 0x74: "h", 0x30: "I", 0x1e: "J", 0x38: "L",
  0x54: "n", 0x37: "N", 0x5c: "o", 0x73: "P", 0x50: "r", 0x78: "t", 0x3e: "U", 0x1c: "u", 0x6e: "Y", 0x40: "-", 0x08: "_", 0x63: "°",
};
const segChar = (mask: number): string => (SEG_CHARS[mask & 0x7f] ?? "?") + (mask & 0x80 ? "." : "");

/** What a test reads of WS2812 LEDs: `led0`… as "#rrggbb" sent, and how many are lit. */
function neoStates(part: PartApi, b: ArrayLike<number>, n: number): void {
  let lit = 0;
  for (let i = 0; i < n; i++) {
    const [g, r, bl] = [b[i * 3] ?? 0, b[i * 3 + 1] ?? 0, b[i * 3 + 2] ?? 0];
    if (g + r + bl) lit++;
    part.state(`led${i}`, `#${hex(r)}${hex(g)}${hex(bl)}`);
  }
  part.state("lit", lit);
}

/** SSD1306, or an SH1106: 132 columns, of which the middle ones show, and pages only. */
function oled(part: PartApi, sh1106: boolean): void {
  const W = sh1106 ? 132 : 128;
  const ram = new Uint8Array(8 * W);
  part.keep(() => [ram], () => {});
  const rgba = new Uint8ClampedArray(128 * 64 * 4).fill(255);
  let mode = 2, colStart = 0, colEnd = 127, pageStart = 0, pageEnd = 7, col = 0, page = 0;
  let on = false, inverse = false, allOn = false, contrast = 0x7f, start = 0, segRemap = false, comRemap = false;
  let dirty = true;
  let control = -1;
  let cmd: number[] = [];
  let need = 0;
  part.keep(() => [mode, colStart, colEnd, pageStart, pageEnd, col, page, on, inverse, allOn, contrast, start, segRemap, comRemap, dirty, control, cmd, need], (v) => ([mode, colStart, colEnd, pageStart, pageEnd, col, page, on, inverse, allOn, contrast, start, segRemap, comRemap, dirty, control, cmd, need] = v));
  const args = { 0x20: 1, 0x21: 2, 0x22: 2, 0x81: 1, 0xa8: 1, 0xd3: 1, 0xd5: 1, 0xd9: 1, 0xda: 1, 0xdb: 1, 0x8d: 1, 0x26: 6, 0x27: 6, 0x29: 5, 0x2a: 5, 0xa3: 2, ...(sh1106 ? { 0x20: 0, 0x21: 0, 0x22: 0, 0x26: 0, 0x27: 0, 0x29: 0, 0x2a: 0, 0xa3: 0, 0xad: 1 } : {}) } as Record<number, number>;
  const exec = (c: number[]) => {
    const o = c[0];
    if (o <= 0x0f) col = (col & 0xf0) | o;
    else if (o <= 0x1f) col = (col & 0x0f) | ((o & (sh1106 ? 15 : 7)) << 4);
    else if (sh1106 && o < 0x40) return;
    else if (o === 0x20) mode = c[1] & 3;
    else if (o === 0x21) [colStart, colEnd, col] = [c[1] & 127, c[2] & 127, c[1] & 127];
    else if (o === 0x22) [pageStart, pageEnd, page] = [c[1] & 7, c[2] & 7, c[1] & 7];
    else if (o >= 0x40 && o <= 0x7f) start = o & 63;
    else if (o === 0x81) contrast = c[1];
    else if (o === 0xa0 || o === 0xa1) segRemap = o === 0xa1;
    else if (o === 0xa4 || o === 0xa5) allOn = o === 0xa5;
    else if (o === 0xa6 || o === 0xa7) inverse = o === 0xa7;
    else if (o === 0xae || o === 0xaf) on = o === 0xaf;
    else if (o >= 0xb0 && o <= 0xb7) page = o & 7;
    else if (o === 0xc0 || o === 0xc8) comRemap = o === 0xc8;
    dirty = true;
  };
  part.i2c({
    sda: "SDA", scl: "SCL", address: Number(part.prop<string>("address")),
    onStart: () => void (control = -1),
    onWrite: (b) => {
      if (control < 0) {
        control = b;
        return;
      }
      if (control & 0x40) {
        if (col < W) ram[page * W + col] = b;
        dirty = true;
        if (sh1106) col = Math.min(col + 1, W);
        else if (mode === 2) col = (col + 1) & 127;
        else if (mode === 0) {
          if (col++ >= colEnd) {
            col = colStart;
            page = page >= pageEnd ? pageStart : page + 1;
          }
        } else if (page++ >= pageEnd) {
          page = pageStart;
          col = col >= colEnd ? colStart : col + 1;
        }
      } else {
        if (cmd.length === 0) need = args[b] ?? 0;
        cmd.push(b);
        if (cmd.length > need) {
          exec(cmd);
          cmd = [];
        }
      }
      if (control & 0x80) control = -1;
    },
    onRead: () => (on ? 0 : 0x40),
  });
  part.onPower(() => void (dirty = true));
  const read = screenStates(part);
  part.onFrame(() => {
    if (!dirty) return;
    dirty = false;
    const lit = on && part.powered(2500);
    part.state("on", lit ? 1 : 0);
    const bright = 0.55 + (0.45 * contrast) / 255;
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 128; x++) {
        const sy = ((comRemap ? y : 63 - y) + start) & 63;
        const sx = segRemap ? x : 127 - x;
        let v = allOn ? 1 : (ram[(sy >> 3) * W + (sh1106 ? 2 : 0) + sx] >> (sy & 7)) & 1;
        if (inverse) v ^= 1;
        const o = (y * 128 + x) * 4;
        const k = lit && v ? bright : 0;
        rgba[o] = 190 * k;
        rgba[o + 1] = 230 * k;
        rgba[o + 2] = 255 * k;
      }
    }
    part.pixels("px", 128, 64, rgba);
    read(128, 64, (i) => rgba[i * 4] > 0);
  });
}

/** Colour panels with the MIPI command set. `gramH`: rows of memory, of which the panel shows the last. */
function tft(part: PartApi, opts: { w: number; h: number; mosi: string; sck: string; reset?: string; miso?: string; bl?: string; gramH?: number; inverted?: boolean; landscape?: boolean }): void {
  const { w, h, mosi, sck, miso, bl, inverted = false, landscape = false } = opts;
  const gramH = opts.gramH ?? h;
  // The ILI9341 module is upright without MY, the ST77xx with it.
  const upright = miso === undefined;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const land = landscape ? new Uint8ClampedArray(w * h * 4) : null;
  part.keep(() => [rgba], () => {});
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  if (land) for (let i = 3; i < land.length; i += 4) land[i] = 255;
  let cmd = 0, n = 0, x0 = 0, x1 = w - 1, y0 = 0, y1 = gramH - 1, x = 0, y = 0, madctl = 0, on = false, inverse = false;
  let hi = 0, bpp = 16, dirty = true;
  let argv: number[] = [];
  part.keep(() => [cmd, n, x0, x1, y0, y1, x, y, madctl, on, inverse, hi, bpp, dirty, argv], (v) => ([cmd, n, x0, x1, y0, y1, x, y, madctl, on, inverse, hi, bpp, dirty, argv] = v));
  const put = (r: number, g: number, b: number) => {
    let px = madctl & 0x20 ? y : x;
    let py = madctl & 0x20 ? x : y;
    // The panel is mounted so that MX set reads left to right.
    if (!(madctl & 0x40)) px = w - 1 - px;
    const my = (madctl & 0x80) !== 0;
    if (upright) py = my ? py - (gramH - h) : h - 1 - py;
    else if (my) py = h - 1 - py;
    if (px >= 0 && px < w && py >= 0 && py < h) {
      const o = (py * w + px) * 4;
      if (inverse !== inverted) [r, g, b] = [255 - r, 255 - g, 255 - b];
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
    }
    dirty = true;
    if (++x > x1) {
      x = x0;
      if (++y > y1) y = y0;
    }
  };
  const reset = () => {
    [x0, x1, y0, y1, madctl, on, inverse, bpp] = [0, w - 1, 0, gramH - 1, 0, false, false, 16];
    dirty = true;
  };
  if (opts.reset) part.pin(opts.reset).onEdge((l) => !l && reset());
  if (bl) part.pin(bl).onEdge(() => void (dirty = true));
  part.spi({
    clk: sck, mosi, miso, cs: miso || part.pin("CS").connected ? "CS" : undefined,
    onByte: (b) => {
      if (!part.pin("DC").read()) {
        cmd = b;
        n = 0;
        argv = [];
        if (b === 0x01) reset();
        else if (b === 0x29 || b === 0x28) on = b === 0x29;
        else if (b === 0x20 || b === 0x21) inverse = b === 0x21;
        else if (b === 0x2c) [x, y] = [x0, y0];
        dirty = true;
        return 0;
      }
      if (cmd === 0x2c || cmd === 0x3c) {
        argv.push(b);
        if (bpp === 16 && argv.length === 2) {
          const v = (argv[0] << 8) | b;
          argv = [];
          const r5 = v >> 11, g6 = (v >> 5) & 63, b5 = v & 31;
          put((r5 << 3) | (r5 >> 2), (g6 << 2) | (g6 >> 4), (b5 << 3) | (b5 >> 2));
        } else if (bpp === 18 && argv.length === 3) {
          put(argv[0], argv[1], argv[2]);
          argv = [];
        }
        return 0;
      }
      argv.push(b);
      n++;
      if (cmd === 0x2a && n === 4) [x0, x1] = [(argv[0] << 8) | argv[1], (argv[2] << 8) | argv[3]];
      else if (cmd === 0x2b && n === 4) [y0, y1] = [(argv[0] << 8) | argv[1], (argv[2] << 8) | argv[3]];
      else if (cmd === 0x36 && n === 1) madctl = b;
      else if (cmd === 0x3a && n === 1) bpp = (b & 7) === 6 ? 18 : 16;
      hi = b;
      return hi & 0;
    },
  });
  const dark = new Uint8ClampedArray(4).fill(255, 3);
  const read = screenStates(part);
  let shown = false;
  part.keep(() => [shown], (v) => ([shown] = v));
  part.onPower(() => void (dirty = true));
  part.onFrame(() => {
    const blOn = !bl || !part.pin(bl).connected || part.pin(bl).read() !== 0;
    if (!dirty && shown === (on && blOn && part.powered(2500))) return;
    dirty = false;
    const lit = on && blOn && part.powered(2500);
    part.state("on", lit ? 1 : 0);
    if (lit) {
      if (land) {
        // Rotate 90° CCW into upright landscape (h × w) so the SVG <image> needs no rotate() transform.
        for (let py = 0; py < h; py++) {
          const row = py * w;
          for (let px = 0; px < w; px++) {
            const src = (row + px) * 4;
            const dst = ((w - 1 - px) * h + py) * 4;
            land[dst] = rgba[src];
            land[dst + 1] = rgba[src + 1];
            land[dst + 2] = rgba[src + 2];
          }
        }
        part.pixels("px", h, w, land);
      } else {
        part.pixels("px", w, h, rgba);
      }
      shown = true;
    } else if (shown) {
      part.pixels("px", 1, 1, dark);
      shown = false;
    }
    // Lit: not black. Text is read in any colour on black.
    const out = land ?? rgba;
    const ow = land ? h : w;
    const oh = land ? w : h;
    read(ow, oh, (i) => lit && out[i * 4] + out[i * 4 + 1] + out[i * 4 + 2] > 48);
  });
}

/**
 * XPT2046 / ADS7846 12-bit resistive touchscreen controller over SPI.
 * Supports both 3-byte (`cmd, 0x00, 0x00`) and pipelined 2-byte (`cmd1, 0x00, cmd2, ...`)
 * transfers as used by `XPT2046_Touchscreen`, `TFT_eSPI`, LVGL, and MicroPython drivers.
 */
function xpt2046(
  part: PartApi,
  opts: { clk: string; cs: string; din: string; dout: string; irq: string; box: [number, number, number, number]; landscape?: boolean },
): void {
  const irq = part.pin(opts.irq);
  let touched = 0;
  let tx = 500;
  let ty = 500;
  let phase = 0; // 0 = idle, 1 = send hi byte, 2 = send lo byte
  let hi = 0;
  let lo = 0;
  part.keep(() => [touched, tx, ty, phase, hi, lo], (v) => ([touched, tx, ty, phase, hi, lo] = v));

  const sample = (cmd: number): number => {
    const ch = (cmd >> 4) & 7;
    if (ch === 5) return touched ? Math.round(200 + (tx / 1000) * 3700) : 0; // X
    if (ch === 1) return touched ? Math.round(200 + (ty / 1000) * 3700) : 0; // Y
    if (ch === 3) return touched ? 1200 : 0; // Z1
    if (ch === 4) return touched ? 2800 : 4095; // Z2
    return 2048; // Temp / VBAT / AUX
  };

  const latch = (cmd: number) => {
    const val = sample(cmd) & 0xfff;
    hi = (val >> 5) & 0x7f;
    lo = (val << 3) & 0xf8;
    phase = 1;
  };

  const syncIrqAndDot = () => {
    const on = touched !== 0 && part.powered(2500);
    irq.drive(on ? 0 : 1);
    const [bx, by, bw, bh] = opts.box;
    part.show("tdot", "cx", (bx + (tx / 1000) * bw).toFixed(1));
    part.show("tdot", "cy", (by + (ty / 1000) * bh).toFixed(1));
    part.show("tdot", "opacity", on ? "0.9" : "0");
    part.state("touched", on ? 1 : 0);
    part.state("x", Math.round((tx / 1000) * (opts.landscape ? 320 : 240)));
    part.state("y", Math.round((ty / 1000) * (opts.landscape ? 240 : 320)));
  };

  part.spi({
    clk: opts.clk,
    mosi: opts.din,
    miso: opts.dout,
    cs: opts.cs,
    onSelect: (selected) => {
      if (!selected) phase = 0;
    },
    reply: () => (phase === 1 ? hi : phase === 2 ? lo : 0),
    onByte: (b) => {
      if (phase === 1) {
        phase = 2;
        return hi;
      }
      if (phase === 2) {
        const out = lo;
        if (b & 0x80) latch(b);
        else phase = 0;
        return out;
      }
      if (b & 0x80) {
        latch(b);
      }
      return 0;
    },
  });

  part.onControl("touch", (value) => {
    touched = value ? 1 : 0;
    syncIrqAndDot();
  });
  part.onControl("tx", (value) => {
    tx = Math.max(0, Math.min(1000, Math.round(value)));
    syncIrqAndDot();
  });
  part.onControl("ty", (value) => {
    ty = Math.max(0, Math.min(1000, Math.round(value)));
    syncIrqAndDot();
  });
  part.onPower(() => syncIrqAndDot());
  syncIrqAndDot();
}

export const pixels: PartDef[] = [
  {
    type: "ws2812", name: "WS2812 LED strip", category: "Output", ...look("ws2812"),
    props: [{ key: "count", label: "LEDs shown", type: "number", default: 8, min: 1, max: 8 }],
    setup(part) {
      const n = Math.min(8, part.prop("count"));
      ws2812(part, "DIN", (b) => {
        if (!part.powered(3000)) return;
        for (let i = 0; i < n && i * 3 + 2 < b.length; i++) {
          const [g, r, bl] = [b[i * 3], b[i * 3 + 1], b[i * 3 + 2]];
          part.show(`p${i}`, "fill", g + r + bl ? `#${hex(lift(r))}${hex(lift(g))}${hex(lift(bl))}` : "#bbb");
        }
        neoStates(part, b, n);
      }, { pin: "DOUT", after: n * 3 });
      part.onPower((on) => {
        if (on) return;
        for (let i = 0; i < 8; i++) part.show(`p${i}`, "fill", "#bbb");
        neoStates(part, [], n);
      });
    },
  },
  {
    type: "neoring", name: "WS2812 ring, 16 LEDs", category: "Output", ...look("neoring"),
    setup(part) {
      const set = (b: number[]) => {
        for (let i = 0; i < 16 && i * 3 + 2 < b.length; i++) {
          const [g, r, bl] = b.slice(i * 3, i * 3 + 3);
          part.show(`p${i}`, "fill", g + r + bl ? `#${hex(lift(r))}${hex(lift(g))}${hex(lift(bl))}` : "#bbb");
        }
        neoStates(part, b, 16);
      };
      ws2812(part, "DIN", (b) => part.powered(3000) && set(b), { pin: "DOUT", after: 48 });
      part.onPower((on) => on || set(Array(48).fill(0)));
    },
  },
  {
    type: "neomatrix", name: "WS2812 8×8 matrix", category: "Output", ...look("neomatrix"),
    setup(part) {
      const buf = new Uint8ClampedArray(64 * 4);
      part.keep(() => [buf], () => {});
      const read = screenStates(part);
      const push = (b: number[]) => {
        for (let i = 0; i < 64; i++) {
          buf[i * 4] = lift(b[i * 3 + 1] ?? 0);
          buf[i * 4 + 1] = lift(b[i * 3] ?? 0);
          buf[i * 4 + 2] = lift(b[i * 3 + 2] ?? 0);
          buf[i * 4 + 3] = 255;
        }
        part.pixels("px", 8, 8, buf);
        read(8, 8, (i) => buf[i * 4] + buf[i * 4 + 1] + buf[i * 4 + 2] > 0);
      };
      push([]);
      ws2812(part, "DIN", push);
    },
  },
  {
    type: "ssd1306", name: "OLED 128×64 (SSD1306, I²C)", category: "Display", ...look("ssd1306"),
    props: [{ key: "address", label: "I²C address", type: "select", default: "0x3C", options: ["0x3C", "0x3D"] }],
    setup: (part) => oled(part, false),
  },
  {
    type: "sh1106", name: "OLED 128×64, 1.3\" (SH1106, I²C)", category: "Display", ...look("sh1106"),
    props: [{ key: "address", label: "I²C address", type: "select", default: "0x3C", options: ["0x3C", "0x3D"] }],
    setup: (part) => oled(part, true),
  },
  {
    type: "lcd1602", name: "LCD 16×2 (HD44780)", category: "Display", ...look("lcd1602"),
    setup(part) {
      const lcd = new Hd44780(part);
      part.keep(() => [lcd], () => {});
      const pin = (n: string) => part.pin(n);
      const e = pin("E");
      e.onEdge((level) => {
        const rw = pin("RW").read();
        const rs = pin("RS").read();
        const data = ["D0", "D1", "D2", "D3", "D4", "D5", "D6", "D7"];
        if (level && rw) {
          const v = lcd.read(rs);
          data.forEach((n, i) => (lcd.wide || i >= 4) && pin(n).drive((v >> i) & 1));
        } else if (!level) {
          if (rw) {
            data.forEach((n) => pin(n).release());
            lcd.readDone();
          } else {
            let v = 0;
            data.forEach((n, i) => void (v |= pin(n).read() << i));
            lcd.write(rs, v);
          }
        }
      });
      part.onFrame(() => lcd.paint("px"));
    },
  },
  ...([["lcd1602-i2c", 16, 2], ["lcd2004-i2c", 20, 4]] as const).map(([type, cols, rows]): PartDef => ({
    type, name: `LCD ${cols}×${rows} with I²C backpack`, category: "Display", ...look(type),
    props: [{ key: "address", label: "I²C address", type: "select", default: "0x27", options: ["0x27", "0x3F", "0x20"] }],
    setup(part) {
      const lcd = new Hd44780(part, cols, rows);
      part.keep(() => [lcd], () => {});
      let port = 0;
      part.keep(() => [port], (v) => ([port] = v));
      part.i2c({
        sda: "SDA", scl: "SCL", address: Number(part.prop<string>("address")),
        onWrite: (b) => {
          // P0 RS, P1 RW, P2 E, P3 backlight, P4..P7 data.
          if (port & 4 && !(b & 4) && !(port & 2)) lcd.write(port & 1, port & 0xf0);
          lcd.light(b & 8);
          port = b;
        },
        onRead: () => port,
      });
      lcd.light(0);
      part.onFrame(() => lcd.paint("px"));
    },
  })),
  {
    type: "ili9341", name: "TFT 240×320 (ILI9341, SPI)", category: "Display", ...look("ili9341"),
    setup: (part) => tft(part, { w: 240, h: 320, mosi: "MOSI", sck: "SCK", reset: "RST", miso: "MISO", bl: "LED" }),
  },
  {
    type: "ili9341-touch", name: "TFT 2.8\" 240×320 + Touch (ILI9341 + XPT2046)", category: "Display", ...look("ili9341-touch"),
    controls: [
      { key: "touch", label: "Touch", type: "button", default: 0 },
      { key: "tx", label: "Touch X", type: "slider", min: 0, max: 1000, step: 10, default: 500 },
      { key: "ty", label: "Touch Y", type: "slider", min: 0, max: 1000, step: 10, default: 500 },
    ],
    setup(part) {
      tft(part, { w: 240, h: 320, mosi: "MOSI", sck: "SCK", reset: "RST", miso: "MISO", bl: "LED" });
      xpt2046(part, { clk: "T_CLK", cs: "T_CS", din: "T_DIN", dout: "T_DO", irq: "T_IRQ", box: [12, 36.5, 144, 192] });
    },
  },
  {
    type: "cyd-display", name: "CYD 2.8\" TFT + Touch", category: "", width: 252, height: 184,
    pins: ["VCC", "GND", "CS", "DC", "MOSI", "SCK", "LED", "MISO", "T_CLK", "T_CS", "T_DIN", "T_DO", "T_IRQ"].map((name) => ({ name, x: 0, y: 0, hidden: true })),
    controls: [
      { key: "touch", label: "Touch screen", type: "button", default: 0 },
      { key: "tx", label: "Touch X", type: "slider", min: 0, max: 1000, step: 10, default: 500 },
      { key: "ty", label: "Touch Y", type: "slider", min: 0, max: 1000, step: 10, default: 500 },
    ],
    // Physical 240x320 glass mounted 90° rotated in landscape inside the 2.8" bezel (224x168 active area = 4:3).
    // Buffer is rotated in tft({ landscape: true }) so <image id="px"> renders upright and pixel-sharp.
    svg: `<rect x="0" y="0" width="252" height="184" rx="3" fill="#17191c" stroke="#363b42" stroke-width="1"/>`
      + `<rect x="8" y="8" width="224" height="168" rx="1" fill="#0c0d0f"/>`
      + `<image id="px" x="8" y="8" width="224" height="168" preserveAspectRatio="none" style="image-rendering:pixelated"/>`
      + `<rect data-control="touchpad" x="8" y="8" width="224" height="168" fill="transparent" style="cursor:crosshair"/>`
      + `<circle id="tdot" cx="120" cy="92" r="4.5" fill="none" stroke="#ffeb3b" stroke-width="1.6" opacity="0" pointer-events="none"/>`
      + `<rect x="236" y="54" width="10" height="76" rx="1" fill="#b88b35" opacity=".7"/>`,
    setup(part) {
      tft(part, { w: 240, h: 320, mosi: "MOSI", sck: "SCK", miso: "MISO", bl: "LED", landscape: true });
      xpt2046(part, { clk: "T_CLK", cs: "T_CS", din: "T_DIN", dout: "T_DO", irq: "T_IRQ", box: [8, 8, 224, 168], landscape: true });
    },
  },
  {
    type: "cyd-rgb", name: "CYD RGB LED (active-low)", category: "", width: 14, height: 14,
    pins: ["VCC", "GND", "R", "G", "B"].map((name) => ({ name, x: 7, y: 7, hidden: true })),
    svg: `<rect x="1" y="1" width="12" height="12" rx="2" fill="#e6e8ec" stroke="#8a8f96" stroke-width=".6"/><circle id="halo" cx="7" cy="7" r="6" fill="#000" opacity="0"/><circle id="lens" cx="7" cy="7" r="3.6" fill="#cfd4da"/>`,
    setup(part) {
      const pins = [part.pin("R"), part.pin("G"), part.pin("B")];
      let dirty = true;
      for (const p of pins) p.onEdge(() => void (dirty = true));
      part.onPower(() => void (dirty = true));
      part.onFrame(() => {
        if (!dirty) return;
        dirty = false;
        const pwr = part.powered(2500);
        // Common-anode RGB LED on CYD: LOW turns channel ON!
        const v = pins.map((p) => (pwr && p.connected && p.read() === 0 ? 1 : 0));
        const lit = v[0] || v[1] || v[2];
        const rgb = v.map((x) => (x ? 255 : 28)).join(",");
        part.show("lens", "fill", lit ? `rgb(${rgb})` : "#cfd4da");
        part.show("halo", "fill", `rgb(${rgb})`);
        part.show("halo", "opacity", lit ? "0.45" : "0");
        part.state("on", lit ? 1 : 0);
        part.state("r", v[0]);
        part.state("g", v[1]);
        part.state("b", v[2]);
      });
    },
  },
  {
    type: "cyd-ldr", name: "CYD Light Sensor (LDR)", category: "", width: 16, height: 14,
    pins: ["VCC", "GND", "AO"].map((name) => ({ name, x: 8, y: 7, hidden: true })),
    controls: [{ key: "light", label: "Ambient light", type: "slider", min: 0, max: 100, step: 5, default: 50, unit: "%" }],
    svg: `<circle cx="8" cy="7" r="5.5" fill="#c97a3a" stroke="#7d4a1e" stroke-width=".8"/><path d="M4.5 5.5h7M4.5 8.5h7" stroke="#f0d9b5" stroke-width=".9"/>`,
    setup(part) {
      let light = 50;
      part.keep(() => [light], (v) => ([light] = v));
      const ao = part.pin("AO");
      const update = () => {
        // Real CYD LDR pulls IO34 lower in brighter light (lower resistance -> lower ADC value)
        const mv = part.powered(2000) ? Math.round(((100 - light) / 100) * 3300) : 0;
        ao.analog(mv);
        part.state("light", light);
      };
      part.onControl("light", (v) => {
        light = Math.max(0, Math.min(100, v));
        update();
      });
      part.onPower(() => update());
      update();
    },
  },
  {
    type: "m5-display", name: "M5Stack 2.0\" 320×240 TFT", category: "", width: 160, height: 120,
    pins: ["VCC", "GND", "CS", "DC", "RST", "MOSI", "SCK", "MISO", "LED"].map((name) => ({ name, x: 0, y: 0, hidden: true })),
    svg: `<rect x="0" y="0" width="160" height="120" rx="3" fill="#121417" stroke="#2c3138" stroke-width="1"/>`
      + `<image id="px" x="4" y="4" width="152" height="112" preserveAspectRatio="none" style="image-rendering:pixelated"/>`,
    setup(part) {
      tft(part, { w: 240, h: 320, mosi: "MOSI", sck: "SCK", reset: "RST", miso: "MISO", bl: "LED", landscape: true });
    },
  },
  {
    type: "cardputer-display", name: "Cardputer 1.14\" 240×135 TFT", category: "", width: 144, height: 82,
    pins: ["VCC", "GND", "CS", "DC", "RST", "MOSI", "SCK", "BL"].map((name) => ({ name, x: 0, y: 0, hidden: true })),
    svg: `<rect x="0" y="0" width="144" height="82" rx="2.5" fill="#101216" stroke="#30363f" stroke-width="1"/>`
      + `<image id="px" x="4" y="4" width="136" height="74" preserveAspectRatio="none" style="image-rendering:pixelated"/>`,
    setup(part) {
      tft(part, { w: 135, h: 240, mosi: "MOSI", sck: "SCK", reset: "RST", bl: "BL", inverted: true, landscape: true });
    },
  },
  {
    type: "cardputer-kb", name: "Cardputer 56-key Matrix", category: "", width: 168, height: 64,
    pins: ["A0", "A1", "A2", "R0", "R1", "R2", "R3", "R4", "R5", "R6"].map((name) => ({ name, x: 0, y: 0, hidden: true })),
    controls: [
      { key: "keyA", label: "Key A", type: "button", default: 0 },
      { key: "keyOk", label: "Enter", type: "button", default: 0 },
    ],
    svg: `<rect x="0" y="0" width="168" height="64" rx="3" fill="#181b21" stroke="#3c434f" stroke-width=".9"/>`
      + [
        ["~", "1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "_", "=", "⌫"],
        ["⇥", "Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P", "[", "]", "\\"],
        ["Fn", "Aa", "A", "S", "D", "F", "G", "H", "J", "K", "L", ";", "'", "↵"],
        ["Ct", "Op", "Al", "Z", "X", "C", "V", "B", "N", "M", ",", ".", "/", "␣"],
      ].map((row, r) => row.map((k, c) => {
        const x = 4 + c * 11.5, y = 5 + r * 14;
        const accent = (r === 2 && c === 0) ? "#c2410c" : (r === 2 && c === 13) ? "#0f766e" : "#2b323e";
        const ctrl = r === 2 && c === 2 ? ` data-control="keyA"` : r === 2 && c === 13 ? ` data-control="keyOk"` : "";
        return `<rect${ctrl} x="${x}" y="${y}" width="10" height="11" rx="1.3" fill="${accent}" stroke="#4b5563" stroke-width=".5"/>`
          + `<text${ctrl} x="${x + 5}" y="${y + 7.2}" font-size="${k.length > 1 ? 3.2 : 4}" text-anchor="middle" fill="#e2e8f0" pointer-events="none">${k}</text>`;
      }).join("")).join(""),
    setup(part) {
      // 74HC138 decodes A0..A2 (0..7); rows R0..R6 are active-low when a key in the selected column is pressed
      const addr = ["A0", "A1", "A2"].map((n) => part.pin(n));
      const rows = Array.from({ length: 7 }, (_, i) => part.pin(`R${i}`));
      let pressedA = 0, pressedOk = 0;
      part.keep(() => [pressedA, pressedOk], (v) => ([pressedA, pressedOk] = v));
      const update = () => {
        const col = addr[0].read() | (addr[1].read() << 1) | (addr[2].read() << 2);
        for (let r = 0; r < 7; r++) {
          const hit = (pressedA && col === 1 && r === 2) || (pressedOk && col === 7 && r === 2);
          if (hit) rows[r].drive(0);
          else rows[r].release();
        }
      };
      for (const a of addr) a.onEdge(update);
      part.onControl("keyA", (v) => { pressedA = v ? 1 : 0; update(); });
      part.onControl("keyOk", (v) => { pressedOk = v ? 1 : 0; update(); });
      update();
    },
  },
  {
    type: "epaper-29", name: "2.9\" 296×128 E-Paper (UC8151D)", category: "", width: 224, height: 100,
    pins: ["VCC", "GND", "CS", "DC", "RST", "MOSI", "SCK", "BUSY"].map((name) => ({ name, x: 0, y: 0, hidden: true })),
    svg: `<rect x="0" y="0" width="224" height="100" rx="2.5" fill="#e6e5de" stroke="#9ea098" stroke-width="1"/>`
      + `<image id="px" x="4" y="4" width="216" height="92" preserveAspectRatio="none" style="image-rendering:pixelated"/>`,
    setup(part) {
      const W = 296, H = 128;
      const ram = new Uint8Array((W * H) >> 3).fill(0xff);
      const rgba = new Uint8ClampedArray(W * H * 4);
      let cmd = 0, ptr = 0, dirty = true;
      part.keep(() => [ram, cmd, ptr, dirty], (v) => ([, cmd, ptr, dirty] = v));
      const busy = part.pin("BUSY");
      busy.drive(1); // UC8151D BUSY is active-low (1 = ready)
      part.pin("RST").onEdge((l) => { if (!l) { ptr = 0; dirty = true; } });
      part.spi({
        clk: "SCK", mosi: "MOSI", cs: "CS",
        onByte: (b) => {
          if (!part.pin("DC").read()) {
            cmd = b;
            if (b === 0x10 || b === 0x13 || b === 0x24) ptr = 0;
            if (b === 0x12 || b === 0x20) dirty = true;
            return 0;
          }
          if ((cmd === 0x13 || cmd === 0x24) && ptr < ram.length) {
            ram[ptr++] = b;
            dirty = true;
          }
          return 0;
        },
      });
      part.onFrame(() => {
        if (!dirty) return;
        dirty = false;
        let black = 0;
        for (let i = 0; i < W * H; i++) {
          const white = (ram[i >> 3] >> (7 - (i & 7))) & 1;
          const o = i * 4;
          if (white) { rgba[o] = 236; rgba[o + 1] = 235; rgba[o + 2] = 228; }
          else { rgba[o] = 24; rgba[o + 1] = 26; rgba[o + 2] = 30; black++; }
          rgba[o + 3] = 255;
        }
        part.pixels("px", W, H, rgba);
        part.state("lit", black);
      });
    },
  },
  {
    type: "led-matrix-53x11", name: "Galactic Unicorn 53×11 RGB Matrix", category: "", width: 266, height: 60,
    pins: ["VCC", "GND", "CLK", "DATA", "LATCH", "BLANK"].map((name) => ({ name, x: 0, y: 0, hidden: true })),
    svg: `<rect x="0" y="0" width="266" height="60" rx="3" fill="#0d0f13" stroke="#2c313a" stroke-width="1"/>`
      + `<rect x="4" y="4" width="258" height="52" fill="#12151b"/>`
      + `<image id="px" x="4" y="4" width="258" height="52" preserveAspectRatio="none" style="image-rendering:pixelated"/>`,
    setup(part) {
      const W = 53, H = 11;
      const rgba = new Uint8ClampedArray(W * H * 4);
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
      let idx = 0, dirty = true;
      part.keep(() => [rgba, idx, dirty], (v) => ([, idx, dirty] = v));
      part.spi({
        clk: "CLK", mosi: "DATA",
        onByte: (b) => {
          const p = Math.floor(idx / 3);
          const ch = idx % 3;
          if (p < W * H) rgba[p * 4 + ch] = b;
          idx = (idx + 1) % (W * H * 3);
          dirty = true;
          return 0;
        },
      });
      part.pin("LATCH").onEdge((l) => { if (l) { idx = 0; dirty = true; } });
      part.onFrame(() => {
        if (!dirty) return;
        dirty = false;
        part.pixels("px", W, H, rgba);
      });
    },
  },
  {
    type: "microbit-matrix", name: "micro:bit 5×5 LED Matrix", category: "", width: 70, height: 70,
    pins: ["R0", "R1", "R2", "R3", "R4", "C0", "C1", "C2", "C3", "C4"].map((name) => ({ name, x: 0, y: 0, hidden: true })),
    svg: `<rect x="0" y="0" width="70" height="70" rx="3" fill="#14161a"/>`
      + Array.from({ length: 5 }, (_, r) =>
          Array.from({ length: 5 }, (_, c) =>
            `<rect id="l${r}_${c}" x="${7 + c * 12.5}" y="${7 + r * 12.5}" width="6" height="9" rx="1.4" fill="#ff2d20" opacity="0.12"/>`,
          ).join(""),
        ).join(""),
    setup(part) {
      // BBC micro:bit V2 5x5 matrix: LED(r,c) lights when Row r is driven HIGH and Col c is driven LOW.
      // Pull cols up and rows down so floating/hi-Z MCU pins never ghost-light LEDs.
      const rows = Array.from({ length: 5 }, (_, i) => part.pin(`R${i}`));
      const cols = Array.from({ length: 5 }, (_, i) => part.pin(`C${i}`));
      for (const r of rows) r.pull("down");
      for (const c of cols) c.pull("up");
      const seen = new Uint8Array(25);
      part.keep(() => [seen], () => {});
      const sample = () => {
        for (let r = 0; r < 5; r++) {
          if (!rows[r].read()) continue;
          for (let c = 0; c < 5; c++) {
            if (!cols[c].read()) seen[r * 5 + c] = 1;
          }
        }
      };
      for (const p of [...rows, ...cols]) p.onEdge(sample);
      part.onFrame(() => {
        sample();
        let lit = 0;
        const bits: string[] = [];
        for (let r = 0; r < 5; r++) {
          for (let c = 0; c < 5; c++) {
            const on = seen[r * 5 + c] || (rows[r].read() && !cols[c].read()) ? 1 : 0;
            seen[r * 5 + c] = 0;
            part.show(`l${r}_${c}`, "opacity", on ? 0.98 : 0.12);
            lit += on;
            bits.push(String(on));
          }
        }
        part.state("lit", lit);
        part.state("bits", bits.join(""));
      });
    },
  },
  {
    type: "ov2640-cam", name: "OV2640 Camera Module (2MP)", category: "", width: 32, height: 32,
    pins: ["VCC", "GND", "SIOD", "SIOC", "VSYNC", "HREF", "PCLK", "XCLK"].map((name) => ({ name, x: 16, y: 16, hidden: true })),
    svg: `<rect x="1" y="1" width="30" height="30" rx="3.5" fill="#16191f" stroke="#4b5360" stroke-width="1"/>`
      + `<circle cx="16" cy="16" r="11.5" fill="#0b0d10" stroke="#646d7a" stroke-width="1.1"/>`
      + `<circle cx="16" cy="16" r="8.2" fill="#151a22" stroke="#38404c" stroke-width=".8"/>`
      + `<circle cx="16" cy="16" r="4.8" fill="#172554" stroke="#3b82f6" stroke-width=".6"/>`
      + `<circle cx="14.2" cy="14.2" r="1.6" fill="#93c5fd" opacity=".75"/>`
      + `<circle cx="17.8" cy="17.6" r=".8" fill="#60a5fa" opacity=".5"/>`
      + `<circle id="rec" cx="27" cy="5" r="1.8" fill="#ef4444" opacity="0.18"/>`,
    setup: ov2640Setup,
  },
  {
    type: "ov2640-module", name: "OV2640 Camera Module (2MP)", category: "Sensor", width: 110, height: 80,
    description: "2MP OV2640 DVP camera breakout with SCCB (I2C 0x30) and 8-bit parallel output. Supports built-in test pattern, live browser webcam, or uploaded photos on ESP32-S3.",
    pins: [
      { name: "3V3", x: 20, y: 0, kind: "vcc", info: "3.3 V power supply" },
      { name: "GND", x: 30, y: 0, kind: "gnd", info: "Ground" },
      { name: "SIOC", x: 40, y: 0, kind: "io", info: "SCCB (I2C) clock" },
      { name: "SIOD", x: 50, y: 0, kind: "io", info: "SCCB (I2C) data (0x30)" },
      { name: "VSYNC", x: 60, y: 0, kind: "io", info: "Vertical sync pulse" },
      { name: "HREF", x: 70, y: 0, kind: "io", info: "Horizontal reference" },
      { name: "PCLK", x: 80, y: 0, kind: "io", info: "Pixel clock" },
      { name: "XCLK", x: 90, y: 0, kind: "io", info: "External master clock (20 MHz)" },
      { name: "D7", x: 20, y: 80, kind: "io", info: "DVP data bit 7 (Y9)" },
      { name: "D6", x: 30, y: 80, kind: "io", info: "DVP data bit 6 (Y8)" },
      { name: "D5", x: 40, y: 80, kind: "io", info: "DVP data bit 5 (Y7)" },
      { name: "D4", x: 50, y: 80, kind: "io", info: "DVP data bit 4 (Y6)" },
      { name: "D3", x: 60, y: 80, kind: "io", info: "DVP data bit 3 (Y5)" },
      { name: "D2", x: 70, y: 80, kind: "io", info: "DVP data bit 2 (Y4)" },
      { name: "D1", x: 80, y: 80, kind: "io", info: "DVP data bit 1 (Y3)" },
      { name: "D0", x: 90, y: 80, kind: "io", info: "DVP data bit 0 (Y2)" },
    ],
    svg: `<rect x="4" y="4" width="102" height="72" rx="4" fill="#13222b" stroke="#2c4858" stroke-width="1.2"/>`
      + `<rect x="39" y="24" width="32" height="32" rx="3.5" fill="#16191f" stroke="#4b5360" stroke-width="1"/>`
      + `<circle cx="55" cy="40" r="11.5" fill="#0b0d10" stroke="#646d7a" stroke-width="1.1"/>`
      + `<circle cx="55" cy="40" r="8.2" fill="#151a22" stroke="#38404c" stroke-width=".8"/>`
      + `<circle cx="55" cy="40" r="4.8" fill="#172554" stroke="#3b82f6" stroke-width=".6"/>`
      + `<circle cx="53.2" cy="38.2" r="1.6" fill="#93c5fd" opacity=".75"/>`
      + `<circle cx="56.8" cy="41.6" r=".8" fill="#60a5fa" opacity=".5"/>`
      + `<circle id="rec" cx="95" cy="24" r="2.2" fill="#ef4444" opacity="0.2"/>`
      + ["3V3", "GND", "SIOC", "SIOD", "VSYNC", "HREF", "PCLK", "XCLK"].map((n, i) => `<text x="${20 + i * 10}" y="14" text-anchor="middle" font-size="3.4" font-family="monospace" fill="#cbd5e1">${n}</text>`).join("")
      + ["D7", "D6", "D5", "D4", "D3", "D2", "D1", "D0"].map((n, i) => `<text x="${20 + i * 10}" y="71" text-anchor="middle" font-size="4.2" font-family="monospace" fill="#cbd5e1">${n}</text>`).join("")
      + `<text x="12" y="42" font-size="5" font-weight="700" font-family="monospace" fill="#94a3b8">OV</text>`
      + `<text x="12" y="48" font-size="4.5" font-family="monospace" fill="#64748b">2640</text>`
      + `<text x="77" y="42" font-size="4.5" font-family="monospace" fill="#94a3b8">2MP</text>`,
    setup: ov2640Setup,
  },
  ...([
    ["st7735", "TFT 128×160 (ST7735, SPI)", 128, 160], ["st7789", "TFT 240×240 (ST7789, SPI)", 240, 240], ["st7789-320", "TFT 240×320 (ST7789, SPI)", 240, 320],
  ] as const).map(([type, name, w, h]): PartDef => {
    return {
      type, name, category: "Display", ...look(type),
      description: type === "st7735" ? "For the \"black tab\" settings of the Adafruit library. MOSI goes to SDA." : "MOSI goes to SDA; CS unconnected means always selected.",
      setup: (part) => tft(part, { w, h, mosi: "SDA", sck: "SCK", reset: "RST", gramH: type === "st7789" ? 320 : h, inverted: type !== "st7735" }),
    };
  }),
  {
    type: "pcd8544", name: "LCD 84×48 (Nokia 5110)", category: "Display", ...look("pcd8544"),
    setup(part) {
      const ram = new Uint8Array(504);
      const read = screenStates(part);
      const rgba = new Uint8ClampedArray(84 * 48 * 4).fill(255);
      part.keep(() => [ram], () => {});
      let x = 0, y = 0, extended = false, vertical = false, asleep = true, show = 0, dirty = true;
      part.keep(() => [x, y, extended, vertical, asleep, show, dirty], (v) => ([x, y, extended, vertical, asleep, show, dirty] = v));
      part.pin("RST").onEdge((l) => {
        if (!l) [x, y, extended, vertical, asleep, show, dirty] = [0, 0, false, false, true, 0, true];
      });
      part.spi({
        clk: "CLK", mosi: "DIN", cs: "CE",
        onByte: (b) => {
          dirty = true;
          if (part.pin("DC").read()) {
            ram[y * 84 + x] = b;
            if (vertical) {
              if (++y > 5) [y, x] = [0, (x + 1) % 84];
            } else if (++x > 83) [x, y] = [0, (y + 1) % 6];
          } else if ((b & 0xf8) === 0x20) [extended, vertical, asleep] = [(b & 1) !== 0, (b & 2) !== 0, (b & 4) !== 0];
          else if (extended) return;
          else if (b & 0x80) x = (b & 0x7f) % 84;
          else if (b & 0x40) y = (b & 7) % 6;
          else if (b & 0x08) show = (b & 1) | ((b >> 1) & 2);
        },
      });
      part.onPower(() => void (dirty = true));
      part.onFrame(() => {
        if (!dirty) return;
        dirty = false;
        const on = part.powered(2600) && !asleep;
        for (let i = 0; i < 84 * 48; i++) {
          const bit = (ram[(Math.floor(i / 84) >> 3) * 84 + (i % 84)] >> (Math.floor(i / 84) & 7)) & 1;
          // Blank, all on, normal, inverse.
          const v = !on || show === 0 ? 0 : show === 1 ? 1 : show === 2 ? bit : 1 - bit;
          rgba.set(v ? [30, 40, 30] : [150, 170, 140], i * 4);
        }
        part.pixels("px", 84, 48, rgba);
        part.state("on", on ? 1 : 0);
        read(84, 48, (i) => rgba[i * 4] === 30);
      });
    },
  },
  {
    type: "tm1637", name: "4-digit display (TM1637)", category: "Display", ...look("tm1637"),
    setup(part) {
      const clk = part.pin("CLK");
      const dio = part.pin("DIO");
      clk.pull("up");
      dio.pull("up");
      const mem = new Uint8Array(6);
      part.keep(() => [mem], () => {});
      let active = false, n = 0, v = 0, count = 0, addr = 0, fixed = false, level = 0, dirty = true, ack = false;
      part.keep(() => [active, n, v, count, addr, fixed, level, dirty, ack], (x) => ([active, n, v, count, addr, fixed, level, dirty, ack] = x));
      const byte = (b: number) => {
        dirty = true;
        if (count++ === 0) {
          if ((b & 0xc0) === 0x40) fixed = (b & 4) !== 0;
          else if ((b & 0xc0) === 0xc0) addr = b & 7;
          else if ((b & 0xc0) === 0x80) level = b & 8 ? (b & 7) + 1 : 0;
          return;
        }
        if (addr < 6) mem[addr] = b;
        if (!fixed) addr++;
      };
      dio.onEdge((l) => {
        if (ack || !clk.read()) return;
        active = l === 0;
        n = count = v = 0;
      });
      clk.onEdge((l) => {
        if (!active) return;
        if (l) {
          if (n < 8) v |= dio.read() << n;
          n++;
        } else if (n === 8) {
          if (part.powered(3000)) {
            ack = true;
            dio.drive(0);
          }
          byte(v);
        } else if (n === 9) {
          dio.release();
          ack = false;
          n = v = 0;
        }
      });
      part.onPower(() => void (dirty = true));
      part.onFrame(() => {
        if (!dirty) return;
        dirty = false;
        const on = part.powered(3000) ? 0.4 + level * 0.075 : 0;
        for (let d = 0; d < 4; d++) SEGMENTS.forEach(([s], i) => part.show(`d${d}${s}`, "opacity", level && on && (mem[d] >> i) & 1 ? on : 0.12));
        for (const c of ["colonA", "colonB"]) part.show(c, "opacity", level && on && mem[1] & 0x80 ? on : 0.12);
        // "12:34" with the colon, as it reads; dark when off.
        const lit = level && on;
        const d = [0, 1, 2, 3].map((i) => (lit ? segChar(mem[i] & 0x7f) : " "));
        part.state("text", `${d[0]}${d[1]}${lit && mem[1] & 0x80 ? ":" : ""}${d[2]}${d[3]}`);
      });
    },
  },
  {
    type: "four-digit", name: "7-segment, 4 digits", category: "Display", ...look("four-digit"),
    description: "Segments A to G and DP are shared; D1 to D4 choose the digit.",
    props: [{ key: "common", label: "Common", type: "select", default: "cathode", options: ["cathode", "anode"] }],
    setup(part) {
      const anode = part.prop<string>("common") === "anode";
      const glows: number[][] = [];
      for (let d = 0; d < 4; d++) {
        glows.push([]);
        for (const [i, s] of ["A", "B", "C", "D", "E", "F", "G", "DP"].entries()) {
          const led = anode ? part.diode(`D${d + 1}`, s, { vf: 1900, rs: 15 }) : part.diode(s, `D${d + 1}`, { vf: 1900, rs: 15 });
          part.onFrame(() => {
            const g = Math.min(1, Math.pow(led.average() / 4, 0.5));
            glows[d][i] = g;
            part.show(`d${d}${s}`, "opacity", Math.round((0.12 + 0.88 * g) * 100) / 100);
          });
        }
      }
      // Multiplexed digits glow a quarter of the time, so a segment reads as lit from a lower glow.
      part.onFrame(() => part.state("text", glows.map((g) => segChar(g.reduce((m, x, i) => m | (x >= 0.25 ? 1 << i : 0), 0))).join("")));
    },
  },
  {
    type: "seven-segment", name: "7-segment digit", category: "Display", ...look("seven-segment"),
    props: [{ key: "common", label: "Common", type: "select", default: "cathode", options: ["cathode", "anode"] }, { key: "color", label: "Color", type: "color", default: "#ff3b30" }],
    setup(part) {
      const anode = part.prop<string>("common") === "anode";
      part.switch("COM", "COM2", true);
      const glows: number[] = [];
      for (const [i, s] of ["A", "B", "C", "D", "E", "F", "G", "DP"].entries()) {
        const d = anode ? part.diode("COM", s, { vf: 1900, rs: 15 }) : part.diode(s, "COM", { vf: 1900, rs: 15 });
        part.onFrame(() => {
          glows[i] = Math.min(1, Math.pow(d.average() / 8, 0.5));
          part.show(s, "opacity", Math.round((0.12 + 0.88 * glows[i]) * 100) / 100);
        });
      }
      part.onFrame(() => part.state("text", segChar(glows.reduce((m, x, i) => m | (x >= 0.25 ? 1 << i : 0), 0))));
    },
  },
  {
    type: "max7219", name: "LED matrix 8×8 (MAX7219)", category: "Display", ...look("max7219"),
    setup(part) {
      const regs = new Uint8Array(16);
      const last: number[] = [];
      part.keep(() => [regs, last], () => {});
      const rgba = new Uint8ClampedArray(8 * 8 * 4).fill(255);
      const read = screenStates(part);
      let dirty = true;
      part.keep(() => [dirty], (v) => ([dirty] = v));
      part.spi({
        clk: "CLK", mosi: "DIN", cs: "CS",
        onSelect: (sel) => {
          if (!sel && last.length >= 2) {
            regs[last[last.length - 2] & 15] = last[last.length - 1];
            dirty = true;
          }
          last.length = 0;
        },
        onByte: (b) => {
          last.push(b);
          if (last.length > 2) last.shift();
          return 0;
        },
      });
      part.onFrame(() => {
        if (!dirty) return;
        dirty = false;
        const lit = regs[12] & 1 && part.powered(3000);
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            const on = lit && (regs[15] & 1 || (regs[1 + y] >> (7 - x)) & 1);
            rgba.set(on ? [150 + ((regs[10] & 15) * 105) / 15, 40, 30, 255] : [50, 30, 30, 255], (y * 8 + x) * 4);
          }
        }
        part.pixels("px", 8, 8, rgba);
        read(8, 8, (i) => rgba[i * 4] >= 150);
      });
    },
  },
];

/** Character LCD controller, shared by the parallel and I²C modules. */
class Hd44780 {
  wide = true;
  private readonly part: PartApi;
  private ddram = new Uint8Array(0x80).fill(0x20);
  private cgram = new Uint8Array(64);
  private addr = 0;
  private cg = false;
  private increment = 1;
  private shiftOnWrite = false;
  private shift = 0;
  private on = false;
  private cursor = false;
  private blink = false;
  private half = -1;
  private readHalf = false;
  private lit = 1;
  private dirty = true;
  private blinkState = -1;
  private readonly cols: number;
  private readonly rows: number;
  private rgba: Uint8ClampedArray;

  constructor(part: PartApi, cols = 16, rows = 2) {
    this.part = part;
    this.cols = cols;
    this.rows = rows;
    this.rgba = new Uint8ClampedArray(cols * 6 * rows * 9 * 4).fill(255);
    part.onPower(() => void (this.dirty = true));
  }

  light(on: number): void {
    const v = on ? 1 : 0;
    if (v !== this.lit) this.dirty = true;
    this.lit = v;
  }

  write(rs: number, v: number): void {
    if (!this.wide) {
      if (this.half < 0) {
        this.half = v & 0xf0;
        return;
      }
      v = this.half | (v >> 4);
      this.half = -1;
    }
    this.dirty = true;
    if (rs) {
      if (this.cg) this.cgram[this.addr & 63] = v;
      else this.ddram[this.addr & 127] = v;
      this.step();
      return;
    }
    if (v & 0x80) [this.addr, this.cg] = [v & 127, false];
    else if (v & 0x40) [this.addr, this.cg] = [v & 63, true];
    else if (v & 0x20) {
      const wide = (v & 0x10) !== 0;
      if (wide !== this.wide) this.half = -1;
      this.wide = wide;
    } else if (v & 0x10) {
      const d = v & 4 ? 1 : -1;
      if (v & 8) this.shift -= d;
      else this.addr = (this.addr + d) & 127;
    } else if (v & 8) [this.on, this.cursor, this.blink] = [(v & 4) !== 0, (v & 2) !== 0, (v & 1) !== 0];
    else if (v & 4) [this.increment, this.shiftOnWrite] = [v & 2 ? 1 : -1, (v & 1) !== 0];
    else if (v & 2) [this.addr, this.shift, this.cg] = [0, 0, false];
    else if (v & 1) {
      this.ddram.fill(0x20);
      [this.addr, this.shift, this.cg, this.increment] = [0, 0, false, 1];
    }
  }

  private step(): void {
    this.addr += this.increment;
    if (this.cg) {
      this.addr &= 63;
      return;
    }
    if (this.addr === 0x28) this.addr = 0x40;
    else if (this.addr === 0x68) this.addr = 0;
    else if (this.addr < 0) this.addr = 0x67;
    else if (this.addr === 0x3f) this.addr = 0x27;
    if (this.shiftOnWrite) this.shift += this.increment;
  }

  read(rs: number): number {
    const v = rs ? (this.cg ? this.cgram[this.addr & 63] : this.ddram[this.addr & 127]) : this.addr;
    return this.wide ? v : this.readHalf ? (v << 4) & 0xf0 : v & 0xf0;
  }

  readDone(): void {
    if (this.wide) return;
    this.readHalf = !this.readHalf;
  }

  paint(id: string): void {
    const phase = this.blink ? Math.floor(this.part.now() / 400000) & 1 : 0;
    if (!this.dirty && phase === this.blinkState) return;
    this.dirty = false;
    this.blinkState = phase;
    const power = this.part.powered(2700);
    const bg = power && this.lit ? [168, 200, 60] : [84, 100, 50];
    for (let i = 0; i < this.rgba.length; i += 4) this.rgba.set(bg, i);
    if (power && this.on) {
      for (let row = 0; row < this.rows; row++) {
        for (let c = 0; c < this.cols; c++) {
          // Rows 3 and 4 go on where 1 and 2 leave off.
          const pos = (((c + (row >> 1) * this.cols + this.shift) % 40) + 40) % 40;
          const a = (row & 1) * 0x40 + pos;
          const ch = this.ddram[a];
          const here = !this.cg && a === this.addr;
          for (let y = 0; y < 8; y++) {
            let bits = ch < 16 ? this.cgram[(ch & 7) * 8 + y] : glyphRow(ch, y);
            if (here && this.cursor && y === 7) bits = 31;
            if (here && this.blink && phase) bits = 31;
            for (let x = 0; x < 5; x++) {
              if ((bits >> (4 - x)) & 1) this.rgba.set([24, 40, 12], ((row * 9 + y) * this.cols * 6 + c * 6 + x) * 4);
            }
          }
        }
      }
    }
    this.part.pixels(id, this.cols * 6, this.rows * 9, this.rgba);
    // For tests: each row as text, custom characters as "?", trailing spaces kept.
    const lines: string[] = [];
    for (let row = 0; row < this.rows; row++) {
      let line = "";
      for (let c = 0; c < this.cols; c++) {
        const pos = (((c + (row >> 1) * this.cols + this.shift) % 40) + 40) % 40;
        const ch = this.ddram[(row & 1) * 0x40 + pos];
        line += !(power && this.on) ? " " : ch < 16 ? "?" : ch === 0xdf ? "°" : ch >= 0x20 && ch <= 0x7e ? String.fromCharCode(ch) : "?";
      }
      lines.push(line);
      this.part.state(`line${row + 1}`, line);
    }
    this.part.state("text", lines.join("\n"));
    this.part.state("backlight", power && this.lit ? 1 : 0);
  }
}

function glyphRow(ch: number, y: number): number {
  if (ch === 0xdf) return [14, 10, 14, 0, 0, 0, 0, 0][y];
  if (ch === 0xff) return 31;
  if (ch < 0x20 || ch > 0x7e) return 0;
  let bits = 0;
  for (let x = 0; x < 5; x++) if ((FONT5X8[(ch - 32) * 5 + x] >> y) & 1) bits |= 1 << (4 - x);
  return bits;
}

/** Shared OV2640 sensor model (SCCB 0x30 + live browser webcam / uploaded JPEG frame bridge). */
function ov2640Setup(part: PartApi): void {
  const bank0 = new Uint8Array(256);
  const bank1 = new Uint8Array(256);
  bank1[0x0a] = 0x26; // PID
  bank1[0x0b] = 0x42; // VER
  bank1[0x1c] = 0x7f; // MIDH
  bank1[0x1d] = 0xa2; // MIDL
  let bank = 0, reg = 0, first = true, frames = 0;
  let source = "pattern";
  let liveBytes = 0;
  part.keep(
    () => [bank0, bank1, bank, reg, first, frames, source, liveBytes],
    (v) => ([, , bank, reg, first, frames, source, liveBytes] = v),
  );
  part.i2c({
    sda: "SIOD", scl: "SIOC", address: 0x30,
    onStart: () => { first = true; return part.powered(2500); },
    onWrite: (b) => {
      if (first) { reg = b; first = false; }
      else {
        if (reg === 0xff) bank = b & 1;
        else (bank ? bank1 : bank0)[reg] = b;
        frames++;
        reg = (reg + 1) & 0xff;
      }
    },
    onRead: () => {
      const v = (bank ? bank1 : bank0)[reg];
      reg = (reg + 1) & 0xff;
      return v;
    },
    onStop: () => { first = true; },
  });
  part.onData((raw) => {
    if (!raw || typeof raw !== "object") return;
    const msg = (raw as { camFrame?: { jpeg: Uint8Array | null; fmt?: number; source?: string; rgb?: [number, number, number] } }).camFrame;
    if (!msg) return;
    const jpeg = msg.jpeg instanceof Uint8Array && msg.jpeg.length > 0 ? msg.jpeg : null;
    part.setCameraFrame?.(jpeg, msg.fmt ?? 0);
    if (Array.isArray(msg.rgb) && msg.rgb.length >= 3) {
      bank0[0xd0] = Math.max(0, Math.min(255, Math.round(msg.rgb[0]))) & 0xff;
      bank0[0xd1] = Math.max(0, Math.min(255, Math.round(msg.rgb[1]))) & 0xff;
      bank0[0xd2] = Math.max(0, Math.min(255, Math.round(msg.rgb[2]))) & 0xff;
      bank0[0xd3] = (bank0[0xd3] + 1) & 0xff;
    }
    source = jpeg ? (msg.source ?? "webcam") : "pattern";
    liveBytes = jpeg ? jpeg.length : 0;
  });
  part.onFrame(() => {
    const active = frames > 0 || source !== "pattern";
    part.show("rec", "opacity", active ? 0.95 : 0.18);
    part.state("pid", "0x2642");
    part.state("source", source);
    part.state("bytes", liveBytes);
    part.state("frames", frames);
  });
}
