// Going back in time: copies of the engine's memory, page by page, and of the
// objects around it (bench, parts, network), which keep their identity.

import type { Bench } from "./bench.ts";
import type { Engine } from "./engine.ts";

const PAGE = 16384;
/** Above this, copying takes too long to do it all the time. */
export const MAX_MEMORY = 96 << 20;
export const DEFAULT_MAX_KEPT = 96 << 20;
export const DEFAULT_MAX_SNAPSHOTS = 150;

type Contents =
  | { kind: "list"; of: unknown[] }
  | { kind: "map"; of: [unknown, unknown][] }
  | { kind: "set"; of: unknown[] }
  | { kind: "bytes"; of: Uint8Array }
  | { kind: "props"; of: Record<string, unknown> };

function same(a: Uint8Array, b: Uint8Array): boolean {
  const [x, y] = [a, b].map((v) => new Int32Array(v.buffer, v.byteOffset, v.length >> 2));
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** What a graph of objects holds. Functions, and what only they see, are left out. */
export class ObjectCopy {
  private readonly saved = new Map<object, Contents>();

  constructor(roots: object[], skip: Set<object>, before?: ObjectCopy) {
    const queue = roots.slice();
    const add = (v: unknown) => {
      if (typeof v === "object" && v !== null && !skip.has(v) && !this.saved.has(v)) queue.push(v);
    };
    for (let o = queue.pop(); o; o = queue.pop()) {
      if (this.saved.has(o) || skip.has(o)) continue;
      if (Array.isArray(o)) {
        this.saved.set(o, { kind: "list", of: o.slice() });
        o.forEach(add);
      } else if (o instanceof Map) {
        this.saved.set(o, { kind: "map", of: [...o] });
        for (const [k, v] of o) {
          add(k);
          add(v);
        }
      } else if (o instanceof Set) {
        this.saved.set(o, { kind: "set", of: [...o] });
        o.forEach(add);
      } else if (ArrayBuffer.isView(o)) {
        const now = new Uint8Array(o.buffer, o.byteOffset, o.byteLength);
        const old = before?.saved.get(o);
        const keep = old?.kind === "bytes" && old.of.length === now.length && now.byteOffset % 4 === 0 && now.length % 4 === 0 && same(old.of, now);
        this.saved.set(o, { kind: "bytes", of: keep ? old.of : now.slice() });
      } else if (!(o instanceof WeakMap || o instanceof Promise || o instanceof ArrayBuffer)) {
        const props: Record<string, unknown> = {};
        for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(o))) {
          if (!("value" in d)) continue;
          props[k] = d.value;
          add(d.value);
        }
        this.saved.set(o, { kind: "props", of: props });
      }
    }
  }

  has(obj: object): boolean {
    return this.saved.has(obj);
  }

  restore(): void {
    for (const [o, c] of this.saved) {
      if (c.kind === "list") {
        const l = o as unknown[];
        l.length = 0;
        for (const v of c.of) l.push(v);
      } else if (c.kind === "map") {
        const m = o as Map<unknown, unknown>;
        m.clear();
        for (const [k, v] of c.of) m.set(k, v);
      } else if (c.kind === "set") {
        const s = o as Set<unknown>;
        s.clear();
        for (const v of c.of) s.add(v);
      } else if (c.kind === "bytes") {
        const v = o as ArrayBufferView;
        new Uint8Array(v.buffer, v.byteOffset, v.byteLength).set(c.of);
      } else {
        const r = o as Record<string, unknown>;
        for (const k of Object.keys(r)) if (!Object.hasOwn(c.of, k) && Object.getOwnPropertyDescriptor(r, k)?.configurable) delete r[k];
        for (const [k, v] of Object.entries(c.of)) if (r[k] !== v) r[k] = v;
      }
    }
  }
}

export interface Snapshot {
  us: number;
  cycles: number;
  pages: Uint8Array[];
  objects: ObjectCopy;
  kept: unknown[][];
}

export interface HistoryOptions {
  /** Maximum unique WASM page bytes kept across snapshots. Defaults to 96 MB. */
  maxBytes?: number;
  /** Maximum number of snapshots retained in memory. Defaults to 150 (~30 s at 200 ms interval). */
  maxSnapshots?: number;
}

/** The recent past of a board. */
export class History {
  private readonly engine: Engine;
  private readonly bench: Bench | null;
  private readonly around: object[];
  private readonly maxBytes: number;
  private readonly maxSnapshots: number;
  private list: Snapshot[] = [];
  private readonly uses = new Map<Uint8Array, number>();

  /** `around`: more objects that change along, such as the network. */
  constructor(engine: Engine, bench: Bench | null, around: object[] = [], opts: HistoryOptions = {}) {
    this.engine = engine;
    this.bench = bench;
    this.around = around;
    this.maxBytes = Math.max(PAGE * 4, opts.maxBytes ?? DEFAULT_MAX_KEPT);
    this.maxSnapshots = Math.max(2, opts.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS);
  }

  get count(): number {
    return this.list.length;
  }

  get keptBytes(): number {
    return this.uses.size * PAGE;
  }

  get possible(): boolean {
    return this.engine.memory().length <= MAX_MEMORY;
  }

  /** Virtual time of the oldest snapshot, or null. */
  get from(): number | null {
    return this.list[0]?.us ?? null;
  }

  take(): Snapshot {
    const mem = this.engine.memory();
    const last = this.list.at(-1);
    const pages: Uint8Array[] = [];
    for (let at = 0, i = 0; at < mem.length; at += PAGE, i++) {
      const now = mem.subarray(at, at + PAGE);
      const old = last?.pages[i];
      const page = old && same(old, now) ? old : now.slice();
      pages.push(page);
      this.uses.set(page, (this.uses.get(page) ?? 0) + 1);
    }
    const snap: Snapshot = {
      us: this.engine.timeUs(this.engine.cycles), cycles: this.engine.cycles, pages,
      kept: this.bench?.keptValues() ?? [],
      objects: new ObjectCopy([], new Set()),
    };
    // Values kept by parts may hold objects of theirs; skip engine and immutable definitions (LIBRARY / PartDef).
    const skip = new Set<object>([this.engine, ...(this.bench ? this.bench.immutableObjects() : [])]);
    snap.objects = new ObjectCopy([...(this.bench ? [this.bench] : []), ...this.around, ...snap.kept], skip, last?.objects);
    this.list.push(snap);
    while (this.list.length > 1 && (this.list.length > this.maxSnapshots || this.uses.size * PAGE > this.maxBytes)) {
      this.drop();
    }
    return snap;
  }

  private drop(): void {
    for (const p of this.list.shift()!.pages) {
      const n = this.uses.get(p)! - 1;
      if (n) this.uses.set(p, n);
      else this.uses.delete(p);
    }
  }

  clear(): void {
    this.list = [];
    this.uses.clear();
  }

  /** The latest snapshot at or before a time. */
  at(us: number): Snapshot | null {
    return this.list.findLast((s) => s.us <= us) ?? null;
  }

  restore(s: Snapshot): void {
    const mem = this.engine.memory();
    s.pages.forEach((p, i) => mem.set(p, i * PAGE));
    s.objects.restore();
    this.bench?.keptRestore(s.kept);
    this.engine.restored();
    // What came after did not happen.
    const gone = this.list.length - 1 - this.list.indexOf(s);
    for (let i = 0; i < gone; i++) {
      for (const p of this.list.pop()!.pages) {
        const n = this.uses.get(p)! - 1;
        if (n) this.uses.set(p, n);
        else this.uses.delete(p);
      }
    }
  }

  /** Undo the last instruction, by doing everything since a snapshot again up to there. */
  stepBack(): boolean {
    const end = this.engine.cycles;
    const s = this.list.findLast((x) => x.cycles < end);
    if (!s) return false;
    const go = (to: number) => {
      while (this.engine.cycles < to) this.engine.run(to - this.engine.cycles);
    };
    this.restore(s);
    go(Math.max(s.cycles, end - 400));
    // Find where the last instruction began.
    if (this.engine.cycles >= end) {
      this.restore(s);
    }
    let before = this.engine.cycles;
    while (this.engine.cycles < end) {
      before = this.engine.cycles;
      this.engine.step();
    }
    this.restore(s);
    go(before);
    this.bench?.sync();
    return true;
  }
}
