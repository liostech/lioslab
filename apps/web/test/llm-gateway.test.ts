import assert from "node:assert/strict";
import { test } from "node:test";
import type { Board } from "@lioslab/sdk";
import { builtinRobotReply, isLlmGatewayHost, LlmGatewayOutside } from "../src/llm-gateway.ts";

test("builtinRobotReply handles Indonesian hardware control, math, and greetings", () => {
  const on = builtinRobotReply("tolong nyalakan lampu kamar");
  assert.equal(on.action, "led_on");
  assert.equal(on.emotion, "happy");

  const off = builtinRobotReply("matikan lampu sekarang");
  assert.equal(off.action, "led_off");

  const math = builtinRobotReply("berapa 12 kali 4");
  assert.match(math.reply, /48/);

  const greet = builtinRobotReply("halo robot");
  assert.equal(greet.emotion, "happy");
  assert.equal(greet.provider, "builtin");
});

test("LlmGatewayOutside intercepts HTTP POST /v1/chat on ai.lioslab.io", async () => {
  assert.equal(isLlmGatewayHost("ai.lioslab.io", 80), true);
  assert.equal(isLlmGatewayHost("example.com", 80), false);

  const chunks: Uint8Array[] = [];
  let opened = false;
  let closed = false;
  const fakeBoard = {
    netOpened: () => { opened = true; },
    netData: (_conn: number, data: Uint8Array) => { chunks.push(data); },
    netClosed: () => { closed = true; },
  } as unknown as Board;

  const gw = new LlmGatewayOutside(fakeBoard, null, () => ({ provider: "builtin", apiKey: "", model: "" }));
  gw.connect(7, "ai.lioslab.io", 80, false);
  assert.equal(opened, true);

  const body = JSON.stringify({ prompt: "nyalakan lampu" });
  const req = `POST /v1/chat HTTP/1.1\r\nHost: ai.lioslab.io\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  const raw = new TextEncoder().encode(req);
  // Deliver fragmented across two TCP chunks
  gw.data(7, raw.subarray(0, 30));
  gw.data(7, raw.subarray(30));

  for (let i = 0; i < 20 && !closed; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(closed, true);

  const resp = new TextDecoder().decode(Buffer.concat(chunks));
  assert.match(resp, /^HTTP\/1\.1 200 OK/);
  const json = JSON.parse(resp.slice(resp.indexOf("\r\n\r\n") + 4));
  assert.equal(json.action, "led_on");
  assert.equal(json.provider, "builtin");
  assert.ok(json.reply.length > 5);
});
