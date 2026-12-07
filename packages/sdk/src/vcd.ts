// IEEE 1364 Value Change Dump (VCD) serializer for Logic Analyzer traces.
// Framework- and DOM-free so both the web Playground and Node/CLI runners use it.

export type VcdTimescale = "1ns" | "10ns" | "100ns" | "1us";

export interface VcdChannel {
  /** Signal name (e.g. "D13", "GP25", "PB5"). Sanitized automatically for VCD. */
  name: string;
  /** Timestamps in virtual seconds, sorted non-decreasing. */
  times: readonly number[];
  /** Logic levels matching `times`: 0 = low, 1 = high, 2 = high-Z, other = unknown. */
  values: readonly number[];
  /** Initial level before the first sample (defaults to 0). */
  initial?: number;
}

export interface VcdScope {
  /** Module/board scope name (e.g. "uno", "board1_uno"). Sanitized automatically. */
  name: string;
  channels: readonly VcdChannel[];
}

export interface VcdOptions {
  /** VCD timescale unit. Defaults to "1ns". */
  timescale?: VcdTimescale;
  /** Optional window start in virtual seconds (shifts output so startSec becomes #0). */
  startSec?: number;
  /** Optional window end in virtual seconds (ignores transitions after endSec). */
  endSec?: number;
  /** Optional version banner. Defaults to "lioslab". */
  version?: string;
  /** Optional date string (ISO or human-readable). Defaults to current UTC ISO string. */
  date?: string;
}

const SCALE_TICKS: Record<VcdTimescale, number> = {
  "1ns": 1e9,
  "10ns": 1e8,
  "100ns": 1e7,
  "1us": 1e6,
};

/** Encode a 0-based channel index into printable VCD identifier characters (`!`..`~`, ASCII 33..126). */
export function vcdId(index: number): string {
  let n = index;
  let out = "";
  do {
    out = String.fromCharCode(33 + (n % 94)) + out;
    n = Math.floor(n / 94) - 1;
  } while (n >= 0);
  return out;
}

/** Map lioslab pin levels (0=Low, 1=High, 2=Z) to VCD scalar characters. */
export function vcdBit(level: number): "0" | "1" | "z" | "x" {
  if (level === 0) return "0";
  if (level === 1) return "1";
  if (level === 2) return "z";
  return "x";
}

/** VCD identifiers cannot contain whitespace or `$`. */
export function sanitizeVcdName(raw: string, fallback = "sig"): string {
  const clean = raw
    .trim()
    .replace(/[\s$]+/g, "_")
    .replace(/[^A-Za-z0-9_.\-:/[\]]/g, "_")
    .replace(/^_+/, "");
  return clean || fallback;
}

function uniqueName(raw: string, used: Set<string>, fallback: string): string {
  const base = sanitizeVcdName(raw, fallback);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base}_${n}`)) n++;
  const name = `${base}_${n}`;
  used.add(name);
  return name;
}

/** Binary search for the first index with `a[i] > target`. */
function upperBound(a: readonly number[], target: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Serialize one or more board scopes of logic-analyzer traces into a standard `.vcd` document
 * readable by PulseView (sigrok), GTKWave, Vaporview, etc.
 */
export function serializeVcd(scopes: readonly VcdScope[], options: VcdOptions = {}): string {
  const timescale: VcdTimescale = options.timescale ?? "1ns";
  const ticksPerSec = SCALE_TICKS[timescale];
  const version = options.version ?? "lioslab";
  const date = options.date ?? new Date().toISOString();
  const hasStart = options.startSec !== undefined && Number.isFinite(options.startSec);
  const startSec = hasStart ? Math.max(0, options.startSec!) : 0;
  const endSec = options.endSec !== undefined && Number.isFinite(options.endSec) ? options.endSec : Infinity;

  const lines: string[] = [
    "$date",
    `  ${date}`,
    "$end",
    "$version",
    `  ${version}`,
    "$end",
    "$timescale",
    `  ${timescale}`,
    "$end",
  ];

  interface BoundChannel {
    id: string;
    initial: "0" | "1" | "z" | "x";
    ch: VcdChannel;
    fromIdx: number;
  }

  const bound: BoundChannel[] = [];
  const usedScopes = new Set<string>();
  let nextId = 0;

  for (const scope of scopes) {
    if (!scope.channels.length) continue;
    const scopeName = uniqueName(scope.name, usedScopes, "board");
    const usedSigs = new Set<string>();
    lines.push(`$scope module ${scopeName} $end`);
    for (const ch of scope.channels) {
      const sigName = uniqueName(ch.name, usedSigs, `pin_${nextId}`);
      const id = vcdId(nextId++);
      lines.push(`$var wire 1 ${id} ${sigName} $end`);
      const fromIdx = hasStart ? upperBound(ch.times, startSec) : 0;
      const initLevel = fromIdx > 0 ? ch.values[fromIdx - 1] : (ch.initial ?? 0);
      bound.push({ id, initial: vcdBit(initLevel), ch, fromIdx });
    }
    lines.push("$upscope $end");
  }

  lines.push("$enddefinitions $end");
  lines.push("$dumpvars");
  for (const b of bound) {
    lines.push(`${b.initial}${b.id}`);
  }
  lines.push("$end");

  interface Transition {
    tick: number;
    chIdx: number;
    bit: "0" | "1" | "z" | "x";
  }

  const transitions: Transition[] = [];
  for (let c = 0; c < bound.length; c++) {
    const b = bound[c];
    const { times, values } = b.ch;
    const len = Math.min(times.length, values.length);
    for (let i = b.fromIdx; i < len; i++) {
      const t = times[i];
      if (t > endSec) break;
      const rel = Math.max(0, t - startSec);
      const tick = Math.max(0, Math.round(rel * ticksPerSec));
      transitions.push({ tick, chIdx: c, bit: vcdBit(values[i]) });
    }
  }

  transitions.sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.chIdx - b.chIdx));

  const lastBit = bound.map((b) => b.initial);
  let lastTick = -1;
  let lastTickEmitted = false;
  let pendingTick = -1;

  for (const tr of transitions) {
    if (lastBit[tr.chIdx] === tr.bit) continue;
    if (tr.tick !== pendingTick) {
      pendingTick = tr.tick;
      lastTickEmitted = false;
    }
    if (!lastTickEmitted && tr.tick !== lastTick) {
      lines.push(`#${tr.tick}`);
      lastTick = tr.tick;
      lastTickEmitted = true;
    }
    lines.push(`${tr.bit}${bound[tr.chIdx].id}`);
    lastBit[tr.chIdx] = tr.bit;
  }

  if (Number.isFinite(endSec) && endSec > startSec) {
    const endTick = Math.max(0, Math.round((endSec - startSec) * ticksPerSec));
    if (endTick > lastTick) lines.push(`#${endTick}`);
  }

  return `${lines.join("\n")}\n`;
}
