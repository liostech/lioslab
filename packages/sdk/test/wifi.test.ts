// Wi-Fi with a password, datagrams and TLS, with Espressif's own driver.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, pbkdf2Sync, createCipheriv, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:tls";

import { Net } from "../src/net.ts";
import { aes, hmac, masterKey, sha1, wrapKey } from "../src/wpa.ts";
import { Rig } from "./rig.ts";

test("the primitives agree with Node's", () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 1000]) {
    const m = new Uint8Array(n).map((_, i) => i * 7);
    assert.deepEqual(Buffer.from(sha1(m)), createHash("sha1").update(m).digest());
    for (const k of [16, 64, 100]) {
      const key = new Uint8Array(k).map((_, i) => i * 3);
      assert.deepEqual(Buffer.from(hmac(key, m)), createHmac("sha1", key).update(m).digest());
    }
  }
  const key = Uint8Array.from({ length: 16 }, (_, i) => 255 - i);
  const block = Uint8Array.from({ length: 16 }, (_, i) => i * i);
  const c = createCipheriv("aes-128-ecb", key, null).setAutoPadding(false);
  assert.deepEqual(Buffer.from(aes(key, block)), c.update(block));
  const w = createCipheriv("id-aes128-wrap", key, Buffer.alloc(8, 0xa6));
  const keys = new Uint8Array(40).map((_, i) => i);
  assert.deepEqual(Buffer.from(wrapKey(key, keys)), w.update(keys));
  assert.deepEqual(Buffer.from(masterKey("secret pass", Buffer.from("net"))), pbkdf2Sync("secret pass", "net", 4096, 32, "sha1"));
  assert.equal(masterKey("0123456789abcdef".repeat(4), Buffer.from("net"))[1], 0x23);
});

/** A TLS server that repeats what it hears, up to a line "end". */
async function tlsServer(maxVersion: "TLSv1.2" | "TLSv1.3"): Promise<{ port: number; close: () => void } | null> {
  const dir = mkdtempSync(join(tmpdir(), "lioslab-tls-"));
  try {
    const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-sha384", "-nodes", "-keyout", key, "-out", cert, "-days", "9", "-subj", "/CN=tls.example"], { stdio: "ignore" });
    const server = createServer({ key: readFileSync(key), cert: readFileSync(cert), maxVersion, ciphers: "ECDHE-RSA-AES256-GCM-SHA384:TLS_AES_256_GCM_SHA384" }, (s) => {
      let got = "";
      s.on("error", () => {});
      s.on("data", (d) => {
        got += d;
        if (got.endsWith("end\n")) s.end(`${s.getProtocol()} heard ${got.length}: ${createHash("sha1").update(got).digest("hex")}\n`);
      });
    });
    server.on("error", () => {});
    server.on("tlsClientError", (e) => console.log(`    ${e}`));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { port: (server.address() as { port: number }).port, close: () => server.close() };
  } catch {
    return null; // no openssl here
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const SENT = Array.from({ length: 40 }, (_, i) => `line ${i} of something long enough to need more than one block\n`).join("") + "end\n";

for (const id of ["esp32", "esp32c3", "esp32s3"]) {
  test(`${id}: WPA2, UDP and TLS`, async (t) => {
    const rig = await Rig.make(id, new Uint8Array(readFileSync(new URL(`fixtures/wpa-${id}.bin`, import.meta.url))));
    const net = new Net();
    rig.engine.net = net;
    const tls = await tlsServer(id === "esp32" ? "TLSv1.2" : "TLSv1.3");
    const socks = new Map<number, Socket>();
    t.after(() => {
      tls?.close();
      for (const s of socks.values()) s.destroy();
    });
    net.outside = {
      connect(conn, host, port, udp) {
        if (udp) return assert.deepEqual([host, port], ["udp.example", 7]);
        if (!tls) return net.closed(conn, true);
        assert.deepEqual([host, port], ["tls.example", 443]);
        const s = connect(tls.port, "127.0.0.1", () => net.opened(conn));
        s.on("data", (d) => net.received(conn, new Uint8Array(d)));
        s.on("end", () => net.closed(conn, false));
        s.on("error", () => net.closed(conn, true));
        socks.set(conn, s);
      },
      data(conn, bytes) {
        const s = socks.get(conn);
        if (s) s.write(bytes);
        else net.received(conn, new TextEncoder().encode(`heard ${new TextDecoder().decode(bytes)}`));
      },
      close(conn, half) {
        if (half) socks.get(conn)?.end();
        else socks.get(conn)?.destroy();
      },
    };
    const until = async (what: RegExp | (() => boolean), seconds: number) => {
      const done = () => (what instanceof RegExp ? what.test(rig.text) : what());
      for (let i = 0; i < seconds * 50 && !done(); i++) {
        rig.run(20);
        await new Promise((r) => setTimeout(r, socks.size ? 1 : 0));
      }
      assert.ok(done(), `${what}\n${rig.text}\n${net.status().log.join("\n")}`);
    };
    await until(/with not the one: refused/, 25);
    assert.match(rig.text, /net lioslab auth=0\r?\nnet lioslab-wpa auth=3/);
    assert.match(rig.text, /reason=15/);
    assert.ok(net.status().log.includes("lioslab-wpa: the passwords differ"));
    await until(/with lioslab123: joined ip=192\.168\.77\.50/, 15);
    await until(/hello from the lab: GET \/hello/, 5);
    await until(/udp: heard over there/, 5);
    if (tls) {
      await until(/(TLSv[\d.]+) heard (\d+): (\w+)|tls: /, 30);
      const [, version, n, hash] = /(TLSv[\d.]+) heard (\d+): (\w+)/.exec(rig.text) ?? [];
      assert.deepEqual([n, hash], [String(SENT.length), createHash("sha1").update(SENT).digest("hex")], rig.text);
      console.log(`    ${id}: ${version}`);
    }
    const told = () => /told: go on/.test(rig.text);
    for (let i = 0; i < 20 && !told(); i++) {
      rig.run(200);
      if (net.status().address) net.udp(4210, new TextEncoder().encode("go on"));
      rig.run(100);
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(told(), rig.text);
    assert.ok(net.status().log.includes("UDP from the board's port 4210: bye"), net.status().log.join("\n"));

    // Its own network: first with a password it does not have.
    net.wifi = { ...net.wifi, apPassword: "something else" };
    await until(() => net.status().log.includes("board: the passwords differ"), 10);
    net.wifi = { ...net.wifi, apPassword: "12345678" };
    await until(() => net.status().accessPoint && net.status().address !== "", 30);
    let page = "";
    net.http({ path: "/" }).then((r) => (page = new TextDecoder().decode(r.body)), (e) => (page = String(e)));
    await until(() => page !== "", 5);
    assert.equal(page, "secret page");
  });
}
