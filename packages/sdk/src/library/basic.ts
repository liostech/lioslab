// Passive and simple active parts.

import type { PartApi, PartDef, PartProp, Timer } from "../parts.ts";
import { look } from "./looks.ts";

const COLORS: Record<string, { lens: string; vf: number }> = {
  red: { lens: "#ff3b30", vf: 1900 }, yellow: { lens: "#ffcc00", vf: 2000 }, green: { lens: "#34c759", vf: 2100 },
  blue: { lens: "#2f7bff", vf: 2900 }, white: { lens: "#f4f7ff", vf: 2900 }, orange: { lens: "#ff9500", vf: 2000 },
};

/**
 * A transistor follows the voltage at its control pin; a pulse train too fast
 * to follow edge by edge switches it fully on and off in step instead.
 */
function pulsed(part: PartApi, by: string, force: (on: boolean | null, high: number) => void, low = false): void {
  const g = part.pin(by);
  const PERIOD = 2000;
  let timer: Timer | null = null;
  let closed = false;
  let duty = 0;
  let high = 0;
  part.keep(() => [timer, closed, duty, high], (v) => ([timer, closed, duty, high] = v));
  const chop = () => {
    closed = !closed;
    force(closed, high);
    timer = part.after(PERIOD * (closed ? duty : 1 - duty), chop);
  };
  g.onVoltage(() => {
    const d = g.duty();
    duty = low ? 1 - d : d;
    if (duty > 0.004 && duty < 0.996) {
      // The average voltage over the share of time it is high.
      high = g.mv() / Math.max(d, 0.004);
      if (!timer) chop();
      return;
    }
    timer?.cancel();
    timer = null;
    force(null, 0);
  });
}

/** Perceived brightness 0..1 of an LED at an average current. */
function glow(ma: number, full = 8): number {
  return ma <= 0 ? 0 : Math.min(1, Math.pow(ma / full, 0.45));
}

function watchLed(part: PartApi, d: { average(): number; current(): number }, show: (v: number) => void, limit = 30): void {
  part.onFrame(() => {
    const ma = d.average();
    const v = Math.round(glow(ma) * 100) / 100;
    show(v);
    part.state("bright", v);
    part.state("on", v >= 0.1 ? 1 : 0);
    part.warn(ma > limit ? `${Math.round(ma)} mA through the LED: add a series resistor` : null);
  });
}

const hfe: PartProp = { key: "hfe", label: "Gain (hFE)", type: "number", default: 200, min: 10, max: 1000 };

/** What a battery gives: millivolts, and ohms of its own. */
const CELLS: Record<string, { mv: number; ohms: number }> = {
  "9 V": { mv: 9000, ohms: 1.7 }, "AA 1.5 V": { mv: 1500, ohms: 0.15 }, "2×AA 3 V": { mv: 3000, ohms: 0.3 },
  "4×AA 6 V": { mv: 6000, ohms: 0.6 }, "CR2032 3 V": { mv: 3000, ohms: 15 }, "Li-ion 3.7 V": { mv: 3700, ohms: 0.08 },
};

/** A resistance as a meter shows it. */
function ohms(r: number): string {
  if (r >= 1e6) return `${(r / 1e6).toFixed(2)} MΩ`;
  if (r >= 1e3) return `${(r / 1e3).toFixed(r >= 1e5 ? 0 : r >= 1e4 ? 1 : 2)} kΩ`;
  return `${r.toFixed(r < 10 ? 2 : r < 100 ? 1 : 0)} Ω`;
}

const circleJack = (x: number, ring: string) => `<circle cx="${x}" cy="84" r="5" fill="#111" stroke="${ring}" stroke-width="2"/>`;

const label = (x: number, y: number, t: string, size = 6, anchor = "middle", fill = "currentColor") =>
  `<text x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}" fill="${fill}">${t}</text>`;

const colorProp: PartProp = { key: "color", label: "Color", type: "select", default: "red", options: Object.keys(COLORS) };

export const basic: PartDef[] = [
  {
    type: "led", name: "LED", category: "Output", ...look("led"),
    props: [colorProp],
    setup(part) {
      const c = COLORS[part.prop<string>("color")] ?? COLORS.red;
      part.show("lens", "fill", c.lens);
      part.show("halo", "fill", c.lens);
      watchLed(part, part.diode("A", "K", { vf: c.vf, rs: 12 }), (v) => {
        part.show("lens", "fill-opacity", 0.35 + 0.65 * v);
        part.show("halo", "opacity", v * 0.45);
      });
    },
  },
  {
    type: "rgb-led", name: "RGB LED (common cathode)", category: "Output", ...look("rgb-led"),
    setup(part) {
      const ch = [["R", 1900], ["G", 2800], ["B", 2900]].map(([p, vf]) => part.diode(p as string, "K", { vf: vf as number, rs: 12 }));
      part.onFrame(() => {
        const ma = ch.map((d) => d.average());
        const v = ma.map((m) => glow(m));
        const max = Math.max(...v);
        const rgb = v.map((x) => Math.round(40 + 215 * x)).join(",");
        part.show("lens", "fill", max > 0.02 ? `rgb(${rgb})` : "#ddd");
        part.show("halo", "fill", `rgb(${rgb})`);
        part.show("halo", "opacity", max * 0.4);
        ["r", "g", "b"].forEach((k, i) => part.state(k, Math.round(v[i] * 100) / 100));
        part.state("on", max >= 0.1 ? 1 : 0);
        part.warn(Math.max(...ma) > 30 ? "too much current: add series resistors" : null);
      });
    },
  },
  {
    type: "resistor", name: "Resistor", category: "Passive", ...look("resistor"),
    props: [{ key: "ohms", label: "Resistance", type: "number", default: 220, min: 1, max: 1e7, unit: "Ω" }],
    setup(part) {
      const ohms = Math.max(1, part.prop("ohms"));
      const bands = ["#111", "#7b4b21", "#d22", "#f80", "#fd0", "#2a2", "#24f", "#92c", "#888", "#fff"];
      const exp = Math.max(0, Math.floor(Math.log10(ohms)) - 1);
      const two = Math.round(ohms / 10 ** exp);
      [Math.floor(two / 10), two % 10, exp].forEach((v, i) => part.show(`b${i}`, "stroke", bands[v] ?? "#111"));
      part.resistor("1", "2", ohms);
    },
  },
  {
    type: "button", name: "Push button", category: "Input", ...look("button"),
    props: [{ key: "key", label: "Keyboard key", type: "text", default: "" }],
    controls: [{ key: "press", label: "Press", type: "button", default: 0, hotkey: "{{key}}" }],
    setup(part) {
      part.switch("1a", "1b", true);
      part.switch("2a", "2b", true);
      const s = part.switch("1a", "2a");
      part.onControl("press", (v) => {
        s.set(v > 0);
        part.show("cap", "r", v ? 9 : 11);
      });
    },
  },
  {
    type: "slide-switch", name: "Slide switch", category: "Input", ...look("slide-switch"),
    controls: [{ key: "on", label: "Position 2", type: "toggle", default: 0 }],
    setup(part) {
      const a = part.switch("1", "C", part.control("on") === 0);
      const b = part.switch("C", "2", part.control("on") !== 0);
      const set = (v: number) => {
        a.set(v === 0);
        b.set(v !== 0);
        part.show("knob", "x", v ? 21 : 6);
      };
      set(part.control("on"));
      part.onControl("on", set);
    },
  },
  {
    type: "potentiometer", name: "Potentiometer", category: "Input", ...look("potentiometer"),
    props: [{ key: "ohms", label: "Resistance", type: "number", default: 10000, min: 100, max: 1e6, unit: "Ω" }],
    controls: [{ key: "pos", label: "Position", type: "slider", default: 50, min: 0, max: 100, step: 1, unit: "%" }],
    setup(part) {
      const r = part.prop("ohms");
      const a = part.resistor("1", "W", r / 2);
      const b = part.resistor("W", "2", r / 2);
      const set = (v: number) => {
        a.set(Math.max(1, (r * v) / 100));
        b.set(Math.max(1, (r * (100 - v)) / 100));
        part.show("mark", "transform", `rotate(${(v - 50) * 2.7} 20 20)`);
      };
      set(part.control("pos"));
      part.onControl("pos", set);
    },
  },
  {
    type: "photoresistor", name: "Photoresistor (LDR)", category: "Sensor", ...look("photoresistor"),
    controls: [{ key: "lux", label: "Light", type: "slider", default: 300, min: 1, max: 2000, unit: "lx" }],
    setup(part) {
      const ohms = (lux: number) => 10000 * Math.pow(10 / Math.max(lux, 0.1), 0.7);
      const r = part.resistor("1", "2", ohms(part.control("lux")));
      part.onControl("lux", (v) => r.set(ohms(v)));
    },
  },
  {
    type: "thermistor", name: "NTC thermistor 10k", category: "Sensor", ...look("thermistor"),
    props: [{ key: "beta", label: "Beta", type: "number", default: 3950 }],
    controls: [{ key: "temp", label: "Temperature", type: "slider", default: 25, min: -30, max: 120, step: 0.5, unit: "°C" }],
    setup(part) {
      const ohms = (t: number) => 10000 * Math.exp(part.prop("beta") * (1 / (t + 273.15) - 1 / 298.15));
      const r = part.resistor("1", "2", ohms(part.control("temp")));
      part.onControl("temp", (v) => r.set(ohms(v)));
    },
  },
  {
    type: "diode", name: "Diode 1N4148", category: "Passive", ...look("diode"),
    setup: (part) => void part.diode("A", "K", { vf: 650, rs: 1 }),
  },
  {
    type: "buzzer", name: "Piezo buzzer", category: "Output", ...look("buzzer"),
    description: "A passive buzzer sounds what tone() plays and stays silent at a steady level. An active one beeps by itself while it has power.",
    props: [
      { key: "kind", label: "Kind", type: "select", default: "passive", options: ["passive", "active"] },
      { key: "hz", label: "Pitch when active", type: "number", default: 2700, min: 100, max: 10000, unit: "Hz" },
    ],
    setup(part) {
      const plus = part.pin("+");
      const minus = part.pin("-");
      part.resistor("+", "-", 10000);
      let last = -1;
      let period = 0;
      let edges = 0;
      let was = false;
      let steady = 0;
      part.keep(() => [last, period, edges, was], (v) => ([last, period, edges, was] = v));
      const on = () => plus.read() === 1 && minus.read() === 0;
      // Either end may be the one that is switched.
      const edge = (_: number, us: number) => {
        const now = on();
        if (now === was) return;
        was = now;
        if (!now) return;
        // After a pause it is not a period.
        period = last >= 0 && us - last <= 60000 ? us - last : 0;
        last = us;
        edges++;
      };
      plus.onEdge(edge);
      minus.onEdge(edge);
      const say = (hz: number) => {
        part.show("dot", "fill", hz ? "#fc3" : "#555");
        part.state("hz", hz);
        part.tone(hz);
      };
      part.onFrame(() => {
        const powered = on() || edges > 0;
        if (part.prop<string>("kind") === "active") {
          edges = 0;
          return say(powered ? part.prop<number>("hz") : 0);
        }
        steady = powered && edges === 0 ? steady + 1 : 0;
        part.warn(steady > 12 ? "A steady level makes no sound. Play tone() on this pin, or set Kind to active." : null);
        const hz = edges > 0 && period > 0 ? 1e6 / period : 0;
        if (edges === 0 && part.now() - last > 60000) period = 0;
        if (edges > 0 || period === 0) say(hz >= 20 && hz <= 20000 ? Math.round(hz) : 0);
        edges = 0;
      });
    },
  },
  {
    type: "cyd-speaker", name: "CYD Speaker (DAC IO26)", category: "",
    width: 24, height: 18,
    svg: `<rect x="1" y="1" width="22" height="16" rx="2" fill="#23262b" stroke="#586069" stroke-width=".7"/>`
      + `<circle cx="9" cy="9" r="5" fill="#15171a" stroke="#7c858f" stroke-width=".7"/>`
      + `<circle id="cone" cx="9" cy="9" r="2.2" fill="#555"/>`
      + `<path id="wave" d="M16 6.2a4.2 4.2 0 0 1 0 5.6M18.2 4.4a6.6 6.6 0 0 1 0 9.2" fill="none" stroke="#fc3" stroke-width="1" stroke-linecap="round" opacity="0"/>`,
    pins: [
      { name: "IN", x: 0, y: 0, hidden: true },
      { name: "GND", x: 0, y: 0, kind: "gnd", hidden: true },
    ],
    setup(part) {
      const inp = part.pin("IN");
      let last = -1;
      let period = 0;
      let edges = 0;
      let was = false;
      part.keep(() => [last, period, edges, was], (v) => ([last, period, edges, was] = v));
      inp.onEdge((level, us) => {
        const now = level === 1;
        if (now === was) return;
        was = now;
        if (!now) return;
        period = last >= 0 && us - last <= 60000 ? us - last : 0;
        last = us;
        edges++;
      });
      part.onFrame(() => {
        const hz = edges > 0 && period > 0 ? 1e6 / period : 0;
        if (edges === 0 && part.now() - last > 60000) period = 0;
        if (edges > 0 || period === 0) {
          const freq = hz >= 20 && hz <= 20000 ? Math.round(hz) : 0;
          part.show("cone", "fill", freq ? "#fc3" : "#555");
          part.show("wave", "opacity", freq ? "1" : "0");
          part.state("hz", freq);
          part.tone(freq);
        }
        edges = 0;
      });
    },
  },
  {
    type: "max98357a", name: "I2S Amplifier + Speaker (MAX98357A)", category: "Output", ...look("max98357a"),
    description: "Class-D 3 W I2S audio amplifier with speaker. Plays real PCM audio streamed over I2S from ESP32 or ESP32-S3 (BCLK, LRC, DIN). Pulling SD low mutes the amplifier.",
    props: [
      { key: "gain", label: "Volume", type: "number", default: 1, min: 0.1, max: 2, step: 0.1, unit: "×" },
    ],
    setup(part) {
      const VU_ON = ["#22c55e", "#4ade80", "#eab308", "#f97316", "#ef4444"];
      const VU_OFF = ["#1c2d20", "#1c2d20", "#2f2c16", "#332216", "#331919"];
      const sdPin = part.pin("SD");
      const vinPin = part.pin("VIN");
      const gndPin = part.pin("GND");
      const load = part.resistor("VIN", "GND", 1000);
      let rmsPct = 0;
      let lastRate = 0;
      let activeFrames = 0;
      let batch: number[] = [];
      let batchRate = 16000;
      const paint = () => {
        const vMv = Math.max(0, vinPin.mv() - gndPin.mv());
        const powered = part.powered(2400);
        const shutdown = sdPin.connected && sdPin.read() === 0;
        const active = powered && !shutdown && activeFrames > 0;
        const pct = active ? rmsPct : 0;
        const gain = Math.max(0.1, Math.min(2, part.prop<number>("gain")));
        if (shutdown) {
          load.set(5_000_000);
        } else if (active && pct > 0) {
          // Class-D amplifier current scales with signal RMS and gain (up to ~600 mA into 4 Ω).
          const targetMa = 4 + (pct / 100) * 420 * Math.min(gain, 1.8);
          load.set(Math.max(4.5, Math.max(vMv, 2500) / targetMa));
        } else if (powered) {
          load.set(Math.max(100, Math.max(vMv, 2500) / 3.5));
        } else {
          load.set(10000);
        }
        for (let i = 0; i < 5; i++) {
          part.show(`vu${i + 1}`, "fill", pct >= (i + 1) * 16 ? VU_ON[i] : VU_OFF[i]);
        }
        part.show("ring", "stroke", !powered ? "#475569" : active && pct > 5 ? "#38bdf8" : "#7c8794");
        part.show("cone", "fill", active && pct > 5 ? "#38bdf8" : "#4b5563");
        part.show("led", "fill", active ? "#3f3" : powered && !shutdown ? "#254" : "#311");
        part.state("active", active ? 1 : 0);
        part.state("rms", pct);
        part.state("ma", Math.round(Math.abs(load.current()) * 10) / 10);
        part.warn(vMv > 200 && vMv < 2500 ? "Supply below 2.5 V: MAX98357A needs 2.5–5.5 V" : null);
        if (lastRate) part.state("rate", lastRate);
      };
      const flush = () => {
        if (!batch.length) return;
        const samples = new Int16Array(batch);
        batch = [];
        part.send({ pcmOut: { rate: batchRate, samples } });
      };
      part.i2s({
        sck: "BCLK", ws: "LRC", sd: "DIN",
        onTx(bytes, fmt) {
          const powered = part.powered(2400);
          const shutdown = sdPin.connected && sdPin.read() === 0;
          if (!powered || shutdown) return;
          const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const gain = Math.max(0.1, Math.min(2, part.prop<number>("gain")));
          const step = fmt.bits >= 24 ? 4 : 2;
          const ch = fmt.channels === 2 ? 2 : 1;
          const frameBytes = step * ch;
          if (batchRate !== fmt.rate && batch.length) flush();
          batchRate = fmt.rate;
          lastRate = fmt.rate;
          let sumSq = 0;
          let count = 0;
          for (let i = 0; i + frameBytes <= bytes.byteLength; i += frameBytes) {
            let s = step === 4 ? (dv.getInt32(i, true) >> 16) : dv.getInt16(i, true);
            if (ch === 2) {
              const r = step === 4 ? (dv.getInt32(i + step, true) >> 16) : dv.getInt16(i + step, true);
              s = (s + r) >> 1;
            }
            const scaled = Math.max(-32768, Math.min(32767, Math.round(s * gain)));
            batch.push(scaled);
            const norm = scaled / 32768;
            sumSq += norm * norm;
            count++;
          }
          if (count > 0) {
            const rms = Math.sqrt(sumSq / count);
            rmsPct = Math.min(100, Math.round(rms * 200));
            activeFrames = 8;
          }
          if (batch.length >= 512) flush();
          paint();
        },
      });
      part.onFrame(() => {
        if (batch.length) flush();
        if (activeFrames > 0) {
          activeFrames--;
          if (activeFrames === 0) rmsPct = 0;
        }
        paint();
      });
      part.onPower(() => {
        if (!part.powered(2400)) {
          batch = [];
          activeFrames = 0;
          rmsPct = 0;
        }
        paint();
      });
      paint();
    },
  },
  {
    type: "relay", name: "Relay module", category: "Output", ...look("relay"),
    props: [{ key: "active", label: "Active level", type: "select", default: "high", options: ["high", "low"] }],
    setup(part) {
      const no = part.switch("NO", "COM");
      const nc = part.switch("NC", "COM", true);
      const input = part.pin("IN");
      input.pull(part.prop<string>("active") === "high" ? "down" : "up", 10000);
      const update = () => {
        const on = part.powered(4000) && (input.read() === 1) === (part.prop<string>("active") === "high");
        no.set(on);
        nc.set(!on);
        part.show("led", "fill", on ? "#f33" : "#311");
        part.state("on", on ? 1 : 0);
      };
      input.onEdge(update);
      part.onPower(update);
    },
  },
  {
    type: "transistor", name: "NPN transistor", category: "Passive", ...look("transistor"),
    description: "BC547: the base and emitter are a diode of 0.65 V; the collector takes hFE times the base current, until it saturates at about 0.1 V.",
    props: [hfe],
    setup(part) {
      const q = part.bjt("C", "B", "E", { beta: part.prop<number>("hfe") });
      pulsed(part, "B", (on) => q.force(on));
    },
  },
  {
    type: "pnp", name: "PNP transistor", category: "Passive", ...look("pnp"),
    description: "BC557: conducts when the base is 0.65 V below the emitter; the collector gives hFE times the base current, until it saturates.",
    props: [hfe],
    setup(part) {
      const q = part.bjt("C", "B", "E", { beta: part.prop<number>("hfe"), pnp: true });
      pulsed(part, "B", (on) => q.force(on), true);
    },
  },
  {
    type: "mosfet", name: "N-channel MOSFET", category: "Passive", ...look("mosfet"),
    description: "Logic level, like the IRLZ44N: starts to conduct near 1.8 V between gate and source, and is fully on from about 3 V. The gate takes no current.",
    setup(part) {
      part.diode("S", "D", { vf: 800, rs: 1 });
      const f = part.fet("D", "G", "S", { vth: 1800, k: 0.012 });
      pulsed(part, "G", (on, high) => f.force(on, high));
    },
  },
  {
    type: "capacitor", name: "Capacitor", category: "Passive", ...look("capacitor"),
    props: [{ key: "uf", label: "Capacitance", type: "number", default: 10, min: 1e-6, max: 1e5, unit: "µF" }],
    setup: (part) => void part.capacitor("+", "-", part.prop("uf") * 1e-6),
  },
  {
    type: "inductor", name: "Inductor", category: "Passive", ...look("inductor"),
    description: "With capacitors it rings; above about 80 kHz the ringing is slowed down.",
    props: [{ key: "mh", label: "Inductance", type: "number", default: 10, min: 1e-3, max: 1e5, unit: "mH" }, { key: "ohms", label: "Wire", type: "number", default: 5, min: 0.01, max: 1e5, unit: "Ω" }],
    setup: (part) => void part.inductor("1", "2", part.prop("mh") * 1e-3, part.prop<number>("ohms")),
  },
  {
    type: "supply", name: "Power supply", category: "Tools", width: 60, height: 50,
    description: "A bench supply. Connect − to GND. It complains above 3 A.",
    pins: [{ name: "+", x: 20, y: 50 }, { name: "-", x: 40, y: 50 }],
    controls: [{ key: "volts", label: "Voltage", type: "slider", default: 9, min: 0, max: 24, step: 0.1, unit: "V" }],
    svg: `<path d="M20 50V38M40 50V38" stroke="#999" stroke-width="2"/><rect x="2" y="2" width="56" height="38" rx="4" fill="#444"/><rect x="8" y="8" width="44" height="18" fill="#111"/><text id="v" x="30" y="21" font-size="11" font-family="monospace" text-anchor="middle" fill="#f55">9.0 V</text>${label(20, 36, "+", 8, "middle", "#f66")}${label(40, 36, "−", 8, "middle", "#fff")}`,
    setup(part) {
      const set = () => {
        part.pin("+").analog(part.control("volts") * 1000, 1, 3000);
        part.pin("-").analog(0, 1, 3000);
        part.show("v", "text", `${part.control("volts").toFixed(1)} V`);
        part.state("volts", part.control("volts"));
      };
      set();
      part.onControl("volts", set);
    },
  },
  {
    type: "motor", name: "DC motor", category: "Output", ...look("motor"),
    setup(part) {
      const r = part.resistor("+", "-", 60);
      let angle = 0;
      let speed = 0;
      part.keep(() => [angle, speed], (v) => ([angle, speed] = v));
      part.onFrame((us) => {
        speed += (r.average() * 6 - speed) * Math.min(1, us / 1e5);
        angle = (angle + (speed * us) / 1e5) % 360;
        const deg = Math.round(angle / 6) * 6;
        part.show("rotor", "transform", `rotate(${deg} 25 22)`);
        // Turns a second, + one way and − the other; it speeds up and slows down by itself.
        part.state("speed", Math.round((speed * 10) / 360 * 100) / 100);
      });
    },
  },
  {
    type: "logic-probe", name: "Voltmeter", category: "Tools", width: 60, height: 40,
    pins: [{ name: "+", x: 20, y: 40 }, { name: "-", x: 40, y: 40 }],
    svg: `<path d="M20 40V28M40 40V28" stroke="#999" stroke-width="2"/><rect x="2" y="2" width="56" height="27" rx="4" fill="#222"/><rect x="6" y="6" width="48" height="19" fill="#b9c98a"/>${`<text id="v" x="30" y="20" font-size="12" font-family="monospace" text-anchor="middle" fill="#222">0.00 V</text>`}`,
    setup(part) {
      part.onFrame(() => {
        const p = part.pin("+");
        const volts = p.floating ? null : (p.mv() - part.pin("-").mv()) / 1000;
        part.show("v", "text", volts === null ? "--" : `${volts.toFixed(2)} V`);
        part.state("volts", volts === null ? "--" : Math.round(volts * 1000) / 1000);
      });
    },
  },
  {
    type: "battery", name: "Battery", category: "Tools", width: 110, height: 230,
    description: "Floats: two in series add up. It has a resistance of its own, so its voltage sags under load.",
    pins: [{ name: "+", x: 30, y: 230 }, { name: "-", x: 80, y: 230 }],
    props: [{ key: "kind", label: "Kind", type: "select", default: "9 V", options: Object.keys(CELLS) }],
    // A 9 V block from above, its snap at the bottom; other kinds only change the label.
    svg: `<path d="M30 230V206" stroke="#d33" stroke-width="3"/><path d="M80 230V206" stroke="#222" stroke-width="3"/><rect x="3" y="2" width="104" height="180" rx="6" fill="#2b2f36"/><rect x="3" y="2" width="104" height="58" rx="6" fill="#c9a227"/><rect x="3" y="50" width="104" height="10" fill="#c9a227"/><text x="55" y="112" font-size="16" font-family="monospace" text-anchor="middle" fill="#fff">{{kind}}</text><rect x="12" y="182" width="86" height="24" rx="4" fill="#1b1c1f"/><rect x="22" y="187" width="16" height="12" rx="2" fill="#bbb"/><circle cx="80" cy="193" r="7" fill="#bbb"/>${label(18, 226, "+", 12, "middle", "#f66")}${label(94, 226, "−", 12, "middle", "#ccc")}`,
    setup(part) {
      const { mv, ohms } = CELLS[part.prop<string>("kind")] ?? CELLS["9 V"];
      const cell = part.cell("+", "-", mv, ohms);
      part.onFrame(() => {
        const ma = cell.average();
        part.warn(ma > (mv / ohms) * 0.5 ? `${Math.round(ma)} mA: almost a short circuit, the battery heats up` : null);
      });
    },
  },
  {
    type: "multimeter", name: "Multimeter", category: "Tools", width: 70, height: 104,
    description: "V: the voltage from COM to V, measured in parallel. mA: the current from A to COM, measured in series. Ω: a part on its own, with no power on it.",
    pins: [{ name: "V", x: 15, y: 104 }, { name: "COM", x: 35, y: 104 }, { name: "A", x: 55, y: 104 }],
    props: [{ key: "mode", label: "Mode", type: "select", default: "V", options: ["V", "mA", "Ω"] }],
    svg: `<path d="M15 104V92M35 104V92M55 104V92" stroke="#999" stroke-width="2"/><rect x="1" y="1" width="68" height="92" rx="7" fill="#e8b923"/><rect x="5" y="5" width="60" height="84" rx="5" fill="#2a2d33"/><rect x="10" y="10" width="50" height="22" rx="2" fill="#b9c98a"/><text id="v" x="56" y="26" font-size="11" font-family="monospace" text-anchor="end" fill="#222">0.00</text><circle cx="35" cy="54" r="13" fill="#15171a" stroke="#555"/><text x="35" y="58" font-size="10" text-anchor="middle" fill="#fff">{{mode}}</text>${circleJack(15, "#d33")}${circleJack(35, "#111")}${circleJack(55, "#d33")}${label(15, 76, "V", 6, "middle", "#fff")}${label(35, 76, "COM", 6, "middle", "#fff")}${label(55, 76, "A", 6, "middle", "#fff")}`,
    setup(part) {
      const mode = part.prop<string>("mode");
      const v = part.pin("V");
      const com = part.pin("COM");
      if (mode === "mA") {
        const shunt = part.resistor("A", "COM", 0.5);
        part.onFrame(() => {
          const ma = shunt.average();
          part.state("ma", Math.round(ma * 100) / 100);
          part.show("v", "text", Math.abs(ma) >= 1000 ? `${(ma / 1000).toFixed(2)} A` : `${ma.toFixed(Math.abs(ma) < 100 ? 2 : 1)} mA`);
          part.warn(Math.abs(ma) > 400 ? `${Math.round(Math.abs(ma))} mA: the fuse would blow. An ammeter goes in series, never across a supply` : null);
        });
      } else if (mode === "Ω") {
        // A known voltage through a known resistance; the part's share tells its resistance.
        const REF = 1000;
        const TEST = 1000;
        v.analog(TEST, REF, 5);
        com.analog(0, 0.05, 5);
        part.onFrame(() => {
          const d = v.mv() - com.mv();
          part.show("v", "text", d >= TEST * 0.9999 ? "OL" : ohms(Math.max(0, (REF * d) / (TEST - d))));
          part.state("ohms", d >= TEST * 0.9999 ? "OL" : Math.round((REF * d) / (TEST - d) * 10) / 10);
        });
      } else {
        part.onFrame(() => {
          const d = v.floating || com.floating ? 0 : (v.mv() - com.mv()) / 1000;
          part.show("v", "text", `${d.toFixed(Math.abs(d) < 100 ? 2 : 1)} V`);
          part.state("volts", Math.round(d * 1000) / 1000);
        });
      }
    },
  },
  {
    type: "zener", name: "Zener diode", category: "Passive", ...look("diode"),
    description: "Forwards like any diode. Backwards it holds its voltage: with a resistor in series, a simple regulator.",
    props: [{ key: "vz", label: "Zener voltage", type: "select", default: "5.1", options: ["3.3", "4.7", "5.1", "6.2", "9.1", "12"] }],
    setup(part) {
      part.diode("A", "K", { vf: 700, rs: 1 });
      part.diode("K", "A", { vf: Number(part.prop<string>("vz")) * 1000, rs: 5 });
    },
  },
  {
    type: "dip-switch", name: "DIP switch, 4 positions", category: "Input", ...look("dip-switch"),
    controls: [1, 2, 3, 4].map((n) => ({ key: `s${n}`, label: `Switch ${n}`, type: "toggle" as const, default: 0 })),
    setup(part) {
      for (let n = 1; n <= 4; n++) {
        const s = part.switch(`${n}a`, `${n}b`);
        part.onControl(`s${n}`, (v) => {
          s.set(v !== 0);
          part.show(`k${n}`, "y", v ? 15 : 26);
        });
      }
    },
  },
  {
    type: "tilt", name: "Tilt or reed switch", category: "Input", ...look("tilt"),
    controls: [{ key: "closed", label: "Closed", type: "toggle", default: 0 }],
    setup(part) {
      const s = part.switch("1", "2");
      part.onControl("closed", (v) => {
        s.set(v !== 0);
        part.show("ball", "cy", v ? 28 : 12);
      });
    },
  },
  {
    type: "traffic-light", name: "Traffic light", category: "Output", ...look("traffic-light"),
    description: "Three LEDs with resistors built in.",
    setup(part) {
      for (const [i, n] of ["R", "Y", "G"].entries()) {
        const c = COLORS[["red", "yellow", "green"][i]];
        const d = part.diode(n, "GND", { vf: c.vf, rs: 220 });
        const key = ["red", "yellow", "green"][i];
        part.onFrame(() => {
          const g = glow(d.average());
          part.show(n, "opacity", Math.round((0.12 + 0.88 * g) * 100) / 100);
          part.state(key, g >= 0.1 ? 1 : 0);
        });
      }
    },
  },
  {
    type: "led-bar", name: "LED bar, 10 segments", category: "Output", ...look("led-bar"),
    props: [colorProp],
    setup(part) {
      const c = COLORS[part.prop<string>("color")] ?? COLORS.red;
      const ds = Array.from({ length: 10 }, (_, i) => part.diode(`A${i + 1}`, `K${i + 1}`, { vf: c.vf, rs: 12 }));
      ds.forEach((_, i) => part.show(`s${i + 1}`, "fill", c.lens));
      part.onFrame(() => {
        const ma = ds.map((d) => d.average());
        ma.forEach((m, i) => part.show(`s${i + 1}`, "opacity", Math.round((0.15 + 0.85 * glow(m)) * 100) / 100));
        // "1110000000": segment 1 first.
        const lit = ma.map((m) => (glow(m) >= 0.1 ? "1" : "0")).join("");
        part.state("lit", lit);
        part.state("count", [...lit].filter((x) => x === "1").length);
        part.warn(Math.max(...ma) > 30 ? "too much current: add series resistors" : null);
      });
    },
  },
  {
    type: "breadboard", name: "Breadboard, 400 points", category: "Tools", ...look("breadboard"), socket: true,
    description: "Holes in a column of five are joined; the outer rows are supply rails, two above and two below. Drop a part on it and its legs go into the holes.",
    setup(part) {
      for (let c = 1; c <= 30; c++) {
        for (const side of ["t", "b"]) for (let r = 1; r < 5; r++) part.switch(`${side}${c}a`, `${side}${c}${"abcde"[r]}`, true);
        if (c > 1 && c <= 25) for (const rail of ["p", "n", "q", "m"]) part.switch(`${rail}1`, `${rail}${c}`, true);
      }
    },
  },
];

/** Soldered onto boards; not in the palette. */
export const onboard: PartDef[] = [
  {
    type: "onboard-led", name: "On-board LED", category: "", width: 8, height: 5,
    pins: [{ name: "A", x: 0, y: 2.5, hidden: true }, { name: "K", x: 8, y: 2.5, hidden: true }, { name: "N", x: 4, y: 2.5, hidden: true }],
    props: [{ key: "color", label: "Color", type: "color", default: "#39d353" }],
    svg: `<circle id="halo" cx="4" cy="2.5" r="9" fill="{{color}}" opacity="0"/><rect width="8" height="5" rx=".5" fill="#ddd"/><rect id="lens" x="2" width="4" height="5" fill="{{color}}" fill-opacity=".2"/>`,
    setup(part) {
      part.resistor("A", "N", 470);
      const d = part.diode("N", "K", { vf: 1900, rs: 12 });
      part.onFrame(() => {
        const v = Math.round(glow(d.average(), 2.5) * 100) / 100;
        part.state("bright", v);
        part.state("on", v >= 0.1 ? 1 : 0);
        part.show("lens", "fill-opacity", 0.15 + 0.85 * v);
        part.show("halo", "opacity", v * 0.5);
      });
    },
  },
  {
    type: "onboard-button", name: "On-board button", category: "", width: 24, height: 14,
    pins: [{ name: "A", x: 0, y: 7, hidden: true }, { name: "B", x: 24, y: 7, hidden: true }],
    props: [{ key: "label", label: "Label", type: "text", default: "" }],
    controls: [{ key: "press", label: "Press", type: "button", default: 0 }],
    svg: `<path d="M3 1.5H21M3 8.5H21" stroke="#c3c8cd" stroke-width="2"/><rect x="5.5" width="13" height="10" rx="1" fill="#b9bec4" data-control="press"/><circle data-control="press" cx="12" cy="5" r="3.3" fill="#23262a"/><text x="12" y="15" font-size="4.5" text-anchor="middle" fill="#ddd">{{label}}</text>`,
    setup(part) {
      const s = part.switch("A", "B");
      part.onControl("press", (v) => s.set(v > 0));
    },
  },
];
