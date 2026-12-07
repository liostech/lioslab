// Loads the library index, 60 MB of JSON, off the page's thread.

import { unzipped } from "../avr/pack.ts";
import { INDEX_URL, LibraryIndex } from "./index.ts";

export type Ask =
  | { t: "search"; query: string; archs: string[]; all: boolean }
  | { t: "plan"; name: string; version?: string; have: string[] };
export type Answer<T extends Ask["t"]> = T extends "search" ? ReturnType<LibraryIndex["search"]> : ReturnType<LibraryIndex["plan"]>;

const DAY = 86_400_000;
let index: Promise<LibraryIndex> | null = null;

async function load(): Promise<LibraryIndex> {
  const store = await caches.open("lioslab-library-index").catch(() => null);
  const kept = await store?.match(INDEX_URL);
  const age = kept ? Date.now() - Number(kept.headers.get("x-kept") ?? 0) : Infinity;
  let data: ArrayBuffer | null = null;
  if (age >= DAY) {
    try {
      const r = await fetch(INDEX_URL, { credentials: "omit", referrerPolicy: "no-referrer" });
      if (!r.ok) throw new Error(`the library index: ${r.status}`);
      data = await r.arrayBuffer();
      await store?.put(INDEX_URL, new Response(data, { headers: { "x-kept": String(Date.now()) } })).catch(() => {});
    } catch (err) {
      // Yesterday's is better than none.
      if (!kept) throw new Error("The library index could not be loaded. Is this computer online?", { cause: err });
    }
  }
  data ??= await kept!.arrayBuffer();
  return new LibraryIndex(JSON.parse(new TextDecoder().decode(await unzipped(new Uint8Array(data)))));
}

self.onmessage = async (ev: MessageEvent<Ask & { id: number }>) => {
  const m = ev.data;
  try {
    if (!index) {
      index = load();
      index.catch(() => (index = null));
    }
    const ix = await index;
    const value = m.t === "search" ? ix.search(m.query, m.archs, m.all) : ix.plan(m.name, m.version, m.have);
    self.postMessage({ id: m.id, value });
  } catch (err) {
    self.postMessage({ id: m.id, error: err instanceof Error ? err.message : String(err) });
  }
};
