// The archives scripts/build-avr.py makes, and ZIP files of Arduino libraries.

export type Files = Map<string, Uint8Array>;

const MAX_ZIP = 64 << 20;

async function pump(data: Uint8Array, how: "gzip" | "deflate-raw", limit = Infinity): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream(how));
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    chunks.push(r.value);
    size += r.value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error("the ZIP file is too large");
    }
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Some servers unpack a file on the way. */
export async function unzipped(data: Uint8Array): Promise<Uint8Array> {
  return data[0] === 0x1f && data[1] === 0x8b ? pump(data, "gzip") : data;
}

export async function unpack(data: Uint8Array): Promise<Files> {
  const raw = await unzipped(data);
  const length = new DataView(raw.buffer, raw.byteOffset).getUint32(0, true);
  const index = JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + length))) as [string, number][];
  const files: Files = new Map();
  let at = 4 + length;
  for (const [name, size] of index) {
    files.set(name, raw.subarray(at, at + size));
    at += size;
  }
  return files;
}

/** The files of a ZIP archive. */
export async function unzip(data: Uint8Array, want: (name: string) => boolean = () => true): Promise<Files> {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let end = data.length - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a ZIP file");
  const files: Files = new Map();
  let at = v.getUint32(end + 16, true);
  let left = MAX_ZIP;
  for (let n = v.getUint16(end + 10, true); n > 0; n--) {
    if (at + 46 > data.length || v.getUint32(at, true) !== 0x02014b50) throw new Error("the ZIP file is damaged");
    const method = v.getUint16(at + 10, true);
    const packed = v.getUint32(at + 20, true);
    const nameLength = v.getUint16(at + 28, true);
    const name = new TextDecoder().decode(data.subarray(at + 46, at + 46 + nameLength));
    const local = v.getUint32(at + 42, true);
    at += 46 + nameLength + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
    if (name.endsWith("/") || name.split("/").includes("..") || !want(name)) continue;
    if (local + 30 > data.length) throw new Error("the ZIP file is damaged");
    const from = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    const bytes = data.subarray(from, from + packed);
    if (method !== 0 && method !== 8) throw new Error(`${name} is compressed in a way that is not supported`);
    const file = method ? await pump(bytes, "deflate-raw", left) : bytes.slice();
    left -= file.length;
    if (left < 0) throw new Error("the ZIP file is too large");
    files.set(name, file);
  }
  return files;
}

export interface Library {
  name: string;
  version: string;
  about: string;
  headers: string[];
  files: Files;
}

/** An Arduino library in a ZIP file, as downloaded from GitHub or the library index. */
export async function readLibrary(zip: Uint8Array): Promise<Library> {
  // Examples and pictures are most of some libraries.
  const all = await unzip(zip, (n) => /\.(h|hpp|c|cpp|S|inc|tpp)$|(^|\/)library\.properties$/.test(n) && !/^[^/]+\/(examples?|extras|docs?|tests?)\//i.test(n));
  const depth = (n: string) => n.split("/").length;
  const props = [...all.keys()].filter((n) => n.split("/").at(-1) === "library.properties").sort((a, b) => depth(a) - depth(b))[0];
  let root = "";
  if (props !== undefined) root = props.slice(0, -"library.properties".length);
  else {
    // Old libraries have no description; their header is near the top.
    const header = [...all.keys()].filter((n) => /\.h(pp)?$/.test(n)).sort((a, b) => depth(a) - depth(b))[0];
    if (header === undefined) throw new Error("there is no Arduino library in this ZIP file");
    root = header.slice(0, header.lastIndexOf("/") + 1);
  }
  const text = props === undefined ? "" : new TextDecoder().decode(all.get(props));
  const get = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(text)?.[1].trim() ?? "";
  const deep = [...all.keys()].some((n) => n.startsWith(`${root}src/`));
  const base = deep ? `${root}src/` : root;
  const files: Files = new Map();
  for (const [n, d] of all) {
    if (!n.startsWith(base) || !/\.(h|hpp|c|cpp|S|inc|tpp)$/.test(n)) continue;
    const rel = n.slice(base.length);
    if (/^(examples?|extras|tests?)\//i.test(rel)) continue;
    // Only the top and utility/ are compiled in the old layout.
    if (!deep && rel.includes("/") && !rel.startsWith("utility/") && !/\.(h|hpp|inc|tpp)$/.test(rel)) continue;
    files.set(rel, d);
  }
  const headers = [...files.keys()].filter((n) => !n.includes("/") && /\.h(pp)?$/.test(n)).sort();
  if (!headers.length) throw new Error("there is no Arduino library in this ZIP file");
  const name = get("name") || root.replace(/\/$/, "").split("/").at(-1)?.replace(/-(master|main|v?\d[\d.]*)$/, "") || headers[0].replace(/\.h(pp)?$/, "");
  return { name, version: get("version"), about: get("sentence"), headers, files };
}
