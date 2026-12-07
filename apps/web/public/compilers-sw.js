// Keeps the compilers' images in the browser, in pieces, so that what was read
// once is not fetched again. It answers nothing but /pio/<board>.squashfs?v=...

const PIECE = 1 << 20;
const STORE = "lioslab-compilers-1";
const OFFLINE_STORE = "lioslab-offline-v1";
/** What is on its way, by piece. */
const coming = new Map();
/** What is known of an image: its size and validator. */
const infos = new Map();
const kept = new Map();

const keyOf = (url, i) => `${url}&piece=${i}`;
const infoKey = (url) => `${url}&info`;
const isImage = (url) => url.origin === location.origin && /\/pio\/[\w-]+\.squashfs$/.test(url.pathname) && url.searchParams.has("v");
const isOfflineAsset = (url) =>
  url.origin === location.origin &&
  !/^\/api\//.test(url.pathname) &&
  (
    /^\/(assets|fonts|engines|roms|boot|runtimes|avr|demos)\//.test(url.pathname) ||
    /^\/pio\/[\w-]+\.json$/.test(url.pathname) ||
    /^\/(manifest\.webmanifest|favicon\.svg|apple-touch-icon\.png|icon-192\.png|icon-512\.png)$/.test(url.pathname)
  );

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (ev) => {
  ev.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith("lioslab-offline-") && name !== OFFLINE_STORE) {
        await caches.delete(name);
      }
    }
    await self.clients.claim();
  })());
});

async function infoOf(store, url) {
  let info = infos.get(url);
  if (!info) {
    const kept = await store.match(infoKey(url));
    if (kept) infos.set(url, (info = await kept.json()));
  }
  return info;
}

/** Which pieces of an image are kept. */
function keptOf(store, url) {
  let p = kept.get(url);
  if (!p) kept.set(url, (p = store.keys(new Request(url), { ignoreSearch: true }).then((l) => new Set(l.filter((r) => r.url.startsWith(`${url}&piece=`)).map((r) => Number(r.url.slice(url.length + 7)))))));
  return p;
}

/** Fetches a run of pieces that nobody has yet, in one request. */
function fetchRun(store, url, from, to) {
  const waits = [];
  for (let i = from; i < to; i++) {
    let done, fail;
    const p = new Promise((a, b) => ((done = a), (fail = b)));
    p.catch(() => {});
    const key = keyOf(url, i);
    coming.set(key, p);
    waits.push({ key, i, done, fail });
  }
  const work = (async () => {
    let at = 0;
    try {
      const r = await fetch(url, { headers: { range: `bytes=${from * PIECE}-${to * PIECE - 1}` }, credentials: "omit", cache: "no-store" });
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get("content-range") ?? "");
      if (r.status !== 206 || !m || Number(m[1]) !== from * PIECE) throw new Error(`the compiler's disk: ${r.status}`);
      const info = { size: Number(m[3]), etag: r.headers.get("etag") ?? "" };
      const known = await infoOf(store, url);
      if (known && (known.size !== info.size || known.etag !== info.etag)) throw new Error("the compiler's disk changed");
      if (!known) {
        infos.set(url, info);
        await store.put(infoKey(url), new Response(JSON.stringify(info))).catch(() => {});
      }
      const reader = r.body.getReader();
      let piece = new Uint8Array(PIECE);
      let filled = 0;
      const give = (data) => {
        const w = waits[at++];
        w.done(data);
        // Kept if there is room; answered either way.
        void store.put(w.key, new Response(data, { headers: { "content-length": String(data.length) } })).then(async () => (await keptOf(store, url)).add(w.i)).catch(() => {}).finally(() => coming.delete(w.key));
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let o = 0; o < value.length; ) {
          const n = Math.min(PIECE - filled, value.length - o);
          piece.set(value.subarray(o, o + n), filled);
          filled += n;
          o += n;
          if (filled === PIECE) {
            give(piece);
            piece = new Uint8Array(PIECE);
            filled = 0;
          }
        }
      }
      if (filled && at < waits.length) give(piece.slice(0, filled));
      if (at < waits.length && (from + at) * PIECE < info.size) throw new Error("the download was cut off");
    } catch (err) {
      for (const w of waits.slice(at)) w.fail(err);
    } finally {
      for (const w of waits.slice(at)) {
        coming.delete(w.key);
        w.fail(new Error("past the end"));
      }
    }
  })();
  return work;
}

/** Sees to it that pieces are here or on their way; `all` settles once they are here. */
async function ensure(store, url, from, to) {
  const here = await keptOf(store, url);
  const works = [];
  for (let i = from; i < to; ) {
    const have = (n) => here.has(n) || coming.has(keyOf(url, n));
    if (have(i)) {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < to && !have(end)) end++;
    works.push(fetchRun(store, url, i, end));
    i = end;
  }
  return { all: Promise.all(works) };
}

async function pieceOf(store, url, i) {
  const wait = coming.get(keyOf(url, i));
  // Once more if it broke off.
  if (wait) return wait.catch(() => (coming.has(keyOf(url, i)) || void fetchRun(store, url, i, i + 1), coming.get(keyOf(url, i))));
  const r = await store.match(keyOf(url, i));
  if (r) return new Uint8Array(await r.arrayBuffer());
  // The browser made room meanwhile.
  kept.delete(url);
  void fetchRun(store, url, i, i + 1);
  return coming.get(keyOf(url, i));
}

async function answer(ev, url, range) {
  const store = await caches.open(STORE);
  const m = /^bytes=(\d+)-(\d*)$/.exec(range);
  if (!m) return fetch(ev.request);
  const from = Number(m[1]);
  let info = await infoOf(store, url);
  if (!info) {
    const first = Math.floor(from / PIECE);
    const last = m[2] ? Math.floor(Number(m[2]) / PIECE) + 1 : first + 1;
    await ensure(store, url, first, last);
    await pieceOf(store, url, first);
    info = await infoOf(store, url);
  }
  const to = Math.min(m[2] ? Number(m[2]) + 1 : info.size, info.size);
  if (from >= to) return new Response(null, { status: 416, headers: { "content-range": `bytes */${info.size}` } });
  let i = Math.floor(from / PIECE);
  const { all } = await ensure(store, url, i, Math.ceil(to / PIECE));
  ev.waitUntil(all);
  const body = new ReadableStream({
    async pull(c) {
      if (i * PIECE >= to) return c.close();
      const data = await pieceOf(store, url, i);
      const start = i * PIECE;
      c.enqueue(data.slice(Math.max(0, from - start), Math.min(data.length, to - start)));
      i++;
    },
  });
  return new Response(body, { status: 206, headers: { "content-type": "application/octet-stream", "content-range": `bytes ${from}-${to - 1}/${info.size}`, "content-length": String(to - from), "accept-ranges": "bytes", etag: info.etag, "cross-origin-resource-policy": "same-origin", "cache-control": "no-store" } });
}

const isMutableOfflineAsset = (url) =>
  url.origin === location.origin &&
  (/^\/engines\/[\w-]+\.wasm$/.test(url.pathname) || /^\/pio\/[\w-]+\.json$/.test(url.pathname));

async function offlineAssetResponse(req) {
  const store = await caches.open(OFFLINE_STORE);
  const url = new URL(req.url);
  // Emulator WASM and board image metadata are unhashed: check network first (ETag/304 when unchanged)
  // so emulator bugfixes take effect immediately while staying fully offline-capable.
  if (isMutableOfflineAsset(url)) {
    try {
      const res = await fetch(req);
      if (res.ok && res.status === 200) {
        void store.put(req, res.clone()).catch(() => {});
      }
      return res;
    } catch {
      const hit = await store.match(req);
      if (hit) return hit;
      throw new Error("Offline");
    }
  }
  const hit = await store.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && res.status === 200) {
    void store.put(req, res.clone()).catch(() => {});
  }
  return res;
}

async function offlineNavigateResponse(req) {
  const store = await caches.open(OFFLINE_STORE);
  try {
    const res = await fetch(req);
    if (res.ok && res.status === 200) {
      void store.put(req, res.clone()).catch(() => {});
    }
    return res;
  } catch {
    const exact = await store.match(req);
    if (exact) return exact;
    const bench = await store.match("/bench");
    if (bench) return bench;
    const playground = await store.match("/playground");
    if (playground) return playground;
    const root = await store.match("/");
    if (root) return root;
    const idx = await store.match("/index.html");
    if (idx) return idx;
    return new Response("Offline — open Lioslab once while online to cache the workbench.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}

self.addEventListener("fetch", (ev) => {
  if (ev.request.method !== "GET") return;
  const url = new URL(ev.request.url);
  if (url.origin !== location.origin) return;
  const range = ev.request.headers.get("range");
  if (range && isImage(url)) {
    ev.respondWith(answer(ev, url.href, range).catch(() => fetch(ev.request)));
    return;
  }
  if (range) return;
  if (ev.request.mode === "navigate" && !/^\/api\//.test(url.pathname)) {
    ev.respondWith(offlineNavigateResponse(ev.request));
    return;
  }
  if (isOfflineAsset(url)) {
    ev.respondWith(offlineAssetResponse(ev.request));
  }
});

/** Older images of the same board. */
async function tidy(store, url) {
  const now = new URL(url);
  for (const r of await store.keys()) {
    const u = new URL(r.url);
    if (u.pathname === now.pathname && u.searchParams.get("v") !== now.searchParams.get("v")) {
      await store.delete(r);
      kept.clear();
    }
  }
}

async function state(store) {
  let bytes = 0;
  for (const r of await store.keys()) if (new URL(r.url).searchParams.has("piece")) bytes += Number((await store.match(r))?.headers.get("content-length") ?? 0);
  return bytes;
}

async function offlineStats(compilerStore) {
  const offStore = await caches.open(OFFLINE_STORE);
  const keys = await offStore.keys();
  let offlineBytes = 0;
  const paths = new Set();
  for (const r of keys) {
    const u = new URL(r.url);
    paths.add(u.pathname);
    const res = await offStore.match(r);
    if (!res) continue;
    const cl = Number(res.headers.get("content-length") ?? 0);
    offlineBytes += cl > 0 ? cl : (await res.clone().arrayBuffer()).byteLength;
  }
  const compilerBytes = await state(compilerStore);
  const hasSuffix = (suffix) => {
    for (const p of paths) if (p.endsWith(suffix)) return true;
    return false;
  };
  const hasCore =
    hasSuffix("/engines/avr.wasm") &&
    hasSuffix("/engines/esp.wasm") &&
    hasSuffix("/engines/rp2040.wasm") &&
    hasSuffix("/roms/esp32.bin");
  const hasAvr = hasSuffix("/avr/cc1plus.z") && hasSuffix("/avr/ld.z") && hasSuffix("/avr/headers.z");
  const hasMicroPython =
    hasSuffix("/runtimes/micropython-esp32.bin") &&
    hasSuffix("/runtimes/micropython-esp32s3.bin") &&
    hasSuffix("/runtimes/micropython-pico.uf2");
  return { offlineBytes, compilerBytes, cachedCount: keys.length, hasCore, hasAvr, hasMicroPython };
}

async function precacheUrls(urls) {
  const store = await caches.open(OFFLINE_STORE);
  const list = [...new Set(urls.filter((u) => typeof u === "string" && u.length > 0))];
  let cached = 0;
  let skipped = 0;
  let failed = 0;
  let idx = 0;
  const worker = async () => {
    while (idx < list.length) {
      const target = list[idx++];
      try {
        const u = new URL(target, location.origin);
        if (u.origin !== location.origin) continue;
        const req = new Request(u.href, { credentials: "same-origin" });
        if (await store.match(req)) {
          skipped++;
          continue;
        }
        const res = await fetch(req);
        if (res.ok && res.status === 200) {
          await store.put(req, res);
          cached++;
        } else {
          failed++;
        }
      } catch {
        failed++;
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { cached, skipped, failed };
}

self.addEventListener("message", (ev) => {
  const { t, url, bytes, urls } = ev.data ?? {};
  const port = ev.ports[0];
  ev.waitUntil((async () => {
    const store = await caches.open(STORE);
    if (t === "fetch" && isImage(new URL(url)) && bytes > 0) {
      await tidy(store, url);
      await (await ensure(store, url, 0, Math.ceil(bytes / PIECE))).all;
      port?.postMessage({ ok: true });
    } else if (t === "size") port?.postMessage({ bytes: await state(store) });
    else if (t === "clear") {
      await caches.delete(STORE);
      infos.clear();
      kept.clear();
      port?.postMessage({ ok: true });
    } else if (t === "precache" && Array.isArray(urls)) {
      const res = await precacheUrls(urls);
      const st = await offlineStats(store);
      port?.postMessage({ ok: true, ...res, ...st });
    } else if (t === "offline-status") {
      port?.postMessage({ ok: true, ...(await offlineStats(store)) });
    } else if (t === "clear-offline") {
      await caches.delete(OFFLINE_STORE);
      port?.postMessage({ ok: true });
    }
  })().catch((err) => port?.postMessage({ error: String(err) })));
});
