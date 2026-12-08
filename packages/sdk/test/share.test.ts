import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeShareId,
  decodeShareHash,
  encodeShareHash,
  handleShareRequest,
  injectShareMetaHtml,
  readShareMeta,
  summarizeSharePayload,
  type ShareBucket,
} from "../src/share.ts";

function memoryBucket(): ShareBucket & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async get(key) {
      const v = store.get(key);
      if (v === undefined) return null;
      return { text: async () => v };
    },
    async put(key, value) {
      store.set(key, typeof value === "string" ? value : new TextDecoder().decode(value));
    },
    async list(opts) {
      const prefix = opts?.prefix ?? "";
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      return {
        objects: keys.slice(0, opts?.limit ?? 1000).map((key) => ({ key })),
        truncated: false,
      };
    },
  };
}

const samplePayload = {
  board: "esp32",
  parts: [{ id: "led1", type: "led", x: 100, y: 100 }],
  wires: [{ from: "board.IO2", to: "led1.A" }],
  files: [{ name: "sketch.ino", text: "void setup(){} void loop(){}" }],
};

test("summarizeSharePayload counts boards, parts, wires, and files", () => {
  const s = summarizeSharePayload(samplePayload);
  assert.deepEqual(s, { boards: ["esp32"], parts: 1, wires: 1, files: 1, hasCustomCode: false });

  const multi = summarizeSharePayload({
    board: "esp32",
    boards: [
      { id: "board", board: "esp32" },
      { id: "b2", board: "uno" },
    ],
    parts: [],
    wires: [],
    filesByBoard: {
      board: [{ name: "sketch.ino", text: "" }],
      b2: [{ name: "sketch.ino", text: "" }, { name: "helper.h", text: "" }],
    },
  });
  assert.deepEqual(multi, { boards: ["esp32", "uno"], parts: 0, wires: 0, files: 3, hasCustomCode: false });
});

test("POST /api/share, GET /api/share/:id (views & peek), and GET /api/shares admin gate", async () => {
  const bucket = memoryBucket();
  const pending: Promise<unknown>[] = [];
  const waitUntil = (p: Promise<unknown>) => { pending.push(p); };

  // Create share
  const createRes = await handleShareRequest(
    new Request("https://lab.liostech.id/api/share", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4" },
      body: JSON.stringify({
        title: "ESP32 Blink Demo",
        description: "Blinks LED on GPIO2",
        payload: samplePayload,
      }),
    }),
    bucket,
    "https://lab.liostech.id",
    waitUntil,
  );
  assert.ok(createRes);
  assert.equal(createRes.status, 201);
  const created = await createRes.json() as { id: string; url: string; stats: { views: number; title: string; description: string } };
  assert.match(created.id, /^[a-z0-9]{10}$/);
  assert.equal(created.url, `https://lab.liostech.id/s/${created.id}`);
  assert.equal(created.stats.title, "ESP32 Blink Demo");
  assert.equal(created.stats.description, "Blinks LED on GPIO2");
  assert.equal(created.stats.views, 0);

  // Idempotent duplicate POST returns same ID with status 200
  const dupRes = await handleShareRequest(
    new Request("https://lab.liostech.id/api/share", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "1.2.3.4" },
      body: JSON.stringify({
        title: "ESP32 Blink Demo",
        description: "Blinks LED on GPIO2",
        payload: samplePayload,
      }),
    }),
    bucket,
    "https://lab.liostech.id",
    waitUntil,
  );
  assert.equal(dupRes?.status, 200);
  const dup = await dupRes!.json() as { id: string };
  assert.equal(dup.id, created.id);

  // Peek does NOT increment views
  const peekRes = await handleShareRequest(
    new Request(`https://lab.liostech.id/api/share/${created.id}?peek=1`),
    bucket,
    "https://lab.liostech.id",
    waitUntil,
  );
  assert.equal(peekRes?.status, 200);
  const peeked = await peekRes!.json() as { stats: { views: number } };
  assert.equal(peeked.stats.views, 0);

  // Normal GET increments views
  const get1 = await handleShareRequest(
    new Request(`https://lab.liostech.id/api/share/${created.id}`),
    bucket,
    "https://lab.liostech.id",
    waitUntil,
  );
  assert.equal(get1?.status, 200);
  const got1 = await get1!.json() as { stats: { views: number; lastViewedAt: number }; payload: typeof samplePayload };
  assert.equal(got1.stats.views, 1);
  assert.ok(got1.stats.lastViewedAt > 0);
  assert.deepEqual(got1.payload, samplePayload);
  await Promise.all(pending.splice(0));

  // Second GET increments to 2
  const get2 = await handleShareRequest(
    new Request(`https://lab.liostech.id/api/share/${created.id}`),
    bucket,
    "https://lab.liostech.id",
    waitUntil,
  );
  const got2 = await get2!.json() as { stats: { views: number } };
  assert.equal(got2.stats.views, 2);
  await Promise.all(pending.splice(0));

  // GET /api/shares blocked without admin
  const denied = await handleShareRequest(
    new Request("https://lab.liostech.id/api/shares"),
    bucket,
    "https://lab.liostech.id",
    waitUntil,
    { adminKey: "secret-123" },
  );
  assert.equal(denied?.status, 403);

  // GET /api/shares allowed with matching adminKey header
  const listed = await handleShareRequest(
    new Request("https://lab.liostech.id/api/shares?sort=views", {
      headers: { "x-share-admin-key": "secret-123" },
    }),
    bucket,
    "https://lab.liostech.id",
    waitUntil,
    { adminKey: "secret-123" },
  );
  assert.equal(listed?.status, 200);
  const listData = await listed!.json() as { totalShares: number; totalViews: number; items: { id: string; views: number }[] };
  assert.equal(listData.totalShares, 1);
  assert.equal(listData.totalViews, 2);
  assert.equal(listData.items[0].id, created.id);
  assert.equal(listData.items[0].views, 2);

  // GET /api/shares allowed when allowList is true (signed-in admin)
  const allowedByRole = await handleShareRequest(
    new Request("https://learn.liostech.id/api/shares"),
    bucket,
    "https://learn.liostech.id",
    waitUntil,
    { allowList: true },
  );
  assert.equal(allowedByRole?.status, 200);
});

test("rejects invalid payloads and missing IDs", async () => {
  const bucket = memoryBucket();
  const bad = await handleShareRequest(
    new Request("https://lab.liostech.id/api/share", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payload: { notAProject: true } }),
    }),
    bucket,
    "https://lab.liostech.id",
  );
  assert.equal(bad?.status, 400);

  const missing = await handleShareRequest(
    new Request("https://lab.liostech.id/api/share/abcdef1234"),
    bucket,
    "https://lab.liostech.id",
  );
  assert.equal(missing?.status, 404);
  assert.equal(missing?.headers.get("x-content-type-options"), "nosniff");
});

test("injectShareMetaHtml escapes HTML and replaces title & OpenGraph tags", async () => {
  const bucket = memoryBucket();
  const id = await computeShareId(JSON.stringify(samplePayload));
  await bucket.put(`shares-stats/${id}.json`, JSON.stringify({
    id,
    title: 'Sensor <"Temp"> & Relay',
    description: "Monitors temperature & switches relay",
    boards: ["esp32"],
    parts: 1,
    wires: 1,
    files: 1,
    hasCustomCode: false,
    createdAt: Date.now(),
    views: 5,
    lastViewedAt: null,
  }));

  const meta = await readShareMeta(bucket, id);
  assert.ok(meta);
  const html = `<!doctype html><html><head><title>lioslab lab</title><meta name="description" content="old" /><meta property="og:title" content="old" /><meta property="og:description" content="old" /><meta property="og:url" content="old" /></head><body></body></html>`;
  const out = injectShareMetaHtml(html, meta, `https://lab.liostech.id/s/${id}`, "lioslab lab");
  assert.match(out, /<title>Sensor &lt;&quot;Temp&quot;&gt; &amp; Relay — lioslab lab<\/title>/);
  assert.match(out, /property="og:title" content="Sensor &lt;&quot;Temp&quot;&gt; &amp; Relay"/);
  assert.match(out, /property="og:description" content="Monitors temperature &amp; switches relay"/);
  assert.match(out, /property="og:url" content="https:\/\/lab\.liostech\.id\/s\//);
});

test("encodeShareHash / decodeShareHash round-trips compressed offline share links", async () => {
  const token = await encodeShareHash({
    title: "Offline Blink",
    description: "Runs without backend",
    payload: samplePayload,
  });
  assert.ok(token.startsWith("z.") || token.startsWith("j."));
  const decoded = await decodeShareHash(token) as { title: string; description: string; payload: typeof samplePayload };
  assert.equal(decoded.title, "Offline Blink");
  assert.equal(decoded.description, "Runs without backend");
  assert.deepEqual(decoded.payload, samplePayload);
});
