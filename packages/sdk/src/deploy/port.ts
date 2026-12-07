// What the flashing protocols need of a serial port.

export interface Port {
  write(data: Uint8Array): Promise<void>;
  /** Whatever arrived, waiting up to `ms` for the first byte; empty on timeout. */
  read(ms: number): Promise<Uint8Array>;
  signals(s: { dtr: boolean; rts: boolean }): Promise<void>;
  baud(rate: number, parity?: "none" | "even"): Promise<void>;
  sleep(ms: number): Promise<void>;
}

export interface Part {
  address: number;
  data: Uint8Array;
}

/** `done` of 0 to 1. */
export type Progress = (text: string, done?: number) => void;

/** Bytes from a port, one by one or in blocks. */
export class Reader {
  private readonly port: Port;
  private rest: Uint8Array = new Uint8Array(0);

  constructor(port: Port) {
    this.port = port;
  }

  async byte(ms: number): Promise<number> {
    if (!this.rest.length) this.rest = await this.port.read(ms);
    if (!this.rest.length) throw new Error("the board does not answer");
    const b = this.rest[0];
    this.rest = this.rest.subarray(1);
    return b;
  }

  async bytes(n: number, ms: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = await this.byte(ms);
    return out;
  }

  /** Throw away what is there and what comes within `ms`. */
  async drain(ms = 20): Promise<void> {
    this.rest = new Uint8Array(0);
    while ((await this.port.read(ms)).length);
  }
}

/**
 * Pad to whole units and join what touches, so that each part can be erased
 * and written by itself. Units without content are left out.
 */
export function units(parts: Part[], size: number, fill = 0xff): Part[] {
  const map = new Map<number, Uint8Array>();
  for (const p of parts) {
    for (let i = 0; i < p.data.length; ) {
      const a = p.address + i;
      const n = Math.min(size - (a % size), p.data.length - i);
      const piece = p.data.subarray(i, i + n);
      const base = a - (a % size);
      let u = map.get(base);
      if (!u && piece.some((b) => b !== fill)) map.set(base, (u = new Uint8Array(size).fill(fill)));
      u?.set(piece, a % size);
      i += n;
    }
  }
  const out: Part[] = [];
  let run: number[] = [];
  const flush = () => {
    if (!run.length) return;
    const data = new Uint8Array(run.length * size);
    run.forEach((a, i) => data.set(map.get(a)!, i * size));
    out.push({ address: run[0], data });
    run = [];
  };
  for (const a of [...map.keys()].sort((x, y) => x - y)) {
    if (run.length && a !== run[run.length - 1] + size) flush();
    run.push(a);
  }
  flush();
  return out;
}
