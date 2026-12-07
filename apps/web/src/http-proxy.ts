// Browser-side HTTP/1.x proxy bridge for simulated Wi-Fi boards.
// Intercepts plaintext HTTP (port 80) TCP connections to public Internet hosts when the local raw
// TCP bridge is unavailable (e.g. hosted on lioslab.dev), relays them through `/api/net/http`
// (with CORS browser `fetch` fallback), and streams a clean HTTP/1.1 response back into the board.

import type { Board, NetOutside } from "@lioslab/sdk";

const DEC = new TextDecoder();
const ENC = new TextEncoder();
const MAX_REQ_BYTES = 64 * 1024;
const MAX_RES_BYTES = 256 * 1024;

export function isPublicHttpHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253 || !host.includes(".")) return false;
  if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.includes("..")) return false;
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    host.endsWith(".arpa") ||
    host.endsWith(".home") ||
    host.endsWith(".lan") ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
    host.includes(":")
  ) {
    return false;
  }
  return true;
}

interface PendingHttpConn {
  host: string;
  port: number;
  chunks: Uint8Array[];
  totalBytes: number;
  handled: boolean;
}

export class HttpProxyOutside implements NetOutside {
  private readonly board: Board;
  private readonly fallback: NetOutside | null;
  private readonly preferFallback: () => boolean;
  private readonly onLog?: (line: string) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly active = new Map<number, PendingHttpConn>();

  constructor(
    board: Board,
    fallback: NetOutside | null,
    preferFallback: () => boolean,
    onLog?: (line: string) => void,
    fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
  ) {
    this.board = board;
    this.fallback = fallback;
    this.preferFallback = preferFallback;
    this.onLog = onLog;
    this.fetchImpl = fetchImpl;
  }

  connect(conn: number, host: string, port: number, udp: boolean): void {
    if (!udp && port === 80 && !this.preferFallback() && isPublicHttpHost(host)) {
      this.active.set(conn, { host, port, chunks: [], totalBytes: 0, handled: false });
      this.board.netOpened(conn);
      return;
    }
    if (this.fallback) this.fallback.connect(conn, host, port, udp);
    else if (!udp) this.board.netClosed(conn, true);
  }

  data(conn: number, bytes: Uint8Array): void {
    const req = this.active.get(conn);
    if (!req) {
      this.fallback?.data(conn, bytes);
      return;
    }
    if (req.handled) return;
    req.chunks.push(bytes);
    req.totalBytes += bytes.byteLength;
    if (req.totalBytes > MAX_REQ_BYTES) {
      req.handled = true;
      this.replyError(conn, 413, "Payload Too Large", "Request exceeds 64 KB limit.");
      return;
    }

    const buf = concatBytes(req.chunks, req.totalBytes);
    const headerEnd = findHeaderEnd(buf);
    if (headerEnd < 0) return;

    const headText = DEC.decode(buf.subarray(0, headerEnd));
    const contentLen = Number(/^content-length:\s*(\d+)/im.exec(headText)?.[1] ?? 0);
    const bodyStart = headerEnd + 4;
    if (buf.byteLength < bodyStart + contentLen) return;

    req.handled = true;
    const bodyBytes = contentLen > 0 ? buf.subarray(bodyStart, bodyStart + contentLen) : new Uint8Array(0);
    void this.forward(conn, req, headText, bodyBytes);
  }

  close(conn: number, half: boolean): void {
    const req = this.active.get(conn);
    if (req) {
      if (!half) this.active.delete(conn);
      return;
    }
    this.fallback?.close(conn, half);
  }

  private async forward(conn: number, req: PendingHttpConn, headText: string, bodyBytes: Uint8Array): Promise<void> {
    const lines = headText.split("\r\n");
    const first = lines[0] ?? "";
    const m = /^([A-Z]+)\s+(\S+)\s+HTTP\/\d(?:\.\d)?$/i.exec(first.trim());
    if (!m) {
      this.replyError(conn, 400, "Bad Request", "Malformed HTTP request line.");
      return;
    }
    const method = m[1].toUpperCase();
    let path = m[2];
    const headers: [string, string][] = [];
    let hostHeader = "";
    for (let i = 1; i < lines.length; i++) {
      const idx = lines[i].indexOf(":");
      if (idx <= 0) continue;
      const k = lines[i].slice(0, idx).trim();
      const v = lines[i].slice(idx + 1).trim();
      if (!k) continue;
      if (k.toLowerCase() === "host") hostHeader = v.replace(/:\d+$/, "");
      else headers.push([k, v]);
    }

    // Handle absolute-form URIs (e.g. `GET http://example.com/foo HTTP/1.1`).
    if (/^https?:\/\//i.test(path)) {
      try {
        const u = new URL(path);
        if (!hostHeader) hostHeader = u.hostname;
        path = `${u.pathname}${u.search}`;
      } catch {
        this.replyError(conn, 400, "Bad Request", "Invalid request URI.");
        return;
      }
    }
    if (!path.startsWith("/")) path = `/${path}`;

    const targetHost = hostHeader && isPublicHttpHost(hostHeader) ? hostHeader : req.host;
    this.onLog?.(`HTTP → ${method} ${targetHost}${path.slice(0, 72)}`);

    try {
      const relayed = await this.tryServerRelay(targetHost, req.port, method, path, headers, bodyBytes);
      if (relayed) {
        this.onLog?.(`HTTP ← ${relayed.status} ${relayed.statusText} (${relayed.body.byteLength} B)`);
        this.replyRaw(conn, relayed.status, relayed.statusText, relayed.headers, relayed.body);
        return;
      }

      // Fallback: direct browser CORS fetch (works on localhost dev without Worker / CORS APIs).
      const direct = await this.tryDirectFetch(targetHost, method, path, headers, bodyBytes);
      this.onLog?.(`HTTP ← ${direct.status} ${direct.statusText} (${direct.body.byteLength} B)`);
      this.replyRaw(conn, direct.status, direct.statusText, direct.headers, direct.body);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onLog?.(`HTTP ✕ ${targetHost}${path.slice(0, 48)}: ${msg}`);
      this.replyError(conn, 502, "Bad Gateway", msg);
    }
  }

  private async tryServerRelay(
    host: string,
    port: number,
    method: string,
    path: string,
    headers: [string, string][],
    bodyBytes: Uint8Array,
  ): Promise<{ status: number; statusText: string; headers: [string, string][]; body: Uint8Array } | null> {
    let res: Response;
    try {
      res = await this.fetchImpl("/api/net/http", {
        method: "POST",
        headers: { "content-type": "application/json", "x-lioslab": "1" },
        body: JSON.stringify({
          host,
          port,
          method,
          path,
          headers,
          bodyBase64: bodyBytes.byteLength ? encodeBase64(bodyBytes) : "",
        }),
      });
    } catch {
      return null;
    }

    const ct = res.headers.get("content-type") ?? "";
    if (res.status === 404 || !ct.includes("application/json")) return null;

    const data = (await res.json()) as {
      status?: number;
      statusText?: string;
      headers?: [string, string][];
      bodyBase64?: string;
      error?: string;
    };
    if (!res.ok || typeof data.status !== "number") {
      throw new Error(data.error || `Proxy HTTP ${res.status}`);
    }
    return {
      status: data.status,
      statusText: data.statusText || "",
      headers: Array.isArray(data.headers) ? data.headers : [],
      body: data.bodyBase64 ? decodeBase64(data.bodyBase64) : new Uint8Array(0),
    };
  }

  private async tryDirectFetch(
    host: string,
    method: string,
    path: string,
    headers: [string, string][],
    bodyBytes: Uint8Array,
  ): Promise<{ status: number; statusText: string; headers: [string, string][]; body: Uint8Array }> {
    const safeHeaders = new Headers();
    for (const [k, v] of headers) {
      const low = k.toLowerCase();
      if (low === "accept" || low === "content-type" || low === "authorization") {
        safeHeaders.set(k, v);
      }
    }
    const res = await this.fetchImpl(`https://${host}${path}`, {
      method,
      headers: safeHeaders,
      body: method === "GET" || method === "HEAD" ? undefined : (bodyBytes as BodyInit),
    });
    const raw = new Uint8Array(await res.arrayBuffer());
    const body = raw.byteLength > MAX_RES_BYTES ? raw.subarray(0, MAX_RES_BYTES) : raw;
    const outHeaders: [string, string][] = [];
    const ct = res.headers.get("content-type");
    if (ct) outHeaders.push(["Content-Type", ct]);
    return { status: res.status, statusText: res.statusText || "", headers: outHeaders, body };
  }

  private replyError(conn: number, status: number, statusText: string, message: string): void {
    const body = ENC.encode(JSON.stringify({ error: message }));
    this.replyRaw(conn, status, statusText, [["Content-Type", "application/json; charset=utf-8"]], body);
  }

  private replyRaw(conn: number, status: number, statusText: string, headers: [string, string][], body: Uint8Array): void {
    if (!this.active.has(conn)) return;
    const lines = [`HTTP/1.1 ${status} ${statusText || statusLabel(status)}`];
    let hasCt = false;
    for (const [k, v] of headers) {
      const low = k.toLowerCase();
      if (low === "content-length" || low === "transfer-encoding" || low === "connection") continue;
      if (low === "content-type") hasCt = true;
      lines.push(`${k}: ${v}`);
    }
    if (!hasCt) lines.push("Content-Type: application/octet-stream");
    lines.push(`Content-Length: ${body.byteLength}`);
    lines.push("Connection: close");
    const head = ENC.encode(`${lines.join("\r\n")}\r\n\r\n`);
    const full = new Uint8Array(head.byteLength + body.byteLength);
    full.set(head);
    full.set(body, head.byteLength);
    this.board.netData(conn, full);
    this.board.netClosed(conn, false);
    this.active.delete(conn);
  }
}

function statusLabel(code: number): string {
  if (code === 200) return "OK";
  if (code === 201) return "Created";
  if (code === 204) return "No Content";
  if (code === 400) return "Bad Request";
  if (code === 403) return "Forbidden";
  if (code === 404) return "Not Found";
  if (code === 413) return "Payload Too Large";
  if (code === 502) return "Bad Gateway";
  return "OK";
}

function encodeBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function findHeaderEnd(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}
