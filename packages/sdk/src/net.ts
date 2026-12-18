// The network behind the virtual access point: a gateway that hands out an
// address, resolves names, answers pings and the time, and carries TCP. It
// also is the client that joins an access point the chip opens itself.
//
// It only talks Ethernet frames, synchronously, and never touches the DOM or
// the real network; `NetOutside` does that.

import { Authenticator, Supplicant, masterKey } from "./wpa.ts";

export const NetOp = { Send: 0, Recv: 1, Link: 2, Name: 3 } as const;
/** The chip is a station of the virtual access point / an access point itself / ESP-NOW peer. */
export const NetPort = { Station: 0, AccessPoint: 1, Wire: 2, EspNow: 3 } as const;

const ESPNOW_ETHERTYPE = 0x88fa;
const ESPRESSIF_OUI = [0x18, 0xfe, 0x34] as const;

/** Build an IEEE 802.11 Espressif ESP-NOW Vendor-Specific Action Frame body for `payload` (<=250 bytes). */
export function buildEspNowActionBody(payload: Uint8Array): Uint8Array {
  const data = payload.length > 250 ? payload.subarray(0, 250) : payload;
  const out = new Uint8Array(15 + data.length);
  out[0] = 0x7f; // Category: Vendor-Specific Action
  out.set(ESPRESSIF_OUI, 1);
  // 4-byte random nonce
  out[4] = 0x12;
  out[5] = 0x34;
  out[6] = 0x56;
  out[7] = 0x78;
  // Vendor-Specific Content IE
  out[8] = 0xdd;
  out[9] = 5 + data.length;
  out.set(ESPRESSIF_OUI, 10);
  out[13] = 0x04; // Type = ESP-NOW
  out[14] = 0x01; // Version = 1
  out.set(data, 15);
  return out;
}

/** Extract the user payload from an IEEE 802.11 ESP-NOW Action Frame body. */
export function parseEspNowPayload(actionBody: Uint8Array): Uint8Array {
  if (actionBody.length >= 15 && actionBody[0] === 0x7f && actionBody[8] === 0xdd) {
    const ieLen = actionBody[9];
    if (ieLen >= 5 && 10 + ieLen <= actionBody.length) {
      return actionBody.subarray(15, 10 + ieLen);
    }
  }
  return actionBody;
}

function fmtMac(mac: Uint8Array): string {
  return [...mac.subarray(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join(":");
}

/** The outside world, as far as the guest's TCP connections reach it. */
export interface NetOutside {
  /**
   * The guest opened a connection. Answer with `Net.opened` or `Net.closed`.
   * For UDP there is nothing to open; every `data` is a datagram.
   */
  connect(id: number, host: string, port: number, udp: boolean): void;
  data(id: number, bytes: Uint8Array): void;
  /** The guest will not send any more (`half`), or is gone. */
  close(id: number, half: boolean): void;
}

/** Raw TCP connections opened from another virtual board into this guest. */
export interface NetInbound {
  opened(id: number): void;
  data(id: number, bytes: Uint8Array): void;
  closed(id: number, failed: boolean): void;
}

/** The protected network in range, and what the chip's own one is opened with. */
export interface WifiSettings {
  ssid: string;
  password: string;
  /** Password of an access point the chip opens itself. */
  apPassword: string;
}

export const DEFAULT_WIFI: WifiSettings = { ssid: "lioslab-wpa", password: "lioslab123", apPassword: "12345678" };

export interface NetStatus {
  /** The chip joined the virtual access point. */
  station: boolean;
  /** The virtual client joined an access point of the chip. */
  accessPoint: boolean;
  /** Address of the chip, "" while it has none. */
  address: string;
  /** What happened lately, oldest first. */
  log: string[];
}

const WPA_BSSID = [0x02, 0x4c, 0x49, 0x4f, 0x00, 0x11];
const GATEWAY_MAC = [0x02, 0x4c, 0x49, 0x4f, 0x00, 0x02];
const CLIENT_MAC = [0x02, 0x4c, 0x49, 0x4f, 0x00, 0x03];
const SUBNET = [192, 168, 77];
const GATEWAY = ip4(192, 168, 77, 1);
const FIRST = ip4(192, 168, 77, 50);
const ANY = 0xffff_ffff;
const MSS = 1400;
/** Where datagrams sent by hand come from. */
const HAND_PORT = 40000;
const MAX_FLOWS = 32;
const FLOW_MS = 120_000;
const LOG_LINES = 200;
const TEXT = new TextEncoder();

function ip4(a: number, b: number, c: number, d: number): number {
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}
export function ipText(ip: number): string {
  return [ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join(".");
}
export function parseIp4(text: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text.trim());
  if (!m) return null;
  const p = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return p.every((n) => n >= 0 && n <= 255) ? ip4(p[0], p[1], p[2], p[3]) : null;
}

function u16(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}
function u32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function put16(b: Uint8Array, o: number, v: number): void {
  b[o] = v >>> 8;
  b[o + 1] = v;
}
function put32(b: Uint8Array, o: number, v: number): void {
  put16(b, o, v >>> 16);
  put16(b, o + 2, v & 0xffff);
}
function concat(...parts: ArrayLike<number>[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
function checksum(b: Uint8Array, seed = 0): number {
  let s = seed;
  for (let i = 0; i + 1 < b.length; i += 2) s += (b[i] << 8) | b[i + 1];
  if (b.length & 1) s += b[b.length - 1] << 8;
  while (s > 0xffff) s = (s & 0xffff) + Math.floor(s / 65536);
  return ~s & 0xffff;
}

const FIN = 1, SYN = 2, RST = 4, PSH = 8, ACK = 16;

interface TcpHandlers {
  open?(): void;
  data?(bytes: Uint8Array): void;
  /** The guest is done sending. */
  end?(): void;
  /** Both sides are done, or the connection broke. */
  gone?(reset: boolean): void;
}

/** One TCP connection with the guest, from the other end. */
class Tcp {
  readonly key: string;
  on: TcpHandlers = {};
  private readonly link: Link;
  private readonly ip: number;
  private readonly port: number;
  private readonly peerPort: number;
  private state: "syn" | "accept" | "pending" | "open" | "dead" = "pending";
  private seq: number;
  private una: number;
  private ack = 0;
  private window = 0;
  private out: Uint8Array[] = [];
  /** Sent but not acknowledged. */
  private flight: { seq: number; flags: number; data: Uint8Array }[] = [];
  private fin = false;
  private finSent = false;
  private peerFin = false;
  private age = 0;
  private tries = 0;

  constructor(link: Link, ip: number, port: number, peerPort: number) {
    this.link = link;
    this.ip = ip;
    this.port = port;
    this.peerPort = peerPort;
    this.key = `${ip}:${port}:${peerPort}`;
    this.seq = this.una = (link.net.isn += 64000) >>> 0;
  }

  /** Open towards the guest. */
  connect(): void {
    this.state = "syn";
    this.push(SYN, new Uint8Array(0));
  }

  /** The guest's SYN, which is answered by `accept` or `abort`. */
  heard(seq: number, window: number): void {
    this.ack = (seq + 1) >>> 0;
    this.window = window;
  }
  accept(): void {
    if (this.state !== "pending") return;
    this.state = "accept";
    this.push(SYN | ACK, new Uint8Array(0));
  }
  abort(): void {
    if (this.state === "dead") return;
    this.emit(RST | ACK, this.seq, new Uint8Array(0));
    this.die(true);
  }

  send(data: Uint8Array): void {
    if (this.state === "dead" || this.fin) return;
    for (let i = 0; i < data.length; i += MSS) this.out.push(data.slice(i, i + MSS));
    this.flush();
  }
  /** No more data from this side. */
  end(): void {
    this.fin = true;
    this.flush();
  }

  private die(reset: boolean): void {
    if (this.state === "dead") return;
    this.state = "dead";
    this.link.conns.delete(this.key);
    this.on.gone?.(reset);
  }

  private push(flags: number, data: Uint8Array): void {
    this.flight.push({ seq: this.seq, flags, data });
    this.age = 0;
    this.emit(flags, this.seq, data);
    this.seq = (this.seq + data.length + (flags & (SYN | FIN) ? 1 : 0)) >>> 0;
  }

  private emit(flags: number, seq: number, data: Uint8Array): void {
    const opt = flags & SYN ? 4 : 0;
    const t = new Uint8Array(20 + opt + data.length);
    put16(t, 0, this.port);
    put16(t, 2, this.peerPort);
    put32(t, 4, seq);
    put32(t, 8, flags & ACK ? this.ack : 0);
    t[12] = (20 + opt) << 2;
    t[13] = flags;
    put16(t, 14, 0xffff);
    if (opt) t.set([2, 4, MSS >> 8, MSS & 255], 20);
    t.set(data, 20 + opt);
    this.link.sendIp(6, this.ip, this.link.peerIp, t, 16);
  }

  private flush(): void {
    if (this.state !== "open") return;
    while (this.out.length) {
      const inFlight = (this.seq - this.una) >>> 0;
      if (inFlight + this.out[0].length > this.window && inFlight > 0) return;
      if (this.window === 0) return;
      this.push(ACK | PSH, this.out.shift()!);
    }
    if (this.fin && !this.finSent) {
      this.finSent = true;
      this.push(FIN | ACK, new Uint8Array(0));
    }
  }

  /** About a millisecond passed. */
  tick(): void {
    if (!this.flight.length) {
      // A closed window is asked about now and then.
      if (this.state === "open" && this.out.length && ++this.age > 500) {
        this.age = 0;
        this.emit(ACK, (this.seq - 1) >>> 0, new Uint8Array(0));
      }
      return;
    }
    if (++this.age < 1500) return;
    this.age = 0;
    if (++this.tries > 8) return this.die(true);
    const f = this.flight[0];
    this.emit(f.flags, f.seq, f.data);
  }

  receive(t: Uint8Array): void {
    const flags = t[13];
    const seq = u32(t, 4);
    const ack = u32(t, 8);
    let data = t.subarray((t[12] >> 4) * 4);
    if (flags & RST) return this.die(true);
    this.window = u16(t, 14);
    if (this.state === "syn") {
      if (!(flags & SYN)) return;
      this.ack = (seq + 1) >>> 0;
      this.state = "open";
      this.acked(ack);
      this.emit(ACK, this.seq, new Uint8Array(0));
      this.on.open?.();
      this.flush();
      return;
    }
    if (flags & SYN) {
      // Asked again: repeat the answer, if there is one yet.
      const f = this.flight[0];
      if (f) this.emit(f.flags, f.seq, f.data);
      return;
    }
    if (flags & ACK) {
      this.acked(ack);
      if (this.state === "accept" && this.una === this.seq) {
        this.state = "open";
        this.on.open?.();
      }
    }
    let fresh = (this.ack - seq) | 0;
    let end = flags & FIN;
    if (fresh < 0) {
      this.emit(ACK, this.seq, new Uint8Array(0));
      return;
    }
    const total = data.length;
    if (fresh > 0) data = data.subarray(Math.min(fresh, total));
    if (data.length) {
      this.ack = (this.ack + data.length) >>> 0;
      this.on.data?.(data.slice());
    }
    fresh = (this.ack - seq) | 0;
    if (end && fresh === total && !this.peerFin) {
      this.peerFin = true;
      this.ack = (this.ack + 1) >>> 0;
      this.on.end?.();
    } else {
      end = 0;
    }
    if (total || flags & FIN) this.emit(ACK, this.seq, new Uint8Array(0));
    this.flush();
    if (this.peerFin && this.finSent && !this.flight.length) this.die(false);
  }

  private acked(ack: number): void {
    while (this.flight.length) {
      const f = this.flight[0];
      const end = (f.seq + f.data.length + (f.flags & (SYN | FIN) ? 1 : 0)) >>> 0;
      if (((ack - end) | 0) < 0) break;
      this.flight.shift();
      this.una = end;
      this.tries = 0;
      this.age = 0;
    }
  }
}

/** One Ethernet segment with the chip on it. */
class Link {
  readonly net: Net;
  readonly port: number;
  readonly mac: number[];
  readonly conns = new Map<string, Tcp>();
  /** Our own address; the gateway answers for every address there is. */
  ip: number;
  up = false;
  peerMac: number[] = [];
  peerIp = 0;
  nextPort = 49152;
  private auth: Authenticator | Supplicant | null = null;
  private locked = false;

  constructor(net: Net, port: number, mac: number[], ip: number) {
    this.net = net;
    this.port = port;
    this.mac = mac;
    this.ip = ip;
  }

  /** Keys have to be agreed on before anything else. */
  secure(ssid: Uint8Array): void {
    const name = new TextDecoder().decode(ssid);
    const { password, apPassword } = this.net.wifi;
    const events = {
      send: (f: Uint8Array) => this.eth(this.peerMac, 0x888e, f, this.port === NetPort.Station ? WPA_BSSID : this.mac),
      done: () => {
        this.locked = false;
        this.net.say(`${name}: password accepted`);
      },
      wrong: () => this.net.say(`${name}: the passwords differ`),
      failed: (why: string) => {
        this.net.say(`${name}: ${why}`);
        this.eth(this.peerMac, 0x888f, new Uint8Array(0));
      },
    };
    this.locked = true;
    if (this.port === NetPort.Station) {
      this.auth = new Authenticator(masterKey(password, ssid), WPA_BSSID, this.peerMac, events);
    } else {
      this.auth = new Supplicant(masterKey(apPassword, ssid), this.peerMac, this.mac, events);
    }
  }

  reset(): void {
    this.auth = null;
    this.locked = false;
    for (const c of [...this.conns.values()]) c.abort();
    this.conns.clear();
    this.peerIp = 0;
  }

  private eth(to: number[], type: number, body: Uint8Array, from = this.mac): void {
    this.net.queue(this.port, concat(to, from, [type >> 8, type & 255], body));
  }

  /** Send an IP packet. `sum` is where the checksum sits in `body`, if it has one. */
  sendIp(proto: number, from: number, to: number, body: Uint8Array, sum = -1, mac = this.peerMac): void {
    const h = new Uint8Array(20);
    h[0] = 0x45;
    put16(h, 2, 20 + body.length);
    put16(h, 4, (this.net.ident = (this.net.ident + 1) & 0xffff));
    h[6] = 0x40;
    h[8] = 64;
    h[9] = proto;
    put32(h, 12, from);
    put32(h, 16, to);
    put16(h, 10, checksum(h));
    if (sum >= 0) {
      const seed = (from >>> 16) + (from & 0xffff) + (to >>> 16) + (to & 0xffff) + proto + body.length;
      const c = checksum(body, seed);
      put16(body, sum, c === 0 && proto === 17 ? 0xffff : c);
    }
    this.eth(mac, 0x0800, concat(h, body));
  }

  sendUdp(from: number, fromPort: number, to: number, toPort: number, data: Uint8Array, mac = this.peerMac): void {
    const u = new Uint8Array(8 + data.length);
    put16(u, 0, fromPort);
    put16(u, 2, toPort);
    put16(u, 4, u.length);
    u.set(data, 8);
    this.sendIp(17, from, to, u, 6, mac);
  }

  arp(op: number, to: number[], target: number[], ip: number, from = this.ip): void {
    const a = new Uint8Array(28);
    a.set([0, 1, 8, 0, 6, 4, 0, op]);
    a.set(this.mac, 8);
    put32(a, 14, from);
    a.set(target, 18);
    put32(a, 24, ip);
    this.eth(to, 0x0806, a);
  }

  receive(f: Uint8Array): void {
    const type = u16(f, 12);
    const src = [...f.subarray(6, 12)];
    const p = f.subarray(14);
    if (type === 0x888e) return this.auth?.receive(p);
    if (this.locked) return;
    if (type === 0x0806 && p.length >= 28) {
      const sender = u32(p, 14);
      const target = u32(p, 24);
      if (sender && sender === this.peerIp) this.peerMac = src;
      // The gateway answers for everything but the chip itself.
      const ours = this.port === NetPort.Station ? target !== this.peerIp && sender !== 0 && target !== sender : target === this.ip;
      if (p[7] === 1 && ours) this.arp(2, src, src, sender, target);
      return;
    }
    if (type !== 0x0800 || p.length < 20 || p[0] >> 4 !== 4) return;
    const total = u16(p, 2);
    const body = p.subarray((p[0] & 15) * 4, total);
    const from = u32(p, 12);
    const to = u32(p, 16);
    // Fragments are not put together.
    if (u16(p, 6) & 0x3fff) return;
    switch (p[9]) {
      case 1:
        if (body[0] === 8) {
          const r = body.slice();
          r[0] = 0;
          put16(r, 2, 0);
          put16(r, 2, checksum(r));
          this.sendIp(1, to, from, r, -1, src);
        }
        break;
      case 6:
        if (body.length >= 20) this.tcp(from, to, body);
        break;
      case 17:
        if (body.length >= 8) this.udp(src, from, to, u16(body, 0), u16(body, 2), body.subarray(8, u16(body, 4)));
        break;
    }
  }

  private tcp(from: number, to: number, t: Uint8Array): void {
    const peerPort = u16(t, 0);
    const port = u16(t, 2);
    const flags = t[13];
    const key = `${to}:${port}:${peerPort}`;
    const c = this.conns.get(key);
    if (c) return c.receive(t);
    if (flags & RST) return;
    if (!(flags & SYN) || flags & ACK || this.port !== NetPort.Station) {
      const r = new Uint8Array(20);
      put16(r, 0, port);
      put16(r, 2, peerPort);
      put32(r, 4, flags & ACK ? u32(t, 8) : 0);
      put32(r, 8, (u32(t, 4) + 1) >>> 0);
      r[12] = 0x50;
      r[13] = RST | ACK;
      this.sendIp(6, to, from, r, 16);
      return;
    }
    this.peerIp = from;
    const n = new Tcp(this, to, port, peerPort);
    n.heard(u32(t, 4), u16(t, 14));
    this.conns.set(key, n);
    this.net.incoming(n, to, port);
  }

  private udp(mac: number[], from: number, to: number, fromPort: number, toPort: number, d: Uint8Array): void {
    if (toPort === 67 && this.port === NetPort.Station) return this.dhcpServe(mac, d);
    if (toPort === 68 && this.port === NetPort.AccessPoint) return this.dhcpAnswer(d);
    if (to === this.ip && toPort === HAND_PORT) return this.net.say(`UDP from the board's port ${fromPort}: ${printable(d)}`);
    if (this.port !== NetPort.Station) return;
    this.peerMac = mac;
    if (toPort === 53) {
      const r = this.net.dns(d);
      if (r) this.sendUdp(to, 53, from, fromPort, r, mac);
    } else if (toPort === 5353 && fromPort !== 5353) {
      const r = this.net.dns(d, true);
      if (r) this.sendUdp(this.ip, 5353, from, fromPort, r, mac);
    } else if (toPort === 123 && d.length >= 48) {
      this.sendUdp(to, 123, from, fromPort, this.net.time(d), mac);
    } else {
      this.net.datagram(this, from, to, fromPort, toPort, d.slice());
    }
  }

  // ---- giving the chip an address

  private dhcpServe(mac: number[], d: Uint8Array): void {
    if (d.length < 240 || d[0] !== 1) return;
    const opt = options(d);
    const kind = opt.get(53)?.[0];
    if (kind !== 1 && kind !== 3) return;
    const want = opt.get(50);
    const asked = want && want.length === 4 ? u32(want, 0) : 0;
    const lease = this.net.leaseIp;
    const ok = kind === 1 || !asked || asked === lease || u32(d, 12) === lease;
    const r = new Uint8Array(240);
    r.set(d.subarray(0, 8));
    r[0] = 2;
    r.set(d.subarray(28, 44), 28);
    r.set(d.subarray(4, 8), 4);
    r.set([99, 130, 83, 99], 236);
    if (ok) put32(r, 16, lease);
    const addr = [...SUBNET, 1];
    const reply = kind === 1 ? 2 : ok ? 5 : 6;
    const o = ok
      ? [53, 1, reply, 54, 4, ...addr, 51, 4, 0, 1, 81, 128, 1, 4, 255, 255, 255, 0, 3, 4, ...addr, 6, 4, ...addr, 255]
      : [53, 1, 6, 54, 4, ...addr, 255];
    this.peerMac = mac;
    if (reply === 5) {
      this.peerIp = lease;
      this.net.say(`DHCP: ${ipText(lease)}`);
    }
    this.sendUdp(GATEWAY, 67, ANY, 68, concat(r, o), [255, 255, 255, 255, 255, 255]);
  }

  // ---- getting one from the chip

  dhcpAsk(request = 0, server = 0): void {
    const r = new Uint8Array(240);
    r.set([1, 1, 6, 0, 0x4c, 0x49, 0x4f, 0x53, 0, 0, 0x80, 0]);
    r.set(this.mac, 28);
    r.set([99, 130, 83, 99], 236);
    const o = request
      ? [53, 1, 3, 50, 4, ...bytes4(request), 54, 4, ...bytes4(server), 55, 2, 1, 3, 255]
      : [53, 1, 1, 55, 2, 1, 3, 255];
    this.sendUdp(0, 68, ANY, 67, concat(r, o), [255, 255, 255, 255, 255, 255]);
  }

  private dhcpAnswer(d: Uint8Array): void {
    if (d.length < 240 || d[0] !== 2) return;
    const opt = options(d);
    const server = opt.get(54);
    const yours = u32(d, 16);
    if (opt.get(53)?.[0] === 2 && server) this.dhcpAsk(yours, u32(server, 0));
    if (opt.get(53)?.[0] === 5 && server) {
      this.ip = yours;
      this.peerIp = u32(server, 0);
      this.net.say(`joined the board's access point as ${ipText(yours)}, board at ${ipText(this.peerIp)}`);
    }
  }

  tick(ms: number): void {
    if (this.auth instanceof Authenticator) this.auth.tick();
    if (this.locked) return;
    for (const c of [...this.conns.values()]) c.tick();
    if (this.port === NetPort.AccessPoint && this.up && !this.peerIp && ms % 2000 === 100) this.dhcpAsk();
  }

  open(port: number): Tcp {
    const c = new Tcp(this, this.ip, this.nextPort++, port);
    if (this.nextPort > 65000) this.nextPort = 49152;
    this.conns.set(c.key, c);
    return c;
  }
}

/** Text as it is, anything else in hex. */
function printable(d: Uint8Array): string {
  const s = String.fromCharCode(...d.subarray(0, 200));
  if (/^[\x20-\x7e\r\n\t]*$/.test(s)) return s.trimEnd();
  return Array.from(d.subarray(0, 64), (b) => b.toString(16).padStart(2, "0")).join(" ") + (d.length > 64 ? " …" : "");
}

function bytes4(v: number): number[] {
  return [v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
}

function options(d: Uint8Array): Map<number, Uint8Array> {
  const m = new Map<number, Uint8Array>();
  for (let i = 240; i + 1 < d.length && d[i] !== 255; ) {
    if (d[i] === 0) {
      i++;
      continue;
    }
    m.set(d[i], d.subarray(i + 2, i + 2 + d[i + 1]));
    i += 2 + d[i + 1];
  }
  return m;
}

export interface HttpReply {
  status: number;
  headers: [string, string][];
  body: Uint8Array;
}

export class Net {
  outside: NetOutside | null = null;
  inbound: NetInbound | null = null;
  /** IPv4 handed to this chip by virtual DHCP (defaults to 192.168.77.50). */
  leaseIp = FIRST;
  /** Called after something worth showing happened. */
  changed: (() => void) | null = null;
  wifi: WifiSettings = { ...DEFAULT_WIFI };
  ident = 1;
  /** Called when the chip sends a connectionless ESP-NOW Vendor-Specific Action frame. */
  espnow: ((from: Uint8Array, to: Uint8Array, actionBody: Uint8Array) => void) | null = null;
  isn = 1000;
  private readonly sta: Link;
  private readonly ap: Link;
  private readonly frames: { port: number; data: Uint8Array }[] = [];
  private readonly lines: string[] = [];
  private readonly names = new Map<string, number>();
  private readonly addresses = new Map<number, string>();
  private readonly outs = new Map<number, Tcp>();
  private readonly ins = new Map<number, Tcp>();
  private readonly flows = new Map<number, { key: string; link: Link; reply: (d: Uint8Array) => void; used: number }>();
  private nextOut = 1;
  private ms = 0;

  constructor() {
    this.sta = new Link(this, NetPort.Station, GATEWAY_MAC, GATEWAY);
    this.ap = new Link(this, NetPort.AccessPoint, CLIENT_MAC, 0);
  }

  /** Set this board's DHCP lease IP and virtual LAN peer DNS records (e.g. board.local -> 192.168.77.50). */
  setIdentity(ip?: string, peers?: Record<string, string>): void {
    const parsed = ip ? parseIp4(ip) : null;
    if (parsed !== null) this.leaseIp = parsed;
    if (peers) {
      for (const [host, addr] of Object.entries(peers)) {
        const num = parseIp4(addr);
        if (num === null) continue;
        const key = host.toLowerCase();
        this.names.set(key, num);
        this.addresses.set(num, key);
      }
    }
  }

  status(): NetStatus {
    const l = this.sta.up ? this.sta : this.ap;
    return { station: this.sta.up, accessPoint: this.ap.up, address: l.up && l.peerIp ? ipText(l.peerIp) : "", log: this.lines.slice() };
  }

  say(line: string): void {
    this.lines.push(line);
    if (this.lines.length > LOG_LINES) this.lines.shift();
    this.changed?.();
  }

  /** The engine's `host_net`. `buf` is only valid during the call. */
  handle(op: number, port: number, buf: Uint8Array): number {
    const link = port === NetPort.AccessPoint ? this.ap : this.sta;
    if (op === NetOp.Send) {
      if (port === NetPort.EspNow && buf.length > 14 && u16(buf, 12) === ESPNOW_ETHERTYPE) {
        const to = buf.slice(0, 6);
        const from = buf.slice(6, 12);
        const actionBody = buf.slice(14);
        const payload = parseEspNowPayload(actionBody);
        const preview = [...payload.subarray(0, 24)]
          .map((c) => (c >= 32 && c < 127 ? String.fromCharCode(c) : "."))
          .join("");
        this.say(`ESP-NOW TX -> ${fmtMac(to)} (${payload.length}B): ${preview}`);
        this.espnow?.(from, to, actionBody);
        return 0;
      }
      link.receive(buf.slice());
    } else if (op === NetOp.Link) {
      for (const [id, f] of [...this.flows]) if (f.link === link) this.endFlow(id);
      link.up = buf.length >= 6;
      link.reset();
      if (link.up) {
        link.peerMac = [...buf.subarray(0, 6)];
      }
      const ssid = buf.slice(6);
      if (port === NetPort.AccessPoint) this.say(link.up ? "joining the board's access point" : "left the board's access point");
      else if (port === NetPort.Wire) this.say(`network cable: board ${link.up ? "joined" : "left"}`);
      else if (ssid.length) this.say(`${new TextDecoder().decode(ssid)}: board wants to join`);
      else this.say(link.up ? "lioslab: board joined" : "board left the network");
      if (ssid.length) link.secure(ssid);
    } else if (op === NetOp.Name) {
      const name = TEXT.encode(this.wifi.ssid).subarray(0, Math.min(32, buf.length));
      buf.set(name);
      return name.length;
    } else {
      // One poll a millisecond.
      this.ms++;
      this.sta.tick(this.ms);
      this.ap.tick(this.ms);
      if (this.ms % 4096 === 0) for (const [id, f] of [...this.flows]) if (this.ms - f.used > FLOW_MS) this.endFlow(id);
      const f = this.frames.shift();
      if (!f) return 0;
      buf.set(f.data);
      return f.data.length | (f.port << 16);
    }
    return 0;
  }

  queue(port: number, data: Uint8Array): void {
    this.frames.push({ port, data });
  }

  /**
   * Deliver an ESP-NOW frame into the board's Wi-Fi MAC RX queue (works without AP association).
   * If `rawActionBody` is false (default), `data` is wrapped in an ESP-NOW v1 Action Frame body.
   */
  sendEspNow(fromMac: Uint8Array, toMac: Uint8Array, data: Uint8Array, rawActionBody = false): void {
    if (fromMac.length < 6 || toMac.length < 6) return;
    const actionBody = rawActionBody ? data : buildEspNowActionBody(data);
    if (14 + actionBody.length > 1514) return;
    const env = new Uint8Array(14 + actionBody.length);
    env.set(toMac.subarray(0, 6), 0);
    env.set(fromMac.subarray(0, 6), 6);
    put16(env, 12, ESPNOW_ETHERTYPE);
    env.set(actionBody, 14);
    this.queue(NetPort.EspNow, env);
  }

  // ---- names and time

  dns(d: Uint8Array, knownOnly = false): Uint8Array | null {
    if (d.length < 17 || d[2] & 0x80) return null;
    const labels: string[] = [];
    let i = 12;
    while (i < d.length && d[i]) {
      labels.push(String.fromCharCode(...d.subarray(i + 1, i + 1 + d[i])));
      i += 1 + d[i];
    }
    if (i + 5 > d.length) return null;
    const q = d.subarray(12, i + 5);
    const type = u16(d, i + 1);
    const name = labels.join(".").toLowerCase();
    if (knownOnly && (type !== 1 || !this.names.has(name))) return null;
    const head = new Uint8Array(12);
    head.set(d.subarray(0, 2));
    const answer = type === 1 && name !== "";
    head.set([0x81, 0x80, 0, 1, 0, answer ? 1 : 0, 0, 0, 0, 0], 2);
    if (!answer) return concat(head, q);
    const ip = this.address(name);
    this.say(`DNS: ${name}`);
    return concat(head, q, [0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4], bytes4(ip));
  }

  /** Every name gets an address of its own, so that connections know the name. */
  private address(name: string): number {
    let ip = this.names.get(name);
    if (ip === undefined) {
      ip = ip4(198, 18, this.names.size >> 8, (this.names.size & 255) + 1);
      this.names.set(name, ip);
      this.addresses.set(ip, name);
    }
    return ip;
  }

  time(d: Uint8Array): Uint8Array {
    const r = new Uint8Array(48);
    const now = Date.now();
    const s = Math.floor(now / 1000) + 2_208_988_800;
    const frac = Math.floor(((now % 1000) / 1000) * 4294967296);
    r.set([0x24, 1, 0, 0xec]);
    r.set([76, 79, 67, 76], 12);
    for (const at of [16, 32, 40]) {
      put32(r, at, s >>> 0);
      put32(r, at + 4, frac >>> 0);
    }
    r.set(d.subarray(40, 48), 24);
    return r;
  }

  // ---- connections of the guest

  incoming(c: Tcp, ip: number, port: number): void {
    const host = this.addresses.get(ip) ?? ipText(ip);
    this.say(`TCP: ${host}:${port}`);
    if (this.lab(host, ip)) {
      c.on = this.demoServer(c);
      c.accept();
      return;
    }
    if (!this.outside) return c.abort();
    const id = this.nextOut++;
    this.outs.set(id, c);
    c.on = {
      data: (b) => this.outside?.data(id, b),
      end: () => this.outside?.close(id, true),
      gone: () => {
        this.outs.delete(id);
        this.outside?.close(id, false);
      },
    };
    this.outside.connect(id, host, port, false);
  }

  /** The guest sent a datagram to somewhere. */
  datagram(link: Link, from: number, to: number, fromPort: number, toPort: number, d: Uint8Array): void {
    const everyone = to >= 0xe000_0000 || (to & 255) === 255;
    const host = everyone ? "everyone" : this.addresses.get(to) ?? ipText(to);
    const key = `${from}:${fromPort}:${to}:${toPort}`;
    let [id] = [...this.flows].find(([, f]) => f.key === key) ?? [];
    if (id === undefined) {
      // mDNS and the like would fill the log.
      if (toPort !== 5353 && toPort !== 1900) this.say(`UDP: ${host}:${toPort}`);
      id = this.nextOut++;
      const reply = (r: Uint8Array) => link.sendUdp(to, toPort, from, fromPort, r);
      this.flows.set(id, { key, link, reply, used: this.ms });
      if (this.flows.size > MAX_FLOWS) this.endFlow([...this.flows].sort((a, b) => a[1].used - b[1].used)[0][0]);
      if (!everyone && !this.lab(host, to)) this.outside?.connect(id, host, toPort, true);
    }
    const flow = this.flows.get(id);
    if (!flow) return;
    flow.used = this.ms;
    // The lab's own machines echo.
    if (this.lab(host, to)) flow.reply(d);
    else if (!everyone) this.outside?.data(id, d);
  }

  private endFlow(id: number): void {
    this.flows.delete(id);
    this.outside?.close(id, false);
  }

  private lab(host: string, ip: number): boolean {
    return host.endsWith(".local.test") || ip === GATEWAY;
  }

  /** Send the chip a datagram. Answers turn up in the log. */
  udp(port: number, d: Uint8Array): void {
    const link = this.sta.up ? this.sta : this.ap;
    if (!link.up || !link.peerIp) throw new Error("the board is not on the network");
    link.sendUdp(link.ip, HAND_PORT, link.peerIp, port, d);
  }

  /** Connections to the outside do not go back in time. */
  cut(): void {
    for (const c of [...this.outs.values()]) c.abort();
    for (const [id, c] of [...this.ins]) {
      this.ins.delete(id);
      c.abort();
      this.inbound?.closed(id, true);
    }
    for (const id of [...this.flows.keys()]) this.endFlow(id);
  }

  /** Open a raw TCP connection into a server running on this board (for VirtualLan). */
  openInbound(id: number, port: number): void {
    const link = this.sta.up ? this.sta : this.ap;
    if (!link.up || !link.peerIp) {
      this.inbound?.closed(id, true);
      return;
    }
    const c = link.open(port);
    this.ins.set(id, c);
    c.on = {
      open: () => this.inbound?.opened(id),
      data: (b) => this.inbound?.data(id, b),
      end: () => {
        this.inbound?.closed(id, false);
        c.end();
      },
      gone: (reset) => {
        if (!this.ins.delete(id)) return;
        this.inbound?.closed(id, reset);
      },
    };
    c.connect();
  }
  sendInbound(id: number, data: Uint8Array): void {
    this.ins.get(id)?.send(data);
  }
  closeInbound(id: number, half: boolean): void {
    const c = this.ins.get(id);
    if (!c) return;
    if (half) c.end();
    else {
      this.ins.delete(id);
      c.abort();
    }
  }

  /** The outside accepted a connection. */
  opened(id: number): void {
    this.outs.get(id)?.accept();
  }
  received(id: number, data: Uint8Array): void {
    this.outs.get(id)?.send(data);
    this.flows.get(id)?.reply(data);
  }
  /** The outside has nothing more to say, or could not be reached. */
  closed(id: number, failed: boolean): void {
    this.flows.delete(id);
    const c = this.outs.get(id);
    if (failed) c?.abort();
    else c?.end();
  }

  /** A web server for names under .local.test: says what it was asked. */
  private demoServer(c: Tcp): TcpHandlers {
    let text = "";
    let done = false;
    return {
      data: (b) => {
        text += String.fromCharCode(...b);
        const end = text.indexOf("\r\n\r\n");
        if (end < 0 || done) return;
        const length = Number(/^content-length: *(\d+)/im.exec(text)?.[1] ?? 0);
        if (text.length < end + 4 + length) return;
        done = true;
        const line = text.slice(0, text.indexOf("\r\n"));
        const body = `hello from the lab: ${line}\n${text.slice(end + 4)}`;
        c.send(TEXT.encode(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`));
        c.end();
      },
      end: () => c.end(),
    };
  }

  // ---- connections to the guest

  /** Ask the chip's web server for something. */
  http(request: { path: string; method?: string; port?: number; body?: Uint8Array; headers?: [string, string][] }): Promise<HttpReply> {
    const link = this.sta.up ? this.sta : this.ap;
    if (!link.up || !link.peerIp) return Promise.reject(new Error("the board is not on the network"));
    return new Promise((resolve, reject) => {
      const c = link.open(request.port ?? 80);
      const got: Uint8Array[] = [];
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        const reply = parseReply(concat(...got));
        if (reply) resolve(reply);
        else reject(new Error("the board did not answer with HTTP"));
      };
      c.on = {
        open: () => {
          const body = request.body ?? new Uint8Array(0);
          const head = [
            `${request.method ?? "GET"} ${request.path} HTTP/1.1`,
            `Host: ${ipText(link.peerIp)}`,
            "User-Agent: lioslab",
            "Accept: */*",
            "Connection: close",
            ...(request.headers ?? []).map(([k, v]) => `${k}: ${v}`),
            ...(body.length ? [`Content-Length: ${body.length}`] : []),
          ];
          c.send(concat(TEXT.encode(`${head.join("\r\n")}\r\n\r\n`), body));
        },
        data: (b) => {
          got.push(b);
          if (!settled && replyComplete(concat(...got))) {
            finish();
            c.end();
          }
        },
        end: () => {
          finish();
          c.end();
        },
        gone: (reset) => {
          if (settled) return;
          if (got.length) return finish();
          settled = true;
          reject(new Error(reset ? "connection refused" : "connection closed"));
        },
      };
      c.connect();
    });
  }
}

function headEnd(b: Uint8Array): number {
  for (let i = 0; i + 3 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i;
  return -1;
}

function headersOf(b: Uint8Array): { status: number; headers: [string, string][]; body: Uint8Array } | null {
  const end = headEnd(b);
  if (end < 0) return null;
  const lines = String.fromCharCode(...b.subarray(0, end)).split("\r\n");
  const m = /^HTTP\/\d\.\d (\d+)/.exec(lines[0]);
  if (!m) return null;
  const headers = lines.slice(1).map((l): [string, string] => {
    const c = l.indexOf(":");
    return [l.slice(0, c).trim().toLowerCase(), l.slice(c + 1).trim()];
  });
  return { status: Number(m[1]), headers, body: b.subarray(end + 4) };
}

function header(h: [string, string][], name: string): string | undefined {
  return h.find(([k]) => k === name)?.[1];
}

/** Take chunked transfer coding off; null while it is not complete. */
function unchunk(b: Uint8Array): Uint8Array | null {
  const parts: Uint8Array[] = [];
  for (let i = 0; ; ) {
    let e = i;
    while (e + 1 < b.length && !(b[e] === 13 && b[e + 1] === 10)) e++;
    if (e + 1 >= b.length) return null;
    const n = parseInt(String.fromCharCode(...b.subarray(i, e)), 16);
    if (Number.isNaN(n)) return null;
    if (n === 0) return concat(...parts);
    if (e + 2 + n + 2 > b.length) return null;
    parts.push(b.subarray(e + 2, e + 2 + n));
    i = e + 2 + n + 2;
  }
}

function replyComplete(b: Uint8Array): boolean {
  const r = headersOf(b);
  if (!r) return false;
  const n = header(r.headers, "content-length");
  if (n !== undefined) return r.body.length >= Number(n);
  return /chunked/i.test(header(r.headers, "transfer-encoding") ?? "") && unchunk(r.body) !== null;
}

function parseReply(b: Uint8Array): HttpReply | null {
  const r = headersOf(b);
  if (!r) return null;
  const chunked = /chunked/i.test(header(r.headers, "transfer-encoding") ?? "");
  return { status: r.status, headers: r.headers, body: (chunked && unchunk(r.body)) || r.body };
}
