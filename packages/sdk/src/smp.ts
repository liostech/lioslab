// Bluetooth LE pairing (the security manager): legacy pairing, without a
// passkey or with one, for either end of a connection.

import { aes } from "./wpa.ts";

type Bytes = Uint8Array | number[];

export interface Address {
  /** 0 public, 1 random. */
  type: number;
  /** Most significant byte first. */
  bytes: number[];
}

export interface Bond {
  /** Most significant byte first. */
  key: number[];
  ediv: number[];
  rand: number[];
}

export interface SmpEvents {
  send(p: number[]): void;
  /** Initiator only: have the link encrypted. The key is most significant byte first. */
  encrypt(key: number[], rand: number[], ediv: number[]): void;
  /** Show this passkey, or ask for the other end's if there is none. */
  passkey(show: string | null): void;
  done(bond: Bond | null): void;
  failed(why: string): void;
}

/** What this end can do with its user. */
export const Io = { DisplayOnly: 0, DisplayYesNo: 1, KeyboardOnly: 2, None: 3, KeyboardDisplay: 4 } as const;

const BOND = 1;
const MITM = 4;
const ENC = 1;
const ID = 2;
const SIGN = 4;

const WHY: Record<number, string> = {
  1: "no passkey was entered", 2: "it has no out-of-band data", 3: "it insists on a passkey", 4: "the passkey is wrong", 5: "it does not support pairing",
  6: "it wants a longer key", 8: "no reason given", 9: "too many attempts",
};

const back = (b: Bytes) => Array.from(b).reverse();
const xor = (a: Bytes, b: Bytes) => Uint8Array.from(a, (x, i) => x ^ b[i]);
const e = (k: Bytes, p: Bytes) => Array.from(aes(Uint8Array.from(k), Uint8Array.from(p)));
const random = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 256));
const same = (a: Bytes, b: Bytes) => a.length === b.length && Array.from(a).every((x, i) => x === b[i]);

/** Confirm value. All most significant byte first, except the commands, which are as sent. */
export function c1(k: Bytes, r: Bytes, preq: Bytes, pres: Bytes, ia: Address, ra: Address): number[] {
  const p1 = [...back(pres), ...back(preq), ra.type, ia.type];
  const p2 = [0, 0, 0, 0, ...ia.bytes, ...ra.bytes];
  return e(k, xor(e(k, xor(r, p1)), p2));
}

/** Short term key, from the responder's and the initiator's random numbers. */
export function s1(k: Bytes, srand: Bytes, mrand: Bytes): number[] {
  return e(k, [...Array.from(srand).slice(8), ...Array.from(mrand).slice(8)]);
}

/** Who shows a passkey ("i" or "r"); the other enters it. Null: no passkey. */
export function shows(i: number, r: number): "i" | "r" | "none" | null {
  if (i === Io.None || r === Io.None) return null;
  if (r === Io.DisplayOnly || r === Io.DisplayYesNo) return i >= Io.KeyboardOnly ? "r" : null;
  if (r === Io.KeyboardOnly) return i === Io.KeyboardOnly ? "none" : "i";
  return i === Io.KeyboardOnly ? "r" : "i";
}

export class Smp {
  private readonly initiator: boolean;
  private readonly io: number;
  private readonly me: Address;
  private readonly peer: Address;
  private readonly ev: SmpEvents;
  private preq: number[] = [];
  private pres: number[] = [];
  private tk: number[] | null = null;
  private mine: number[] = [];
  private confirm: number[] | null = null;
  private stk: number[] = [];
  private state: "idle" | "pairing" | "keys" = "idle";
  private bond: Bond | null = null;
  private expect = 0;
  private ltk: number[] = [];

  constructor(initiator: boolean, io: number, me: Address, peer: Address, ev: SmpEvents) {
    this.initiator = initiator;
    this.io = io;
    this.me = me;
    this.peer = peer;
    this.ev = ev;
  }

  get active(): boolean {
    return this.state !== "idle";
  }

  /** The key the initiator is about to encrypt with, while pairing. */
  get pending(): number[] | null {
    return this.state === "pairing" && this.stk.length ? this.stk : null;
  }

  private auth(): number {
    return BOND | (this.io === Io.None ? 0 : MITM);
  }

  start(): void {
    if (this.active) return;
    this.begin();
    this.preq = [1, this.io, 0, this.auth(), 16, ENC | ID, ENC | ID];
    this.ev.send(this.preq);
  }

  private begin(): void {
    this.state = "pairing";
    this.tk = null;
    this.confirm = null;
    this.stk = [];
    this.bond = null;
    this.mine = random(16);
  }

  private fail(code: number, tell = true): void {
    if (tell) this.ev.send([5, code]);
    this.state = "idle";
    this.ev.failed(WHY[code] ?? `pairing failed with ${code}`);
  }

  /** The user of this end entered the passkey, or gave up. */
  enter(passkey: number | null): void {
    if (this.state !== "pairing" || this.tk) return;
    if (passkey === null) return this.fail(1);
    this.tk = [...new Array(12).fill(0), passkey >>> 24, (passkey >>> 16) & 255, (passkey >>> 8) & 255, passkey & 255];
    if (this.initiator || this.confirm) this.sendConfirm();
  }

  private chosen(): void {
    const mitm = (this.preq[3] | this.pres[3]) & MITM;
    const how = mitm ? shows(this.preq[1], this.pres[1]) : null;
    if (how === null) {
      this.tk = new Array(16).fill(0);
      if (this.initiator) this.sendConfirm();
    } else if (how === (this.initiator ? "i" : "r")) {
      const n = Math.floor(Math.random() * 1e6);
      this.ev.passkey(String(n).padStart(6, "0"));
      this.enter(n);
    } else this.ev.passkey(null);
  }

  private c(r: Bytes): number[] {
    const [i, p] = this.initiator ? [this.me, this.peer] : [this.peer, this.me];
    return c1(this.tk!, r, this.preq, this.pres, i, p);
  }

  private sendConfirm(): void {
    this.ev.send([3, ...back(this.c(this.mine))]);
  }

  receive(p: Uint8Array): void {
    const body = back(p.subarray(1));
    const pairing = this.state === "pairing";
    switch (p[0]) {
      case 1:
        if (this.initiator || p.length < 7) return this.ev.send([5, 7]);
        if (p[4] < 7) return this.ev.send([5, 6]);
        this.begin();
        this.preq = Array.from(p.subarray(0, 7));
        this.pres = [2, this.io, 0, this.auth(), 16, p[5] & (ENC | ID), p[6] & (ENC | ID)];
        this.ev.send(this.pres);
        return this.chosen();
      case 2:
        if (!pairing || !this.initiator || p.length < 7) return;
        this.pres = Array.from(p.subarray(0, 7));
        return this.chosen();
      case 3:
        if (!pairing || body.length !== 16) return;
        this.confirm = body;
        if (this.initiator) this.ev.send([4, ...back(this.mine)]);
        else if (this.tk) this.sendConfirm();
        return;
      case 4: {
        if (!pairing || !this.confirm || !this.tk || body.length !== 16) return;
        if (!same(this.c(body), this.confirm)) return this.fail(4);
        const size = Math.min(this.preq[4], this.pres[4], 16);
        const key = this.initiator ? s1(this.tk, body, this.mine) : s1(this.tk, this.mine, body);
        this.stk = key.map((x, i) => (i < 16 - size ? 0 : x));
        if (this.initiator) this.ev.encrypt(this.stk, new Array(8).fill(0), [0, 0]);
        else this.ev.send([4, ...back(this.mine)]);
        return;
      }
      case 5:
        if (this.active) this.fail(p[1], false);
        return;
      case 6:
        this.ltk = body;
        return;
      case 7:
        if (this.state === "keys" && this.initiator && this.ltk.length) this.bond = { key: this.ltk, ediv: Array.from(p.subarray(1, 3)), rand: Array.from(p.subarray(3, 11)) };
        return this.got(ENC);
      case 9:
        return this.got(ID);
      case 0x0a:
        return this.got(SIGN);
    }
  }

  /** The link is encrypted with the key of this pairing. */
  encrypted(): void {
    if (this.state !== "pairing") return;
    this.state = "keys";
    this.expect = this.pres[this.initiator ? 6 : 5];
    if (!this.initiator) this.distribute(this.pres[6]);
    this.got(0);
  }

  private got(which: number): void {
    if (this.state !== "keys") return;
    this.expect &= ~which;
    if (this.expect & (ENC | ID | SIGN)) return;
    if (this.initiator) this.distribute(this.pres[5]);
    this.state = "idle";
    this.ev.done(this.bond);
  }

  private distribute(keys: number): void {
    if (keys & ENC) {
      const b: Bond = { key: random(16), ediv: random(2), rand: random(8) };
      this.ev.send([6, ...back(b.key)]);
      this.ev.send([7, ...b.ediv, ...b.rand]);
      // The responder's key is the one a later connection starts with.
      if (!this.initiator) this.bond = b;
    }
    if (keys & ID) {
      this.ev.send([8, ...random(16)]);
      this.ev.send([9, this.me.type, ...back(this.me.bytes)]);
    }
  }
}
