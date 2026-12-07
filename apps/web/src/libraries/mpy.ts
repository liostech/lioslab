// MicroPython Library Manager: IndexedDB shelf + curated LiosLab catalog + official micropython.org/pi/v2 (`mip`) index.

import { MICROPYTHON_CATALOG, MICROPYTHON_CATALOG_MAP, type PythonLib, type PythonLibFile } from "@lioslab/sdk";

const DB_NAME = "lioslab-py-libs";
const STORE = "packages";
const MIP_INDEX_URL = "https://micropython.org/pi/v2/index.json";
const MIP_FILE_BASE = "https://micropython.org/pi/v2/file/";
const MIP_PKG_BASE = "https://micropython.org/pi/v2/package/py/";

export interface InstalledPythonLib extends PythonLib {
  source: "catalog" | "mip" | "custom";
}

export interface FoundPythonLib {
  name: string;
  version: string;
  about: string;
  author: string;
  category: string;
  importLine: string;
  source: "catalog" | "mip";
  files?: PythonLibFile[];
  deps?: string[];
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((ok, bad) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: "name" });
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => bad(r.error);
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((ok, bad) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    req.onsuccess = () => ok(req.result);
    req.onerror = () => bad(req.error);
    tx.oncomplete = () => db.close();
    tx.onabort = () => db.close();
  });
}

export const pyShelf = {
  all: (): Promise<InstalledPythonLib[]> => run("readonly", (s) => s.getAll()),
  put: (lib: InstalledPythonLib): Promise<IDBValidKey> => run("readwrite", (s) => s.put(lib)),
  remove: (name: string): Promise<undefined> => run("readwrite", (s) => s.delete(name)),
};

interface MipPackageIndex {
  packages?: { name: string; version?: string; description?: string; author?: string }[];
}

interface MipPackageJson {
  v?: number;
  version?: string;
  hashes?: [string, string][];
  urls?: [string, string][];
  deps?: [string, string][];
}

export class MicroPythonLibraryClient {
  private mipCache: FoundPythonLib[] | null = null;
  private mipLoading: Promise<FoundPythonLib[]> | null = null;

  /** Search curated offline drivers immediately, plus optional official micropython-lib (`mip`) packages. */
  async search(query: string, includeMip = true): Promise<{ total: number; list: FoundPythonLib[]; mipLoaded: boolean }> {
    const q = query.trim().toLowerCase();
    const curated: FoundPythonLib[] = MICROPYTHON_CATALOG.map((lib) => ({
      name: lib.name,
      version: lib.version,
      about: lib.about,
      author: lib.author,
      category: lib.category,
      importLine: lib.importLine,
      source: "catalog",
      files: lib.files,
      deps: lib.deps,
    }));

    let mip: FoundPythonLib[] = [];
    let mipLoaded = false;
    if (includeMip) {
      try {
        mip = await this.loadMipIndex();
        mipLoaded = true;
      } catch {
        // Offline or blocked CORS: gracefully serve curated catalog only.
      }
    }

    const seen = new Set(curated.map((c) => c.name));
    const all = [...curated, ...mip.filter((m) => !seen.has(m.name))];

    if (!q) {
      return { total: all.length, list: all.slice(0, 60), mipLoaded };
    }
    const terms = q.split(/\s+/).filter(Boolean);
    const scored = all
      .map((item) => {
        const hay = `${item.name} ${item.about} ${item.category} ${item.author}`.toLowerCase();
        if (!terms.every((t) => hay.includes(t))) return null;
        let score = item.source === "catalog" ? 50 : 0;
        if (item.name.toLowerCase() === q) score += 100;
        else if (item.name.toLowerCase().startsWith(q)) score += 60;
        else if (item.name.toLowerCase().includes(q)) score += 30;
        return { item, score };
      })
      .filter((x): x is { item: FoundPythonLib; score: number } => x !== null)
      .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));

    return { total: scored.length, list: scored.slice(0, 60).map((s) => s.item), mipLoaded };
  }

  private async loadMipIndex(): Promise<FoundPythonLib[]> {
    if (this.mipCache) return this.mipCache;
    if (this.mipLoading) return this.mipLoading;
    this.mipLoading = (async () => {
      const res = await fetch(MIP_INDEX_URL, { credentials: "omit", referrerPolicy: "no-referrer" });
      if (!res.ok) throw new Error(`micropython-lib index HTTP ${res.status}`);
      const data = (await res.json()) as MipPackageIndex;
      const list: FoundPythonLib[] = (data.packages ?? [])
        .filter((p) => p && typeof p.name === "string")
        .map((p) => ({
          name: p.name,
          version: p.version || "latest",
          about: p.description || "Official micropython-lib package",
          author: p.author || "MicroPython",
          category: "micropython-lib",
          importLine: `import ${p.name.replace(/-/g, "_")}`,
          source: "mip" as const,
        }));
      this.mipCache = list;
      return list;
    })();
    try {
      return await this.mipLoading;
    } finally {
      this.mipLoading = null;
    }
  }

  /** Fetch a package (and any catalog/mip dependencies) ready for IndexedDB storage. */
  async fetch(pkg: FoundPythonLib, signal?: AbortSignal): Promise<InstalledPythonLib[]> {
    if (pkg.source === "catalog") {
      const out: InstalledPythonLib[] = [];
      const visited = new Set<string>();
      const addCatalog = (name: string) => {
        if (visited.has(name)) return;
        visited.add(name);
        const def = MICROPYTHON_CATALOG_MAP.get(name);
        if (!def) return;
        for (const dep of def.deps ?? []) addCatalog(dep);
        out.push({ ...def, source: "catalog" });
      };
      addCatalog(pkg.name);
      return out;
    }
    return this.fetchMip(pkg.name, pkg.version, signal);
  }

  /** Fetch a package by name/version directly (used for reproducible `libraries.txt` auto-install). */
  async fetchByName(name: string, version?: string, signal?: AbortSignal): Promise<InstalledPythonLib[]> {
    const low = name.trim().toLowerCase();
    const cat = MICROPYTHON_CATALOG.find((c) => c.name.toLowerCase() === low);
    if (cat && (!version || cat.version === version)) {
      return this.fetch({
        name: cat.name,
        version: cat.version,
        about: cat.about,
        author: cat.author,
        category: cat.category,
        importLine: cat.importLine,
        source: "catalog",
        files: cat.files,
        deps: cat.deps,
      }, signal);
    }
    return this.fetchMip(name.trim(), version || "latest", signal);
  }

  private async fetchMip(name: string, version: string, signal?: AbortSignal, seen = new Set<string>()): Promise<InstalledPythonLib[]> {
    if (seen.has(name)) return [];
    seen.add(name);
    const url = `${MIP_PKG_BASE}${encodeURIComponent(name)}/${encodeURIComponent(version || "latest")}.json`;
    const res = await fetch(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const meta = (await res.json()) as MipPackageJson;

    const out: InstalledPythonLib[] = [];
    for (const [depName, depVer] of meta.deps ?? []) {
      const depLibs = await this.fetchMip(depName, depVer || "latest", signal, seen);
      out.push(...depLibs);
    }

    const files: PythonLibFile[] = [];
    for (const [target, hash] of meta.hashes ?? []) {
      if (!target.endsWith(".py")) continue;
      const fileUrl = `${MIP_FILE_BASE}${hash.slice(0, 2)}/${hash}`;
      const r = await fetch(fileUrl, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
      if (!r.ok) throw new Error(`${name}/${target}: HTTP ${r.status}`);
      files.push({ path: target.replace(/^lib\//, ""), text: await r.text() });
    }
    for (const [target, srcUrl] of meta.urls ?? []) {
      if (!target.endsWith(".py")) continue;
      const resolved = srcUrl.startsWith("github:")
        ? `https://raw.githubusercontent.com/${srcUrl.slice(7).replace(/^([^/]+\/[^/]+)\//, "$1/HEAD/")}`
        : srcUrl;
      const r = await fetch(resolved, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
      if (!r.ok) throw new Error(`${name}/${target}: HTTP ${r.status}`);
      files.push({ path: target.replace(/^lib\//, ""), text: await r.text() });
    }
    if (!files.length) throw new Error(`${name}: no .py source files in package`);

    const modGuess = files[0].path.replace(/\/__init__\.py$/, "").replace(/\.py$/, "").replace(/\//g, ".");
    out.push({
      name,
      version: meta.version || version || "latest",
      about: "Installed from official micropython-lib (mip)",
      author: "MicroPython",
      category: "micropython-lib",
      importLine: `import ${modGuess}`,
      files,
      source: "mip",
    });
    return out;
  }
}

/** Build an InstalledPythonLib from a user-uploaded local `.py` file. */
export function customPythonLib(fileName: string, text: string): InstalledPythonLib {
  const clean = fileName.replace(/[^A-Za-z0-9_.-]/g, "_");
  const path = clean.endsWith(".py") ? clean : `${clean}.py`;
  const mod = path.replace(/\.py$/, "");
  return {
    name: mod,
    version: "local",
    about: `Local Python module (${path})`,
    author: "Local",
    category: "Custom",
    importLine: `import ${mod}`,
    files: [{ path, text }],
    source: "custom",
  };
}
