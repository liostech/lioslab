// A folder of the computer as the microSD card of a part: its files are put on
// the card when the circuit starts, and the files the sketch writes are saved
// back into it. Files are only ever written, never deleted. Needs the File
// System Access API (Chrome, Edge); the folder is remembered in IndexedDB and
// the browser asks again for leave after a reload.

import { CARD_BYTES, shortName, type CardFile } from "@lioslab/sdk";

type Dir = FileSystemDirectoryHandle & {
  queryPermission(o: { mode: "readwrite" }): Promise<PermissionState>;
  requestPermission(o: { mode: "readwrite" }): Promise<PermissionState>;
  values(): AsyncIterable<FileSystemHandle>;
};

const DB = "lioslab-cards";
const STORE = "folders";

/** The browser can link folders. */
export const canLink = typeof window !== "undefined" && "showDirectoryPicker" in window;

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const r = fn(d.transaction(STORE, mode).objectStore(STORE));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** A short fingerprint of a file, to write only what changed. */
function print(data: Uint8Array): string {
  let h = 2166136261;
  for (let i = 0; i < data.length; i++) h = Math.imul(h ^ data[i], 16777619);
  return `${data.length}:${h >>> 0}`;
}

export class CardFolders {
  /** partId → folder. */
  private readonly dirs = new Map<string, Dir>();
  /** partId → 8.3 name on the card → name in the folder. */
  private readonly names = new Map<string, Map<string, string>>();
  /** partId → name in the folder → fingerprint of what is there. */
  private readonly prints = new Map<string, Map<string, string>>();
  private readonly allowed = new Set<string>();
  /** Something to show changed: a folder, leave, or a save. */
  onChange: () => void = () => {};
  /** A folder can be read now: put its files on the card. */
  onReady: (id: string) => void = () => {};
  /** Last problem or news, by part: words to translate, then what goes into them. */
  readonly notes = new Map<string, [string, ...string[]]>();

  async load(): Promise<void> {
    if (!canLink) return;
    try {
      const keys = (await tx("readonly", (s) => s.getAllKeys())) as string[];
      for (const k of keys) {
        const d = (await tx("readonly", (s) => s.get(k))) as Dir | undefined;
        if (!d) continue;
        this.dirs.set(k, d);
        if ((await d.queryPermission({ mode: "readwrite" })) === "granted") this.allowed.add(k);
      }
    } catch {
      // No IndexedDB here: folders are not remembered.
    }
    this.onChange();
  }

  name(id: string): string | null {
    return this.dirs.get(id)?.name ?? null;
  }

  /** Linked, but the browser wants to be asked again. */
  waiting(id: string): boolean {
    return this.dirs.has(id) && !this.allowed.has(id);
  }

  /** Asks for each folder that waits; call it from a click. */
  async allowAll(): Promise<void> {
    for (const [id, d] of this.dirs) {
      if (this.allowed.has(id)) continue;
      if ((await d.requestPermission({ mode: "readwrite" }).catch(() => "denied")) !== "granted") continue;
      this.allowed.add(id);
      this.onReady(id);
    }
    this.onChange();
  }

  /** Lets the person pick a folder for a card. From a click. */
  async link(id: string): Promise<boolean> {
    const pick = (window as unknown as { showDirectoryPicker(o: object): Promise<Dir> }).showDirectoryPicker;
    let d: Dir;
    try {
      d = await pick({ id: "lioslab-sd", mode: "readwrite" });
    } catch {
      return false;
    }
    this.dirs.set(id, d);
    this.allowed.add(id);
    this.prints.delete(id);
    await tx("readwrite", (s) => s.put(d, id)).catch(() => {});
    this.notes.delete(id);
    this.onChange();
    this.onReady(id);
    return true;
  }

  async forget(id: string): Promise<void> {
    this.dirs.delete(id);
    this.allowed.delete(id);
    this.prints.delete(id);
    this.notes.delete(id);
    await tx("readwrite", (s) => s.delete(id)).catch(() => {});
    this.onChange();
  }

  /** The folder's files for the card, or null when there is no folder or no leave. */
  async files(id: string): Promise<CardFile[] | null> {
    const d = this.dirs.get(id);
    if (!d || !this.allowed.has(id)) return null;
    const out: CardFile[] = [];
    const names = new Map<string, string>();
    const prints = new Map<string, string>();
    const skipped: string[] = [];
    let total = 0;
    for await (const h of d.values()) {
      if (h.kind !== "file" || h.name.startsWith(".")) continue;
      const short = shortName(h.name);
      const file = await (h as FileSystemFileHandle).getFile();
      if (names.has(short) || total + file.size > CARD_BYTES) {
        skipped.push(h.name);
        continue;
      }
      const data = new Uint8Array(await file.arrayBuffer());
      total += data.length;
      names.set(short, h.name);
      prints.set(h.name, print(data));
      out.push({ name: h.name, data });
    }
    this.names.set(id, names);
    this.prints.set(id, prints);
    this.notes.set(id, skipped.length ? ["{0} files on the card; left off: {1}", String(out.length), skipped.slice(0, 5).join(", ")] : ["{0} files on the card", String(out.length)]);
    this.onChange();
    return out;
  }

  /** Saves what the sketch wrote into the folder. Nothing is deleted. */
  async save(id: string, files: CardFile[]): Promise<void> {
    const d = this.dirs.get(id);
    if (!d || !this.allowed.has(id)) return;
    const names = this.names.get(id) ?? new Map<string, string>();
    const prints = this.prints.get(id) ?? new Map<string, string>();
    const saved: string[] = [];
    try {
      for (const f of files) {
        const name = names.get(shortName(f.name)) ?? f.name;
        const p = print(f.data);
        if (prints.get(name) === p) continue;
        const w = await (await d.getFileHandle(name, { create: true })).createWritable();
        await w.write(f.data as Uint8Array<ArrayBuffer>);
        await w.close();
        prints.set(name, p);
        names.set(shortName(f.name), name);
        saved.push(name);
      }
      this.prints.set(id, prints);
      this.names.set(id, names);
      if (saved.length) this.notes.set(id, ["Saved to the folder: {0}", saved.join(", ")]);
    } catch (err) {
      this.notes.set(id, ["Could not save to the folder: {0}", err instanceof Error ? err.message : String(err)]);
    }
    if (saved.length) this.onChange();
  }
}
