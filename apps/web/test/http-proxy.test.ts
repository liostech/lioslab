import assert from "node:assert/strict";
import test from "node:test";
import type { Board, NetOutside } from "@lioslab/sdk";
import { HttpProxyOutside, isPublicHttpHost } from "../src/http-proxy.ts";

function fakeBoard() {
  const opened: number[] = [];
  const received: Uint8Array[] = [];
  const closed: Array<{ id: number; error: boolean }> = [];
  const board = {
    netOpened(id: number) { opened.push(id); },
    netData(_id: number, data: Uint8Array) { received.push(new Uint8Array(data)); },
    netClosed(id: number, error = false) { closed.push({ id, error }); },
  } as unknown as Board;
  return { board, opened, received, closed };
}

test("http-proxy: intercepts public port-80 HTTP GET via /api/net/http and frames HTTP/1.1 response", async () => {
  assert.equal(isPublicHttpHost("api.open-meteo.com"), true);
  assert.equal(isPublicHttpHost("192.168.77.51"), false);
  assert.equal(isPublicHttpHost("board.local"), false);

  const { board, opened, received, closed } = fakeBoard();
  const fallbackCalls: string[] = [];
  const fallback: NetOutside = {
    connect(_id, host, port) { fallbackCalls.push(`${host}:${port}`); },
    data() {},
    close() {},
  };

  let sentBody = "";
  const fakeFetch: typeof fetch = async (input, init) => {
    assert.equal(String(input), "/api/net/http");
    sentBody = String(init?.body ?? "");
    return new Response(
      JSON.stringify({
        status: 200,
        statusText: "OK",
        headers: [["content-type", "application/json; charset=utf-8"]],
        bodyBase64: Buffer.from('{"current":{"temperature_2m":29.1}}').toString("base64"),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const proxy = new HttpProxyOutside(board, fallback, () => false, undefined, fakeFetch);

  // Private IP or non-80 port must go to fallback, never intercepted.
  proxy.connect(1, "192.168.77.51", 80, false);
  proxy.connect(2, "api.open-meteo.com", 443, false);
  assert.deepEqual(fallbackCalls, ["192.168.77.51:80", "api.open-meteo.com:443"]);

  // Public port 80 GET split across two TCP packets.
  proxy.connect(3, "api.open-meteo.com", 80, false);
  assert.deepEqual(opened, [3]);

  const enc = new TextEncoder();
  proxy.data(3, enc.encode("GET /v1/forecast?latitude=-6.2 HTTP/1.1\r\n"));
  proxy.data(3, enc.encode("Host: api.open-meteo.com\r\nConnection: close\r\n\r\n"));

  await new Promise((r) => setTimeout(r, 20));
  const payload = JSON.parse(sentBody) as { host: string; method: string; path: string };
  assert.equal(payload.host, "api.open-meteo.com");
  assert.equal(payload.method, "GET");
  assert.equal(payload.path, "/v1/forecast?latitude=-6.2");

  const reply = new TextDecoder().decode(Buffer.concat(received));
  assert.match(reply, /^HTTP\/1\.1 200 OK\r\n/);
  assert.match(reply, /Content-Length: 35\r\n/);
  assert.match(reply, /\r\n\r\n\{"current":\{"temperature_2m":29\.1\}\}$/);
  assert.deepEqual(closed, [{ id: 3, error: false }]);
});

test("http-proxy: falls back to direct browser HTTPS fetch when /api/net/http returns 404", async () => {
  const { board, received, closed } = fakeBoard();
  const seen: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const u = String(input);
    seen.push(u);
    if (u === "/api/net/http") return new Response("Not found", { status: 404 });
    return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
  };

  const proxy = new HttpProxyOutside(board, null, () => false, undefined, fakeFetch);
  proxy.connect(7, "api.open-meteo.com", 80, false);
  proxy.data(7, new TextEncoder().encode("GET /v1/forecast HTTP/1.1\r\nHost: api.open-meteo.com\r\n\r\n"));
  await new Promise((r) => setTimeout(r, 20));

  assert.deepEqual(seen, ["/api/net/http", "https://api.open-meteo.com/v1/forecast"]);
  const reply = new TextDecoder().decode(Buffer.concat(received));
  assert.match(reply, /\r\n\r\n\{"ok":true\}$/);
  assert.deepEqual(closed, [{ id: 7, error: false }]);
});
