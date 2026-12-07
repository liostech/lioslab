// Sensors, actuators and logic chips.

import type { PartApi, PartDef } from "../parts.ts";
import { look } from "./looks.ts";
import { bcd, regDevice } from "./helpers.ts";

/** DHT11/DHT22 reply to a start pulse on a shared data line. */
function dht(part: PartApi, encode: (t: number, h: number) => number[], startUs: number): void {
  const d = part.pin("DATA");
  d.pull("up", 10000);
  let low = -1;
  let busy = false;
  part.keep(() => [low, busy], (v) => ([low, busy] = v));
  d.onEdge((level, us) => {
    if (busy) return;
    if (!level) {
      low = us;
      return;
    }
    if (low < 0 || us - low < startUs || !part.powered()) return;
    const b = encode(part.control("temp"), part.control("hum"));
    b.push((b[0] + b[1] + b[2] + b[3]) & 255);
    busy = true;
    let t = 30;
    const set = (v: 0 | null, for_: number) => {
      part.after(t, () => (v === 0 ? d.drive(0) : d.release()));
      t += for_;
    };
    set(0, 80);
    set(null, 80);
    for (const byte of b) {
      for (let i = 7; i >= 0; i--) {
        set(0, 50);
        set(null, (byte >> i) & 1 ? 70 : 26);
      }
    }
    set(0, 50);
    part.after(t, () => {
      d.release();
      busy = false;
      low = -1;
    });
  });
}

const climate = [
  { key: "temp", label: "Temperature", type: "slider" as const, default: 24, min: -20, max: 60, step: 0.1, unit: "°C" },
  { key: "hum", label: "Humidity", type: "slider" as const, default: 55, min: 0, max: 100, step: 0.1, unit: "%" },
];

/** Seven time registers; what follows them is the caller's. */
function clock(part: PartApi, read: (r: number) => number, write: (r: number, v: number) => void, wrap: number): void {
  // Virtual time since the epoch set by the firmware, starting at 2026-01-01.
  let base = Date.UTC(2026, 0, 1) / 1000;
  let from = 0;
  const now = () => new Date((base + Math.floor((part.now() - from) / 1e6)) * 1000);
  const fields = () => {
    const d = now();
    return [d.getUTCSeconds(), d.getUTCMinutes(), d.getUTCHours(), d.getUTCDay() + 1, d.getUTCDate(), d.getUTCMonth() + 1, d.getUTCFullYear() % 100].map(bcd);
  };
  let latch: number[] = fields();
  part.keep(() => [base, from, latch], (v) => ([base, from, latch] = v));
  regDevice(part, 0x68, (r) => {
    if (r === 0) latch = fields();
    return r < 7 ? latch[r] : read(r);
  }, (r, v) => {
    if (r >= 7) return write(r, v);
    const f = fields();
    f[r] = v;
    const n = f.map((x, i) => {
      const y = i === 0 ? x & 0x7f : i === 2 ? x & 0x3f : i === 5 ? x & 0x1f : x;
      return (y >> 4) * 10 + (y & 15);
    });
    base = Date.UTC(2000 + n[6], n[5] - 1, n[4], n[2], n[1], n[0]) / 1000;
    from = part.now();
  }, wrap);
}

export const modules: PartDef[] = [
  {
    type: "servo", name: "Servo (SG90)", category: "Output", ...look("servo"),
    setup(part) {
      const p = part.pin("PWM");
      const vPlus = part.pin("V+");
      const gnd = part.pin("GND");
      // SG90 draws ~10 mA holding position and ~250 mA while moving.
      const load = part.resistor("V+", "GND", 500);
      let rise = 0;
      let target = 90;
      let angle = 90;
      part.keep(() => [rise, target, angle], (v) => ([rise, target, angle] = v));
      p.onEdge((l, us) => {
        if (l) rise = us;
        else {
          const w = us - rise;
          if (w > 400 && w < 2700) target = Math.max(0, Math.min(180, ((w - 544) / (2400 - 544)) * 180));
        }
      });
      part.onFrame((us) => {
        const powered = part.powered(3000);
        const moving = powered && Math.abs(target - angle) > 0.5;
        if (powered) {
          // 60 degrees in 0.1 s.
          const step = us * 6e-4;
          angle += Math.max(-step, Math.min(step, target - angle));
          const vMv = Math.max(3000, vPlus.mv() - gnd.mv());
          load.set(moving ? Math.max(12, vMv / 250) : Math.max(100, vMv / 10));
        } else {
          load.set(10000);
        }
        part.show("horn", "transform", `rotate(${(angle - 90).toFixed(1)} 54 30)`);
        part.state("angle", Math.round(angle * 10) / 10);
      });
    },
  },
  {
    type: "stepper", name: "Stepper 28BYJ-48 + ULN2003", category: "Output", ...look("stepper"),
    setup(part) {
      const pins = ["IN1", "IN2", "IN3", "IN4"].map((n) => part.pin(n));
      const seq = [1, 3, 2, 6, 4, 12, 8, 9];
      let last = -1;
      let pos = 0;
      part.keep(() => [last, pos], (v) => ([last, pos] = v));
      for (const p of pins) {
        p.onEdge(() => {
          const s = seq.indexOf(pins.reduce((v, q, i) => v | (q.read() << i), 0));
          if (s < 0 || !part.powered(4000)) return;
          if (last >= 0) {
            let d = (s - last) & 7;
            if (d > 4) d -= 8;
            if (d !== 4) pos += d;
          }
          last = s;
        });
      }
      part.onFrame(() => {
        part.show("shaft", "transform", `rotate(${((pos * 360) / 4096).toFixed(1)} 45 28)`);
        // Half steps, 4096 a turn; + clockwise. The angle counts whole turns too.
        part.state("steps", pos);
        part.state("angle", Math.round(((pos * 360) / 4096) * 10) / 10);
      });
    },
  },
  {
    type: "hc-sr04", name: "Ultrasonic distance (HC-SR04)", category: "Sensor", ...look("hc-sr04"),
    controls: [{ key: "cm", label: "Distance", type: "slider", default: 40, min: 2, max: 400, step: 1, unit: "cm" }],
    setup(part) {
      const echo = part.pin("ECHO");
      let rise = 0;
      let busy = false;
      part.keep(() => [rise, busy], (v) => ([rise, busy] = v));
      echo.drive(0);
      part.pin("TRIG").onEdge((l, us) => {
        if (l) rise = us;
        else if (us - rise >= 9 && !busy && part.powered(4000)) {
          busy = true;
          part.after(450, () => echo.drive(1));
          part.after(450 + Math.min(part.control("cm") * 58.2, 38000), () => {
            echo.drive(0);
            busy = false;
          });
        }
      });
    },
  },
  {
    type: "dht22", name: "Temperature & humidity (DHT22)", category: "Sensor", ...look("dht22"), controls: climate,
    setup: (part) => dht(part, (t, h) => {
      const rh = Math.round(h * 10);
      const tt = Math.round(Math.abs(t) * 10) | (t < 0 ? 0x8000 : 0);
      return [rh >> 8, rh & 255, tt >> 8, tt & 255];
    }, 700),
  },
  {
    type: "dht11", name: "Temperature & humidity (DHT11)", category: "Sensor", ...look("dht11"), controls: climate,
    setup: (part) => dht(part, (t, h) => [Math.round(h), 0, Math.max(0, Math.floor(t)), Math.round((Math.max(0, t) % 1) * 10)], 15000),
  },
  {
    type: "ds18b20", name: "Temperature probe (DS18B20)", category: "Sensor", ...look("ds18b20"),
    controls: [{ key: "temp", label: "Temperature", type: "slider", default: 21.5, min: -55, max: 125, step: 0.1, unit: "°C" }],
    setup(part) {
      const dq = part.pin("DQ");
      const rom = [0x28, 0x4c, 0x49, 0x4f, 0x53, 0x01, 0x00];
      const crc = (b: number[]) => {
        let c = 0;
        for (let x of b) for (let i = 0; i < 8; i++, x >>= 1) c = (c ^ x) & 1 ? (c >> 1) ^ 0x8c : c >> 1;
        return c;
      };
      rom.push(crc(rom));
      let fall = 0, mine = false;
      type Mode = "rom" | "fn" | "read" | "write" | "search" | "match" | "off";
      let mode = "off" as Mode;
      let bits = 0, n = 0, out: number[] = [], searchBit = 0, searchStep = 0, matched = true;
      let th = 0x4b, tl = 0x46, cfg = 0x7f, writeIdx = 0;
      const scratch = () => {
        const t = Math.round(part.control("temp") * 16) & 0xffff;
        const b = [t & 255, t >> 8, th, tl, cfg, 0xff, 0, 0x10];
        return [...b, crc(b)];
      };
      const load = (bytes: number[]) => {
        out = bytes.flatMap((b) => Array.from({ length: 8 }, (_, i) => (b >> i) & 1));
        mode = "read";
      };
      let after = "fn" as Mode;
      part.keep(
        () => [fall, mine, mode, bits, n, out, searchBit, searchStep, matched, after, th, tl, cfg, writeIdx],
        (v) => ([fall, mine, mode, bits, n, out, searchBit, searchStep, matched, after, th, tl, cfg, writeIdx] = v),
      );
      const command = (c: number) => {
        bits = 0;
        n = 0;
        if (mode === "rom") {
          if (c === 0xcc) mode = "fn";
          else if (c === 0x33) {
            load(rom);
            after = "fn";
          } else if (c === 0x55) [mode, matched] = ["match", true];
          else if (c === 0xf0) [mode, searchBit, searchStep] = ["search", 0, 0];
          else mode = "off";
        } else if (mode === "write") {
          if (writeIdx === 0) th = c;
          else if (writeIdx === 1) tl = c;
          else {
            cfg = (c & 0x60) | 0x1f;
            mode = "off";
          }
          writeIdx++;
        } else if (c === 0xbe) {
          load(scratch());
          after = "off";
        } else if (c === 0x44 || c === 0xb4) {
          after = "off";
          load([255]);
        } else if (c === 0x4e) {
          mode = "write";
          writeIdx = 0;
        } else mode = "off";
      };
      const romBit = (i: number) => (rom[i >> 3] >> (i & 7)) & 1;
      const reply = (bit: number) => {
        if (bit) return;
        mine = true;
        dq.drive(0);
        part.after(28, () => {
          dq.release();
          mine = false;
        });
      };
      dq.onEdge((level, us) => {
        if (!level) {
          if (mine) return;
          fall = us;
          if (mode === "read") {
            reply(out.length ? out.shift()! : 1);
            if (!out.length) mode = after;
          } else if (mode === "search" && searchStep < 2) reply(searchStep === 0 ? romBit(searchBit) : 1 - romBit(searchBit));
          return;
        }
        if (mine) return;
        const w = us - fall;
        if (w > 400) {
          mode = part.powered(2700) ? "rom" : "off";
          bits = n = 0;
          if (mode === "rom") {
            part.after(30, () => {
              mine = true;
              dq.drive(0);
              part.after(120, () => {
                dq.release();
                part.after(1, () => void (mine = false));
              });
            });
          }
          return;
        }
        const bit = w < 15 ? 1 : 0;
        if (mode === "search") {
          if (searchStep++ < 2) return;
          searchStep = 0;
          if (bit !== romBit(searchBit)) mode = "off";
          else if (++searchBit === 64) mode = "fn";
        } else if (mode === "match") {
          if (bit !== romBit(n)) matched = false;
          if (++n === 64) {
            n = 0;
            mode = matched ? "fn" : "off";
          }
        } else if (mode === "rom" || mode === "fn" || mode === "write") {
          bits |= bit << n;
          if (++n === 8) command(bits);
        }
      });
    },
  },
  {
    type: "pir", name: "Motion sensor (PIR)", category: "Sensor", ...look("pir"),
    controls: [{ key: "motion", label: "Motion", type: "button", default: 0 }],
    setup(part) {
      const out = part.pin("OUT");
      out.drive(0);
      let off: { cancel(): void } | null = null;
      part.keep(() => [off], (v) => ([off] = v));
      part.onControl("motion", (v) => {
        if (!v || !part.powered(4000)) return;
        out.analog(3300, 50);
        off?.cancel();
        off = part.after(2e6, () => out.drive(0));
      });
    },
  },
  {
    type: "mpu6050", name: "Accelerometer & gyro (MPU-6050)", category: "Sensor", ...look("mpu6050"),
    controls: [
      ...["x", "y", "z"].map((a) => ({ key: `a${a}`, label: `Accel ${a.toUpperCase()}`, type: "slider" as const, default: a === "z" ? 1 : 0, min: -2, max: 2, step: 0.01, unit: "g" })),
      ...["x", "y", "z"].map((a) => ({ key: `g${a}`, label: `Gyro ${a.toUpperCase()}`, type: "slider" as const, default: 0, min: -250, max: 250, step: 1, unit: "°/s" })),
      { key: "temp", label: "Temperature", type: "slider", default: 25, min: -20, max: 60, unit: "°C" },
    ],
    setup(part) {
      const regs = new Uint8Array(128);
      part.keep(() => [regs], () => {});
      regs[0x6b] = 0x40;
      regs[0x75] = 0x68;
      const be = (v: number, r: number, base: number) => {
        const c = Math.max(-32768, Math.min(32767, Math.round(v))) & 0xffff;
        return r === base ? c >> 8 : c & 255;
      };
      const read = (r: number): number => {
        const as = 16384 >> ((regs[0x1c] >> 3) & 3);
        const gs = 131 / (1 << ((regs[0x1b] >> 3) & 3));
        if (r >= 0x3b && r <= 0x40) return be(part.control(["ax", "ay", "az"][(r - 0x3b) >> 1]) * as, r, r - ((r - 0x3b) & 1));
        if (r === 0x41 || r === 0x42) return be((part.control("temp") - 36.53) * 340, r, 0x41);
        if (r >= 0x43 && r <= 0x48) return be(part.control(["gx", "gy", "gz"][(r - 0x43) >> 1]) * gs, r, r - ((r - 0x43) & 1));
        if (r === 0x3a) return 1;
        return regs[r];
      };
      regDevice(part, () => [0x68 + part.pin("AD0").read()], read, (r, v) => {
        if (r === 0x6b && v & 0x80) regs.fill(0, 0, 0x75);
        else if (r !== 0x75) regs[r] = v;
      }, 128);
    },
  },
  {
    type: "ds1307", name: "Real-time clock (DS1307)", category: "Sensor", ...look("ds1307"),
    setup: (part) => {
      const ram = new Uint8Array(64);
      part.keep(() => [ram], () => {});
      clock(part, (r) => ram[r], (r, v) => void (ram[r] = v), 64);
    },
  },
  {
    type: "ds3231", name: "Precise clock (DS3231)", category: "Sensor", ...look("ds3231"),
    controls: [{ key: "temp", label: "Temperature", type: "slider", default: 25, min: -40, max: 85, step: 0.25, unit: "°C" }],
    setup(part) {
      const regs = new Uint8Array(19);
      part.keep(() => [regs], () => {});
      regs[0x0e] = 0x1c;
      regs[0x0f] = 0x88; // the oscillator has been stopped
      const sqw = part.pin("SQW");
      part.every(500000, () => {
        if (part.powered(2300) && !(regs[0x0e] & 4) && Math.floor(part.now() / 500000) & 1) sqw.drive(0);
        else sqw.release();
      });
      clock(part, (r) => {
        const t = Math.round(part.control("temp") * 4) & 0x3ff;
        return r === 0x11 ? t >> 2 : r === 0x12 ? (t & 3) << 6 : regs[r];
      }, (r, v) => {
        if (r === 0x0f) regs[r] = (v & 8) | (regs[r] & v & 0x83);
        else if (r < 0x11) regs[r] = v;
      }, 19);
    },
  },
  {
    type: "eeprom", name: "EEPROM 24C256", category: "Logic", ...look("eeprom"),
    setup(part) {
      const mem = new Uint8Array(32768).fill(255);
      part.keep(() => [mem], () => {});
      let ptr = 0;
      let n = 0;
      part.keep(() => [ptr, n], (v) => ([ptr, n] = v));
      part.i2c({
        sda: "SDA", scl: "SCL", address: 0x50,
        onStart: (read) => {
          if (!read) n = 0;
        },
        onWrite: (b) => {
          if (n === 0) ptr = (b & 0x7f) << 8;
          else if (n === 1) ptr |= b;
          else {
            mem[ptr] = b;
            ptr = (ptr & ~63) | ((ptr + 1) & 63);
          }
          n++;
        },
        onRead: () => {
          const v = mem[ptr];
          ptr = (ptr + 1) & 0x7fff;
          return v;
        },
      });
    },
  },
  {
    type: "keypad", name: "Keypad 4×4", category: "Input", ...look("keypad"),
    controls: [..."123A456B789C*0#D"].map((k) => ({ key: `k${k}`, label: k, type: "button" as const, default: 0 })),
    setup(part) {
      [..."123A456B789C*0#D"].forEach((k, i) => {
        const s = part.switch(`R${(i >> 2) + 1}`, `C${(i % 4) + 1}`);
        part.onControl(`k${k}`, (v) => s.set(v > 0));
      });
    },
  },
  {
    type: "encoder", name: "Rotary encoder", category: "Input", ...look("encoder"),
    controls: [
      { key: "cw", label: "Turn right", type: "button", default: 0 }, { key: "ccw", label: "Turn left", type: "button", default: 0 },
      { key: "press", label: "Press", type: "button", default: 0 },
    ],
    setup(part) {
      const sw = part.switch("SW", "GND");
      const a = part.pin("CLK");
      const b = part.pin("DT");
      a.drive(1);
      b.drive(1);
      let angle = 0;
      part.keep(() => [angle], (v) => ([angle] = v));
      const turn = (first: typeof a, second: typeof a, dir: number) => {
        first.drive(0);
        part.after(2000, () => second.drive(0));
        part.after(4000, () => first.drive(1));
        part.after(6000, () => second.drive(1));
        angle += dir * 18;
        part.show("knob", "transform", `rotate(${angle} 30 24)`);
      };
      part.onControl("cw", (v) => v && turn(a, b, 1));
      part.onControl("ccw", (v) => v && turn(b, a, -1));
      part.onControl("press", (v) => sw.set(v > 0));
    },
  },
  {
    type: "joystick", name: "Analog joystick", category: "Input", ...look("joystick"),
    controls: [
      { key: "x", label: "X", type: "slider", default: 0, min: -100, max: 100 }, { key: "y", label: "Y", type: "slider", default: 0, min: -100, max: 100 },
      { key: "press", label: "Press", type: "button", default: 0 },
    ],
    setup(part) {
      const sw = part.switch("SW", "GND");
      const set = () => {
        const v = part.pin("VCC").mv();
        for (const a of ["x", "y"]) part.pin(`VR${a.toUpperCase()}`).analog((v * (part.control(a) + 100)) / 200, 2500);
        part.show("stick", "cx", 30 + part.control("x") / 8);
        part.show("stick", "cy", 30 - part.control("y") / 8);
      };
      part.onPower(set);
      part.onControl("x", set);
      part.onControl("y", set);
      part.onControl("press", (v) => sw.set(v > 0));
    },
  },
  {
    type: "74hc595", name: "Shift register 74HC595", category: "Logic", ...look("74hc595"),
    setup(part) {
      const outs = ["QA", "QB", "QC", "QD", "QE", "QF", "QG", "QH"].map((n) => part.pin(n));
      const oe = part.pin("OE");
      let shift = 0;
      let latch = 0;
      part.keep(() => [shift, latch], (v) => ([shift, latch] = v));
      const show = () => {
        const on = part.powered(2000) && !oe.read();
        outs.forEach((p, i) => (on ? p.drive((latch >> i) & 1) : p.release()));
      };
      const clockIn = (bit: number) => {
        const mr = part.pin("MR");
        shift = mr.connected && !mr.read() ? 0 : ((shift << 1) | bit) & 255;
        part.pin("Q7S").drive(shift >> 7);
      };
      part.pin("SHCP").onEdge((l) => l && clockIn(part.pin("DS").read()));
      // Also accept the hardware SPI peripheral, which does not wiggle pads.
      part.spi({
        clk: "SHCP", mosi: "DS", next: "Q7S",
        onByte: (b) => {
          const old = shift;
          shift = b;
          part.pin("Q7S").drive(shift >> 7);
          return old;
        },
      });
      part.pin("STCP").onEdge((l) => {
        if (!l) return;
        latch = shift;
        show();
      });
      oe.onEdge(show);
      part.onPower(show);
    },
  },
  {
    type: "terminal", name: "Serial terminal", category: "Tools", width: 120, height: 70,
    pins: [{ name: "RX", x: 0, y: 20 }, { name: "TX", x: 0, y: 40 }],
    props: [{ key: "baud", label: "Baud rate", type: "number", default: 9600 }, { key: "echo", label: "Reply with what arrives", type: "bool", default: false }],
    svg: `<rect x="4" width="116" height="70" rx="4" fill="#111"/>${[0, 1, 2, 3, 4].map((i) => `<text id="l${i}" x="10" y="${14 + i * 12}" font-size="8" font-family="monospace" fill="#6f6"></text>`).join("")}`,
    setup(part) {
      const lines = [""];
      part.keep(() => [lines], () => {});
      const port = part.uart({
        rx: "RX", tx: "TX", baud: part.prop("baud"),
        onByte: (b) => {
          if (part.prop<boolean>("echo")) port.send(new Uint8Array([b]));
          if (b === 10) lines.push("");
          else if (b >= 32 && b < 127) lines[lines.length - 1] = (lines[lines.length - 1] + String.fromCharCode(b)).slice(-22);
          while (lines.length > 5) lines.shift();
          for (let i = 0; i < 5; i++) part.show(`l${i}`, "text", lines[i] ?? "");
        },
      });
    },
  },
];
