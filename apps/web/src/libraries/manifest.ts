// Reproducible per-project `libraries.txt` manifest (compatible with Wokwi's libraries.txt format).
// Supports Arduino Library Manager specs (`ArduinoJson@7.2.0`, `Adafruit SSD1306`)
// as well as MicroPython packages (`ssd1306`, `umqtt.simple`, or explicit `py:` / `mip:` prefix).

export const LIBRARIES_FILE = "libraries.txt";

export interface LibrarySpec {
  /** Library or package name (trimmed). */
  name: string;
  /** Optional exact pinned version (e.g. "7.2.0"). */
  version?: string;
  /** "py" when explicitly prefixed with `py:` or `mip:`; otherwise "auto" (matches active mode). */
  kind: "auto" | "py";
  /** Original non-comment line text. */
  raw: string;
}

export interface LibraryLike {
  name: string;
  version?: string;
}

export function isLibrariesFile(name: string): boolean {
  return name.toLowerCase() === LIBRARIES_FILE;
}

/** Remove non-code manifest/doc files (such as `libraries.txt`, `README.md`, `*.json`) before passing sources to compilers. */
export function filterCodeFiles<T extends { name: string }>(files: readonly T[]): T[] {
  return files.filter((f) => {
    const low = f.name.toLowerCase();
    return !isLibrariesFile(low) && !low.endsWith(".md") && !low.endsWith(".txt") && !low.endsWith(".json");
  });
}

export function findManifestFile<T extends { name: string; text: string }>(files: readonly T[]): T | undefined {
  return files.find((f) => isLibrariesFile(f.name));
}

/** Strip `# ...` comments while keeping `#` inside quotes unused (plain text manifest). */
function stripComment(line: string): string {
  const hash = line.indexOf("#");
  return (hash >= 0 ? line.slice(0, hash) : line).trim();
}

/** Parse one non-empty manifest line into a LibrarySpec, or null if comment/blank. */
export function parseLibraryLine(line: string): LibrarySpec | null {
  const clean = stripComment(line);
  if (!clean) return null;

  let kind: "auto" | "py" = "auto";
  let body = clean;
  const prefix = /^(py|python|mip):\s*(.+)$/i.exec(body);
  if (prefix) {
    kind = "py";
    body = prefix[2].trim();
  }
  if (!body) return null;

  let name = body;
  let version: string | undefined;

  // Match `Name@1.2.3` or `Name==1.2.3` (also allowing optional spaces around `@` or `==`).
  const verMatch = /^(.+?)\s*(?:@|==)\s*([^\s@=]+)$/.exec(body);
  if (verMatch) {
    name = verMatch[1].trim();
    const v = verMatch[2].trim().replace(/^v(?=\d)/i, "");
    if (v && v.toLowerCase() !== "latest") version = v;
  }

  if (!name) return null;
  return { name, ...(version ? { version } : {}), kind, raw: clean };
}

/**
 * Parse a `libraries.txt` document into deduplicated LibrarySpecs.
 * If the same library appears multiple times, the later line wins (like overrides).
 */
export function parseLibrariesTxt(text: string): LibrarySpec[] {
  const byKey = new Map<string, LibrarySpec>();
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const spec = parseLibraryLine(line);
    if (!spec) continue;
    const key = `${spec.kind}:${spec.name.toLowerCase()}`;
    if (byKey.has(key)) byKey.delete(key);
    byKey.set(key, spec);
  }
  return [...byKey.values()];
}

export function formatLibrarySpec(spec: { name: string; version?: string; kind?: "auto" | "py" }): string {
  const prefix = spec.kind === "py" ? "py:" : "";
  const v = spec.version?.trim();
  const pin = v && v.toLowerCase() !== "latest" && v.toLowerCase() !== "local" ? `@${v}` : "";
  return `${prefix}${spec.name.trim()}${pin}`;
}

export const DEFAULT_MANIFEST_HEADER = "# Libraries used by this project (auto-installed on Run)\n";

/**
 * Add or update a library entry in `libraries.txt`, preserving comments and unrelated lines.
 */
export function upsertLibraryInManifest(
  text: string,
  spec: { name: string; version?: string; kind?: "auto" | "py" },
): string {
  const targetKey = spec.name.trim().toLowerCase();
  const formatted = formatLibrarySpec(spec);
  if (!text.trim()) {
    return `${DEFAULT_MANIFEST_HEADER}${formatted}\n`;
  }
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  // Drop a single trailing empty element caused by final newline, re-added at the end.
  const hadTrailingNewline = lines.length > 0 && lines[lines.length - 1] === "";
  if (hadTrailingNewline) lines.pop();

  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseLibraryLine(lines[i]);
    if (parsed && parsed.name.toLowerCase() === targetKey && (parsed.kind === (spec.kind ?? "auto") || parsed.kind === "auto" || spec.kind === "auto")) {
      const hash = lines[i].indexOf("#");
      const trailingComment = hash >= 0 ? ` ${lines[i].slice(hash).trim()}` : "";
      lines[i] = `${formatted}${trailingComment}`;
      replaced = true;
      break;
    }
  }
  if (!replaced) lines.push(formatted);
  return `${lines.join("\n")}\n`;
}

/** Append an informational comment for local-only custom libraries (ZIP or uploaded `.py`). */
export function noteLocalLibraryInManifest(text: string, name: string): string {
  const marker = `# custom (local): ${name.trim()}`;
  const normalized = text.replace(/\r\n?/g, "\n");
  if (normalized.toLowerCase().includes(marker.toLowerCase())) return text;
  if (!normalized.trim()) return `${DEFAULT_MANIFEST_HEADER}${marker}\n`;
  return `${normalized.replace(/\n*$/, "\n")}${marker}\n`;
}

/** Remove a library entry from `libraries.txt` while keeping comments and other entries intact. */
export function removeLibraryFromManifest(text: string, name: string): string {
  const target = name.trim().toLowerCase();
  const normalized = text.replace(/\r\n?/g, "\n");
  const kept = normalized.split("\n").filter((line) => {
    const parsed = parseLibraryLine(line);
    return !parsed || parsed.name.toLowerCase() !== target;
  });
  const joined = kept.join("\n").replace(/\n+$/, "");
  return joined ? `${joined}\n` : "";
}

/**
 * Determine which Arduino C++ libraries declared in `libraries.txt` still need to be installed.
 * - Ignores explicit `py:` / `mip:` lines.
 * - If a spec pins `@version`, requires an exact match in `installed` (or `builtIn`).
 * - If unpinned, any installed or built-in library with matching name (case-insensitive) satisfies it.
 */
export function missingArduinoSpecs(
  specs: readonly LibrarySpec[],
  installed: readonly LibraryLike[],
  builtIn: readonly LibraryLike[] = [],
): LibrarySpec[] {
  const out: LibrarySpec[] = [];
  for (const spec of specs) {
    if (spec.kind === "py") continue;
    const key = spec.name.toLowerCase();
    const ownHit = installed.find((l) => l.name.toLowerCase() === key);
    const builtHit = builtIn.find((l) => l.name.toLowerCase() === key);
    if (spec.version) {
      if (ownHit?.version === spec.version) continue;
      if (!ownHit && builtHit?.version === spec.version) continue;
      out.push(spec);
    } else {
      if (ownHit || builtHit) continue;
      out.push(spec);
    }
  }
  return out;
}

/** Extract top-level module names imported in Python code (`import foo`, `from foo.bar import baz`). */
export function pythonImports(text: string): string[] {
  const mods = new Set<string>();
  for (const m of text.matchAll(/^[ \t]*import[ \t]+([^\n#]+)/gm)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/)[0]?.trim().split(".")[0];
      if (name) mods.add(name);
    }
  }
  for (const m of text.matchAll(/^[ \t]*from[ \t]+([A-Za-z_][\w.]*)[ \t]+import\b/gm)) {
    const name = m[1].split(".")[0];
    if (name) mods.add(name);
  }
  return [...mods];
}

/** Filter installed MicroPython packages to only those used by a specific board's `.py` files or `libraries.txt`. */
export function usedPythonPackages<T extends { name: string; files: readonly { path: string }[] }>(
  files: readonly { name: string; text: string }[],
  installed: readonly T[],
): T[] {
  const manifest = findManifestFile(files);
  const manifestNames = new Set(
    (manifest ? parseLibrariesTxt(manifest.text) : []).map((s) => s.name.toLowerCase()),
  );
  const imported = new Set<string>();
  for (const f of files) {
    if (!f.name.endsWith(".py")) continue;
    for (const mod of pythonImports(f.text)) imported.add(mod.toLowerCase());
  }
  return installed.filter((pkg) => {
    if (manifestNames.has(pkg.name.toLowerCase())) return true;
    const normName = pkg.name.toLowerCase().replace(/-/g, "_").split(".")[0];
    if (imported.has(normName)) return true;
    return pkg.files.some((pf) => {
      const top = pf.path.replace(/^lib\//, "").replace(/\.py$/, "").split("/")[0]?.toLowerCase();
      return !!top && imported.has(top);
    });
  });
}

/**
 * Determine which MicroPython packages declared in `libraries.txt` need installing.
 * - Includes both bare (`kind: "auto"`) and `py:`/`mip:` (`kind: "py"`) entries.
 * - Curated catalog packages already bundled in `catalog` satisfy unpinned entries without network access.
 */
export function missingPythonSpecs(
  specs: readonly LibrarySpec[],
  installed: readonly LibraryLike[],
  catalog: readonly LibraryLike[] = [],
): LibrarySpec[] {
  const out: LibrarySpec[] = [];
  for (const spec of specs) {
    const key = spec.name.toLowerCase();
    const ownHit = installed.find((l) => l.name.toLowerCase() === key);
    const catHit = catalog.find((l) => l.name.toLowerCase() === key);
    if (ownHit && (!spec.version || ownHit.version === spec.version)) continue;
    if (catHit && (!spec.version || catHit.version === spec.version)) continue;
    out.push(spec);
  }
  return out;
}
