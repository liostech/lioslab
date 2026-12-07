// The index of Arduino libraries, the one `arduino-cli lib search` uses: read,
// searched and resolved. Runs in a worker; see client.ts.

export const INDEX_URL = "https://downloads.arduino.cc/libraries/library_index.json.gz";
const HOST = "https://downloads.arduino.cc/";

export interface Dependency {
  name: string;
  version?: string;
}

export interface Release {
  version: string;
  url: string;
  size: number;
  sha256: string;
  needs: Dependency[];
}

export interface Entry {
  name: string;
  about: string;
  author: string;
  website: string;
  category: string;
  architectures: string[];
  types: string[];
  headers: string[];
  /** How many libraries need this one. */
  needed: number;
  /** Newest first. */
  releases: Release[];
}

/** What the page is shown of a library. */
export type Found = Omit<Entry, "releases"> & { versions: string[]; size: number; fits: boolean };

interface Raw {
  name: string;
  version: string;
  author?: string;
  sentence?: string;
  website?: string;
  category?: string;
  architectures?: string[];
  types?: string[];
  url: string;
  size: number;
  checksum: string;
  providesIncludes?: string[];
  dependencies?: Dependency[];
}

/** Positive when `a` is newer. Releases come after their previews. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => {
    const [main, ...pre] = v.replace(/\+.*$/, "").split("-");
    return { main: main.split(".").map((n) => parseInt(n, 10) || 0), pre: pre.join("-") };
  });
  for (let i = 0; i < Math.max(x.main.length, y.main.length); i++) {
    const d = (x.main[i] ?? 0) - (y.main[i] ?? 0);
    if (d) return d;
  }
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  return x.pre.localeCompare(y.pre, "en", { numeric: true });
}

/** Whether a version is one of those asked for, as in `>=1.2.0 && <2.0.0`. What cannot be read allows any. */
export function allows(wanted: string | undefined, version: string): boolean {
  if (!wanted) return true;
  return wanted.split("||").some((any) => any.split("&&").every((one) => {
    const m = /^[\s(]*(!?)\s*(>=|<=|>|<|=|\^|~)?\s*(\d[\w.+-]*)[\s)]*$/.exec(one);
    if (!m) return true;
    const [, not, op = "=", v] = m;
    const d = compareVersions(version, v);
    const [major, minor] = v.split(".").map((n) => parseInt(n, 10) || 0);
    const [ma, mi] = version.split(".").map((n) => parseInt(n, 10) || 0);
    const ok = op === ">=" ? d >= 0 : op === "<=" ? d <= 0 : op === ">" ? d > 0 : op === "<" ? d < 0 : op === "=" ? d === 0 : d >= 0 && ma === major && (op === "^" ? major > 0 || mi === minor : mi === minor);
    return not ? !ok : ok;
  }));
}

export class LibraryIndex {
  private readonly byName = new Map<string, Entry>();

  constructor(raw: { libraries?: Raw[] }) {
    const newest = new Map<string, Raw>();
    for (const r of raw.libraries ?? []) {
      if (typeof r.name !== "string" || typeof r.version !== "string" || typeof r.url !== "string") continue;
      const url = r.url.replace(/^http:/, "https:");
      const sha = /^SHA-256:([0-9a-f]{64})$/i.exec(r.checksum ?? "")?.[1];
      if (!url.startsWith(HOST) || !sha) continue;
      let e = this.byName.get(r.name);
      if (!e) this.byName.set(r.name, (e = { name: r.name, about: "", author: "", website: "", category: "", architectures: [], types: [], headers: [], needed: 0, releases: [] }));
      e.releases.push({ version: r.version, url, size: r.size, sha256: sha.toLowerCase(), needs: (r.dependencies ?? []).map(({ name, version }) => ({ name, version })) });
      const n = newest.get(r.name);
      if (!n || compareVersions(r.version, n.version) > 0) newest.set(r.name, r);
    }
    for (const [name, r] of newest) {
      const e = this.byName.get(name)!;
      e.about = r.sentence ?? "";
      e.author = (r.author ?? "").replace(/\s*<[^>]*>/g, "");
      e.website = /^https?:\/\//.test(r.website ?? "") ? r.website! : "";
      e.category = r.category ?? "";
      e.architectures = r.architectures?.length ? r.architectures : ["*"];
      e.types = r.types ?? [];
      e.headers = r.providesIncludes ?? [];
      e.releases.sort((a, b) => compareVersions(b.version, a.version));
      for (const d of e.releases[0].needs) {
        const t = this.byName.get(d.name);
        if (t) t.needed++;
      }
    }
  }

  get size(): number {
    return this.byName.size;
  }

  private found(e: Entry, archs: string[]): Found {
    const { releases, ...rest } = e;
    return { ...rest, versions: releases.map((r) => r.version), size: releases[0].size, fits: !archs.length || e.architectures.some((a) => a === "*" || archs.includes(a.trim())) };
  }

  /** The best matches of all words; `archs` are the names a board goes by, and `all` takes libraries for others too. */
  search(query: string, archs: string[], all = false, limit = 40): { total: number; list: Found[] } {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const whole = words.join(" ");
    const bare = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const hits: { f: Entry; score: number }[] = [];
    for (const e of this.byName.values()) {
      if (e.types.includes("Retired")) continue;
      const name = e.name.toLowerCase();
      const headers = e.headers.map((x) => x.toLowerCase());
      let score = 0;
      const inAll = words.every((w) => {
        const s = name.split(/[^a-z0-9]+/).includes(w) ? 30 : name.includes(w) ? 20 : headers.some((x) => x.includes(w)) ? 14 : e.about.toLowerCase().includes(w) ? 6 : e.author.toLowerCase().includes(w) ? 5 : e.category.toLowerCase().includes(w) ? 2 : 0;
        score += s;
        return s > 0;
      });
      if (!inAll) continue;
      if (whole) {
        if (name === whole || bare(name) === bare(whole)) score += 120;
        else if (headers.includes(whole) || headers.includes(`${bare(whole)}.h`)) score += 70;
        else if (name.startsWith(whole)) score += 15;
      }
      // Well-known ones first: many libraries build on them.
      score += 12 * Math.log2(1 + e.needed) + (e.types.includes("Arduino") ? 15 : e.types.includes("Recommended") ? 12 : 0) + Math.min(6, e.releases.length / 3);
      hits.push({ f: e, score });
    }
    hits.sort((a, b) => b.score - a.score || a.f.name.localeCompare(b.f.name));
    const list = hits.map((x) => this.found(x.f, archs)).filter((f) => all || f.fits);
    return { total: list.length, list: list.slice(0, limit) };
  }

  private findEntry(name: string): Entry | undefined {
    const exact = this.byName.get(name);
    if (exact) return exact;
    const low = name.toLowerCase();
    for (const e of this.byName.values()) {
      if (e.name.toLowerCase() === low) return e;
    }
    return undefined;
  }

  /** The release and those it needs, without what is there already. Those needed come first. */
  plan(name: string, version: string | undefined, have: string[]): { list: (Release & { name: string })[]; missing: string[] } {
    const list: (Release & { name: string })[] = [];
    const missing: string[] = [];
    const rootEntry = this.findEntry(name);
    const canonicalRoot = rootEntry?.name ?? name;
    const rootLower = canonicalRoot.toLowerCase();
    const seen = new Set(have.filter((n) => n.toLowerCase() !== rootLower).map((n) => n.toLowerCase()));
    const add = (n: string, wanted: string | undefined) => {
      const e = this.findEntry(n);
      const canonical = e?.name ?? n;
      const key = canonical.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const fit = e?.releases.filter((r) => allows(wanted, r.version));
      const r = fit?.find((x) => !x.version.includes("-")) ?? fit?.[0];
      if (!r) return void missing.push(canonical);
      for (const d of r.needs) add(d.name, d.version);
      list.push({ ...r, name: canonical });
    };
    add(canonicalRoot, version && `=${version}`);
    return { list, missing };
  }
}
