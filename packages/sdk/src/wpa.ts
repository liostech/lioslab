// WPA2-PSK: both ends of the 4-way handshake. Only what it takes to agree on
// keys; nothing in the emulation is encrypted with them.

type Bytes = Uint8Array;

const join = (...parts: ArrayLike<number>[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const text = (s: string) => new TextEncoder().encode(s);

export function sha1(m: Bytes): Bytes {
  const len = ((m.length + 72) >> 6) << 6;
  const b = new Uint8Array(len);
  b.set(m);
  b[m.length] = 0x80;
  const v = new DataView(b.buffer);
  v.setUint32(len - 8, Math.floor(m.length / 0x2000_0000));
  v.setUint32(len - 4, m.length << 3);
  const h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0];
  const w = new Int32Array(80);
  for (let o = 0; o < len; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = v.getInt32(o + i * 4);
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let [a, c, d, e, f] = h;
    for (let i = 0; i < 80; i++) {
      const [g, k] = i < 20 ? [(c & d) | (~c & e), 0x5a827999] : i < 40 ? [c ^ d ^ e, 0x6ed9eba1] : i < 60 ? [(c & d) | (c & e) | (d & e), 0x8f1bbcdc] : [c ^ d ^ e, 0xca62c1d6];
      const t = (((a << 5) | (a >>> 27)) + g + f + k + w[i]) | 0;
      f = e;
      e = d;
      d = (c << 30) | (c >>> 2);
      c = a;
      a = t;
    }
    [a, c, d, e, f].forEach((x, i) => (h[i] = (h[i] + x) | 0));
  }
  const out = new DataView(new ArrayBuffer(20));
  h.forEach((x, i) => out.setInt32(i * 4, x));
  return new Uint8Array(out.buffer);
}

export function hmac(key: Bytes, m: Bytes): Bytes {
  const k = new Uint8Array(64);
  k.set(key.length > 64 ? sha1(key) : key);
  return sha1(join(k.map((x) => x ^ 0x5c), sha1(join(k.map((x) => x ^ 0x36), m))));
}

const masters = new Map<string, Bytes>();

/** The key behind a password: PBKDF2 with 4096 rounds. */
export function masterKey(password: string, ssid: Bytes): Bytes {
  const id = `${password}\0${Array.from(ssid)}`;
  let out = masters.get(id);
  if (out) return out;
  if (/^[0-9a-f]{64}$/i.test(password)) out = Uint8Array.from(password.match(/../g)!, (x) => parseInt(x, 16));
  else {
    const p = text(password);
    out = new Uint8Array(40);
    for (const n of [1, 2]) {
      let u = hmac(p, join(ssid, [0, 0, 0, n]));
      const t = u.slice();
      for (let i = 1; i < 4096; i++) {
        u = hmac(p, u);
        for (let k = 0; k < 20; k++) t[k] ^= u[k];
      }
      out.set(t, (n - 1) * 20);
    }
    out = out.slice(0, 32);
  }
  masters.set(id, out);
  return out;
}

// ---- AES-128, one direction

const SBOX = new Uint8Array(256);
for (let p = 1, q = 1, i = 0; i < 255; i++) {
  // p runs through all values, q through their inverses.
  p = (p ^ (p << 1) ^ (p & 0x80 ? 0x11b : 0)) & 255;
  q ^= q << 1;
  q ^= q << 2;
  q ^= q << 4;
  q &= 255;
  if (q & 0x80) q ^= 9;
  const r = (x: number, n: number) => ((x << n) | (x >> (8 - n))) & 255;
  SBOX[p] = q ^ r(q, 1) ^ r(q, 2) ^ r(q, 3) ^ r(q, 4) ^ 0x63;
}
SBOX[0] = 0x63;

export function aes(key: Bytes, block: Bytes): Bytes {
  const k = new Uint8Array(176);
  k.set(key);
  for (let i = 16, rcon = 1; i < 176; i += 4) {
    let t = [k[i - 4], k[i - 3], k[i - 2], k[i - 1]];
    if (i % 16 === 0) {
      t = [SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]];
      rcon = (rcon << 1) ^ (rcon & 0x80 ? 0x11b : 0);
    }
    for (let j = 0; j < 4; j++) k[i + j] = k[i - 16 + j] ^ t[j];
  }
  const x2 = (x: number) => ((x << 1) ^ (x & 0x80 ? 0x1b : 0)) & 255;
  let s = block.map((x, i) => x ^ k[i]);
  for (let round = 1; round <= 10; round++) {
    const n = new Uint8Array(16);
    for (let c = 0; c < 4; c++) {
      const a = [0, 1, 2, 3].map((r) => SBOX[s[((c + r) % 4) * 4 + r]]);
      for (let r = 0; r < 4; r++) {
        n[c * 4 + r] = (round < 10 ? x2(a[r]) ^ x2(a[(r + 1) % 4]) ^ a[(r + 1) % 4] ^ a[(r + 2) % 4] ^ a[(r + 3) % 4] : a[r]) ^ k[round * 16 + c * 4 + r];
      }
    }
    s = n;
  }
  return s;
}

/** RFC 3394. */
export function wrapKey(kek: Bytes, plain: Bytes): Bytes {
  const n = plain.length / 8;
  let a = new Uint8Array(8).fill(0xa6);
  const r = plain.slice();
  for (let j = 0; j < 6; j++) {
    for (let i = 0; i < n; i++) {
      const b = aes(kek, join(a, r.subarray(i * 8, i * 8 + 8)));
      a = b.slice(0, 8);
      const t = n * j + i + 1;
      a[7] ^= t;
      a[6] ^= t >> 8;
      r.set(b.subarray(8), i * 8);
    }
  }
  return join(a, r);
}

// ---- the handshake

/** Must be what the access point announces. */
export const RSN = [48, 20, 1, 0, 0, 0x0f, 0xac, 4, 1, 0, 0, 0x0f, 0xac, 4, 1, 0, 0, 0x0f, 0xac, 2, 0, 0];

const PAIRWISE = 8, INSTALL = 0x40, ACK = 0x80, MIC = 0x100, SECURE = 0x200, ENCRYPTED = 0x1000;
/** Key descriptor version: HMAC-SHA1 and AES. */
const VERSION = 2;

interface Key {
  info: number;
  replay: Bytes;
  nonce: Bytes;
  data: Bytes;
}

function build(key: Key, keyLength: number, kck: Bytes | null): Bytes {
  const f = new Uint8Array(99 + key.data.length);
  f.set([2, 3, (95 + key.data.length) >> 8, 95 + key.data.length, 2, key.info >> 8, key.info, keyLength >> 8, keyLength]);
  f.set(key.replay, 9);
  f.set(key.nonce, 17);
  f.set([key.data.length >> 8, key.data.length], 97);
  f.set(key.data, 99);
  if (kck) f.set(hmac(kck, f).subarray(0, 16), 81);
  return f;
}

function parse(f: Bytes): Key | null {
  if (f.length < 99 || f[1] !== 3 || f[4] !== 2) return null;
  const n = (f[97] << 8) | f[98];
  if (f.length < 99 + n) return null;
  return { info: (f[5] << 8) | f[6], replay: f.slice(9, 17), nonce: f.slice(17, 49), data: f.slice(99, 99 + n) };
}

function genuine(f: Bytes, kck: Bytes): boolean {
  const end = 99 + ((f[97] << 8) | f[98]);
  const g = f.slice(0, end);
  g.fill(0, 81, 97);
  return hmac(kck, g).subarray(0, 16).every((x, i) => x === f[81 + i]);
}

function less(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** Confirmation and encryption key, 16 bytes each. */
function pairKeys(pmk: Bytes, ap: number[], sta: number[], apNonce: Bytes, staNonce: Bytes): { kck: Bytes; kek: Bytes } {
  const [m1, m2] = less(ap, sta) ? [ap, sta] : [sta, ap];
  const [n1, n2] = less(apNonce, staNonce) ? [apNonce, staNonce] : [staNonce, apNonce];
  const seed = join(text("Pairwise key expansion"), [0], m1, m2, n1, n2);
  const all = join(hmac(pmk, join(seed, [0])), hmac(pmk, join(seed, [1])));
  return { kck: all.slice(0, 16), kek: all.slice(16, 32) };
}

const random = (n: number): Bytes => crypto.getRandomValues(new Uint8Array(n));

export interface HandshakeEvents {
  /** Send an EAPOL frame to the other end. */
  send(frame: Bytes): void;
  done(): void;
  /** The other end used a different password, by the look of it. */
  wrong(): void;
  failed(why: string): void;
}

/** The access point's side. */
export class Authenticator {
  private readonly on: HandshakeEvents;
  private readonly pmk: Bytes;
  private readonly ap: number[];
  private readonly sta: number[];
  private readonly nonce = random(32);
  private readonly group = random(16);
  private counter = 0;
  private keys: { kck: Bytes; kek: Bytes } | null = null;
  private state: "first" | "third" | "done" | "failed" = "first";
  /** Gives the other end a moment to get ready. */
  private wait = 30;
  private tries = 0;
  private wrong = false;

  constructor(pmk: Bytes, ap: number[], sta: number[], on: HandshakeEvents) {
    this.pmk = pmk;
    this.ap = ap;
    this.sta = sta;
    this.on = on;
  }

  private replay(): Bytes {
    const r = new Uint8Array(8);
    r[7] = ++this.counter;
    return r;
  }

  /** About a millisecond passed. */
  tick(): void {
    if (this.state === "done" || this.state === "failed" || --this.wait > 0) return;
    if (++this.tries > 5) {
      this.state = "failed";
      return this.on.failed(this.wrong ? "wrong password" : "no answer to the password question");
    }
    this.wait = 600;
    if (this.state === "first") {
      this.on.send(build({ info: VERSION | PAIRWISE | ACK, replay: this.replay(), nonce: this.nonce, data: new Uint8Array(0) }, 16, null));
      return;
    }
    const kde = join(RSN, [0xdd, 22, 0, 0x0f, 0xac, 1, 1, 0], this.group);
    const padded = new Uint8Array(Math.ceil((kde.length + 1) / 8) * 8);
    padded.set(kde);
    padded[kde.length] = 0xdd;
    const info = VERSION | PAIRWISE | INSTALL | ACK | MIC | SECURE | ENCRYPTED;
    this.on.send(build({ info, replay: this.replay(), nonce: this.nonce, data: wrapKey(this.keys!.kek, padded) }, 16, this.keys!.kck));
  }

  receive(f: Bytes): void {
    const k = parse(f);
    if (!k || !(k.info & MIC) || k.info & ACK || k.replay[7] > this.counter) return;
    if (this.state === "first") {
      const keys = pairKeys(this.pmk, this.ap, this.sta, this.nonce, k.nonce);
      if (!genuine(f, keys.kck)) {
        if (!this.wrong) this.on.wrong();
        this.wrong = true;
        return;
      }
      this.keys = keys;
      this.state = "third";
      this.tries = 0;
      this.wait = 0;
      this.tick();
    } else if (this.state === "third" && k.info & SECURE && genuine(f, this.keys!.kck)) {
      this.state = "done";
      this.on.done();
    }
  }
}

/** The client's side. */
export class Supplicant {
  private readonly on: HandshakeEvents;
  private readonly pmk: Bytes;
  private readonly ap: number[];
  private readonly sta: number[];
  private readonly nonce = random(32);
  private keys: { kck: Bytes; kek: Bytes } | null = null;
  private finished = false;
  private asked = 0;

  constructor(pmk: Bytes, ap: number[], sta: number[], on: HandshakeEvents) {
    this.pmk = pmk;
    this.ap = ap;
    this.sta = sta;
    this.on = on;
  }

  receive(f: Bytes): void {
    const k = parse(f);
    if (!k || !(k.info & ACK)) return;
    if (!(k.info & MIC)) {
      if (++this.asked === 2 && !this.finished) this.on.wrong();
      this.keys = pairKeys(this.pmk, this.ap, this.sta, k.nonce, this.nonce);
      this.on.send(build({ info: VERSION | PAIRWISE | MIC, replay: k.replay, nonce: this.nonce, data: Uint8Array.from(RSN) }, 0, this.keys.kck));
      return;
    }
    if (!this.keys || !genuine(f, this.keys.kck)) return;
    // The third message, or a new group key.
    const info = VERSION | MIC | SECURE | (k.info & PAIRWISE);
    this.on.send(build({ info, replay: k.replay, nonce: new Uint8Array(32), data: new Uint8Array(0) }, 0, this.keys.kck));
    if (!this.finished) {
      this.finished = true;
      this.on.done();
    }
  }
}
