// Sensor modules: analog, I2C, SPI and serial.

import type { PartApi, PartControl, PartDef } from "../parts.ts";
import { look } from "./looks.ts";
import { regDevice } from "./helpers.ts";

const slider = (key: string, label: string, def: number, min: number, max: number, step: number, unit: string): PartControl =>
  ({ key, label, type: "slider", default: def, min, max, step, unit });

/** CRC-8, most significant bit first. */
function crc8(bytes: number[], poly: number, init: number): number {
  let c = init;
  for (const b of bytes) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ poly) & 255 : (c << 1) & 255;
  }
  return c;
}

/** Find the x for which a monotonic function gives a value. */
function inverse(f: (x: number) => number, want: number, max: number): number {
  let lo = 0;
  let hi = max;
  const up = f(max) > f(0);
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (f(mid) < want === up) lo = mid;
    else hi = mid;
  }
  return Math.abs(f(lo) - want) < Math.abs(f(hi) - want) ? lo : hi;
}

/** A module with an analog output and a comparator. */
function analogModule(type: string, name: string, control: PartControl, opts: { invert?: boolean; description: string }): PartDef {
  return {
    type, name, category: "Sensor", ...look(type), controls: [control],
    description: opts.description,
    props: [{ key: "threshold", label: "DO switches at", type: "number", default: 50, min: 0, max: 100, unit: "%" }],
    setup(part) {
      const update = () => {
        const vcc = part.pin("VCC").mv();
        const c = part.control(control.key);
        const x = (c - control.min!) / (control.max! - control.min!);
        const on = part.powered() && x * 100 >= part.prop("threshold");
        if (part.powered()) {
          part.pin("AO").analog(vcc * (opts.invert ? 1 - x : x), 1000);
          part.pin("DO").drive(on ? 0 : 1);
        } else {
          part.pin("AO").release();
          part.pin("DO").release();
        }
        part.show("led", "fill", on ? "#3f3" : "#311");
      };
      part.onControl(control.key, update);
      part.onPower(update);
      part.pin("VCC").onVoltage(update);
    },
  };
}

/** Datasheet formulas of the BMP280 and BME280, with one fixed calibration. */
const CAL = {
  T: [27504, 26435, -1000], P: [36477, -10685, 3024, 2855, 140, -7, 15500, -14600, 6000], H1: 75, H2: 362, H3: 0, H4: 313, H5: 50, H6: 30,
};
function fine(adc: number): number {
  const a = (adc / 16384 - CAL.T[0] / 1024) * CAL.T[1];
  return a + (adc / 131072 - CAL.T[0] / 8192) ** 2 * CAL.T[2];
}
function pascal(adc: number, t: number): number {
  const [p1, p2, p3, p4, p5, p6, p7, p8, p9] = CAL.P;
  let a = t / 2 - 64000;
  let b = (a * a * p6) / 32768 + a * p5 * 2;
  b = b / 4 + p4 * 65536;
  a = (1 + ((p3 * a * a) / 524288 + p2 * a) / 524288 / 32768) * p1;
  const p = ((1048576 - adc - b / 4096) * 6250) / a;
  return p + ((p9 * p * p) / 2147483648 + (p * p8) / 32768 + p7) / 16;
}
function percent(adc: number, t: number): number {
  let h = t - 76800;
  h = (adc - (CAL.H4 * 64 + (CAL.H5 / 16384) * h)) * ((CAL.H2 / 65536) * (1 + (CAL.H6 / 67108864) * h * (1 + (CAL.H3 / 67108864) * h)));
  return h * (1 - (CAL.H1 * h) / 524288);
}
function bme(part: PartApi, humidity: boolean): void {
  const regs = new Uint8Array(256);
  part.keep(() => [regs], () => {});
  const put16 = (r: number, v: number) => {
    regs[r] = v & 255;
    regs[r + 1] = (v >> 8) & 255;
  };
  [...CAL.T, ...CAL.P].forEach((v, i) => put16(0x88 + i * 2, v));
  regs[0xd0] = humidity ? 0x60 : 0x58;
  regs[0xa1] = CAL.H1;
  put16(0xe1, CAL.H2);
  regs[0xe3] = CAL.H3;
  regs[0xe4] = CAL.H4 >> 4;
  regs[0xe5] = (CAL.H4 & 15) | ((CAL.H5 & 15) << 4);
  regs[0xe6] = CAL.H5 >> 4;
  regs[0xe7] = CAL.H6;
  const measure = () => {
    const t = inverse((a) => fine(a) / 5120, part.control("temp"), 0xfffff);
    const p = inverse((a) => pascal(a, fine(t)), part.control("hpa") * 100, 0xfffff);
    const h = humidity ? inverse((a) => percent(a, fine(t)), part.control("hum"), 0xffff) : 0;
    regs.set([p >> 12, (p >> 4) & 255, (p & 15) << 4, t >> 12, (t >> 4) & 255, (t & 15) << 4, h >> 8, h & 255], 0xf7);
  };
  regDevice(part, () => [part.pin("SDO").read() ? 0x77 : 0x76], (r) => {
    if (r === 0xf7) measure();
    if (r >= 0xfa && r <= 0xfe && regs[0xf7] === 0) measure();
    return regs[r];
  }, (r, v) => {
    if (r === 0xe0) regs[0xf4] = regs[0xf5] = regs[0xf2] = 0;
    else if (r === 0xf2 || r === 0xf4 || r === 0xf5) regs[r] = v;
  });
  for (const k of humidity ? ["temp", "hpa", "hum"] : ["temp", "hpa"]) part.onControl(k, measure);
  measure();
}
const weather = [slider("temp", "Temperature", 22, -40, 85, 0.1, "°C"), slider("hpa", "Pressure", 1013.2, 300, 1100, 0.1, "hPa")];
const humidity = slider("hum", "Humidity", 45, 0, 100, 0.1, "%");

/** Sensors that take commands and answer with words and a checksum. */
function commands(part: PartApi, address: () => number[], run: (cmd: number[]) => number[]): void {
  let cmd: number[] = [];
  let out: number[] = [];
  let next = 0;
  part.keep(() => [cmd, out, next], (v) => ([cmd, out, next] = v));
  part.i2c({
    sda: "SDA", scl: "SCL", address,
    onStart: (read) => {
      next = 0;
      if (!read) cmd = [];
    },
    onWrite: (b) => {
      cmd.push(b);
      out = run(cmd);
    },
    onRead: () => out[next++] ?? 0xff,
  });
}
const word = (v: number) => [(v >> 8) & 255, v & 255];
const checked = (v: number) => [...word(v), crc8(word(v), 0x31, 0xff)];

const CARD_KEY = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
function crcA(b: number[]): number[] {
  let c = 0x6363;
  for (let x of b) {
    x ^= c & 255;
    x = (x ^ (x << 4)) & 255;
    c = (c >> 8) ^ (x << 8) ^ (x << 3) ^ (x >> 4);
  }
  return [c & 255, (c >> 8) & 255];
}

/** A MIFARE Classic 1K card, as far as readers usually go. */
class Card {
  readonly mem = new Uint8Array(1024);
  state: "idle" | "ready" | "active" | "halt" = "idle";
  auth = -1;
  private writing = -1;

  load(uid: number[]): void {
    const [a, b, c, d] = uid;
    this.mem.set([a, b, c, d, a ^ b ^ c ^ d, 0x08, 0x04, 0x00]);
    for (let s = 0; s < 16; s++) this.mem.set([...CARD_KEY, 0xff, 0x07, 0x80, 0x69, ...CARD_KEY], s * 64 + 48);
  }
  gone(): void {
    [this.state, this.auth, this.writing] = ["idle", -1, -1];
  }
  /** What the card sends back: bytes, how many bits of the last one, or nothing. */
  answer(f: number[], lastBits: number): { data: number[]; bits: number } | null {
    const full = (data: number[]) => ({ data, bits: 0 });
    const ack = { data: [0x0a], bits: 4 };
    const id = [...this.mem.subarray(0, 5)];
    if (this.writing >= 0) {
      const at = this.writing;
      this.writing = -1;
      if (f.length !== 18) return { data: [0x01], bits: 4 };
      if (at !== 0) this.mem.set(f.slice(0, 16), at * 16);
      return ack;
    }
    if (f.length === 1 && lastBits === 7) {
      if (f[0] !== 0x52 && (f[0] !== 0x26 || this.state === "halt")) return null;
      [this.state, this.auth] = ["ready", -1];
      return full([0x04, 0x00]);
    }
    if (f[0] === 0x93 && this.state === "ready") {
      if (f[1] === 0x70) {
        if (!id.every((b, i) => f[2 + i] === b)) return null;
        this.state = "active";
        return full([0x08, ...crcA([0x08])]);
      }
      return full(id);
    }
    if (this.state !== "active") return null;
    if (f[0] === 0x50) {
      this.state = "halt";
      return null;
    }
    const open = f[1] < 64 && this.auth === f[1] >> 2;
    if (f[0] === 0x30) {
      if (!open) return { data: [0x04], bits: 4 };
      const b = [...this.mem.subarray(f[1] * 16, f[1] * 16 + 16)];
      if (f[1] % 4 === 3) b.fill(0, 0, 6); // keys do not read back
      return full([...b, ...crcA(b)]);
    }
    if (f[0] === 0xa0) {
      if (!open) return { data: [0x04], bits: 4 };
      this.writing = f[1];
      return ack;
    }
    this.state = "idle";
    return null;
  }
  login(f: number[]): boolean {
    const key = [...this.mem.subarray((f[1] >> 2) * 64 + 48 + (f[0] === 0x61 ? 10 : 0)).subarray(0, 6)];
    if (this.state !== "active" || !key.every((b, i) => f[2 + i] === b)) return false;
    this.auth = f[1] >> 2;
    return true;
  }
}

export const sensors: PartDef[] = [
  {
    type: "tmp36", name: "Analog thermometer (LM35, TMP36)", category: "Sensor", ...look("tmp36"),
    props: [{ key: "model", label: "Model", type: "select", default: "TMP36", options: ["TMP36", "LM35"] }],
    controls: [slider("temp", "Temperature", 24, -40, 125, 0.1, "°C")],
    setup(part) {
      const update = () => {
        const t = part.control("temp");
        if (part.powered(2500)) part.pin("OUT").analog(Math.max(0, part.prop<string>("model") === "LM35" ? t * 10 : 500 + t * 10), 100);
        else part.pin("OUT").release();
      };
      part.onControl("temp", update);
      part.onPower(update);
    },
  },
  analogModule("soil", "Soil moisture sensor", slider("wet", "Moisture", 40, 0, 100, 1, "%"), { invert: true, description: "AO falls as the soil gets wet; DO goes low when it is wet enough." }),
  analogModule("mq2", "Gas sensor (MQ-2)", slider("gas", "Gas", 10, 0, 100, 1, "%"), { description: "AO rises with the gas; DO goes low above the threshold." }),
  analogModule("flame", "Flame sensor", slider("flame", "Flame", 0, 0, 100, 1, "%"), { invert: true, description: "AO falls and DO goes low when there is a flame." }),
  analogModule("sound", "Sound sensor", slider("level", "Loudness", 5, 0, 100, 1, "%"), { description: "AO follows the loudness; DO goes low when it is loud." }),
  {
    type: "microphone", name: "Microphone (MAX4466)", category: "Sensor", ...look("microphone"),
    description: "Electret microphone with amplifier. Can use your real computer microphone, or be moved by hand. AO outputs loudness (or audio around VCC/2); DO goes low above the threshold.",
    props: [
      { key: "threshold", label: "DO switches at", type: "number", default: 45, min: 0, max: 100, unit: "%" },
      { key: "mode", label: "Output mode", type: "select", default: "Envelope", options: ["Envelope", "Audio bias"] },
      { key: "gain", label: "Mic gain", type: "number", default: 2, min: 1, max: 10, step: 0.5, unit: "×" },
    ],
    controls: [slider("level", "Loudness", 5, 0, 100, 1, "%")],
    setup(part) {
      const VU_ON = ["#22c55e", "#4ade80", "#eab308", "#f97316", "#ef4444"];
      const VU_OFF = ["#1c2d20", "#1c2d20", "#2f2c16", "#332216", "#331919"];
      let phase = 0;
      const paint = (powered: boolean, pct: number, on: boolean) => {
        for (let i = 0; i < 5; i++) {
          const lit = powered && pct >= (i + 1) * 18;
          part.show(`vu${i + 1}`, "fill", lit ? VU_ON[i] : VU_OFF[i]);
        }
        part.show("led", "fill", on ? "#3f3" : "#311");
        part.show("ring", "stroke", on ? "#ef4444" : powered && pct > 15 ? "#22c55e" : "#7f8790");
      };
      const update = (dtUs = 0) => {
        const powered = part.powered(2200);
        const vcc = part.pin("VCC").mv();
        const pct = Math.max(0, Math.min(100, part.control("level")));
        const x = pct / 100;
        const on = powered && pct >= part.prop<number>("threshold");
        if (powered) {
          if (part.prop<string>("mode") === "Audio bias") {
            phase = (phase + (dtUs || 16667) * 2 * Math.PI * 220 * 1e-6) % (2 * Math.PI);
            part.pin("AO").analog(vcc * (0.5 + 0.5 * x * Math.sin(phase)), 1000);
          } else {
            part.pin("AO").analog(vcc * x, 1000);
          }
          part.pin("DO").drive(on ? 0 : 1);
        } else {
          part.pin("AO").release();
          part.pin("DO").release();
        }
        paint(powered, pct, on);
      };
      part.onControl("level", () => update(0));
      part.onPower(() => update(0));
      part.pin("VCC").onVoltage(() => update(0));
      part.every(500, () => {
        if (part.prop<string>("mode") === "Audio bias" && part.powered(2200) && part.control("level") > 0) update(500);
      });
    },
  },
  {
    type: "inmp441", name: "I2S Microphone (INMP441)", category: "Sensor", ...look("inmp441"),
    description: "Omnidirectional digital I2S MEMS microphone. Streams real PCM audio from your computer microphone (or a test sine tone) into ESP32 I2S RX (SCK, WS, SD). Tie L/R to GND for Left channel or VDD for Right.",
    props: [
      { key: "gain", label: "Mic gain", type: "number", default: 2, min: 0.5, max: 8, step: 0.5, unit: "×" },
      { key: "toneHz", label: "Test tone pitch", type: "number", default: 440, min: 100, max: 4000, step: 10, unit: "Hz" },
    ],
    controls: [slider("level", "Test tone", 0, 0, 100, 1, "%")],
    setup(part) {
      const VU_ON = ["#22c55e", "#4ade80", "#eab308", "#f97316", "#ef4444"];
      const VU_OFF = ["#1c2d20", "#1c2d20", "#2f2c16", "#332216", "#331919"];
      const lrPin = part.pin("L/R");
      // INMP441 draws ~1.4 mA typical at 3.3 V.
      part.resistor("VDD", "GND", 2350);
      // Ring buffer for live PCM audio streamed from browser microphone
      const CAP = 16384;
      const ring = new Int16Array(CAP);
      let rHead = 0;
      let rTail = 0;
      let srcRate = 16000;
      let srcFrac = 0;
      let phase = 0;
      let rmsPct = 0;
      let liveHold = 0;
      const paint = () => {
        const powered = part.powered(1800);
        const pct = powered ? rmsPct : 0;
        for (let i = 0; i < 5; i++) {
          part.show(`vu${i + 1}`, "fill", pct >= (i + 1) * 16 ? VU_ON[i] : VU_OFF[i]);
        }
        part.show("ring", "stroke", !powered ? "#555" : liveHold > 0 ? "#ef4444" : pct > 10 ? "#22c55e" : "#8a7435");
        part.show("led", "fill", powered && (liveHold > 0 || pct > 10) ? "#3f3" : "#311");
        part.state("rms", pct);
      };
      const ringAvail = () => (rHead - rTail + CAP) % CAP;
      const ringPop = (): number => {
        if (rHead === rTail) return 0;
        const s = ring[rTail];
        rTail = (rTail + 1) % CAP;
        return s;
      };
      part.onData((value) => {
        const msg = value as { pcmIn?: { rate?: number; samples?: Int16Array | number[] } } | null;
        if (!msg?.pcmIn?.samples) return;
        const samples = msg.pcmIn.samples;
        if (msg.pcmIn.rate && msg.pcmIn.rate >= 4000) srcRate = msg.pcmIn.rate;
        for (let i = 0; i < samples.length; i++) {
          ring[rHead] = samples[i];
          rHead = (rHead + 1) % CAP;
          if (rHead === rTail) rTail = (rTail + 1) % CAP; // drop oldest on overrun
        }
        liveHold = 15;
      });
      part.i2s({
        sck: "SCK", ws: "WS", sd: "SD",
        onRx(bytes, fmt) {
          if (!part.powered(1800)) {
            bytes.fill(0);
            rmsPct = 0;
            paint();
            return bytes.byteLength;
          }
          const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const right = lrPin.connected && lrPin.read() === 1;
          const step = fmt.bits >= 24 ? 4 : 2;
          const ch = fmt.channels === 2 ? 2 : 1;
          const frameBytes = step * ch;
          const gain = Math.max(0.5, Math.min(8, part.prop<number>("gain")));
          const toneLvl = Math.max(0, Math.min(100, part.control("level"))) / 100;
          const toneHz = Math.max(100, Math.min(4000, part.prop<number>("toneHz")));
          const useLive = ringAvail() > 0;
          const ratio = srcRate / Math.max(4000, fmt.rate);
          const dPhase = (2 * Math.PI * toneHz) / Math.max(4000, fmt.rate);
          let curSample = 0;
          let sumSq = 0;
          let count = 0;
          for (let i = 0; i + frameBytes <= bytes.byteLength; i += frameBytes) {
            let s16 = 0;
            if (useLive) {
              srcFrac += ratio;
              while (srcFrac >= 1 && ringAvail() > 0) {
                curSample = ringPop();
                srcFrac -= 1;
              }
              s16 = Math.max(-32768, Math.min(32767, Math.round(curSample * gain)));
            } else if (toneLvl > 0) {
              s16 = Math.round(Math.sin(phase) * 28000 * toneLvl);
              phase = (phase + dPhase) % (2 * Math.PI);
            }
            const norm = s16 / 32768;
            sumSq += norm * norm;
            count++;
            if (ch === 1) {
              if (step === 4) dv.setInt32(i, s16 << 16, true);
              else dv.setInt16(i, s16, true);
            } else {
              const leftVal = right ? 0 : s16;
              const rightVal = right ? s16 : 0;
              if (step === 4) {
                dv.setInt32(i, leftVal << 16, true);
                dv.setInt32(i + 4, rightVal << 16, true);
              } else {
                dv.setInt16(i, leftVal, true);
                dv.setInt16(i + 2, rightVal, true);
              }
            }
          }
          rmsPct = count > 0 ? Math.min(100, Math.round(Math.sqrt(sumSq / count) * 200)) : 0;
          paint();
          return bytes.byteLength;
        },
      });
      part.onFrame(() => {
        if (liveHold > 0) {
          liveHold--;
          if (liveHold === 0 && ringAvail() === 0) paint();
        }
      });
      part.onPower(() => {
        if (!part.powered(1800)) {
          rHead = rTail = 0;
          rmsPct = 0;
        }
        paint();
      });
      paint();
    },
  },
  analogModule("rain", "Rain or water level sensor", slider("water", "Water", 0, 0, 100, 1, "%"), { description: "AO rises with the water; DO goes low above the threshold." }),
  analogModule("hall", "Hall sensor (magnet)", slider("field", "Magnet", 0, 0, 100, 1, "%"), { description: "AO rises with the field; DO goes low near a magnet." }),
  {
    type: "touch", name: "Touch sensor (TTP223)", category: "Input", ...look("touch"),
    controls: [{ key: "touch", label: "Touch", type: "button", default: 0 }],
    setup(part) {
      const set = () => (part.powered(2000) ? part.pin("IO").drive(part.control("touch") ? 1 : 0) : part.pin("IO").release());
      part.onControl("touch", set);
      part.onPower(set);
    },
  },
  {
    type: "obstacle", name: "Infrared obstacle sensor", category: "Sensor", ...look("obstacle"),
    controls: [{ key: "near", label: "Something in front", type: "toggle", default: 0 }],
    setup(part) {
      const set = () => (part.powered() ? part.pin("OUT").drive(part.control("near") ? 0 : 1) : part.pin("OUT").release());
      part.onControl("near", set);
      part.onPower(set);
    },
  },
  {
    type: "ir-remote", name: "IR receiver with remote", category: "Input", ...look("ir-remote"),
    description: "The 21-key remote and a 38 kHz receiver; sends NEC codes, address 0. Hold a key for repeats.",
    controls: IR_KEYS().map(([label, code]) => ({ key: `k${code.toString(16)}`, label, type: "button" as const, default: 0 })),
    setup(part) {
      const out = part.pin("OUT");
      const idle = () => (part.powered() ? out.drive(1) : out.release());
      part.onPower(idle);
      let until = 0;
      let held = -1;
      part.keep(() => [until, held], (v) => ([until, held] = v));
      /** Marks and spaces in turn; the output is low during a mark. */
      const play = (times: number[]) => {
        const start = Math.max(0, until - part.now());
        let t = start;
        times.forEach((us, i) => {
          part.after(t, () => part.powered() && out.drive(i & 1));
          t += us;
        });
        part.after(t, idle);
        until = part.now() + t + 20000;
      };
      const repeat = (code: number) => part.after(108000, () => {
        if (held !== code) return;
        if (part.now() >= until) play([9000, 2250, 562]);
        repeat(code);
      });
      for (const [, code] of IR_KEYS()) {
        part.onControl(`k${code.toString(16)}`, (v) => {
          if (!v) {
            if (held === code) held = -1;
            return;
          }
          held = code;
          const bits = [0x00, 0xff, code, code ^ 0xff].flatMap((b) => Array.from({ length: 8 }, (_, i) => (b >> i) & 1));
          play([9000, 4500, ...bits.flatMap((b) => [562, b ? 1687 : 562]), 562]);
          repeat(code);
        });
      }
    },
  },
  ...([["bmp280", "Pressure & temperature (BMP280)", false], ["bme280", "Weather sensor (BME280)", true]] as const).map(([type, name, hum]): PartDef => ({
    type, name, category: "Sensor", ...look(type),
    description: "I²C at 0x76, or 0x77 with SDO high.",
    controls: hum ? [...weather, humidity] : weather,
    setup: (part) => bme(part, hum),
  })),
  {
    type: "aht20", name: "Temperature & humidity (AHT20)", category: "Sensor", ...look("aht20"),
    controls: [slider("temp", "Temperature", 23, -40, 85, 0.1, "°C"), humidity],
    setup(part) {
      commands(part, () => [0x38], (c) => {
        if (c[0] !== 0xac) return [0x18];
        const h = Math.min(0xfffff, Math.round((part.control("hum") / 100) * 0x100000));
        const t = Math.round(((part.control("temp") + 50) / 200) * 0x100000);
        const b = [0x18, h >> 12, (h >> 4) & 255, ((h & 15) << 4) | (t >> 16), (t >> 8) & 255, t & 255];
        return [...b, crc8(b, 0x31, 0xff)];
      });
    },
  },
  {
    type: "sht31", name: "Temperature & humidity (SHT31)", category: "Sensor", ...look("sht31"),
    controls: [slider("temp", "Temperature", 23, -40, 125, 0.1, "°C"), humidity],
    setup(part) {
      let heater = false;
      part.keep(() => [heater], (v) => ([heater] = v));
      commands(part, () => [0x44 + part.pin("ADR").read()], (c) => {
        if (c.length < 2) return [];
        const op = (c[0] << 8) | c[1];
        if (op === 0x306d || op === 0x3066) heater = op === 0x306d;
        if (op === 0xf32d) return checked(heater ? 0x2000 : 0);
        if ([0x24, 0x2c, 0x20, 0x21, 0x22, 0x23, 0x27, 0xe0].includes(c[0])) {
          return [...checked(Math.round(((part.control("temp") + 45) / 175) * 65535)), ...checked(Math.round((part.control("hum") / 100) * 65535))];
        }
        return [];
      });
    },
  },
  {
    type: "bh1750", name: "Light sensor (BH1750)", category: "Sensor", ...look("bh1750"),
    controls: [slider("lux", "Light", 300, 0, 50000, 1, "lx")],
    setup(part) {
      let mode = 0x10;
      let time = 69;
      let on = false;
      let next = 0;
      part.keep(() => [mode, time, on, next], (v) => ([mode, time, on, next] = v));
      part.i2c({
        sda: "SDA", scl: "SCL", address: () => [part.pin("ADDR").read() ? 0x5c : 0x23],
        onStart: () => void (next = 0),
        onWrite: (c) => {
          if (c <= 1) on = c === 1;
          else if (c >> 4 === 1 || c >> 4 === 2) [mode, on] = [c, true];
          else if (c >> 3 === 8) time = (time & 31) | ((c & 7) << 5);
          else if (c >> 5 === 3) time = (time & 0xe0) | (c & 31);
        },
        onRead: () => {
          const raw = on ? Math.min(65535, Math.round(part.control("lux") * 1.2 * (time / 69) * ((mode & 3) === 1 ? 2 : 1))) : 0;
          return next++ & 1 ? raw & 255 : raw >> 8;
        },
      });
    },
  },
  {
    type: "ina219", name: "Current & voltage sensor (INA219)", category: "Sensor", ...look("ina219"),
    description: "Measures the current from VIN+ to VIN- (0.1 Ω) and the voltage at VIN-.",
    setup(part) {
      const shunt = part.resistor("VIN+", "VIN-", 0.1);
      const regs = new Uint16Array(6);
      part.keep(() => [regs], () => {});
      regs[0] = 0x399f;
      let ptr = 0;
      let n = 0;
      let hi = 0;
      part.keep(() => [ptr, n, hi], (v) => ([ptr, n, hi] = v));
      const read = (r: number): number => {
        const s = Math.max(-32000, Math.min(32000, Math.round(shunt.average() * 10)));
        const bus = Math.max(0, Math.round(part.pin("VIN-").mv() / 4));
        const ma = Math.trunc((s * regs[5]) / 4096);
        return [regs[0], s, (bus << 3) | 2, Math.trunc((Math.abs(ma) * bus) / 5000), ma, regs[5]][r] ?? 0;
      };
      part.i2c({
        sda: "SDA", scl: "SCL", address: 0x40,
        onStart: () => void (n = 0),
        onWrite: (b) => {
          if (n === 0) ptr = b;
          else if (n === 1) hi = b;
          else if (n === 2 && (ptr === 0 || ptr === 5)) regs[ptr] = ptr === 0 && hi & 0x80 ? 0x399f : (hi << 8) | b;
          n++;
        },
        onRead: () => (n++ & 1 ? read(ptr) & 255 : (read(ptr) >> 8) & 255),
      });
    },
  },
  {
    type: "ads1115", name: "16-bit ADC (ADS1115)", category: "Sensor", ...look("ads1115"),
    setup(part) {
      const regs = [0, 0x8583, 0x8000, 0x7fff];
      let ptr = 0;
      let n = 0;
      let hi = 0;
      part.keep(() => [regs, ptr, n, hi], (v) => ([, ptr, n, hi] = v));
      const mv = (i: number) => part.pin(`A${i}`).mv();
      const convert = (): number => {
        const mux = (regs[1] >> 12) & 7;
        const v = mux >= 4 ? mv(mux - 4) : mux === 0 ? mv(0) - mv(1) : mv(mux - 1) - mv(3);
        const full = [6144, 4096, 2048, 1024, 512, 256, 256, 256][(regs[1] >> 9) & 7];
        return Math.max(-32768, Math.min(32767, Math.round((v / full) * 32768))) & 0xffff;
      };
      const value = () => (ptr === 0 ? convert() : ptr === 1 ? regs[1] | 0x8000 : regs[ptr]);
      part.i2c({
        sda: "SDA", scl: "SCL",
        address: () => [0x48 + part.pin("ADDR").read()],
        onStart: () => void (n = 0),
        onWrite: (b) => {
          if (n === 0) ptr = b & 3;
          else if (n === 1) hi = b;
          else if (n === 2 && ptr) regs[ptr] = (hi << 8) | b;
          n++;
        },
        onRead: () => (n++ & 1 ? value() & 255 : value() >> 8),
      });
    },
  },
  {
    type: "tcs34725", name: "Color sensor (TCS34725)", category: "Sensor", ...look("tcs34725"),
    controls: ["red", "green", "blue"].map((c) => slider(c, c[0].toUpperCase() + c.slice(1), 100, 0, 255, 1, "")),
    setup(part) {
      const regs = new Uint8Array(32);
      part.keep(() => [regs], () => {});
      regs[0x01] = 0xff;
      regs[0x12] = 0x44;
      const show = () => part.show("seen", "fill", `rgb(${["red", "green", "blue"].map((c) => part.control(c)).join(",")})`);
      for (const c of ["red", "green", "blue"]) part.onControl(c, show);
      const data = (r: number): number => {
        const gain = [1, 4, 16, 60][regs[0x0f] & 3];
        const cycles = 256 - regs[0x01];
        const rgb = ["red", "green", "blue"].map((c) => part.control(c) * gain * (cycles / 64));
        const all = [rgb[0] + rgb[1] + rgb[2], ...rgb][(r - 0x14) >> 1];
        const v = Math.round(Math.min(all, 65535, cycles * 1024));
        return r & 1 ? v >> 8 : v & 255;
      };
      let ptr = 0;
      let first = true;
      part.keep(() => [ptr, first], (v) => ([ptr, first] = v));
      part.i2c({
        sda: "SDA", scl: "SCL", address: 0x29,
        onStart: (read) => {
          if (!read) first = true;
        },
        onWrite: (b) => {
          if (first) ptr = b & 31;
          else {
            if (ptr < 0x12) regs[ptr] = b;
            ptr = (ptr + 1) & 31;
          }
          first = false;
        },
        onRead: () => {
          const r = ptr;
          ptr = (ptr + 1) & 31;
          return r >= 0x14 && r < 0x1c ? data(r) : r === 0x13 ? ((regs[0] & 3) === 3 ? 1 : 0) : regs[r];
        },
      });
    },
  },
  {
    type: "hmc5883", name: "Compass (HMC5883L)", category: "Sensor", ...look("hmc5883"),
    controls: [slider("heading", "Heading", 45, 0, 359, 1, "°")],
    setup(part) {
      const regs = new Uint8Array(16);
      part.keep(() => [regs], () => {});
      regs.set([0x10, 0x20, 0x01]);
      regs.set([0x48, 0x34, 0x33], 10);
      part.onControl("heading", (v) => part.show("needle", "transform", `rotate(${v} 30 17)`));
      const axes = () => {
        const g = [1370, 1090, 820, 660, 440, 390, 330, 230][regs[1] >> 5];
        const a = (part.control("heading") * Math.PI) / 180;
        // X points where the arrow does, Y to its right; 0.25 gauss flat, 0.4 down.
        return [Math.cos(a) * 0.25 * g, 0.4 * g * 0.89, -Math.sin(a) * 0.25 * g].map(Math.round);
      };
      regDevice(part, 0x1e, (r) => {
        if (r >= 3 && r <= 8) {
          const v = axes()[(r - 3) >> 1];
          return r & 1 ? (v >> 8) & 255 : v & 255;
        }
        return r === 9 ? 1 : regs[r];
      }, (r, v) => {
        if (r < 3) regs[r] = v;
      }, 16);
    },
  },
  {
    type: "mlx90614", name: "Infrared thermometer (MLX90614)", category: "Sensor", ...look("mlx90614"),
    controls: [slider("object", "Object", 36.6, -70, 380, 0.1, "°C"), slider("ambient", "Ambient", 24, -40, 125, 0.1, "°C")],
    setup(part) {
      commands(part, () => [0x5a], (c) => {
        const t = c[0] === 0x06 ? part.control("ambient") : c[0] === 0x07 || c[0] === 0x08 ? part.control("object") : null;
        const v = t !== null ? Math.round((t + 273.15) / 0.02) : c[0] === 0x24 ? 0xffff : 0;
        const d = [v & 255, v >> 8];
        return [...d, crc8([0xb4, c[0], 0xb5, ...d], 0x07, 0)];
      });
    },
  },
  {
    type: "hx711", name: "Load cell with HX711", category: "Sensor", ...look("hx711"),
    props: [{ key: "counts", label: "Counts per gram", type: "number", default: 420 }, { key: "offset", label: "Reading with nothing on it", type: "number", default: 8000 }],
    controls: [slider("g", "Weight", 0, 0, 5000, 1, "g")],
    setup(part) {
      const dt = part.pin("DT");
      const sck = part.pin("SCK");
      let n = 0;
      let value = 0;
      let off: { cancel(): void } | null = null;
      let due: { cancel(): void } | null = null;
      part.keep(() => [n, value, off, due], (v) => ([n, value, off, due] = v));
      const ready = () => {
        n = 0;
        if (part.powered() && !sck.read()) dt.drive(0);
      };
      const again = (us: number) => {
        due?.cancel();
        due = part.after(us, ready);
      };
      part.onPower((on) => {
        dt.drive(1);
        if (on) again(100000);
      });
      sck.onEdge((level) => {
        off?.cancel();
        if (level) {
          off = part.after(60, () => {
            // Held high: asleep until it falls again.
            due?.cancel();
            dt.drive(1);
            n = -1;
          });
          if (n < 0) return;
          if (n === 0) value = Math.max(-0x800000, Math.min(0x7fffff, Math.round(part.control("g") * part.prop("counts") + part.prop("offset"))));
          if (n < 24) dt.drive((value >> (23 - n)) & 1);
          else dt.drive(1);
          n++;
          if (n >= 25) again(100000);
        } else if (n < 0) again(100000);
      });
    },
  },
  {
    type: "max6675", name: "Thermocouple (MAX6675)", category: "Sensor", ...look("max6675"),
    controls: [slider("temp", "Temperature", 180, 0, 1024, 0.25, "°C")],
    setup(part) {
      let at = 0;
      let word = 0;
      part.keep(() => [at, word], (v) => ([at, word] = v));
      const byte = () => (at === 0 ? word >> 8 : at === 1 ? word & 255 : 0);
      part.spi({
        clk: "SCK", miso: "SO", cs: "CS",
        onSelect: (on) => {
          if (on) [at, word] = [0, Math.round(part.control("temp") * 4) << 3];
        },
        onByte: () => {
          const v = byte();
          at++;
          return v;
        },
        reply: byte,
      });
    },
  },
  {
    type: "mcp3008", name: "8-channel ADC (MCP3008)", category: "Sensor", ...look("mcp3008"),
    setup(part) {
      let at = 0;
      let raw = 0;
      part.keep(() => [at, raw], (v) => ([at, raw] = v));
      const convert = (b: number): number => {
        const ch = (b >> 4) & 7;
        const mv = (n: number) => part.pin(`CH${n}`).mv();
        const v = b & 0x80 ? mv(ch) : mv(ch) - mv(ch ^ 1);
        return Math.max(0, Math.min(1023, Math.floor((v / Math.max(1, part.pin("VREF").mv())) * 1024)));
      };
      // Start bit at the end of the first byte, as everyone sends it.
      const reply = (head: number) => (at === 1 ? convert(head) >> 8 : at === 2 ? raw & 255 : 0);
      part.spi({
        clk: "CLK", mosi: "DIN", miso: "DOUT", cs: "CS",
        onSelect: () => void (at = 0),
        onByte: (b) => {
          const v = reply(b);
          if (at === 1) raw = convert(b);
          if (at > 0 || b === 1) at++;
          return v;
        },
        reply,
      });
    },
  },
  {
    type: "gps", name: "GPS receiver (NEO-6M)", category: "Sensor", ...look("gps"),
    props: [{ key: "baud", label: "Baud rate", type: "number", default: 9600 }],
    controls: [
      slider("lat", "Latitude", -6.2088, -90, 90, 0.0001, "°"), slider("lon", "Longitude", 106.8456, -180, 180, 0.0001, "°"),
      slider("alt", "Altitude", 8, -100, 9000, 1, "m"), slider("kmh", "Speed", 0, 0, 300, 1, "km/h"), slider("course", "Course", 0, 0, 359, 1, "°"),
      { key: "fix", label: "Sees satellites", type: "toggle", default: 1 },
    ],
    setup(part) {
      const port = part.uart({ rx: "RX", tx: "TX", baud: part.prop("baud") });
      const sentence = (body: string) => {
        let x = 0;
        for (const c of body) x ^= c.charCodeAt(0);
        port.send(`$${body}*${x.toString(16).toUpperCase().padStart(2, "0")}\r\n`);
      };
      const angle = (v: number, digits: number, pos: string, neg: string) => {
        const a = Math.abs(v);
        const tenThousandths = Math.round(a * 600000);
        return `${String(Math.floor(tenThousandths / 600000)).padStart(digits, "0")}${((tenThousandths % 600000) / 10000).toFixed(4).padStart(7, "0")},${v < 0 ? neg : pos}`;
      };
      part.every(1e6, () => {
        if (!part.powered()) return;
        const fix = part.control("fix") !== 0;
        const d = new Date(Date.UTC(2026, 0, 1) + Math.floor(part.now() / 1000));
        const two = (n: number) => String(n).padStart(2, "0");
        const time = `${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}.00`;
        const date = `${two(d.getUTCDate())}${two(d.getUTCMonth() + 1)}${two(d.getUTCFullYear() % 100)}`;
        const where = fix ? `${angle(part.control("lat"), 2, "N", "S")},${angle(part.control("lon"), 3, "E", "W")}` : ",,,";
        sentence(`GPRMC,${time},${fix ? "A" : "V"},${where},${fix ? (part.control("kmh") / 1.852).toFixed(3) : ""},${fix ? part.control("course").toFixed(2) : ""},${date},,,${fix ? "A" : "N"}`);
        sentence(`GPGGA,${time},${where},${fix ? 1 : 0},${fix ? "08" : "00"},${fix ? "1.01" : "99.99"},${fix ? part.control("alt").toFixed(1) : ""},M,0.0,M,,`);
        part.show("led", "fill", fix && Math.floor(part.now() / 1e6) & 1 ? "#3f3" : "#311");
      });
    },
  },
  {
    type: "rfid", name: "RFID reader (RC522)", category: "Sensor", ...look("rfid"),
    description: "With a MIFARE Classic 1K card, keys FF FF FF FF FF FF. Click the card to hold it to the reader.",
    props: [{ key: "uid", label: "Card UID (hex)", type: "text", default: "DE AD BE EF" }],
    controls: [{ key: "card", label: "Card on the reader", type: "toggle", default: 0 }],
    setup(part) {
      const regs = new Uint8Array(64);
      const card = new Card();
      const uid = (part.prop<string>("uid").match(/[0-9a-f]{2}/gi) ?? []).slice(0, 4).map((x) => parseInt(x, 16));
      while (uid.length < 4) uid.push(0);
      card.load(uid);
      let fifo: number[] = [];
      let addr = -1;
      let pending = 0;
      part.keep(() => [regs, card, fifo, addr, pending], (v) => ([, , fifo, addr, pending] = v));
      const reset = () => {
        regs.fill(0);
        regs[0x01] = 0x20;
        regs[0x37] = 0x92;
        regs[0x04] = 0x14;
        regs[0x14] = 0x80;
        fifo = [];
      };
      reset();
      part.pin("RST").onEdge((l) => l || reset());
      part.onControl("card", (v) => {
        part.show("card", "opacity", v ? 1 : 0.35);
        if (!v) card.gone();
      });
      const field = () => part.control("card") !== 0 && (regs[0x14] & 3) !== 0;
      const transceive = () => {
        const out = fifo;
        fifo = [];
        const r = field() ? card.answer(out, regs[0x0d] & 7) : null;
        if (r) {
          fifo = r.data.slice();
          regs[0x0c] = r.bits;
          regs[0x04] |= 0x30;
        } else regs[0x04] |= 0x01; // the timer ran out
      };
      const command = (c: number) => {
        regs[0x01] = c & 0x3f;
        c &= 15;
        if (c === 3) {
          const [lo, hi] = crcA(fifo);
          [regs[0x22], regs[0x21]] = [lo, hi];
          regs[0x05] |= 0x04;
          fifo = [];
        } else if (c === 0x0e) {
          if (field() && card.login(fifo)) {
            regs[0x08] |= 0x08;
            regs[0x04] |= 0x10;
          } else regs[0x04] |= 0x01;
          fifo = [];
          regs[0x01] &= 0x30;
        } else if (c === 0x0f) reset();
      };
      const read = (r: number): number => (r === 0x09 ? fifo.shift() ?? 0 : r === 0x0a ? fifo.length : regs[r]);
      const write = (r: number, v: number) => {
        if (r === 0x09) fifo.push(v);
        else if (r === 0x0a) {
          if (v & 0x80) fifo = [];
        } else if (r === 0x01) command(v);
        else if (r === 0x04 || r === 0x05) regs[r] = v & 0x80 ? regs[r] | (v & 0x7f) : regs[r] & ~v;
        else if (r === 0x0d) {
          regs[r] = v & 0x7f;
          if (v & 0x80 && (regs[0x01] & 15) === 0x0c) transceive();
        } else if (r === 0x08) regs[r] = v & 0xf8 & (regs[r] | 0xf7);
        else if (r !== 0x37) regs[r] = v;
      };
      part.spi({
        clk: "SCK", mosi: "MOSI", miso: "MISO", cs: "SDA",
        onSelect: () => void (addr = -1),
        onByte: (b) => {
          const reply = pending;
          pending = 0;
          if (addr < 0 || addr & 0x80) {
            // Reading goes on with the next address.
            addr = b;
            if (b & 0x80) pending = read((b >> 1) & 63);
          } else write((addr >> 1) & 63, b);
          return reply;
        },
        reply: () => pending,
      });
    },
  },
  {
    type: "max30102", name: "Pulse oximeter (MAX30102)", category: "Sensor", ...look("max30102"),
    description: "I2C optical heart-rate and SpO2 sensor at 0x57. Outputs realistic 18-bit RED & IR PPG waveform samples in the FIFO matching the BPM and SpO2 sliders.",
    controls: [
      { key: "bpm", label: "Heart rate", type: "slider", default: 72, min: 40, max: 180, step: 1, unit: "BPM" },
      { key: "spo2", label: "SpO2", type: "slider", default: 98, min: 70, max: 100, step: 1, unit: "%" },
    ],
    setup(part) {
      part.resistor("SDA", "VIN", 4700);
      part.resistor("SCL", "VIN", 4700);
      let reg = 0;
      let fifoIdx = 0;
      let fifoBytes = [0, 0, 0, 0, 0, 0];
      let mode = 0x03;
      let firstByte = true;
      const regs = new Uint8Array(256);
      regs[0x09] = mode;
      regs[0xfe] = 0x02; // Revision ID
      regs[0xff] = 0x15; // Part ID
      part.keep(() => [reg, fifoIdx, fifoBytes, mode, firstByte, regs], (v) => ([reg, fifoIdx, fifoBytes, mode, firstByte] = v));

      const sampleFifo = () => {
        const bpm = Math.max(40, Math.min(180, part.control("bpm")));
        const spo2 = Math.max(70, Math.min(100, part.control("spo2")));
        const phase = ((part.now() / 1e6) * (bpm / 60)) % 1;
        // Systolic + dicrotic PPG pulse shape
        const pulse = Math.exp(-(((phase - 0.18) / 0.08) ** 2)) + 0.35 * Math.exp(-(((phase - 0.42) / 0.11) ** 2));
        // Ratio R = (AC_red/DC_red) / (AC_ir/DC_ir), SpO2 ≈ 110 - 25*R
        const rRatio = Math.max(0.4, (110 - spo2) / 25);
        const ir = Math.round(65000 + pulse * 4200) & 0x3ffff;
        const red = Math.round(65000 + pulse * 4200 * rRatio) & 0x3ffff;
        fifoBytes = [(red >> 16) & 3, (red >> 8) & 0xff, red & 0xff, (ir >> 16) & 3, (ir >> 8) & 0xff, ir & 0xff];
        fifoIdx = 0;
      };

      part.onFrame(() => {
        const bpm = Math.max(40, Math.min(180, part.control("bpm")));
        const phase = ((part.now() / 1e6) * (bpm / 60)) % 1;
        const glow = part.powered(1800) ? (phase < 0.22 ? 0.95 : 0.3) : 0.05;
        part.show("led", "opacity", glow.toFixed(2));
        part.state("bpm", bpm);
        part.state("spo2", part.control("spo2"));
      });

      part.i2c({
        sda: "SDA", scl: "SCL",
        address: 0x57,
        onStart: (read) => {
          firstByte = true;
          if (read && reg === 0x07) sampleFifo();
          return part.powered(1800);
        },
        onWrite: (b) => {
          if (firstByte) {
            reg = b;
            firstByte = false;
          } else {
            regs[reg] = b;
            if (reg === 0x09) mode = b;
            reg = (reg + 1) & 0xff;
          }
        },
        onRead: () => {
          if (reg === 0x07) {
            if (fifoIdx < 0 || fifoIdx >= 6) sampleFifo();
            return fifoBytes[fifoIdx++];
          }
          if (reg === 0x00) {
            reg = 0x01;
            return 0x40; // PPG_RDY
          }
          if (reg === 0x04) {
            reg = 0x05;
            return 1; // FIFO_WR_PTR
          }
          if (reg === 0x06) {
            reg = 0x07;
            return 0; // FIFO_RD_PTR
          }
          if (reg === 0x1f) {
            reg = 0x20;
            return 36; // 36.5 C die temp
          }
          if (reg === 0x20) {
            reg = 0x21;
            return 8;
          }
          const v = regs[reg];
          reg = (reg + 1) & 0xff;
          return v;
        },
        onStop: () => {
          firstByte = true;
          fifoIdx = 0;
        },
      });
    },
  },
  {
    type: "vl53l0x", name: "Laser distance ToF (VL53L0X)", category: "Sensor", ...look("vl53l0x"),
    description: "I2C Time-of-Flight laser ranging sensor at 0x29 (30 to 2000 mm).",
    controls: [{ key: "mm", label: "Distance", type: "slider", default: 250, min: 30, max: 2000, step: 5, unit: "mm" }],
    setup(part) {
      part.resistor("SDA", "VIN", 4700);
      part.resistor("SCL", "VIN", 4700);
      let reg = 0;
      let writing = false;
      const regs = new Uint8Array(256);
      regs[0xc0] = 0xee; // Model ID
      regs[0xc1] = 0xaa;
      regs[0xc2] = 0x10;
      regs[0x13] = 0x04; // Result interrupt status ready
      part.keep(() => [reg, writing, regs], (v) => ([reg, writing] = v));

      part.onFrame(() => {
        part.state("mm", Math.round(part.control("mm")));
      });

      part.i2c({
        sda: "SDA", scl: "SCL",
        address: 0x29,
        onStart: (read) => {
          if (!read) writing = false;
          const xshut = part.pin("XSHUT");
          if (xshut.connected && xshut.read() === 0) return false;
          return part.powered(2400);
        },
        onWrite: (b) => {
          if (!writing) {
            reg = b;
            writing = true;
          } else {
            regs[reg] = b;
            reg = (reg + 1) & 0xff;
          }
        },
        onRead: () => {
          const mm = Math.max(30, Math.min(2000, Math.round(part.control("mm"))));
          let v = regs[reg];
          if (reg === 0x13) v = 0x04;
          else if (reg === 0x14) v = 0x5e; // Range valid status
          else if (reg === 0x1e) v = (mm >> 8) & 0xff;
          else if (reg === 0x1f) v = mm & 0xff;
          reg = (reg + 1) & 0xff;
          return v;
        },
      });
    },
  },
];

function IR_KEYS(): [string, number][] {
  return [
    ["CH-", 0x45], ["CH", 0x46], ["CH+", 0x47], ["|<<", 0x44], [">>|", 0x40], [">||", 0x43], ["-", 0x07], ["+", 0x15], ["EQ", 0x09],
    ["0", 0x16], ["100+", 0x19], ["200+", 0x0d], ["1", 0x0c], ["2", 0x18], ["3", 0x5e], ["4", 0x08], ["5", 0x1c], ["6", 0x5a],
    ["7", 0x42], ["8", 0x52], ["9", 0x4a],
  ];
}
