// Both ends of the attribute protocol: a GATT server, and a client that
// explores one.

/** Lower case, without dashes: 4 digits, or 32. */
export function uuid(text: string): string {
  const t = text.toLowerCase().replace(/[^0-9a-f]/g, "");
  const base = /^0000([0-9a-f]{4})00001000800000805f9b34fb$/.exec(t);
  return base ? base[1] : t;
}

export function uuidText(u: string): string {
  return u.length === 32 ? u.replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5") : u;
}

/** As on the air: least significant byte first. */
export function uuidBytes(u: string): number[] {
  return (u.match(/../g) ?? []).map((x) => parseInt(x, 16)).reverse();
}

export function uuidFrom(b: ArrayLike<number>): string {
  return uuid(Array.from(b).reverse().map((x) => x.toString(16).padStart(2, "0")).join(""));
}

export const Prop = { Read: 2, WriteCommand: 4, Write: 8, Notify: 0x10, Indicate: 0x20 } as const;

type Bytes = Uint8Array | number[];
type Soon<T> = T | Promise<T>;

export interface CharDef {
  uuid: string;
  props: number;
  read?(): Soon<Bytes>;
  write?(value: Uint8Array): Soon<void>;
  /** The client switched notifications on or off. */
  subscribe?(on: boolean): Soon<void>;
  /** Only over an encrypted connection. */
  secure?: boolean;
}

export interface ServiceDef {
  uuid: string;
  chars: CharDef[];
}

interface Attr {
  type: string;
  read?(): Soon<Bytes>;
  write?(v: Uint8Array): Soon<void>;
  secure?: boolean;
  /** Last handle of a service. */
  end: number;
}

const u16 = (b: ArrayLike<number>, i: number) => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
const le = (v: number) => [v & 0xff, (v >> 8) & 0xff];
const ERROR = 1;
const NOT_FOUND = 0x0a;

/** Attributes are numbered from 1 in the order given. */
export class GattServer {
  encrypted = false;
  private readonly attrs: Attr[] = [];
  private mtu = 23;
  private readonly send: (pdu: Bytes) => void;
  private readonly on = new Map<number, number>();
  private queue: Promise<void> | null = null;

  constructor(services: ServiceDef[], send: (pdu: Bytes) => void) {
    this.send = send;
    for (const s of services) {
      const service: Attr = { type: "2800", end: 0, read: () => uuidBytes(uuid(s.uuid)) };
      this.attrs.push(service);
      for (const c of s.chars) {
        const value = this.attrs.length + 2;
        this.attrs.push({ type: "2803", end: 0, read: () => [c.props, ...le(value), ...uuidBytes(uuid(c.uuid))] });
        this.attrs.push({ type: uuid(c.uuid), end: 0, read: c.read, write: c.write, secure: c.secure });
        if (c.props & (Prop.Notify | Prop.Indicate)) {
          this.attrs.push({
            type: "2902", end: 0, read: () => le(this.on.get(value) ?? 0),
            write: (v) => {
              const bits = u16(v, 0) & 3;
              this.on.set(value, bits);
              return c.subscribe?.(bits !== 0);
            },
          });
        }
      }
      service.end = this.attrs.length;
    }
  }

  /** The nth characteristic's value changed. */
  notify(service: number, index: number, value: Bytes): void {
    let s = -1;
    let c = -1;
    for (let i = 0; i < this.attrs.length; i++) {
      if (this.attrs[i].type === "2800") {
        s++;
        c = -1;
      } else if (this.attrs[i].type === "2803") c++;
      if (s === service && c === index) {
        const h = i + 2;
        const bits = this.on.get(h) ?? 0;
        if (bits) this.send([bits & 1 ? 0x1b : 0x1d, ...le(h), ...Array.from(value).slice(0, this.mtu - 3)]);
        return;
      }
    }
  }

  /** A request. They are answered one at a time, as the protocol wants. */
  receive(p: Uint8Array): void {
    if (this.queue) {
      this.queue = this.queue.then(() => this.answer(p));
      return;
    }
    const r = this.answer(p);
    if (r) {
      const q: Promise<void> = r.finally(() => {
        if (this.queue === q) this.queue = null;
      });
      this.queue = q;
    }
  }

  private fail(p: Uint8Array, code: number, handle = u16(p, 1)): void {
    this.send([ERROR, p[0], ...le(handle), code]);
  }

  private answer(p: Uint8Array): Promise<void> | void {
    const from = Math.max(1, u16(p, 1));
    const to = Math.min(this.attrs.length, u16(p, 3));
    const attr = this.attrs[from - 1];
    switch (p[0]) {
      case 0x02:
        this.mtu = Math.max(23, Math.min(517, u16(p, 1)));
        return this.send([3, ...le(517)]);
      case 0x04: {
        const out: number[] = [];
        let size = 0;
        for (let h = from; h <= to; h++) {
          const t = uuidBytes(this.attrs[h - 1].type);
          size ||= t.length;
          if (t.length !== size || out.length + 2 + size > this.mtu - 2) break;
          out.push(...le(h), ...t);
        }
        return out.length ? this.send([5, size === 2 ? 1 : 2, ...out]) : this.fail(p, NOT_FOUND);
      }
      case 0x06: {
        const want = Array.from(p.subarray(7)).join();
        const out: number[] = [];
        for (let h = from; h <= to && out.length + 4 <= this.mtu - 1; h++) {
          const a = this.attrs[h - 1];
          if (a.type === "2800" && u16(p, 5) === 0x2800 && (a.read!() as number[]).join() === want) out.push(...le(h), ...le(a.end));
        }
        return out.length ? this.send([7, ...out]) : this.fail(p, NOT_FOUND);
      }
      case 0x08:
      case 0x10: {
        const type = uuidFrom(p.subarray(5));
        const group = p[0] === 0x10;
        if (group && type !== "2800") return this.fail(p, 0x10);
        const found: number[] = [];
        for (let h = from; h <= to; h++) if (this.attrs[h - 1].type === type) found.push(h);
        if (!found.length) return this.fail(p, NOT_FOUND);
        if (type !== "2800" && type !== "2803") {
          // A plain value: the first one is enough.
          return this.value(p, found[0], (v) => this.send([9, Math.min(v.length, this.mtu - 4) + 2, ...le(found[0]), ...v.slice(0, this.mtu - 4)]));
        }
        const out: number[] = [];
        let size = 0;
        for (const h of found) {
          const a = this.attrs[h - 1];
          const item = [...le(h), ...(group ? le(a.end) : []), ...(a.read!() as number[])];
          size ||= item.length;
          if (item.length !== size || out.length + size > this.mtu - 2) break;
          out.push(...item);
        }
        return this.send([p[0] + 1, size, ...out]);
      }
      case 0x0a:
      case 0x0c: {
        const at = p[0] === 0x0c ? u16(p, 3) : 0;
        return this.value(p, u16(p, 1), (v) => (at > v.length ? this.fail(p, 7) : this.send([p[0] + 1, ...v.slice(at, at + this.mtu - 1)])));
      }
      case 0x12:
      case 0x52: {
        const reply = p[0] === 0x12;
        if (!attr || u16(p, 1) === 0) return reply ? this.fail(p, 1) : undefined;
        if (attr.secure && !this.encrypted) return reply ? this.fail(p, 5) : undefined;
        if (!attr.write) return reply ? this.fail(p, 3) : undefined;
        try {
          const r = attr.write(p.slice(3));
          if (r instanceof Promise) return r.then(() => void (reply && this.send([0x13])), () => void (reply && this.fail(p, 0x0e)));
        } catch {
          return reply ? this.fail(p, 0x0e) : undefined;
        }
        return reply ? this.send([0x13]) : undefined;
      }
      case 0x1e:
        return;
      default:
        // Commands that are not understood get no answer.
        if (!(p[0] & 0x40)) this.fail(p, 6, 0);
    }
  }

  private value(p: Uint8Array, h: number, done: (v: number[]) => void): Promise<void> | void {
    const a = this.attrs[h - 1];
    if (!a) return this.fail(p, 1, h);
    if (!a.read) return this.fail(p, 2, h);
    if (a.secure && !this.encrypted) return this.fail(p, 5, h);
    const v = a.read();
    if (v instanceof Promise) return v.then((x) => done(Array.from(x)), () => this.fail(p, 0x0e, h));
    done(Array.from(v));
  }
}

export interface FoundChar {
  uuid: string;
  /** Handle of the value. */
  handle: number;
  props: number;
  /** Handle of the descriptor that switches notifications, or 0. */
  cccd: number;
  value: number[] | null;
  notifying: boolean;
}

export interface FoundService {
  uuid: string;
  chars: FoundChar[];
}

/** Explores a server and talks to it. One request at a time. */
export class GattClient {
  services: FoundService[] = [];
  changed: () => void = () => {};
  private mtu = 23;
  private readonly send: (pdu: Bytes) => void;
  private readonly waiting: { pdu: number[]; done: (r: Uint8Array) => void; fail: (e: Error) => void; again?: boolean }[] = [];
  /** Has the connection encrypted, and then calls `resume`. */
  secure: (() => void) | null = null;
  /** Answer to the request that waits for that. */
  private refusal: Uint8Array | null = null;
  private busy = false;
  private closed = false;

  constructor(send: (pdu: Bytes) => void) {
    this.send = send;
  }

  /** True if the PDU is for a client: a response, a notification. */
  receive(p: Uint8Array): boolean {
    if (p[0] === 0x1b || p[0] === 0x1d) {
      const c = this.find(u16(p, 1));
      if (c) c.value = Array.from(p.subarray(3));
      if (p[0] === 0x1d) this.send([0x1e]);
      this.changed();
      return true;
    }
    if (p[0] & 1 && p[0] < 0x1b) {
      const first = this.waiting[0];
      if (p[0] === ERROR && (p[4] === 5 || p[4] === 0x0f) && first && !first.again && this.secure && !this.refusal) {
        first.again = true;
        this.refusal = p.slice();
        this.secure();
        return true;
      }
      const w = this.waiting.shift();
      this.busy = false;
      w?.done(p);
      this.next();
      return true;
    }
    return false;
  }

  /** Pairing is over: ask once more, or give up. */
  resume(ok: boolean): void {
    const r = this.refusal;
    if (!r) return;
    this.refusal = null;
    this.busy = false;
    if (!ok) this.waiting.shift()?.done(r);
    this.next();
  }

  private request(pdu: number[]): Promise<Uint8Array> {
    if (this.closed) return Promise.reject(new Error("disconnected"));
    return new Promise((done, fail) => {
      this.waiting.push({ pdu, done, fail });
      this.next();
    });
  }

  /** The connection is gone; nothing will be answered any more. */
  close(): void {
    this.closed = true;
    for (const w of this.waiting.splice(0)) w.fail(new Error("disconnected"));
  }

  private next(): void {
    if (this.busy || !this.waiting.length) return;
    this.busy = true;
    this.send(this.waiting[0].pdu);
  }

  private find(handle: number): FoundChar | undefined {
    return this.services.flatMap((s) => s.chars).find((c) => c.handle === handle);
  }

  async explore(): Promise<void> {
    const m = await this.request([0x02, ...le(247)]);
    if (m[0] === 3) this.mtu = Math.min(247, Math.max(23, u16(m, 1)));
    const found: { uuid: string; from: number; to: number }[] = [];
    for (let h = 1; h <= 0xffff; ) {
      const r = await this.request([0x10, ...le(h), 0xff, 0xff, 0x00, 0x28]);
      const size = r[1];
      if (r[0] !== 0x11 || !(size >= 6)) break;
      if (r.length < 2 + size) break;
      for (let i = 2; i + size <= r.length; i += size) found.push({ from: u16(r, i), to: u16(r, i + 2), uuid: uuidFrom(r.subarray(i + 4, i + size)) });
      const last = found[found.length - 1].to;
      if (last < h) break;
      h = last + 1;
    }
    const services: FoundService[] = [];
    for (const s of found) {
      const chars: FoundChar[] = [];
      for (let h = s.from; h <= s.to; ) {
        const before = h;
        const r = await this.request([0x08, ...le(h), ...le(s.to), 0x03, 0x28]);
        const size = r[1];
        if (r[0] !== 0x09 || !(size >= 7)) break;
        for (let i = 2; i + size <= r.length; i += size) {
          chars.push({ props: r[i + 2], handle: u16(r, i + 3), uuid: uuidFrom(r.subarray(i + 5, i + size)), cccd: 0, value: null, notifying: false });
          h = Math.max(h, u16(r, i) + 1);
        }
        // A list that does not get anywhere.
        if (h === before) break;
      }
      for (const [i, c] of chars.entries()) {
        if (!(c.props & (Prop.Notify | Prop.Indicate))) continue;
        // Descriptors sit between this value and the next declaration.
        const end = i + 1 < chars.length ? chars[i + 1].handle - 2 : s.to;
        for (let h = c.handle + 1, last = 0; h > last && h <= end && !c.cccd; ) {
          last = h;
          const r = await this.request([0x04, ...le(h), ...le(end)]);
          if (r[0] !== 5) break;
          const size = r[1] === 1 ? 4 : 18;
          if (r.length < 2 + size) break;
          for (let k = 2; k + size <= r.length; k += size) {
            h = u16(r, k) + 1;
            if (size === 4 && u16(r, k + 2) === 0x2902) c.cccd = u16(r, k);
          }
        }
      }
      services.push({ uuid: s.uuid, chars });
    }
    this.services = services;
    this.changed();
  }

  async read(handle: number): Promise<void> {
    const all: number[] = [];
    let r = await this.request([0x0a, ...le(handle)]);
    this.check(r);
    all.push(...r.subarray(1));
    while (r.length === this.mtu && all.length < 512) {
      r = await this.request([0x0c, ...le(handle), ...le(all.length)]);
      if (r[0] !== 0x0d) break;
      all.push(...r.subarray(1));
    }
    const c = this.find(handle);
    if (c) c.value = all;
    this.changed();
  }

  async write(handle: number, value: Bytes): Promise<void> {
    const c = this.find(handle);
    const bytes = Array.from(value);
    if (bytes.length > this.mtu - 3) throw new Error(`longer than the ${this.mtu - 3} bytes that fit`);
    if (this.closed) throw new Error("disconnected");
    if (c && !(c.props & (Prop.Write | Prop.WriteCommand))) throw new Error("not writable");
    if (c && !(c.props & Prop.Write)) this.send([0x52, ...le(handle), ...bytes]);
    else this.check(await this.request([0x12, ...le(handle), ...bytes]));
    this.changed();
  }

  async subscribe(handle: number, on: boolean): Promise<void> {
    const c = this.find(handle);
    if (!c?.cccd) throw new Error("no notifications here");
    this.check(await this.request([0x12, ...le(c.cccd), on ? (c.props & Prop.Notify ? 1 : 2) : 0, 0]));
    c.notifying = on;
    this.changed();
  }

  private check(r: Uint8Array): void {
    if (r[0] !== ERROR) return;
    const why: Record<number, string> = { 1: "no such handle", 2: "not readable", 3: "not writable", 5: "needs pairing, which did not succeed", 8: "not allowed", 0x0f: "needs an encrypted connection" };
    throw new Error(why[r[4]] ?? `the board answered with error 0x${r[4]?.toString(16)}`);
  }
}
