// Shared project links, usage stats, and stateless URL compression codec.
// Pure Web-standard APIs (crypto.subtle, CompressionStream) — works in Cloudflare Workers,
// modern browsers, and Node.js 22+ with zero external dependencies.

export interface ShareSummary {
  boards: string[];
  parts: number;
  wires: number;
  files: number;
  hasCustomCode: boolean;
}

export interface ShareStats {
  id: string;
  title: string;
  description: string;
  boards: string[];
  parts: number;
  wires: number;
  files: number;
  hasCustomCode: boolean;
  views: number;
  createdAt: number;
  lastViewedAt: number | null;
}

export interface ShareRecord {
  version: 1;
  id: string;
  title: string;
  description: string;
  createdAt: number;
  summary: ShareSummary;
  payload: Record<string, unknown>;
}

export interface ShareListResponse {
  totalShares: number;
  totalViews: number;
  items: (ShareStats & { url: string })[];
}

export interface ShareBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  list?(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{ objects: { key: string; uploaded?: Date }[]; truncated?: boolean; cursor?: string }>;
}

const MAX_SHARE_BYTES = 512 * 1024;
const SHARE_ID_RE = /^[a-z0-9]{6,24}$/;
const SHARE_PREFIX = "shares/";
const STATS_PREFIX = "shares-stats/";
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_POSTS = 20;
const ipHits = new Map<string, number[]>();

function rateLimited(req: Request, now: number): boolean {
  const ip = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "";
  if (!ip) return false;
  const recent = (ipHits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_POSTS) {
    ipHits.set(ip, recent);
    return true;
  }
  recent.push(now);
  ipHits.set(ip, recent);
  if (ipHits.size > 1000) {
    for (const [k, v] of ipHits) if (!v.some((t) => now - t < RATE_WINDOW_MS)) ipHits.delete(k);
  }
  return false;
}

export interface HandleShareOptions {
  basePath?: string;
  /** Explicitly allow `GET /api/shares` global listing (e.g. verified admin session). */
  allowList?: boolean;
  /** Optional shared secret checked on `x-share-admin-key` header or `?key=` query param for `GET /api/shares`. */
  adminKey?: string;
}

function cleanText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return v.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Extract compact metadata summary from a raw `.lioslab.json` payload. */
export function summarizeSharePayload(payload: Record<string, unknown>): ShareSummary {
  const boards: string[] = [];
  if (Array.isArray(payload.boards) && payload.boards.length) {
    for (const b of payload.boards) {
      if (b && typeof b === "object" && typeof (b as { board?: unknown }).board === "string") {
        boards.push((b as { board: string }).board);
      }
    }
  } else if (typeof payload.board === "string" && payload.board) {
    boards.push(payload.board);
  }

  const parts = Array.isArray(payload.parts) ? payload.parts.length : 0;
  const wires = Array.isArray(payload.wires) ? payload.wires.length : 0;

  let files = 0;
  if (payload.filesByBoard && typeof payload.filesByBoard === "object" && !Array.isArray(payload.filesByBoard)) {
    for (const arr of Object.values(payload.filesByBoard as Record<string, unknown>)) {
      if (Array.isArray(arr)) files += arr.length;
    }
  } else if (Array.isArray(payload.files)) {
    files = payload.files.length;
  }

  let hasCustomCode = false;
  if (Array.isArray(payload.customParts)) {
    for (const cp of payload.customParts) {
      if (cp && typeof cp === "object" && typeof (cp as { code?: unknown }).code === "string" && (cp as { code: string }).code.trim()) {
        hasCustomCode = true;
        break;
      }
    }
  }

  return { boards, parts, wires, files, hasCustomCode };
}

/** Validate basic structure of a shared project payload before persisting. */
export function validateSharePayload(payload: unknown): payload is Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const p = payload as Record<string, unknown>;
  const hasBoard = typeof p.board === "string" && p.board.length > 0 && p.board.length <= 64;
  const hasBoards = Array.isArray(p.boards) && p.boards.length > 0 && p.boards.length <= 8;
  if (!hasBoard && !hasBoards) return false;
  if (p.parts !== undefined && !Array.isArray(p.parts)) return false;
  if (p.wires !== undefined && !Array.isArray(p.wires)) return false;
  return true;
}

/** Deterministic 10-character base36 content ID derived from SHA-256. */
export async function computeShareId(canonicalJson: string): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let n = 0n;
  for (let i = 0; i < 8; i++) n = (n << 8n) | BigInt(digest[i]);
  return n.toString(36).padStart(10, "0").slice(0, 10);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function jsonResponse(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function defaultTitle(summary: ShareSummary): string {
  if (!summary.boards.length) return "Proyek lioslab";
  if (summary.boards.length === 1) return `${summary.boards[0].toUpperCase()} circuit`;
  return `${summary.boards.map((b) => b.toUpperCase()).join(" + ")} (${summary.boards.length} boards)`;
}

function shareUrl(origin: string, id: string, basePath = "/s"): string {
  const base = origin.replace(/\/$/, "");
  return `${base}${basePath}/${id}`;
}

/** Read lightweight share metadata/stats for OpenGraph HTML injection. */
export async function readShareMeta(bucket: ShareBucket | undefined, id: string): Promise<ShareStats | null> {
  if (!bucket || !SHARE_ID_RE.test(id)) return null;
  try {
    const raw = await bucket.get(`${STATS_PREFIX}${id}.json`);
    if (raw) return JSON.parse(await raw.text()) as ShareStats;
    const rec = await bucket.get(`${SHARE_PREFIX}${id}.json`);
    if (!rec) return null;
    const parsed = JSON.parse(await rec.text()) as ShareRecord;
    return {
      id: parsed.id,
      title: parsed.title,
      description: parsed.description,
      ...parsed.summary,
      views: 0,
      createdAt: parsed.createdAt,
      lastViewedAt: null,
    };
  } catch {
    return null;
  }
}

/** Rewrite HTML title & OpenGraph meta tags for `/s/<id>` social previews without runtime dependencies. */
export function injectShareMetaHtml(html: string, meta: ShareStats, url: string, siteName: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const fullTitle = `${meta.title} — ${siteName}`;
  const boardsText = meta.boards.length ? meta.boards.join(" + ") : "circuit";
  const fallbackDesc = `${boardsText} · ${meta.parts} komponen · ${meta.wires} kabel · ${meta.views}× dibuka di ${siteName}.`;
  const desc = (meta.description || fallbackDesc).slice(0, 200);
  let out = html
    .replace(/<title>[^<]*<\/title>/i, `<title>${esc(fullTitle)}</title>`)
    .replace(/(<meta\s+name="description"\s+content=")[^"]*(")/i, `$1${esc(desc)}$2`)
    .replace(/(<meta\s+property="og:title"\s+content=")[^"]*(")/i, `$1${esc(meta.title)}$2`)
    .replace(/(<meta\s+name="twitter:title"\s+content=")[^"]*(")/i, `$1${esc(meta.title)}$2`)
    .replace(/(<meta\s+property="og:description"\s+content=")[^"]*(")/i, `$1${esc(desc)}$2`)
    .replace(/(<meta\s+name="twitter:description"\s+content=")[^"]*(")/i, `$1${esc(desc)}$2`)
    .replace(/(<meta\s+property="og:url"\s+content=")[^"]*(")/i, `$1${esc(url)}$2`)
    .replace(/(<link\s+rel="canonical"\s+href=")[^"]*(")/i, `$1${esc(url)}$2`);
  return out;
}

/**
 * Worker route handler for:
 * - `POST /api/share`   — create or reuse an immutable shared project + stats
 * - `GET  /api/share/:id` — fetch project + live stats (increments `views` unless `?peek=1`)
 * - `GET  /api/shares`  — list shared projects with metadata, totals, and usage stats
 */
export async function handleShareRequest(
  req: Request,
  bucket: ShareBucket | undefined,
  origin: string,
  waitUntil: (p: Promise<unknown>) => void = () => {},
  opts: HandleShareOptions = {},
): Promise<Response | null> {
  const basePath = opts.basePath ?? "/s";
  const url = new URL(req.url);
  const { pathname } = url;

  if (pathname === "/api/shares" && req.method === "GET") {
    const key = req.headers.get("x-share-admin-key") ?? url.searchParams.get("key") ?? "";
    const authorized = opts.allowList === true || (!!opts.adminKey && constantTimeEqual(key, opts.adminKey));
    if (!authorized) return jsonResponse({ error: "Admin access required." }, 403);
    if (!bucket || !bucket.list) return jsonResponse({ totalShares: 0, totalViews: 0, items: [] } satisfies ShareListResponse);
    const sort = url.searchParams.get("sort") === "recent" ? "recent" : "views";
    const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 50));
    const listed = await bucket.list({ prefix: STATS_PREFIX, limit: 200 });
    // Fetch stats in bounded concurrent chunks of 20 to avoid bursting 200 simultaneous R2 requests
    const rows: (ShareStats | null)[] = [];
    for (let i = 0; i < listed.objects.length; i += 20) {
      const chunk = listed.objects.slice(i, i + 20);
      const batch = await Promise.all(
        chunk.map(async (obj) => {
          try {
            const r = await bucket.get(obj.key);
            if (!r) return null;
            return JSON.parse(await r.text()) as ShareStats;
          } catch {
            return null;
          }
        }),
      );
      rows.push(...batch);
    }
    const valid = rows.filter((x): x is ShareStats => !!x && typeof x.id === "string");
    valid.sort((a, b) => (sort === "recent" ? b.createdAt - a.createdAt : (b.views - a.views) || (b.createdAt - a.createdAt)));
    const totalViews = valid.reduce((sum, x) => sum + (Number(x.views) || 0), 0);
    const items = valid.slice(0, limit).map((x) => ({ ...x, url: shareUrl(origin, x.id, basePath) }));
    return jsonResponse({ totalShares: valid.length, totalViews, items } satisfies ShareListResponse);
  }

  if (pathname === "/api/share" && req.method === "POST") {
    if (!bucket) return jsonResponse({ error: "Share storage is not configured." }, 503);
    if (rateLimited(req, Date.now())) {
      return jsonResponse({ error: "Too many shares created. Please wait a minute." }, 429);
    }
    const cl = Number(req.headers.get("content-length"));
    if (Number.isFinite(cl) && cl > MAX_SHARE_BYTES) {
      return jsonResponse({ error: `Project exceeds ${Math.round(MAX_SHARE_BYTES / 1024)} KB share limit.` }, 413);
    }
    const bodyText = await req.text();
    if (new TextEncoder().encode(bodyText).byteLength > MAX_SHARE_BYTES) {
      return jsonResponse({ error: `Project exceeds ${Math.round(MAX_SHARE_BYTES / 1024)} KB share limit.` }, 413);
    }
    let parsed: { title?: unknown; description?: unknown; payload?: unknown };
    try {
      parsed = JSON.parse(bodyText) as { title?: unknown; description?: unknown; payload?: unknown };
    } catch {
      return jsonResponse({ error: "Invalid JSON body." }, 400);
    }
    const payload = parsed.payload ?? parsed;
    if (!validateSharePayload(payload)) {
      return jsonResponse({ error: "Invalid lioslab project payload." }, 400);
    }
    const summary = summarizeSharePayload(payload);
    const title = cleanText(parsed.title, 100) || defaultTitle(summary);
    const description = cleanText(parsed.description, 280);
    const id = await computeShareId(JSON.stringify({ title, description, payload }));
    const now = Date.now();
    const shareKey = `${SHARE_PREFIX}${id}.json`;
    const statsKey = `${STATS_PREFIX}${id}.json`;

    const existingStatsRaw = await bucket.get(statsKey);
    let stats: ShareStats;
    let existed = false;
    if (existingStatsRaw) {
      existed = true;
      stats = JSON.parse(await existingStatsRaw.text()) as ShareStats;
    } else {
      const record: ShareRecord = { version: 1, id, title, description, createdAt: now, summary, payload };
      stats = { id, title, description, ...summary, views: 0, createdAt: now, lastViewedAt: null };
      await Promise.all([
        bucket.put(shareKey, JSON.stringify(record), { httpMetadata: { contentType: "application/json; charset=utf-8" } }),
        bucket.put(statsKey, JSON.stringify(stats), { httpMetadata: { contentType: "application/json; charset=utf-8" } }),
      ]);
    }
    return jsonResponse({ id, url: shareUrl(origin, id, basePath), stats }, existed ? 200 : 201);
  }

  const m = /^\/api\/share\/([a-z0-9]{6,24})$/.exec(pathname);
  if (m && (req.method === "GET" || req.method === "HEAD")) {
    if (!bucket) return jsonResponse({ error: "Share storage is not configured." }, 503);
    const id = m[1];
    const statsKey = `${STATS_PREFIX}${id}.json`;
    // Fetch share record and stats in parallel to cut R2 round-trip latency in half
    const [recRaw, statsRaw] = await Promise.all([
      bucket.get(`${SHARE_PREFIX}${id}.json`),
      bucket.get(statsKey),
    ]);
    if (!recRaw) return jsonResponse({ error: "Shared project not found." }, 404);
    const record = JSON.parse(await recRaw.text()) as ShareRecord;
    const stats: ShareStats = statsRaw
      ? (JSON.parse(await statsRaw.text()) as ShareStats)
      : { id: record.id, title: record.title, description: record.description, ...record.summary, views: 0, createdAt: record.createdAt, lastViewedAt: null };

    const peek = url.searchParams.get("peek") === "1" || req.method === "HEAD";
    if (!peek) {
      stats.views = (Number(stats.views) || 0) + 1;
      stats.lastViewedAt = Date.now();
      waitUntil(
        bucket.put(statsKey, JSON.stringify(stats), { httpMetadata: { contentType: "application/json; charset=utf-8" } }).catch(() => {}),
      );
    }
    return jsonResponse({ ...record, url: shareUrl(origin, id, basePath), stats });
  }

  return null;
}

// ---- Stateless compressed URL hash codec (#p=...) ----

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str: string): Uint8Array {
  const pad = str.length % 4 ? "=".repeat(4 - (str.length % 4)) : "";
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function pipeStream(data: Uint8Array, stream: TransformStream<Uint8Array, Uint8Array>): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  void writer.write(data).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** Compress a project JSON object into a compact URL-safe token (`z.` = deflate-raw, `j.` = raw UTF-8). */
export async function encodeShareHash(obj: unknown): Promise<string> {
  const raw = new TextEncoder().encode(JSON.stringify(obj));
  if (typeof CompressionStream !== "undefined") {
    const compressed = await pipeStream(raw, new CompressionStream("deflate-raw") as unknown as TransformStream<Uint8Array, Uint8Array>);
    return `z.${toBase64Url(compressed)}`;
  }
  return `j.${toBase64Url(raw)}`;
}

/** Decode a URL hash token created by `encodeShareHash`. */
export async function decodeShareHash(token: string): Promise<unknown> {
  if (token.startsWith("z.")) {
    if (typeof DecompressionStream === "undefined") throw new Error("Browser cannot decompress shared link.");
    const raw = await pipeStream(fromBase64Url(token.slice(2)), new DecompressionStream("deflate-raw") as unknown as TransformStream<Uint8Array, Uint8Array>);
    return JSON.parse(new TextDecoder().decode(raw));
  }
  if (token.startsWith("j.")) {
    return JSON.parse(new TextDecoder().decode(fromBase64Url(token.slice(2))));
  }
  throw new Error("Unsupported shared link format.");
}
