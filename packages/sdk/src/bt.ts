// Bluetooth: the controller a chip's host stack talks to in HCI, and what is in
// radio range: a small GATT server, devices the page adds, and a phone that can
// connect to the board. Classic Bluetooth is in classic.ts.

import { Classic, FEATURES, type SerialStatus } from "./classic.ts";
import { GattClient, GattServer, Prop, uuid, uuidBytes, uuidText, type FoundService, type ServiceDef } from "./gatt.ts";

import { Io, Smp, type Address, type Bond } from "./smp.ts";
import { aes } from "./wpa.ts";

export const BtOp = { Send: 0, Recv: 1, Reset: 2 } as const;

/** A device the board can find. */
export interface BtDevice {
  id: string;
  name: string;
  services: ServiceDef[];
}

export interface BtStatus {
  /** The firmware has started Bluetooth. */
  on: boolean;
  scanning: boolean;
  /** What the board advertises, if it does. */
  advertising: { name: string; address: string; services: string[]; connectable: boolean } | null;
  phone: "off" | "connecting" | "connected";
  encrypted: boolean;
  /** The phone shows this passkey, or waits for the board's ("" until entered). */
  passkey: string | null;
  /** Classic Bluetooth's serial port; null on chips without it. */
  serial: SerialStatus | null;
  /** What the phone found on the board. */
  services: FoundService[];
  /** Devices around, and whether the board is connected to them. */
  devices: { id: string; name: string; address: string; connected: boolean }[];
  log: string[];
}

type Bytes = Uint8Array | number[];

interface Link {
  handle: number;
  receive(cid: number, p: Uint8Array): void;
  closed(): void;
  /** L2CAP packet being put together. */
  part: number[];
  device?: Device;
  server: GattServer;
  smp: Smp;
  encrypted: boolean;
  /** Key the central wants to use. */
  key: number[] | null;
}

interface Device extends BtDevice {
  /** Most significant byte first; random static. */
  address: number[];
  bond?: Bond | null;
}

const PHONE = [0xc2, 0x4c, 0x49, 0x4f, 0x00, 0x99];
const LOG_LINES = 200;
const ACL = 251;
const ADVERT_MS = 100;
const CONNECT_MS = 30;

const u16 = (b: ArrayLike<number>, i: number) => (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
const le = (v: number) => [v & 0xff, (v >> 8) & 0xff];
const back = (b: ArrayLike<number>) => Array.from(b).reverse();
const text = (a: number[]) => a.map((x) => x.toString(16).padStart(2, "0")).join(":");

/** Fields of advertising data. */
function* fields(data: number[]): Generator<[type: number, value: number[]]> {
  for (let i = 0; i + 1 < data.length && data[i]; i += data[i] + 1) yield [data[i + 1], data.slice(i + 2, i + 1 + data[i])];
}

export class Bluetooth {
  changed: (() => void) | null = null;
  /** Address of the chip's radio, most significant byte first. */
  address = [0xb8, 0x4c, 0x49, 0x4f, 0x00, 0x01];
  /** Version, manufacturer and subversion the controller reports. */
  private readonly version: number[];
  private readonly out: Uint8Array[] = [];
  private readonly devices = new Map<string, Device>();
  private readonly links = new Map<number, Link>();
  private readonly lines: string[] = [];
  private timers: { at: number; fn: () => void }[] = [];
  private ms = 0;
  private on = false;
  private nextHandle = 0x40;
  private serial = 5;

  private random: number[] = [];
  private advert = { on: false, type: 0, own: 0, data: [] as number[], response: [] as number[] };
  private scan = { on: false, active: false, once: false, run: 0 };
  private list: string[] = [];
  /** Address type the board connects with. */
  private ownInit = 0;
  /** The phone's key for the board. */
  private bond: Bond | null = null;
  private passkey: string | null = null;
  private initiating = 0;

  private phone: { link: Link; client: GattClient } | null = null;
  private phoneState: BtStatus["phone"] = "off";

  private readonly classic: Classic | null;
  /** Classic Bluetooth's packet being put together. */
  private part: number[] = [];

  /** "esp32" is the one with classic Bluetooth. */
  constructor(family: "esp" | "esp32" | "bcm" = "esp") {
    this.classic = family !== "esp32" ? null : new Classic({
      event: (code, p) => this.event(code, p),
      complete: (op, p) => this.complete(op, p),
      started: (op, status) => this.started(op, status),
      l2cap: (handle, cid, p) => this.packets(handle, cid, p),
      say: (line) => this.say(line),
      after: (ms, fn) => this.after(ms, fn),
      changed: () => this.changed?.(),
    });
    this.version = family !== "bcm" ? [9, 0, 0, 9, 0xe5, 0x02, 0, 0] : [7, 0, 0, 7, 15, 0, 0x09, 0x22];
    const echo: number[] = [];
    const echoes: ServiceDef = {
      uuid: "ffe0",
      chars: [{
        uuid: "ffe1", props: Prop.Read | Prop.Write | Prop.WriteCommand | Prop.Notify,
        read: () => echo,
        write: (v) => {
          echo.splice(0, echo.length, ...v);
          this.notify("lioslab", 2, 0, v);
        },
      }],
    };
    this.addDevice({
      id: "lioslab", name: "lioslab",
      services: [
        { uuid: "1800", chars: [{ uuid: "2a00", props: Prop.Read, read: () => [...new TextEncoder().encode("lioslab")] }] },
        { uuid: "180f", chars: [{ uuid: "2a19", props: Prop.Read, read: () => [87] }] },
        echoes,
      ],
    });
  }

  status(): BtStatus {
    const all = [...this.advert.data, ...this.advert.response];
    const services: string[] = [];
    let name = "";
    for (const [type, v] of fields(all)) {
      if (type === 8 || type === 9) name = new TextDecoder().decode(Uint8Array.from(v));
      const size = type === 2 || type === 3 ? 2 : type === 6 || type === 7 ? 16 : 0;
      for (let i = 0; size && i + size <= v.length; i += size) services.push(uuidText(back(v.slice(i, i + size)).map((x) => x.toString(16).padStart(2, "0")).join("")));
    }
    return {
      on: this.on,
      scanning: this.scan.on,
      advertising: this.advert.on ? { name, address: text(this.own()), services, connectable: this.advert.type < 2 } : null,
      phone: this.phoneState,
      encrypted: this.phone?.link.encrypted ?? false,
      passkey: this.passkey,
      serial: this.classic?.status() ?? null,
      services: this.phone?.client.services ?? [],
      devices: [...this.devices.values()].map((d) => ({ id: d.id, name: d.name, address: text(d.address), connected: [...this.links.values()].some((l) => l.device === d) })),
      log: this.lines.slice(),
    };
  }

  private say(line: string): void {
    this.lines.push(line);
    if (this.lines.length > LOG_LINES) this.lines.shift();
    this.changed?.();
  }

  // ---- What is around ----

  addDevice(d: BtDevice): void {
    this.removeDevice(d.id);
    this.devices.set(d.id, { ...d, address: [0xc2, 0x4c, 0x49, 0x4f, 0x00, this.serial++ & 0xff] });
    this.changed?.();
  }

  removeDevice(id: string): void {
    const d = this.devices.get(id);
    if (!d) return;
    this.devices.delete(id);
    for (const l of this.links.values()) if (l.device === d) this.drop(l, 0x13);
    this.changed?.();
  }

  /** A device's value changed. */
  notify(id: string, service: number, index: number, value: Bytes): void {
    for (const l of this.links.values()) if (l.device?.id === id) l.server.notify(service, index, value);
  }

  // ---- The phone ----

  connectPhone(): void {
    if (this.phoneState !== "off") return;
    if (!this.advert.on || this.advert.type >= 2) throw new Error("the board is not advertising a connection");
    this.phoneState = "connecting";
    this.after(CONNECT_MS, () => {
      if (this.phoneState !== "connecting") return;
      if (!this.advert.on) {
        this.phoneState = "off";
        this.changed?.();
        return;
      }
      this.advert.on = false;
      const link = this.open(1, PHONE, null);
      const client = new GattClient((p) => this.l2cap(link, 4, p));
      client.changed = () => this.changed?.();
      client.secure = () => this.secure(link);
      this.phone = { link, client };
      this.phoneState = "connected";
      this.say("phone: connected to the board");
      // Fails when the board hangs up half way.
      client.explore().catch(() => {});
    });
    this.changed?.();
  }

  disconnectPhone(): void {
    if (this.phone) this.drop(this.phone.link, 0x13);
    this.phoneState = "off";
    this.changed?.();
  }

  /** The phone's user enters the passkey the board shows; null gives up. */
  enterPasskey(passkey: number | null): void {
    if (!this.phone || this.passkey !== "") throw new Error("the phone does not ask for a passkey");
    this.passkey = null;
    this.phone.link.smp.enter(passkey);
    this.changed?.();
  }

  /** The phone encrypts its connection, pairing first if it has to. */
  private secure(link: Link): void {
    if (link.encrypted && !link.smp.active) {
      // Encrypted, and still not good enough: without a passkey.
      link.smp.start();
    } else if (this.bond) this.encrypt(link, this.bond.key, this.bond.rand, this.bond.ediv);
    else link.smp.start();
  }

  private encrypt(link: Link, key: number[], rand: number[], ediv: number[]): void {
    link.key = key;
    this.event(0x3e, [5, ...le(link.handle), ...rand, ...ediv]);
  }

  /** The board's answer, when the phone wants to encrypt. */
  private keyReply(link: Link, key: number[] | null): void {
    const want = link.key;
    link.key = null;
    if (!want) return;
    if (!key) {
      // It forgot the phone.
      const again = this.bond && this.bond.key === want;
      this.bond = null;
      if (again) return link.smp.start();
      this.phone?.client.resume(false);
      return;
    }
    if (key.join() !== want.join()) return this.drop(link, 0x3d);
    this.nowEncrypted(link);
  }

  private nowEncrypted(link: Link): void {
    if (link.encrypted) this.event(0x30, [0, ...le(link.handle)]);
    else {
      this.event(0x08, [0, ...le(link.handle), 1]);
      this.say(`${link.device?.name ?? "phone"}: the connection is encrypted`);
    }
    link.encrypted = link.server.encrypted = true;
    const pairing = link.smp.active;
    link.smp.encrypted();
    if (!pairing && this.phone?.link === link) this.phone.client.resume(true);
    this.changed?.();
  }

  private security(role: number, device: Device | null, link: () => Link): Smp {
    const random: Address = { type: 1, bytes: device?.address ?? PHONE };
    const own = role === 1 ? this.advert.own & 1 : this.ownInit & 1;
    const board: Address = { type: own, bytes: own && this.random.length ? this.random : this.address };
    const phone = !device;
    return new Smp(role === 1, phone ? Io.KeyboardDisplay : Io.None, random, board, {
      send: (p) => this.l2cap(link(), 6, p),
      encrypt: (key, rand, ediv) => this.encrypt(link(), key, rand, ediv),
      passkey: (show) => {
        this.passkey = show ?? "";
        this.say(show ? `phone: enter ${show} on the board` : "phone: asks for the board's passkey");
      },
      done: (bond) => {
        this.passkey = null;
        if (device) device.bond = bond;
        else this.bond = bond;
        this.say(`${device ? device.name : "phone"}: paired with the board`);
        if (phone) this.phone?.client.resume(true);
      },
      failed: (why) => {
        this.passkey = null;
        this.say(`${device ? device.name : "phone"}: pairing failed: ${why}`);
        if (phone) this.phone?.client.resume(false);
      },
    });
  }

  /** The phone and the board's serial port. */
  serialPort(): Classic {
    if (!this.classic) throw new Error("this chip has no classic Bluetooth");
    return this.classic;
  }

  phoneClient(): GattClient {
    if (!this.phone) throw new Error("the phone is not connected");
    return this.phone.client;
  }

  // ---- Engine side ----

  /** The engine's `host_bt`. `buf` is only valid during the call. */
  handle(op: number, buf: Uint8Array): number {
    if (op === BtOp.Reset) {
      this.reset();
      this.on = false;
      this.changed?.();
      return 0;
    }
    if (op === BtOp.Send) {
      this.on = true;
      if (buf[0] === 1) this.command(u16(buf, 1), buf.slice(4));
      else this.data(u16(buf, 1) & 0xfff, (buf[2] >> 4) & 3, buf.slice(5));
      return 0;
    }
    let p = this.out.shift();
    if (!p) {
      // The chip has nothing to do: one of these is a millisecond.
      this.ms++;
      const due = this.timers.filter((t) => t.at <= this.ms);
      if (due.length) {
        this.timers = this.timers.filter((t) => t.at > this.ms);
        for (const t of due) t.fn();
      }
      p = this.out.shift();
      if (!p) return 0;
    }
    buf.set(p);
    return p.length;
  }

  private after(ms: number, fn: () => void): void {
    this.timers.push({ at: this.ms + ms, fn });
  }

  private reset(): void {
    const links = [...this.links.values()];
    this.links.clear();
    for (const l of links) l.closed();
    this.classic?.reset();
    this.part = [];
    this.out.length = 0;
    this.timers = [];
    this.advert = { on: false, type: 0, own: 0, data: [], response: [] };
    this.scan = { on: false, active: false, once: false, run: this.scan.run + 1 };
    this.list = [];
    this.initiating = 0;
    if (this.phoneState === "connecting") this.phoneState = "off";
  }

  private own(): number[] {
    return this.advert.own & 1 && this.random.length ? this.random : this.address;
  }

  private event(code: number, p: Bytes): void {
    this.out.push(Uint8Array.from([4, code, p.length, ...p]));
  }

  private complete(op: number, p: Bytes = []): void {
    this.event(0x0e, [1, ...le(op), 0, ...p]);
  }

  private refuse(op: number, status: number): void {
    this.event(0x0e, [1, ...le(op), status]);
  }

  /** Command status. */
  private started(op: number, status = 0): void {
    this.event(0x0f, [status, 1, ...le(op)]);
  }

  // ---- Links ----

  private open(role: number, peer: number[], device: Device | null): Link {
    const handle = this.nextHandle;
    this.nextHandle = handle === 0xeff ? 0x40 : handle + 1;
    const link: Link = {
      handle, part: [],
      device: device ?? undefined,
      smp: this.security(role, device, () => link),
      encrypted: false,
      key: null,
      server: new GattServer(device?.services ?? [], (p) => this.l2cap(link, 4, p)),
      receive: (cid, p) => {
        if (cid === 4 && p.length) {
          if (this.phone?.link === link && this.phone.client.receive(p)) return;
          // Responses to nobody are dropped.
          if (!(p[0] & 1) || p[0] >= 0x1b) link.server.receive(p);
        } else if (cid === 5 && p.length >= 4) {
          if (p[0] === 0x12) {
            // New connection parameters, which the central accepts.
            this.l2cap(link, 5, [0x13, p[1], 2, 0, 0, 0]);
            this.event(0x3e, [3, 0, ...le(handle), p[6], p[7], p[8], p[9], p[10], p[11]]);
          } else if (p[0] !== 1 && !(p[0] & 1)) this.l2cap(link, 5, [1, p[1], 2, 0, 0, 0]);
        } else if (cid === 6 && p.length) {
          // The board asks the phone for security.
          if (p[0] === 0x0b) {
            if (role === 1 && !link.encrypted && !link.smp.active) this.secure(link);
          } else link.smp.receive(p);
        }
      },
      closed: () => {
        if (this.phone?.link === link) {
          this.phone.client.close();
          this.phone = null;
          this.passkey = null;
          this.phoneState = "off";
          this.say("phone: disconnected");
        } else if (device) this.say(`board disconnected from ${device.name}`);
      },
    };
    this.links.set(handle, link);
    this.event(0x3e, [1, 0, ...le(handle), role, 1, ...back(peer), 24, 0, 0, 0, 0xf4, 1, 0]);
    return link;
  }

  private drop(link: Link, reason: number): void {
    if (!this.links.delete(link.handle)) return;
    this.event(0x05, [0, ...le(link.handle), reason]);
    link.closed();
  }

  private l2cap(link: Link, cid: number, p: Bytes): void {
    if (this.links.has(link.handle)) this.packets(link.handle, cid, p);
  }

  private packets(handle: number, cid: number, p: Bytes): void {
    const all = [...le(p.length), ...le(cid), ...p];
    for (let i = 0; i < all.length; i += ACL) {
      const part = all.slice(i, i + ACL);
      this.out.push(Uint8Array.from([2, ...le(handle | (i ? 0x1000 : 0x2000)), ...le(part.length), ...part]));
    }
  }

  private data(handle: number, boundary: number, p: Uint8Array): void {
    this.event(0x13, [1, ...le(handle), 1, 0]);
    if (this.classic?.owns(handle)) {
      if (boundary === 1) this.part.push(...p);
      else this.part = Array.from(p);
      const all = this.part;
      if (all.length < 4 || all.length < 4 + u16(all, 0)) return;
      this.part = [];
      return this.classic.receive(u16(all, 2), Uint8Array.from(all.slice(4, 4 + u16(all, 0))));
    }
    const link = this.links.get(handle);
    if (!link) return;
    if (boundary === 1) link.part.push(...p);
    else link.part = Array.from(p);
    if (link.part.length < 4 || link.part.length < 4 + u16(link.part, 0)) return;
    const all = Uint8Array.from(link.part);
    link.part = [];
    link.receive(u16(all, 2), all.subarray(4, 4 + u16(all, 0)));
  }

  // ---- Scanning and connecting ----

  private sweep(run: number): void {
    if (!this.scan.on || run !== this.scan.run) return;
    for (const d of this.devices.values()) {
      if ([...this.links.values()].some((l) => l.device === d)) continue;
      const name = [...new TextEncoder().encode(d.name)].slice(0, 22);
      const ad = [2, 1, 6];
      const more: number[] = [];
      const add = (type: number, v: number[]) => {
        const to = ad.length + v.length + 2 <= 31 ? ad : more;
        if (to.length + v.length + 2 <= 31) to.push(v.length + 1, type, ...v);
      };
      add(9, name);
      for (const s of d.services) {
        const u = uuid(s.uuid);
        if (u === "1800" || u === "1801") continue;
        add(u.length === 4 ? 3 : 7, uuidBytes(u));
      }
      const report = (type: number, data: number[]) => this.event(0x3e, [2, 1, type, 1, ...back(d.address), data.length, ...data, 206]);
      report(0, ad);
      if (this.scan.active) report(4, more);
    }
    // With duplicates filtered, once is enough until the next scan.
    if (!this.scan.once) this.after(ADVERT_MS, () => this.sweep(run));
  }

  private connect(to: number[] | null): void {
    const run = ++this.initiating;
    const attempt = () => {
      if (run !== this.initiating) return;
      const d = [...this.devices.values()].find((x) => (to ? text(x.address) === text(to) : this.list.includes(text(x.address))) && ![...this.links.values()].some((l) => l.device === x));
      if (!d) return this.after(ADVERT_MS, attempt);
      this.initiating++;
      this.open(0, d.address, d);
      this.say(`board connected to ${d.name}`);
    };
    this.after(CONNECT_MS, attempt);
  }

  private command(op: number, p: Uint8Array): void {
    const handle = u16(p, 0);
    const known = this.links.get(handle & 0xfff);
    if (this.classic?.command(op, p)) return;
    switch (op) {
      case 0x0c03:
        this.reset();
        return this.complete(op);
      // Flow control towards the host: no reply.
      case 0x0c35:
        return;
      case 0x1001:
        return this.complete(op, this.version);
      case 0x1002: {
        const c = new Array(64).fill(0);
        [c[0], c[2], c[5], c[14], c[15]] = [0x20, 0x80, 0xc0, 0x28, 2];
        [c[25], c[26], c[27], c[28]] = [0xf7, 0xff, 0xff, 0x0f];
        return this.complete(op, c);
      }
      case 0x1003:
        if (this.classic) return this.complete(op, FEATURES);
        // Low Energy only.
        return this.complete(op, [0, 0, 0, 0, 0x60, 0, 0, 0]);
      case 0x1004:
        if (this.classic) return this.complete(op, [p[0], 1, ...(p[0] === 1 ? [3, 0, 0, 0, 0, 0, 0, 0] : p[0] ? [0, 0, 0, 0, 0, 0, 0, 0] : FEATURES)]);
        return this.complete(op, p[0] === 1 ? [1, 1, 2, 0, 0, 0, 0, 0, 0, 0] : [p[0], 1, 0, 0, 0, 0, p[0] ? 0 : 0x60, 0, 0, 0]);
      case 0x1005:
        return this.complete(op, [...le(this.classic ? 1021 : ACL), 0, 8, 0, 0, 0]);
      case 0x1009:
        return this.complete(op, back(this.address));
      case 0x1405:
        return this.complete(op, [...le(handle), 206]);
      case 0x0c14: {
        const name = new Array(248).fill(0);
        [..."BCM43438A"].forEach((c, i) => (name[i] = c.charCodeAt(0)));
        return this.complete(op, name);
      }
      case 0x0c2d:
        return this.complete(op, [...le(handle), 0]);
      // Broadcom's set-up commands.
      case 0xfc79:
        return this.complete(op, [0x5e, 0, 0, 0, 0, 0]);
      case 0xfc6e:
        return this.complete(op, [0, 0, 0, 0, 0, 0, 0, 0]);
      case 0xfc5a:
        return this.complete(op, [0, 0, 0, 0]);
      // NimBLE: a static address to use.
      case 0xfc01:
        return this.complete(op, back([this.address[0] | 0xc0, ...this.address.slice(1)]));
      case 0x2002:
        return this.complete(op, [...le(ACL), 8]);
      case 0x2003:
        return this.complete(op, [0, 0, 0, 0, 0, 0, 0, 0]);
      case 0x2005:
        this.random = back(p.subarray(0, 6));
        return this.complete(op);
      case 0x2006:
        this.advert.type = p[4];
        this.advert.own = p[5];
        return this.complete(op);
      case 0x2007:
        return this.complete(op, [0]);
      case 0x2008:
        this.advert.data = Array.from(p.subarray(1, 1 + p[0]));
        this.changed?.();
        return this.complete(op);
      case 0x2009:
        this.advert.response = Array.from(p.subarray(1, 1 + p[0]));
        this.changed?.();
        return this.complete(op);
      case 0x200a: {
        const was = this.advert.on;
        this.advert.on = p[0] === 1;
        this.complete(op);
        if (was !== this.advert.on) this.say(this.advert.on ? `board advertises${this.status().advertising?.name ? ` as ${this.status().advertising!.name}` : ""}` : "board stopped advertising");
        return;
      }
      case 0x200b:
        this.scan.active = p[0] === 1;
        return this.complete(op);
      case 0x200c: {
        const was = this.scan.on;
        this.scan.on = p[0] === 1;
        this.scan.once = p[1] === 1;
        const run = ++this.scan.run;
        this.complete(op);
        if (this.scan.on) this.after(ADVERT_MS / 4, () => this.sweep(run));
        if (was !== this.scan.on) this.say(this.scan.on ? "board scans" : "board stopped scanning");
        return;
      }
      case 0x200d:
        this.started(op);
        this.ownInit = p[12];
        return this.connect(p[4] === 1 ? null : back(p.subarray(6, 12)));
      case 0x200e:
        if (!this.initiating) return this.refuse(op, 0x0c);
        this.initiating++;
        this.complete(op);
        return this.event(0x3e, [1, 2, 0, 0, 0, 0, ...new Array(6).fill(0), 0, 0, 0, 0, 0, 0, 0]);
      case 0x200f:
        return this.complete(op, [8]);
      case 0x2010:
        this.list = [];
        return this.complete(op);
      case 0x2011:
        this.list.push(text(back(p.subarray(1, 7))));
        return this.complete(op);
      case 0x2012:
        this.list = this.list.filter((a) => a !== text(back(p.subarray(1, 7))));
        return this.complete(op);
      case 0x2013:
        this.started(op, known ? 0 : 2);
        if (known) this.event(0x3e, [3, 0, ...le(handle), p[4], p[5], p[6], p[7], p[8], p[9]]);
        return;
      case 0x2015:
        return this.complete(op, [...le(handle), 0xff, 0xff, 0xff, 0xff, 0x1f]);
      case 0x2016:
        this.started(op, known ? 0 : 2);
        if (known) this.event(0x3e, [4, 0, ...le(handle), 0, 0, 0, 0, 0, 0, 0, 0]);
        return;
      case 0x2018:
        return this.complete(op, Array.from({ length: 8 }, () => Math.floor(Math.random() * 256)));
      case 0x2017:
        return this.complete(op, back(aes(Uint8Array.from(back(p.subarray(0, 16))), Uint8Array.from(back(p.subarray(16, 32))))));
      case 0x2019: {
        this.started(op, known ? 0 : 2);
        if (!known) return;
        const key = back(p.subarray(12, 28)).join();
        const bond = known.device?.bond;
        const fits = known.smp.pending?.join() === key || (bond && bond.key.join() === key);
        if (fits) this.nowEncrypted(known);
        // Key missing.
        else this.event(0x08, [6, ...le(handle), 0]);
        return;
      }
      case 0x201a:
        this.complete(op, le(handle));
        if (known) this.keyReply(known, back(p.subarray(2, 18)));
        return;
      case 0x201b:
        this.complete(op, le(handle));
        if (known) this.keyReply(known, null);
        return;
      case 0x201c:
        return this.complete(op, [0xff, 0xff, 0xff, 0xff, 0xff, 3, 0, 0]);
      case 0x2022:
        return this.complete(op, le(handle));
      case 0x2023:
        return this.complete(op, [27, 0, 0x48, 1]);
      case 0x2025:
      case 0x2026:
        return this.started(op, 1);
      case 0x202a:
        return this.complete(op, [0]);
      case 0x202f:
        return this.complete(op, [27, 0, 0x48, 1, 27, 0, 0x48, 1]);
      case 0x2030:
        return this.complete(op, [...le(handle), 1, 1]);
      case 0x2032:
        this.started(op, known ? 0 : 2);
        if (known) this.event(0x3e, [0x0c, 0, ...le(handle), 1, 1]);
        return;
      case 0x0406:
        this.started(op, known ? 0 : 2);
        if (known) this.drop(known, 0x16);
        return;
      case 0x041d:
        this.started(op, known ? 0 : 2);
        if (known) this.event(0x0c, [0, ...le(handle), 9, 0xff, 0xff, 0, 0]);
        return;
      default:
        return this.complete(op);
    }
  }
}
