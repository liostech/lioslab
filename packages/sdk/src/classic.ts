// Classic Bluetooth, as far as a serial connection needs it: the controller's
// side of HCI, and a phone that connects to the board's serial port (L2CAP,
// SDP, RFCOMM). The board cannot find or call anybody.

type Bytes = Uint8Array | number[];

export interface SerialStatus {
  /** The board can be connected to. */
  visible: boolean;
  name: string;
  state: "off" | "connecting" | "connected";
  encrypted: boolean;
  /** What the board sent, the last part of it. */
  text: string;
}

/** The controller this is part of. */
export interface Air {
  event(code: number, p: Bytes): void;
  complete(op: number, p?: Bytes): void;
  started(op: number, status?: number): void;
  /** A packet to the board on the given channel. */
  l2cap(handle: number, cid: number, p: Bytes): void;
  say(line: string): void;
  after(ms: number, fn: () => void): void;
  changed(): void;
}

/** Features of the radio: no voice, Simple Pairing, Low Energy beside it. */
export const FEATURES = [0x3f, 0, 0, 0, 0x40, 0, 0x08, 0x80];

const HANDLE = 0x20;
const PHONE = [0x99, 0x00, 0x4f, 0x49, 0x4c, 0x40]; // least significant byte first
const NAME = "phone";
const TEXT = 8000;
const MTU = 512;
/** How long the phone waits for an answer. */
const PATIENCE = 10_000;

const u16 = (b: ArrayLike<number>, i: number) => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
const le = (v: number) => [v & 0xff, (v >> 8) & 0xff];
const padded = (s: string, n: number) => [...new TextEncoder().encode(s), ...new Array(n).fill(0)].slice(0, n);

/** RFCOMM's check sequence. */
export function fcs(b: ArrayLike<number>): number {
  let c = 0xff;
  for (let i = 0; i < b.length; i++) {
    c ^= b[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >> 1) ^ 0xe0 : c >> 1;
  }
  return 0xff - c;
}

interface Channel {
  psm: number;
  cid: number;
  peer: number;
  /** Configured by us, by the other end. */
  ours: boolean;
  theirs: boolean;
  open: boolean;
}

export class Classic {
  private scan = 0;
  private ssp = false;
  private name = "";
  private state: SerialStatus["state"] = "off";
  private text = "";
  private decoder = new TextDecoder();
  private encrypted = false;
  /** The key the phone keeps for the board. */
  private bond: number[] | null = null;
  private attempt = 0;
  private linked = false;
  private id = 0;
  private channels: Channel[] = [];
  private server = 0;
  private sdp: number[] = [];
  private rfcomm = { open: false, credits: 0, given: 0, mtu: 127, out: [] as number[] };
  private readonly air: Air;

  constructor(air: Air) {
    this.air = air;
  }

  status(): SerialStatus {
    return { visible: !!(this.scan & 2), name: this.name, state: this.state, encrypted: this.encrypted, text: this.text };
  }

  reset(): void {
    this.gone();
    this.scan = 0;
    this.ssp = false;
    this.name = "";
  }

  owns(handle: number): boolean {
    return this.linked && handle === HANDLE;
  }

  // ---- The phone ----

  connect(): void {
    if (this.state !== "off") return;
    if (!(this.scan & 2)) throw new Error("the board does not accept classic Bluetooth connections");
    this.state = "connecting";
    this.text = "";
    this.decoder = new TextDecoder();
    const attempt = ++this.attempt;
    this.air.event(0x04, [...PHONE, 0x0c, 0x02, 0x5a, 1]);
    this.air.after(PATIENCE, () => {
      if (attempt !== this.attempt || this.state !== "connecting") return;
      this.air.say("phone: the board's serial port did not answer");
      this.disconnect();
    });
    this.air.changed();
  }

  disconnect(): void {
    if (this.linked) this.air.event(0x05, [0, ...le(HANDLE), 0x13]);
    this.gone();
  }

  send(data: Bytes): void {
    if (this.state !== "connected") throw new Error("the phone is not connected to the board's serial port");
    this.rfcomm.out.push(...data);
    this.flush();
  }

  private gone(): void {
    const was = this.state;
    this.attempt++;
    this.linked = false;
    this.mine = false;
    this.encrypted = false;
    this.state = "off";
    this.channels = [];
    this.rfcomm = { open: false, credits: 0, given: 0, mtu: 127, out: [] };
    if (was === "connected") this.air.say("phone: serial port closed");
    this.air.changed();
  }

  private give(why: string): void {
    this.air.say(`phone: ${why}`);
    this.disconnect();
  }

  // ---- Controller ----

  /** Returns whether the command was one of these. */
  command(op: number, p: Uint8Array): boolean {
    const { air } = this;
    const addr = p.subarray(0, 6);
    const handle = u16(p, 0);
    const here = this.owns(handle);
    const on = (status: boolean) => air.started(op, status ? 0 : 2);
    switch (op) {
      // Nobody to be found or called.
      case 0x0401:
        air.started(op);
        air.after(2000, () => air.event(0x01, [0]));
        break;
      case 0x0405:
        air.started(op);
        air.after(1000, () => air.event(0x03, [4, 0, 0, ...addr, 1, 0]));
        break;
      case 0x0406:
        if (!here) return false;
        air.started(op);
        air.event(0x05, [0, ...le(HANDLE), 0x16]);
        this.gone();
        break;
      case 0x0409:
        air.started(op);
        if (this.state !== "connecting" || this.linked) break;
        this.linked = true;
        if (p[6] === 0) air.event(0x12, [0, ...PHONE, 0]);
        air.event(0x03, [0, ...le(HANDLE), ...PHONE, 1, 0]);
        // Phones pair before they use anything.
        air.after(50, () => {
          if (!this.linked) return;
          this.mine = true;
          air.event(0x17, PHONE);
        });
        break;
      case 0x040a:
        air.started(op);
        this.give("the board refused the connection");
        break;
      case 0x040b:
        air.complete(op, addr);
        this.keyed(this.bond?.join() === Array.from(p.subarray(6, 22)).join());
        break;
      case 0x040c:
        air.complete(op, addr);
        if (this.ssp) air.event(0x31, PHONE);
        else air.event(0x16, PHONE);
        break;
      case 0x040d:
        air.complete(op, addr);
        air.say(`phone: pairing with PIN ${String.fromCharCode(...p.subarray(7, 7 + Math.min(p[6], 16)))}`);
        this.pair(0);
        break;
      case 0x040e:
        air.complete(op, addr);
        this.keyed(false);
        break;
      case 0x040f:
        on(here);
        if (here) air.event(0x1d, [0, ...le(HANDLE), p[2], p[3]]);
        break;
      case 0x0411:
        on(here);
        if (here) air.event(0x17, PHONE);
        break;
      case 0x0413:
        on(here);
        if (here) {
          this.encrypted = p[2] === 1;
          air.event(0x08, [0, ...le(HANDLE), p[2]]);
          air.changed();
        }
        break;
      case 0x0419:
        air.started(op);
        air.event(0x07, [0, ...addr, ...padded(NAME, 248)]);
        break;
      case 0x041b:
        on(here);
        if (here) air.event(0x0b, [0, ...le(HANDLE), ...FEATURES]);
        break;
      case 0x041c:
        on(here);
        if (here) air.event(0x23, [0, ...le(HANDLE), p[2], 1, ...(p[2] === 0 ? FEATURES : [1, 0, 0, 0, 0, 0, 0, 0])]);
        break;
      case 0x041d:
        if (!here) return false;
        air.started(op);
        air.event(0x0c, [0, ...le(HANDLE), 9, 0xff, 0xff, 0, 0]);
        break;
      case 0x041f:
        on(here);
        if (here) air.event(0x1c, [0, ...le(HANDLE), 0, 0]);
        break;
      case 0x042b: {
        air.complete(op, addr);
        air.event(0x32, [...PHONE, 1, 0, 2]);
        // A board with nothing but keys asks for what the phone shows.
        const n = Math.floor(Math.random() * 1e6);
        this.asked = n;
        if (p[6] === 2) {
          air.say(`phone: enter ${String(n).padStart(6, "0")} on the board`);
          air.event(0x34, PHONE);
        } else {
          if (p[6] === 1 || p[6] === 0) air.say(`phone: shows ${String(n).padStart(6, "0")} and accepts`);
          air.event(0x33, [...PHONE, n & 255, (n >> 8) & 255, n >> 16, 0]);
        }
        break;
      }
      case 0x042c:
        air.complete(op, addr);
        this.pair(4);
        break;
      case 0x042e:
        air.complete(op, addr);
        if (u16(p, 6) + u16(p, 8) * 65536 === this.asked) this.pair(4);
        else this.unpaired();
        break;
      case 0x042d:
      case 0x042f:
      case 0x0434:
        air.complete(op, addr);
        this.unpaired();
        break;
      case 0x0803:
      case 0x0804:
        on(here);
        if (here) air.event(0x14, [0, ...le(HANDLE), op === 0x0803 ? 2 : 0, p[2] ?? 0, p[3] ?? 0]);
        break;
      case 0x080c:
        air.complete(op, [...le(handle), 0, 0]);
        break;
      case 0x080d:
      case 0x0c37:
        air.complete(op, le(handle));
        break;
      case 0x080b:
        on(here);
        if (here) air.event(0x12, [0, ...addr, p[6]]);
        break;
      case 0x0c13:
        this.name = new TextDecoder().decode(p.subarray(0, p.indexOf(0) < 0 ? p.length : p.indexOf(0)));
        air.complete(op);
        air.changed();
        break;
      case 0x0c1a: {
        const was = this.scan;
        this.scan = p[0];
        air.complete(op);
        if ((was ^ p[0]) & 2) air.say(p[0] & 2 ? `board accepts connections${this.name ? ` as ${this.name}` : ""}` : "board accepts no more connections");
        break;
      }
      case 0x0c56:
        this.ssp = p[0] === 1;
        air.complete(op);
        break;
      case 0x1408:
        if (!here) return false;
        air.complete(op, [...le(HANDLE), 16]);
        break;
      case 0x1405:
        if (!here) return false;
        air.complete(op, [...le(HANDLE), 0]);
        break;
      default:
        return false;
    }
    return true;
  }

  private asked = 0;
  /** The phone started the authentication going on. */
  private mine = false;

  private pair(type: number): void {
    if (!this.linked) return;
    this.bond = Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
    if (type === 4) this.air.event(0x36, [0, ...PHONE]);
    this.air.event(0x18, [...PHONE, ...this.bond, type]);
    this.air.say("phone: paired with the board");
    this.keyed(true);
  }

  private unpaired(): void {
    this.air.event(0x36, [5, ...PHONE]);
    this.air.say("phone: pairing failed");
    this.keyed(false);
  }

  private keyed(ok: boolean): void {
    if (!this.linked) return;
    if (!this.mine) return this.air.event(0x06, [ok ? 0 : 5, ...le(HANDLE)]);
    this.mine = false;
    if (!ok) return this.give("the board and the phone could not agree on a key");
    this.encrypted = true;
    this.air.event(0x08, [0, ...le(HANDLE), 1]);
    this.begin(1);
  }

  // ---- L2CAP ----

  private signal(code: number, id: number, p: Bytes): void {
    this.air.l2cap(HANDLE, 1, [code, id, ...le(p.length), ...p]);
  }

  private ask(code: number, p: Bytes): void {
    this.id = (this.id % 255) + 1;
    this.signal(code, this.id, p);
  }

  private begin(psm: number): void {
    const ch: Channel = { psm, cid: 0x40 + this.channels.length, peer: 0, ours: false, theirs: false, open: false };
    this.channels.push(ch);
    this.ask(2, [...le(psm), ...le(ch.cid)]);
  }

  receive(cid: number, p: Uint8Array): void {
    if (cid !== 1) {
      const ch = this.channels.find((c) => c.cid === cid && c.open);
      if (ch?.psm === 1) this.found(p);
      else if (ch) this.frame(ch, p);
      return;
    }
    for (let i = 0; i + 4 <= p.length; i += 4 + u16(p, i + 2)) this.signalled(p[i], p[i + 1], p.subarray(i + 4, i + 4 + u16(p, i + 2)));
  }

  private signalled(code: number, id: number, d: Uint8Array): void {
    const peer = (at: number) => this.channels.find((c) => c.peer && c.peer === u16(d, at));
    const own = (at: number) => this.channels.find((c) => c.cid === u16(d, at));
    switch (code) {
      case 2:
        // The board wants something of the phone, which offers nothing.
        return this.signal(3, id, [0, 0, d[2], d[3], 2, 0, 0, 0]);
      case 3: {
        const ch = own(2);
        const result = u16(d, 4);
        if (!ch || result === 1) return;
        if (result) return this.give("the board has no serial port");
        ch.peer = u16(d, 0);
        return this.ask(4, [...le(ch.peer), 0, 0]);
      }
      case 4: {
        const ch = own(0);
        if (!ch) return this.signal(1, id, [2, 0, d[0], d[1], 0, 0]);
        this.signal(5, id, [...le(ch.peer), 0, 0, 0, 0]);
        ch.theirs = true;
        return this.ready(ch);
      }
      case 5: {
        const ch = own(0);
        if (!ch) return;
        if (u16(d, 4) !== 0) return this.give("the board refused the connection's settings");
        ch.ours = true;
        return this.ready(ch);
      }
      case 6: {
        const ch = own(0);
        this.signal(7, id, d.subarray(0, 4));
        if (!ch) return;
        this.channels = this.channels.filter((c) => c !== ch);
        if (ch.psm === 3) this.disconnect();
        return;
      }
      case 7: {
        const ch = peer(0);
        if (ch) ch.open = false;
        return;
      }
      case 8:
        return this.signal(9, id, d);
      case 10:
        if (u16(d, 0) === 2) return this.signal(11, id, [2, 0, 0, 0, 0, 0, 0, 0]);
        if (u16(d, 0) === 3) return this.signal(11, id, [3, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0]);
        return this.signal(11, id, [d[0], d[1], 1, 0]);
      default:
    }
  }

  private ready(ch: Channel): void {
    if (ch.open || !ch.ours || !ch.theirs) return;
    ch.open = true;
    if (ch.psm === 1) {
      this.sdp = [];
      this.search(ch, []);
    } else this.mux(0, 0x3f, []);
  }

  // ---- SDP: which RFCOMM channel is the serial port? ----

  private search(ch: Channel, more: Bytes): void {
    const body = [0x35, 3, 0x19, 0x11, 0x01, 0x02, 0x00, 0x35, 3, 0x09, 0, 4, more.length, ...more];
    this.air.l2cap(HANDLE, ch.peer, [6, 0, 1, 0, body.length, ...body]);
  }

  private found(p: Uint8Array): void {
    const ch = this.channels.find((c) => c.psm === 1)!;
    if (p[0] !== 7) return this.give("the board does not say what it offers");
    const n = (p[5] << 8) | p[6];
    this.sdp.push(...p.subarray(7, 7 + n));
    const more = p.subarray(8 + n, 8 + n + p[7 + n]);
    if (more.length) return this.search(ch, more);
    // UUID of RFCOMM, then a byte.
    const at = this.sdp.findIndex((_, i) => this.sdp[i] === 0x19 && this.sdp[i + 1] === 0 && this.sdp[i + 2] === 3 && this.sdp[i + 3] === 8);
    if (at < 0) return this.give("the board has no serial port");
    this.server = this.sdp[at + 4];
    this.ask(6, [...le(ch.peer), ...le(ch.cid)]);
    this.begin(3);
  }

  // ---- RFCOMM ----

  private mux(dlci: number, control: number, d: Bytes, credits: number | null = null): void {
    const ch = this.channels.find((c) => c.psm === 3);
    if (!ch) return;
    const head = [(dlci << 2) | 3, credits === null ? control : control | 0x10];
    const length = d.length < 128 ? [(d.length << 1) | 1] : [(d.length << 1) & 0xff, d.length >> 7];
    const check = control === 0xef ? head : [...head, ...length];
    this.air.l2cap(HANDLE, ch.peer, [...head, ...length, ...(credits === null ? [] : [credits]), ...d, fcs(check)]);
  }

  private frame(_: Channel, p: Uint8Array): void {
    const dlci = p[0] >> 2;
    const control = p[1];
    const long = !(p[2] & 1);
    const n = (p[2] >> 1) | (long ? p[3] << 7 : 0);
    let at = long ? 4 : 3;
    const line = this.server * 2;
    switch (control & 0xef) {
      case 0x63: // UA
        if (dlci === 0) {
          const pn = [line, 0xf0, 7, 0, ...le(MTU), 0, 7];
          this.rfcomm.given = 7;
          return this.mux(0, 0xef, [0x83, (pn.length << 1) | 1, ...pn]);
        }
        if (dlci === line) {
          this.mux(0, 0xef, [0xe3, 5, (line << 2) | 3, 0x8d]);
          this.rfcomm.open = true;
          this.state = "connected";
          this.air.say("phone: connected to the board's serial port");
          this.flush();
          this.air.changed();
        }
        return;
      case 0x0f: // DM
        return this.give("the board refused its serial port");
      case 0x43: // DISC
        this.mux(dlci, 0x73, []);
        return this.disconnect();
      case 0xef:
        break;
      default:
        return;
    }
    if (dlci === line && control & 0x10) this.rfcomm.credits += p[at++];
    const d = p.subarray(at, at + n);
    if (dlci === 0) this.control(d);
    else if (dlci === line) {
      if (d.length) {
        this.text = (this.text + this.decoder.decode(d, { stream: true })).slice(-TEXT);
        if (--this.rfcomm.given < 4) {
          this.mux(line, 0xef, [], 7);
          this.rfcomm.given += 7;
        }
        this.air.changed();
      }
      this.flush();
    }
  }

  /** The multiplexer's own messages. */
  private control(d: Uint8Array): void {
    const type = d[0] & 0xfd;
    const body = d.subarray(2, 2 + (d[1] >> 1));
    const asks = (d[0] & 2) !== 0;
    if (type === 0x81 && !asks) {
      this.rfcomm.mtu = Math.min(MTU, u16(body, 4));
      this.rfcomm.credits = body[7] & 7;
      // The board wants to know who calls before it answers this.
      this.mux(body[0], 0x3f, []);
    } else if (asks) this.mux(0, 0xef, [type, d[1], ...body]);
  }

  private flush(): void {
    const r = this.rfcomm;
    while (r.open && r.out.length && r.credits > 0) {
      r.credits--;
      this.mux(this.server * 2, 0xef, r.out.splice(0, r.mtu));
    }
  }
}
