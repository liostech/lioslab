// Logic blocks to build chips from: gates, a truth table, a flip-flop, a
// counter and a shift register. Each reads its inputs as voltages against the
// thresholds of a logic family and drives its outputs through the family's
// output resistance, so a chip made of them behaves like the real one.

import type { PartApi, PartDef, PartPin } from "../parts.ts";

export interface Family {
  /** Supply it works on, in mV. */
  vcc: [number, number];
  /** Input thresholds: below `low` is LOW, above `high` is HIGH. A share of VCC, or mV when `absolute`. */
  low: number;
  high: number;
  absolute?: boolean;
  /** Output resistance, and how far below VCC a HIGH output stays. */
  rout: number;
  drop: number;
  maxMa: number;
  ns: number;
}

export const FAMILIES: Record<string, Family> = {
  "74HC": { vcc: [2000, 6000], low: 0.3, high: 0.7, rout: 25, drop: 0, maxMa: 25, ns: 8 },
  "74HCT": { vcc: [4500, 5500], low: 800, high: 2000, absolute: true, rout: 25, drop: 0, maxMa: 25, ns: 12 },
  "CD4000": { vcc: [3000, 18000], low: 0.3, high: 0.7, rout: 400, drop: 0, maxMa: 8, ns: 60 },
  "TTL": { vcc: [4750, 5250], low: 800, high: 2000, absolute: true, rout: 40, drop: 1400, maxMa: 16, ns: 10 },
};

export const GATE_KINDS: Record<string, (a: number, b: number) => number> = {
  AND: (a, b) => a & b, OR: (a, b) => a | b, NAND: (a, b) => 1 - (a & b), NOR: (a, b) => 1 - (a | b),
  XOR: (a, b) => a ^ b, XNOR: (a, b) => 1 - (a ^ b), NOT: (a) => 1 - a, BUFFER: (a) => a,
};

type Bit = 0 | 1;

/** Pins the blocks drive, so a chip knows which of its pins are outputs. */
export const BLOCK_OUTPUTS: Record<string, string[]> = {
  "logic-gate": ["Y"], "logic-table": ["Y"], "logic-dff": ["Q", "QN"], "logic-schmitt": ["Y"],
  "logic-counter": ["Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "CO"],
  "logic-shift": ["Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q7S"],
};

interface BlockSpec {
  inputs: string[];
  outputs: string[];
  /** Inputs whose rising edge is passed to `step`. */
  clocks?: string[];
  /** Inputs that read as this when nothing is connected to them. */
  idle?: Record<string, Bit>;
  /** Hysteresis: thresholds of a Schmitt trigger, as a share of VCC. */
  schmitt?: [number, number];
  /** New outputs from the input levels; `rose` is the clock that just went high. `null` tri-states an output. */
  step(levels: Record<string, Bit>, rose: string | null): (Bit | null)[];
}

function familyOf(part: PartApi): Family {
  return FAMILIES[part.prop<string>("family")] ?? FAMILIES["74HC"];
}

/** The common part of every block: thresholds, supply, delay and warnings. */
function block(part: PartApi, spec: BlockSpec): void {
  const fam = familyOf(part);
  const delayNs = part.prop<number>("delay") > 0 ? part.prop<number>("delay") : fam.ns;
  const vcc = part.pin("VCC");
  const gnd = part.pin("GND");
  const ins = spec.inputs.map((n) => part.pin(n));
  const outs = spec.outputs.map((n) => part.pin(n));
  const levels: Record<string, Bit> = {};
  let target: (Bit | null)[] = outs.map(() => null);
  let driven: (Bit | null)[] = outs.map(() => null);
  let unclear: string | null = null;
  part.keep(() => [levels, target, driven], (v) => {
    Object.assign(levels, v[0]);
    target = v[1];
    driven = v[2];
  });

  const supply = () => (vcc.floating || gnd.floating ? 0 : vcc.mv() - gnd.mv());
  const working = () => supply() >= fam.vcc[0] * 0.9;

  const read = (i: number): Bit => {
    const pin = ins[i];
    const name = spec.inputs[i];
    if (!pin.connected || pin.floating) return spec.idle?.[name] ?? levels[name] ?? 0;
    const s = supply();
    const mv = pin.mv() - gnd.mv();
    const [lo, hi] = spec.schmitt ? [spec.schmitt[0] * s, spec.schmitt[1] * s] : fam.absolute ? [fam.low, fam.high] : [fam.low * s, fam.high * s];
    if (mv <= lo) return 0;
    if (mv >= hi) return 1;
    if (!spec.schmitt) unclear = `${name} at ${(mv / 1000).toFixed(1)} V: neither LOW (below ${(lo / 1000).toFixed(1)} V) nor HIGH (above ${(hi / 1000).toFixed(1)} V)`;
    return levels[name] ?? 0;
  };

  const drive = () => {
    const on = working();
    outs.forEach((o, i) => {
      const want = on ? target[i] : null;
      if (want === driven[i]) return;
      driven[i] = want;
      if (want === null) o.release();
      else o.analog(want ? Math.max(gnd.mv(), vcc.mv() - fam.drop) : gnd.mv(), fam.rout, Math.max(fam.maxMa, part.prop<number>("maxMa") || 0));
    });
  };

  let pending: { cancel(): void } | null = null;
  const evaluate = (rose: string | null) => {
    unclear = null;
    spec.inputs.forEach((n, i) => (levels[n] = read(i)));
    const next = spec.step(levels, rose);
    if (next.every((b, i) => b === target[i])) return;
    target = next;
    pending?.cancel();
    pending = part.after(delayNs / 1000, () => {
      pending = null;
      drive();
    });
  };

  spec.inputs.forEach((n, i) => {
    ins[i].onVoltage(() => {
      const before = levels[n];
      const now = read(i);
      if (now === before && !unclear) return;
      evaluate(spec.clocks?.includes(n) && before === 0 && now === 1 ? n : null);
    });
  });
  const power = () => {
    // Supply rails move the outputs too.
    driven = outs.map(() => null);
    evaluate(null);
    drive();
  };
  vcc.onVoltage(power);
  gnd.onVoltage(power);
  part.onFrame(() => {
    const s = supply();
    if (s > fam.vcc[1] * 1.05) part.warn(`VCC ${(s / 1000).toFixed(1)} V: ${part.prop<string>("family")} takes ${fam.vcc[0] / 1000} to ${fam.vcc[1] / 1000} V`);
    else part.warn(unclear);
  });
  power();
}

const familyProp = { key: "family", label: "Logic family", type: "select" as const, default: "74HC", options: Object.keys(FAMILIES) };
const delayProp = { key: "delay", label: "Delay (0: the family's)", type: "number" as const, default: 0, min: 0, max: 100000, unit: "ns" };

/** A plain box: inputs on the left, outputs on the right, VCC on top, GND below. */
function boxLook(title: string, inputs: string[], outputs: string[], art = ""): { width: number; height: number; pins: PartPin[]; svg: string } {
  const rows = Math.max(inputs.length, outputs.length, 2);
  const width = 60;
  const height = rows * 10 + 10;
  const pins: PartPin[] = [
    ...inputs.map((name, i) => ({ name, x: 0, y: 10 + i * 10 })),
    ...outputs.map((name, i) => ({ name, x: 60, y: 10 + i * 10 })),
    { name: "VCC", x: 30, y: 0, kind: "vcc" as const },
    { name: "GND", x: 30, y: height, kind: "gnd" as const },
  ];
  const legs = pins.map((p) => (p.x === 0 ? `M0 ${p.y}H8` : p.x === 60 ? `M52 ${p.y}H60` : p.y === 0 ? "M30 0V6" : `M30 ${height}V${height - 6}`)).join("");
  const label = (p: PartPin) => (p.x === 0 ? `<text x="11" y="${p.y + 1.6}" font-size="4.5" fill="#cbd5e1">${p.name}</text>` : p.x === 60 ? `<text x="49" y="${p.y + 1.6}" font-size="4.5" text-anchor="end" fill="#cbd5e1">${p.name}</text>` : "");
  return {
    width, height, pins,
    svg: `<path d="${legs}" stroke="#9aa3ab" stroke-width="1.6"/><rect x="8" y="4" width="44" height="${height - 8}" rx="3" fill="#334155"/>` +
      `<text x="30" y="${height / 2 + 2}" font-size="6" text-anchor="middle" fill="#fff">${title}</text>` + pins.map(label).join("") + art,
  };
}

const tableBits = (part: PartApi, inputs: number): Bit[] => {
  const raw = String(part.prop<string>("table")).replace(/[^01]/g, "");
  return Array.from({ length: 2 ** inputs }, (_, i) => (raw[i] === "1" ? 1 : 0));
};

export const logic: PartDef[] = [
  {
    type: "logic-gate", name: "Gate with supply", category: "IC blocks",
    description: "One gate that reads voltages like a real chip: LOW below 30% of VCC, HIGH above 70% for 74HC. Inside an IC its VCC and GND come from the IC's own.",
    width: 60, height: 40,
    pins: [{ name: "A", x: 0, y: 10 }, { name: "B", x: 0, y: 30 }, { name: "Y", x: 60, y: 20 }, { name: "VCC", x: 30, y: 0, kind: "vcc" }, { name: "GND", x: 30, y: 40, kind: "gnd" }],
    props: [{ key: "kind", label: "Function", type: "select", default: "NAND", options: Object.keys(GATE_KINDS) }, familyProp, delayProp],
    svg: `<path d="M0 10H14M0 30H14M46 20H60M30 0V4M30 36V40" stroke="#9aa3ab" stroke-width="1.6"/><path d="M12 4h18a16 16 0 0 1 0 32H12z" fill="#334155"/><text x="27" y="22.5" font-size="7" text-anchor="middle" fill="#fff">{{kind}}</text>`,
    setup(part) {
      const f = GATE_KINDS[part.prop<string>("kind")] ?? GATE_KINDS.NAND;
      block(part, { inputs: ["A", "B"], outputs: ["Y"], step: (l) => [f(l.A, l.B) as Bit] });
    },
  },
  {
    type: "logic-table", name: "Truth table", category: "IC blocks",
    description: "Any function of up to four inputs: the table lists Y for each row, I0 the lowest bit. 1110 with two inputs is a NAND.",
    ...boxLook("TABLE", ["I0", "I1", "I2", "I3"], ["Y"]),
    props: [{ key: "inputs", label: "Inputs", type: "select", default: "2", options: ["1", "2", "3", "4"] }, { key: "table", label: "Y for each row", type: "text", default: "1110" }, familyProp, delayProp],
    setup(part) {
      const n = Number(part.prop<string>("inputs")) || 2;
      const bits = tableBits(part, n);
      const names = ["I0", "I1", "I2", "I3"].slice(0, n);
      block(part, { inputs: names, outputs: ["Y"], step: (l) => [bits[names.reduce((s, x, i) => s | (l[x] << i), 0)]] });
    },
  },
  {
    type: "logic-dff", name: "D flip-flop", category: "IC blocks",
    description: "Q takes D on each rising edge of CLK. CLR low clears it; unconnected it stays high.",
    ...boxLook("D FF", ["D", "CLK", "CLR"], ["Q", "QN"]),
    props: [familyProp, delayProp],
    setup(part) {
      let q: Bit = 0;
      part.keep(() => [q], (v) => ([q] = v));
      block(part, {
        inputs: ["D", "CLK", "CLR"], outputs: ["Q", "QN"], clocks: ["CLK"], idle: { CLR: 1 },
        step: (l, rose) => {
          if (!l.CLR) q = 0;
          else if (rose === "CLK") q = l.D;
          return [q, (1 - q) as Bit];
        },
      });
    },
  },
  {
    type: "logic-counter", name: "Counter", category: "IC blocks",
    description: "Counts rising edges of CLK while EN is high (unconnected is high). RST high goes back to 0. Binary on Q0 to Q3, or one output at a time on Q0 to Q9 like a CD4017; CO is the carry.",
    ...boxLook("COUNT", ["CLK", "EN", "RST"], ["Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "CO"]),
    props: [{ key: "mode", label: "Outputs", type: "select", default: "one-hot", options: ["one-hot", "binary"] }, { key: "modulo", label: "Counts to", type: "number", default: 10, min: 2, max: 16 }, familyProp, delayProp],
    setup(part) {
      const binary = part.prop<string>("mode") === "binary";
      const mod = Math.max(2, Math.min(16, Math.round(part.prop<number>("modulo")) || 10));
      let n = 0;
      part.keep(() => [n], (v) => ([n] = v));
      block(part, {
        inputs: ["CLK", "EN", "RST"], outputs: ["Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "CO"], clocks: ["CLK"], idle: { EN: 1, RST: 0 },
        step: (l, rose) => {
          if (l.RST) n = 0;
          else if (rose === "CLK" && l.EN) n = (n + 1) % mod;
          const q = Array.from({ length: 10 }, (_, i): Bit => (binary ? (i < 4 ? ((n >> i) & 1) as Bit : 0) : n === i ? 1 : 0));
          const carry: Bit = binary ? (n === mod - 1 ? 1 : 0) : n < Math.ceil(mod / 2) ? 1 : 0;
          return [...q, carry];
        },
      });
    },
  },
  {
    type: "logic-shift", name: "Shift register", category: "IC blocks",
    description: "Eight bits like a 74HC595: DS goes in on each rising edge of SH, the outputs take them on a rising edge of ST. MR low clears; OE high turns the outputs off.",
    ...boxLook("SHIFT", ["DS", "SH", "ST", "MR", "OE"], ["Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q7S"]),
    props: [familyProp, delayProp],
    setup(part) {
      let shift = 0;
      let latch = 0;
      part.keep(() => [shift, latch], (v) => ([shift, latch] = v));
      block(part, {
        inputs: ["DS", "SH", "ST", "MR", "OE"], outputs: ["Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q7S"], clocks: ["SH", "ST"], idle: { MR: 1, OE: 0 },
        step: (l, rose) => {
          if (!l.MR) shift = 0;
          else if (rose === "SH") shift = ((shift << 1) | l.DS) & 255;
          if (rose === "ST") latch = shift;
          const qs = Array.from({ length: 8 }, (_, i): Bit | null => (l.OE ? null : (((latch >> i) & 1) as Bit)));
          return [...qs, ((shift >> 7) & 1) as Bit];
        },
      });
    },
  },
  {
    type: "logic-schmitt", name: "Schmitt trigger", category: "IC blocks",
    description: "Switches HIGH above 60% of VCC and LOW below 40%, and keeps its state in between: clean edges from a slow or noisy input.",
    ...boxLook("SCHMITT", ["A"], ["Y"]),
    props: [{ key: "invert", label: "Inverting", type: "bool", default: true }, familyProp, delayProp],
    setup(part) {
      const inv = part.prop<boolean>("invert");
      block(part, { inputs: ["A"], outputs: ["Y"], schmitt: [0.4, 0.6], step: (l) => [(inv ? 1 - l.A : l.A) as Bit] });
    },
  },
];
