// Searching and installing libraries from the page.

import type { LibraryInfo } from "../avr/build.ts";
import { readLibrary } from "../avr/pack.ts";
import { includes } from "../avr/sketch.ts";
import type { Release } from "./index.ts";
import type { Answer, Ask } from "./worker.ts";

/** The names that libraries call a board's chip by. */
export const ARCHITECTURES: Record<string, string[]> = {
  uno: ["avr"], nano: ["avr"], mega: ["avr"], attiny85: ["avr"],
  esp32: ["esp32"], esp32cyd: ["esp32"], "m5stack-core": ["esp32"], esp32cam: ["esp32"],
  esp32c3: ["esp32"], esp32c3supermini: ["esp32"], "xiao-esp32c3": ["esp32"],
  esp32s3: ["esp32"], esp32s3cyd: ["esp32"], "xiao-esp32s3": ["esp32"], "xiao-esp32s3-sense": ["esp32"], "nano-esp32": ["esp32"], "m5stack-cardputer": ["esp32"],
  esp32c6: ["esp32"], "xiao-esp32c6": ["esp32"], esp32h2: ["esp32"], esp32p4: ["esp32"],
  pico: ["rp2040", "mbed_rp2040"], picow: ["rp2040", "mbed_rp2040"], "xiao-rp2040": ["rp2040", "mbed_rp2040"],
  pico2: ["rp2040", "rp2350", "mbed_rp2040"], badger2350: ["rp2040", "rp2350"], "galactic-unicorn": ["rp2040", "rp2350"],
  bluepill: ["stm32", "STM32F1"], blackpill: ["stm32", "STM32F4"],
  microbit: ["nrf52"],
};

/** How far an installation is. `share` is from 0 to 1, of all it downloads. */
export interface Progress {
  what: string;
  share?: number;
}

const MAX_DOWNLOAD = 40 << 20;

async function download(r: Release & { name: string }, signal: AbortSignal, got: (bytes: number) => void): Promise<Uint8Array> {
  if (r.size > MAX_DOWNLOAD) throw new Error(`${r.name} ${r.version} is ${Math.round(r.size / 1e6)} MB; at most ${Math.round(MAX_DOWNLOAD / 1e6)} MB can be installed. An older version may be smaller`);
  const res = await fetch(r.url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
  if (!res.ok) throw new Error(`${r.name} could not be downloaded: ${res.status}`);
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const reader = res.body!.getReader();
  for (let c = await reader.read(); !c.done; c = await reader.read()) {
    chunks.push(c.value);
    got((size += c.value.length));
    if (size > MAX_DOWNLOAD) {
      await reader.cancel();
      throw new Error(`${r.name} is too large`);
    }
  }
  const data = new Uint8Array(await new Blob(chunks).arrayBuffer());
  const sum = [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (sum !== r.sha256) throw new Error(`${r.name} was damaged on the way: its checksum is wrong`);
  return data;
}

export class LibraryClient {
  private worker: Worker | null = null;
  private next = 1;
  private readonly waiting = new Map<number, { done(v: never): void; fail(e: Error): void }>();

  private ask<T extends Ask["t"]>(m: Extract<Ask, { t: T }>): Promise<Answer<T>> {
    if (!this.worker) {
      const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
      w.onmessage = (ev: MessageEvent<{ id: number; value?: never; error?: string }>) => {
        const who = this.waiting.get(ev.data.id);
        this.waiting.delete(ev.data.id);
        if (ev.data.error !== undefined) who?.fail(new Error(ev.data.error));
        else who?.done(ev.data.value!);
      };
      w.onerror = (ev) => {
        this.worker = null;
        for (const x of this.waiting.values()) x.fail(new Error(ev.message || "the search could not be started"));
        this.waiting.clear();
      };
      this.worker = w;
    }
    const id = this.next++;
    return new Promise((done, fail) => {
      this.waiting.set(id, { done, fail });
      this.worker!.postMessage({ ...m, id });
    });
  }

  search(query: string, board: string, all: boolean): Promise<Answer<"search">> {
    return this.ask({ t: "search", query, archs: ARCHITECTURES[board] ?? [], all });
  }

  /** Downloads a library and those it needs. `have`: names of those that are there. */
  async fetch(name: string, version: string | undefined, have: string[], signal: AbortSignal, step: (p: Progress) => void): Promise<{ libraries: LibraryInfo[]; missing: string[] }> {
    step({ what: "Looking up what it needs" });
    const { list, missing } = await this.ask({ t: "plan", name, version, have });
    if (missing.some((m) => m.toLowerCase() === name.toLowerCase())) throw new Error(`there is no ${name} ${version ?? ""}`.trim());
    const libraries: LibraryInfo[] = [];
    const total = list.reduce((n, r) => n + r.size, 0) || 1;
    let before = 0;
    const kb = (n: number) => (n < 1e6 ? `${Math.ceil(n / 1e3)} kB` : `${(n / 1e6).toFixed(1)} MB`);
    for (const [i, r] of list.entries()) {
      signal.throwIfAborted();
      const label = `${r.name} ${r.version}${list.length > 1 ? ` (${i + 1} of ${list.length})` : ""}`;
      const got = (n: number) => step({ what: `Downloading ${label}, ${kb(n)} of ${kb(r.size)}`, share: Math.min(1, (before + n) / total) });
      got(0);
      const zip = await download(r, signal, got);
      before += r.size;
      step({ what: `Unpacking ${label}`, share: Math.min(1, before / total) });
      const l = await readLibrary(zip);
      libraries.push({ ...l, name: r.name, version: r.version, origin: "index" });
    }
    return { libraries, missing };
  }
}

/** Of the person's libraries, those that the sources include, and those that they include. */
export function wanted(texts: string[], own: LibraryInfo[]): LibraryInfo[] {
  const used = new Set<LibraryInfo>();
  const seen = new Set<string>();
  const queue = texts.flatMap(includes);
  const dec = new TextDecoder();
  while (queue.length) {
    const header = queue.shift()!;
    if (seen.has(header)) continue;
    seen.add(header);
    const l = own.find((x) => x.files?.has(header));
    if (!l || used.has(l)) continue;
    used.add(l);
    for (const [, d] of l.files!) queue.push(...includes(dec.decode(d)));
  }
  return [...used];
}
