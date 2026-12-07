// Persistent multi-board cache for the in-browser PlatformIO compiler:
// 1. Recipe cache: `(board, imageBuilt, shape) -> Recipe` — skips 60–70s `pio run` across reloads & board switches.
// 2. Binary artifact cache: `(board, imageBuilt, exactContentHash) -> { image, log, problems }` — <10ms instant re-runs.
// Backed by IndexedDB in the browser, with an automatic in-memory LRU fallback for private mode & Node tests.

import type { Problem } from "../avr/build.ts";
import type { Recipe } from "./recipe.ts";

export interface CachedArtifact {
  image: Uint8Array;
  log: string;
  problems: Problem[];
}

export interface PioCacheStore {
  getRecipe(key: string): Promise<Recipe | null>;
  putRecipe(key: string, recipe: Recipe): Promise<void>;
  deleteRecipe(key: string): Promise<void>;
  getArtifact(key: string): Promise<CachedArtifact | null>;
  putArtifact(key: string, artifact: CachedArtifact): Promise<void>;
  clear(): Promise<void>;
  stats(): Promise<{ recipes: number; artifacts: number; artifactBytes: number }>;
}

const MAX_RECIPES = 200;
const MAX_ARTIFACT_BYTES = 32 << 20; // 32 MB LRU cap (~30 ESP32 binaries)

/** Fast deterministic 128-bit content hash (dual independent 64-bit FNV-1a/Murmur-mix) as 32-char hex. */
export function hashBytes(chunks: Iterable<Uint8Array | string>): string {
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  const p1 = 0x100000001b3n;
  const p2 = 0x100000001b5n;
  const mask = 0xffff_ffff_ffff_ffffn;
  const enc = new TextEncoder();

  for (const raw of chunks) {
    const data = typeof raw === "string" ? enc.encode(raw) : raw;
    // Mix chunk length delimiter so ["ab","c"] !== ["a","bc"]
    const len = BigInt(data.length);
    h1 = ((h1 ^ len) * p1) & mask;
    h2 = ((h2 ^ (len + 0x9e3779b9n)) * p2) & mask;
    for (let i = 0; i < data.length; i++) {
      const b = BigInt(data[i]);
      h1 = ((h1 ^ b) * p1) & mask;
      h2 = (((h2 << 7n) | (h2 >> 57n)) ^ b) * p2 & mask;
    }
  }
  return h1.toString(16).padStart(16, "0") + h2.toString(16).padStart(16, "0");
}

/** Cache key for a compiled firmware image: changes on ANY byte change in any source, header, library, board, or toolchain. */
export function artifactKey(board: string, built: number, project: Map<string, Uint8Array>): string {
  const parts: (string | Uint8Array)[] = ["art:v1", board, String(built)];
  const names = [...project.keys()].sort();
  for (const name of names) {
    parts.push(name, project.get(name)!);
  }
  return `${board}:${built}:${hashBytes(parts)}`;
}

/** Cache key for a learned build recipe (board + squashfs version + include/file shape). */
export function recipeKey(board: string, built: number, shape: string): string {
  return `${board}:${built}:${hashBytes(["rec:v1", board, String(built), shape])}`;
}

/** Hash of a single C/C++ translation unit + all local project headers + its exact compiler command. */
export function objectHash(sourcePath: string, compileCmd: string, project: Map<string, Uint8Array>): string {
  const parts: (string | Uint8Array)[] = ["obj:v1", sourcePath, compileCmd];
  const src = project.get(sourcePath);
  if (src) parts.push(src);
  // Any local header edit invalidates every translation unit safely.
  const headers = [...project.keys()]
    .filter((p) => p.startsWith("src/") && /\.(h|hh|hpp|hxx|inc)$/i.test(p))
    .sort();
  for (const h of headers) {
    parts.push(h, project.get(h)!);
  }
  return hashBytes(parts);
}

/** In-memory LRU cache (used in tests and as fallback when IndexedDB is unavailable). */
export class MemoryPioCache implements PioCacheStore {
  private readonly recipes = new Map<string, { recipe: Recipe; usedAt: number }>();
  private readonly artifacts = new Map<string, { artifact: CachedArtifact; size: number; usedAt: number }>();
  private totalBytes = 0;
  private readonly maxRecipes: number;
  private readonly maxArtifactBytes: number;
  private tick = 0;

  constructor(opts: { maxRecipes?: number; maxArtifactBytes?: number } = {}) {
    this.maxRecipes = opts.maxRecipes ?? MAX_RECIPES;
    this.maxArtifactBytes = opts.maxArtifactBytes ?? MAX_ARTIFACT_BYTES;
  }

  async getRecipe(key: string): Promise<Recipe | null> {
    const entry = this.recipes.get(key);
    if (!entry) return null;
    entry.usedAt = ++this.tick;
    return entry.recipe;
  }

  async putRecipe(key: string, recipe: Recipe): Promise<void> {
    this.recipes.set(key, { recipe, usedAt: ++this.tick });
    while (this.recipes.size > this.maxRecipes) {
      let oldestKey: string | null = null;
      let oldestTick = Infinity;
      for (const [k, v] of this.recipes) {
        if (v.usedAt < oldestTick) {
          oldestTick = v.usedAt;
          oldestKey = k;
        }
      }
      if (oldestKey) this.recipes.delete(oldestKey);
      else break;
    }
  }

  async deleteRecipe(key: string): Promise<void> {
    this.recipes.delete(key);
  }

  async getArtifact(key: string): Promise<CachedArtifact | null> {
    const entry = this.artifacts.get(key);
    if (!entry) return null;
    entry.usedAt = ++this.tick;
    return {
      image: new Uint8Array(entry.artifact.image),
      log: entry.artifact.log,
      problems: entry.artifact.problems.map((p) => ({ ...p })),
    };
  }

  async putArtifact(key: string, artifact: CachedArtifact): Promise<void> {
    const size = artifact.image.byteLength;
    if (size > this.maxArtifactBytes) return;
    const prev = this.artifacts.get(key);
    if (prev) this.totalBytes -= prev.size;
    this.artifacts.set(key, {
      artifact: {
        image: new Uint8Array(artifact.image),
        log: artifact.log,
        problems: artifact.problems.map((p) => ({ ...p })),
      },
      size,
      usedAt: ++this.tick,
    });
    this.totalBytes += size;
    while (this.totalBytes > this.maxArtifactBytes && this.artifacts.size > 1) {
      let oldestKey: string | null = null;
      let oldestTick = Infinity;
      for (const [k, v] of this.artifacts) {
        if (k !== key && v.usedAt < oldestTick) {
          oldestTick = v.usedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      this.totalBytes -= this.artifacts.get(oldestKey)!.size;
      this.artifacts.delete(oldestKey);
    }
  }

  async clear(): Promise<void> {
    this.recipes.clear();
    this.artifacts.clear();
    this.totalBytes = 0;
  }

  async stats(): Promise<{ recipes: number; artifacts: number; artifactBytes: number }> {
    return { recipes: this.recipes.size, artifacts: this.artifacts.size, artifactBytes: this.totalBytes };
  }
}

interface StoredRecipeRow {
  key: string;
  recipe: Recipe;
  usedAt: number;
}

interface StoredArtifactRow {
  key: string;
  image: Uint8Array;
  log: string;
  problems: Problem[];
  size: number;
  usedAt: number;
}

/** IndexedDB-backed persistent cache for the browser, falling back cleanly to MemoryPioCache on failure. */
export class IndexedDbPioCache implements PioCacheStore {
  private readonly dbName: string;
  private readonly fallback = new MemoryPioCache();
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  constructor(dbName = "lioslab-pio-cache-v1") {
    this.dbName = dbName;
  }

  private open(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
        try {
          const req = indexedDB.open(this.dbName, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains("recipes")) {
              const s = db.createObjectStore("recipes", { keyPath: "key" });
              s.createIndex("usedAt", "usedAt");
            }
            if (!db.objectStoreNames.contains("artifacts")) {
              const s = db.createObjectStore("artifacts", { keyPath: "key" });
              s.createIndex("usedAt", "usedAt");
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return this.dbPromise;
  }

  private async run<T>(storeName: "recipes" | "artifacts", mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
    const db = await this.open();
    if (!db) return null;
    return new Promise<T | null>((resolve) => {
      try {
        const tx = db.transaction(storeName, mode);
        const req = fn(tx.objectStore(storeName));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async getRecipe(key: string): Promise<Recipe | null> {
    const mem = await this.fallback.getRecipe(key);
    if (mem) return mem;
    const row = await this.run<StoredRecipeRow | undefined>("recipes", "readonly", (s) => s.get(key));
    if (!row?.recipe) return null;
    await this.fallback.putRecipe(key, row.recipe);
    void this.run("recipes", "readwrite", (s) => s.put({ ...row, usedAt: Date.now() }));
    return row.recipe;
  }

  async putRecipe(key: string, recipe: Recipe): Promise<void> {
    await this.fallback.putRecipe(key, recipe);
    const db = await this.open();
    if (!db) return;
    await this.run("recipes", "readwrite", (s) => s.put({ key, recipe, usedAt: Date.now() } satisfies StoredRecipeRow));
    await this.pruneRecipes(db);
  }

  async deleteRecipe(key: string): Promise<void> {
    await this.fallback.deleteRecipe(key);
    await this.run("recipes", "readwrite", (s) => s.delete(key));
  }

  async getArtifact(key: string): Promise<CachedArtifact | null> {
    const mem = await this.fallback.getArtifact(key);
    if (mem) return mem;
    const row = await this.run<StoredArtifactRow | undefined>("artifacts", "readonly", (s) => s.get(key));
    if (!row?.image) return null;
    const image = row.image instanceof Uint8Array ? row.image : new Uint8Array(row.image);
    const art: CachedArtifact = { image, log: row.log ?? "", problems: Array.isArray(row.problems) ? row.problems : [] };
    await this.fallback.putArtifact(key, art);
    void this.run("artifacts", "readwrite", (s) => s.put({ ...row, usedAt: Date.now() }));
    return art;
  }

  async putArtifact(key: string, artifact: CachedArtifact): Promise<void> {
    await this.fallback.putArtifact(key, artifact);
    if (artifact.image.byteLength > MAX_ARTIFACT_BYTES) return;
    const db = await this.open();
    if (!db) return;
    const row: StoredArtifactRow = {
      key,
      image: new Uint8Array(artifact.image),
      log: artifact.log,
      problems: artifact.problems,
      size: artifact.image.byteLength,
      usedAt: Date.now(),
    };
    await this.run("artifacts", "readwrite", (s) => s.put(row));
    await this.pruneArtifacts(db);
  }

  async clear(): Promise<void> {
    await this.fallback.clear();
    await this.run("recipes", "readwrite", (s) => s.clear());
    await this.run("artifacts", "readwrite", (s) => s.clear());
  }

  async stats(): Promise<{ recipes: number; artifacts: number; artifactBytes: number }> {
    const db = await this.open();
    if (!db) return this.fallback.stats();
    const recs = (await this.run<StoredRecipeRow[]>("recipes", "readonly", (s) => s.getAll())) ?? [];
    const arts = (await this.run<StoredArtifactRow[]>("artifacts", "readonly", (s) => s.getAll())) ?? [];
    return {
      recipes: recs.length,
      artifacts: arts.length,
      artifactBytes: arts.reduce((sum, a) => sum + (a.size ?? a.image?.byteLength ?? 0), 0),
    };
  }

  private async pruneRecipes(db: IDBDatabase): Promise<void> {
    const all = (await this.run<StoredRecipeRow[]>("recipes", "readonly", (s) => s.getAll())) ?? [];
    if (all.length <= MAX_RECIPES) return;
    all.sort((a, b) => a.usedAt - b.usedAt);
    const drop = all.slice(0, all.length - MAX_RECIPES);
    const tx = db.transaction("recipes", "readwrite");
    const store = tx.objectStore("recipes");
    for (const row of drop) store.delete(row.key);
  }

  private async pruneArtifacts(db: IDBDatabase): Promise<void> {
    const all = (await this.run<StoredArtifactRow[]>("artifacts", "readonly", (s) => s.getAll())) ?? [];
    let total = all.reduce((sum, a) => sum + (a.size ?? 0), 0);
    if (total <= MAX_ARTIFACT_BYTES) return;
    all.sort((a, b) => a.usedAt - b.usedAt);
    const tx = db.transaction("artifacts", "readwrite");
    const store = tx.objectStore("artifacts");
    for (const row of all) {
      if (total <= MAX_ARTIFACT_BYTES) break;
      store.delete(row.key);
      total -= row.size ?? 0;
    }
  }
}

export function defaultPioCache(): PioCacheStore {
  return typeof indexedDB !== "undefined" ? new IndexedDbPioCache() : new MemoryPioCache();
}
