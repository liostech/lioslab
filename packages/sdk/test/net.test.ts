// The network against itself: the lab's client side on one end of a wire, its
// gateway and servers on the other.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Net, NetOp, NetPort, buildEspNowActionBody, parseEspNowPayload } from "../src/net.ts";

const MAC = [2, 0, 0, 0, 0, 9];

class Wire {
  a = new Net();
  b = new Net();
  seed = 1;
  carried = 0;
  readonly loss: number;
  private readonly delayed: { to: Net; port: number; data: Uint8Array }[] = [];
  constructor(loss = 0) {
    this.loss = loss;
    this.a.handle(NetOp.Link, NetPort.Station, Uint8Array.from(MAC));
    this.b.handle(NetOp.Link, NetPort.AccessPoint, Uint8Array.from([2, 0, 0, 0, 0, 1]));
  }
  private random(): number {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
    return this.seed / 2 ** 32;
  }
  private poll(from: Net, to: Net, port: number): void {
    const buf = new Uint8Array(2048);
    for (let i = 0; i < 8; i++) {
      const n = from.handle(NetOp.Recv, 0, buf) & 0xffff;
      if (!n) return;
      if (this.random() < this.loss) continue;
      this.carried++;
      const f = { to, port, data: buf.slice(0, n) };
      // Some arrive late, out of order.
      if (this.random() < this.loss) this.delayed.push(f);
      else to.handle(NetOp.Send, port, f.data);
    }
  }
  async run(ms: number, until: () => boolean = () => false): Promise<boolean> {
    for (let i = 0; i < ms && !until(); i++) {
      this.poll(this.a, this.b, NetPort.AccessPoint);
      this.poll(this.b, this.a, NetPort.Station);
      if (i % 7 === 0) for (const f of this.delayed.splice(0)) f.to.handle(NetOp.Send, f.port, f.data);
      if (i % 20 === 0) await new Promise((r) => setImmediate(r));
    }
    return until();
  }
}

for (const loss of [0, 0.1]) {
  test(`DHCP, TCP and HTTP${loss ? " on a bad line" : ""}`, async () => {
    const w = new Wire(loss);
    assert.ok(await w.run(60_000, () => w.b.status().address !== ""), w.b.status().log.join());
    const body = new Uint8Array(40_000).map((_, i) => 32 + (i % 90));
    let text: string | null = null;
    w.b.http({ path: "/x?y=1", method: "POST", body }).then((r) => (text = new TextDecoder().decode(r.body)), (e) => (text = String(e)));
    assert.ok(await w.run(600_000, () => text !== null), w.a.status().log.join());
    assert.equal(text, `hello from the lab: POST /x?y=1 HTTP/1.1\n${new TextDecoder().decode(body)}`);
    // And once more, on the same addresses.
    let status = 0;
    w.b.http({ path: "/" }).then((r) => (status = r.status));
    assert.ok(await w.run(600_000, () => status === 200));
  });
}

test("a server that hangs up, and a board that is away", async () => {
  const net = new Net();
  await assert.rejects(net.http({ path: "/" }), /not on the network/);
  const w = new Wire();
  await w.run(10_000, () => w.b.status().address !== "");
  let error = "";
  w.b.http({ path: "/" }).catch((e: Error) => (error = e.message));
  await w.run(1);
  w.b.handle(NetOp.Link, NetPort.AccessPoint, new Uint8Array(0));
  assert.ok(await w.run(1000, () => error !== ""));
});

test("frames that make no sense are dropped", async () => {
  const w = new Wire();
  await w.run(10_000, () => w.b.status().address !== "");
  // Real frames, cut short or with bytes changed.
  const seen: Uint8Array[] = [];
  const handle = w.a.handle.bind(w.a);
  w.a.handle = (op, port, buf) => {
    if (op === NetOp.Send) seen.push(buf.slice());
    return handle(op, port, buf);
  };
  let ok = false;
  w.b.http({ path: "/" }).then(() => (ok = true));
  await w.run(20_000, () => ok);
  w.a.handle = handle;
  assert.ok(seen.length > 4);
  for (const f of seen) {
    for (let n = 0; n < f.length; n++) handle(NetOp.Send, NetPort.Station, f.subarray(0, n));
    for (let i = 0; i < f.length; i++) {
      for (const x of [0xff, 0x80, 1]) {
        const g = f.slice();
        g[i] ^= x;
        handle(NetOp.Send, NetPort.Station, g);
      }
    }
  }
  const buf = new Uint8Array(2048);
  let quiet = 0;
  for (let i = 0; quiet < 5000; i++) {
    quiet = handle(NetOp.Recv, 0, buf) ? 0 : quiet + 1;
    assert.ok(i < 1_000_000, "keeps sending");
  }
  // Still works, for a board that joins anew.
  w.b.handle(NetOp.Link, NetPort.AccessPoint, Uint8Array.from([2, 0, 0, 0, 0, 1]));
  assert.ok(await w.run(10_000, () => w.b.status().address !== ""));
  ok = false;
  w.b.http({ path: "/" }).then(() => (ok = true));
  assert.ok(await w.run(60_000, () => ok));
});

test("names and time", () => {
  const net = new Net();
  const q = (name: string, type: number) => Uint8Array.from([7, 8, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, ...name.split(".").flatMap((l) => [l.length, ...l].map((c) => (typeof c === "number" ? c : c.charCodeAt(0)))), 0, 0, type, 0, 1]);
  const a = net.dns(q("one.example", 1))!;
  const b = net.dns(q("two.example", 1))!;
  assert.deepEqual([a[0], a[1], a[3] & 15, a[7]], [7, 8, 0, 1]);
  assert.notDeepEqual([...a.slice(-4)], [...b.slice(-4)]);
  assert.deepEqual([...net.dns(q("ONE.example", 1))!.slice(-4)], [...a.slice(-4)]);
  assert.equal(net.dns(q("one.example", 28))![7], 0, "no IPv6 address");
  assert.equal(net.dns(new Uint8Array(5)), null);
  for (let n = 12; n < 30; n++) net.dns(q("one.example", 1).subarray(0, n));
  const t = net.time(new Uint8Array(48));
  const s = new DataView(t.buffer).getUint32(40) - 2_208_988_800;
  assert.ok(Math.abs(s - Date.now() / 1000) < 3);

  // Known virtual LAN peer lookup (standard DNS and mDNS knownOnly mode).
  net.setIdentity("192.168.77.51", { "board.local": "192.168.77.50" });
  const peer = net.dns(q("board.local", 1), true)!;
  assert.deepEqual([...peer.slice(-4)], [192, 168, 77, 50]);
  assert.equal(net.dns(q("unknown.local", 1), true), null);
});

test("openInbound sends TCP SYN, exchanges HTTP payload, and closes cleanly", async () => {
  // Wire connects gateway `a` (Station side of Board #1) to guest `b` (serving HTTP via built-in demoServer on port 80).
  const w = new Wire(0);
  assert.ok(await w.run(10_000, () => w.b.status().address !== ""));

  // Simulate VirtualLan opening an inbound TCP connection into the server (`w.a` -> guest `w.b` on port 80).
  // `w.b` is in AP mode, so `w.b`'s `openInbound` talks to `w.a` (which serves `.local.test` / GATEWAY on port 80!).
  let opened = false;
  const chunks: Uint8Array[] = [];
  let closed = false;
  let failed = false;
  w.b.inbound = {
    opened: () => {
      opened = true;
      w.b.sendInbound(1, new TextEncoder().encode("GET /temp?v=29.5 HTTP/1.1\r\nHost: board.local\r\nConnection: close\r\n\r\n"));
    },
    data: (_id, bytes) => chunks.push(bytes),
    closed: (_id, isFailed) => {
      closed = true;
      failed = isFailed;
    },
  };
  w.b.openInbound(1, 80);

  assert.ok(await w.run(20_000, () => opened && closed), "inbound TCP handshake + HTTP reply + close");
  assert.equal(failed, false);
  const reply = new TextDecoder().decode(Buffer.concat(chunks));
  assert.match(reply, /HTTP\/1\.1 200 OK/);
  assert.match(reply, /GET \/temp\?v=29\.5 HTTP\/1\.1/);
});

test("ESP-NOW TX and RX envelopes round-trip over NetPort.EspNow without AP association", () => {
  const net = new Net();
  const seen: { from: Uint8Array; to: Uint8Array; payload: Uint8Array }[] = [];
  net.espnow = (from, to, actionBody) => {
    seen.push({ from, to, payload: parseEspNowPayload(actionBody) });
  };

  // Board transmits an ESP-NOW broadcast frame
  const fromMac = Uint8Array.from([0x24, 0x0a, 0xc4, 0x00, 0x01, 0x10]);
  const bcast = Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const action = buildEspNowActionBody(new TextEncoder().encode("temp=27.5"));
  const txEnv = new Uint8Array(14 + action.length);
  txEnv.set(bcast, 0);
  txEnv.set(fromMac, 6);
  txEnv[12] = 0x88;
  txEnv[13] = 0xfa;
  txEnv.set(action, 14);
  net.handle(NetOp.Send, NetPort.EspNow, txEnv);

  assert.equal(seen.length, 1);
  assert.equal(new TextDecoder().decode(seen[0].payload), "temp=27.5");
  assert.ok(net.status().log.some((l) => l.includes("ESP-NOW TX") && l.includes("temp=27.5")));

  // Host injects an ESP-NOW frame back into the board without AP link up
  const peerMac = Uint8Array.from([0x02, 0x4c, 0x49, 0x4f, 0x00, 0xe0]);
  net.sendEspNow(peerMac, fromMac, new TextEncoder().encode("ack=ok"));
  const rxBuf = new Uint8Array(1514);
  const res = net.handle(NetOp.Recv, 0, rxBuf);
  const len = res & 0xffff;
  const port = res >>> 16;
  assert.equal(port, NetPort.EspNow);
  assert.ok(len > 14);
  assert.equal(new TextDecoder().decode(parseEspNowPayload(rxBuf.subarray(14, len))), "ack=ok");
});
