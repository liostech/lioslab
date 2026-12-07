// Network panel: what the board's radio is doing, a small browser for a web
// server on the board, and the bridge to the real network.

import { HOSTED } from "./host.ts";
import { DEFAULT_WIFI, type Board, type HttpReply, type NetOutside, type WifiSettings } from "@lioslab/sdk";
import { HttpProxyOutside } from "./http-proxy.ts";
import { loadLlmConfig, LlmGatewayOutside, saveLlmConfig, type LlmConfig, type LlmProvider } from "./llm-gateway.ts";
import { t, tl } from "./lang.ts";
import { h } from "./svg.ts";

/**
 * Runs inside the sandboxed page frame, which has no origin and no network:
 * links, forms and fetch are handed to the board.
 */
const PAGE_SCRIPT = `
addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest("a[href]");
  if (!a) return;
  e.preventDefault();
  parent.postMessage({ lio: "go", url: a.getAttribute("href"), method: "GET" }, "*");
});
addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target, data = new URLSearchParams(new FormData(f, e.submitter)).toString();
  const post = (f.method || "get") === "post", url = f.getAttribute("action") || "";
  parent.postMessage({ lio: "go", url: post ? url : url + "?" + data, method: post ? "POST" : "GET", body: post ? data : "" }, "*");
});
{
  let next = 1;
  const waiting = new Map();
  addEventListener("message", (e) => {
    const w = e.data && waiting.get(e.data.id);
    if (!w) return;
    waiting.delete(e.data.id);
    if (e.data.error) w.reject(new TypeError(e.data.error));
    else w.resolve(new Response(e.data.body, { status: e.data.status, headers: e.data.headers }));
  });
  window.fetch = (url, opt) => new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    parent.postMessage({ lio: "fetch", id, url: String(url && url.url || url), method: (opt && opt.method) || "GET", body: opt && opt.body ? String(opt.body) : "" }, "*");
  });
  window.XMLHttpRequest = class {
    readyState = 0; status = 0; responseText = ""; response = "";
    open(m, u) { this.m = m; this.u = u; this.readyState = 1; }
    setRequestHeader() {}
    send(b) {
      const done = () => { this.readyState = 4; this.onreadystatechange && this.onreadystatechange(); };
      fetch(this.u, { method: this.m, body: b }).then(async (r) => {
        this.status = r.status; this.responseText = this.response = await r.text();
        done(); this.onload && this.onload();
      }, () => { done(); this.onerror && this.onerror(); });
    }
  };
}`;

export class NetPanel {
  readonly el: HTMLElement;
  onWifiChange: ((w: WifiSettings) => void) | null = null;
  private board: Board | null = null;
  private unsub: (() => void) | null = null;
  private readonly bridges = new WeakMap<Board, NetOutside>();
  private path = "/";
  private readonly state = h("span", {});
  private readonly lines = h("pre", { className: "serial" });
  private readonly aiLines: string[] = [];
  private readonly llmProvider: HTMLSelectElement;
  private readonly llmKey: HTMLInputElement;
  private readonly llmModel: HTMLInputElement;
  private readonly url = h("input", { value: "/", className: "grow mono", "aria-label": "Address on the board" });
  private readonly frame = h("iframe", { className: "page", title: "Page served by the board" });
  private readonly note = h("p", { className: "muted small" });
  private readonly wifi: Record<keyof WifiSettings, HTMLInputElement>;
  private readonly udpPort = h("input", { type: "number", value: "4210", min: "1", max: "65535", "aria-label": "UDP port on the board" });
  private readonly udpText = h("input", { className: "grow mono", placeholder: "text", "aria-label": "UDP text" });
  private readonly allow = h("input", { type: "checkbox" });

  constructor() {
    // No origin and no same-site rights: the page comes from the firmware.
    this.frame.setAttribute("sandbox", "allow-scripts allow-forms");
    this.frame.setAttribute("csp", "default-src 'none'");
    const saved = wifiSettings();
    const field = (key: keyof WifiSettings, label: string, placeholder: string) => h("input", {
      className: "mono", value: saved[key], placeholder, "aria-label": label,
      maxLength: key === "ssid" ? 32 : 64, spellcheck: false, onchange: () => this.setWifi(),
    });
    this.wifi = {
      ssid: field("ssid", "Wi-Fi network", "lioslab-wpa"),
      password: field("password", "Wi-Fi password", "lioslab123"),
      apPassword: field("apPassword", "Password of the board's own network", "12345678"),
    };
    const llm = loadLlmConfig();
    this.llmProvider = h("select", { "aria-label": "AI Gateway provider", onchange: () => this.saveLlm() },
      h("option", { value: "builtin", selected: llm.provider === "builtin" }, "Built-in (Free)"),
      h("option", { value: "gemini", selected: llm.provider === "gemini" }, "Gemini (BYOK)"),
      h("option", { value: "groq", selected: llm.provider === "groq" }, "Groq (BYOK)"),
      h("option", { value: "openai", selected: llm.provider === "openai" }, "OpenAI (BYOK)"),
    ) as HTMLSelectElement;
    this.llmKey = h("input", {
      type: "password", value: llm.apiKey, placeholder: "API key (saved locally)", "aria-label": "LLM API key",
      spellcheck: false, hidden: llm.provider === "builtin", onchange: () => this.saveLlm(),
    }) as HTMLInputElement;
    this.llmModel = h("input", {
      value: llm.model, placeholder: "model (optional)", "aria-label": "LLM model",
      spellcheck: false, hidden: llm.provider === "builtin", onchange: () => this.saveLlm(),
    }) as HTMLInputElement;
    const netTable = h("table", { className: "net-table small" },
      h("tbody", {},
        h("tr", {},
          h("td", { className: "net-k" }, "Open Wi-Fi"),
          h("td", {}, h("code", {}, "lioslab"), " ", h("span", { className: "muted" }, "(no password)")),
        ),
        h("tr", {},
          h("td", { className: "net-k" }, "Wi-Fi SSID"),
          h("td", {}, this.wifi.ssid),
        ),
        h("tr", {},
          h("td", { className: "net-k" }, "Wi-Fi Password"),
          h("td", {}, this.wifi.password),
        ),
        h("tr", { title: "Used only when the board creates its own hotspot via WiFi.softAP()" },
          h("td", { className: "net-k" }, "Hotspot Password (AP)"),
          h("td", {}, this.wifi.apPassword),
        ),
        h("tr", {},
          h("td", { className: "net-k" }, "AI Gateway"),
          h("td", { className: "net-gw" }, h("code", { title: "Also http://ai.lioslab.local/v1/chat" }, "http://10.42.0.2/v1/chat"), this.llmProvider),
        ),
      ),
    );
    const llmExtra = h("div", { className: "bar small net-llm-extra" }, this.llmKey, this.llmModel);
    const udp = () => void this.sendUdp();
    this.udpText.addEventListener("keydown", (e) => e.key === "Enter" && udp());
    const go = () => void this.go(this.url.value);
    this.url.addEventListener("keydown", (e) => e.key === "Enter" && go());
    this.el = h("div", { className: "panel net" },
      h("div", { className: "col" }, h("div", { className: "bar" }, this.state),
        netTable,
        llmExtra,
        h("label", { className: "small", hidden: HOSTED }, this.allow, " Let the board connect to this computer's network and the Internet"),
        this.lines,
        h("div", { className: "bar" }, h("span", {}, "UDP to port"), this.udpPort, this.udpText, h("button", { onclick: udp }, "Send"))),
      h("div", { className: "col" }, h("div", { className: "bar" }, h("span", {}, "Board's web server"), this.url, h("button", { onclick: go }, "Go")), this.note, this.frame));
    window.addEventListener("message", (e) => {
      if (e.source !== this.frame.contentWindow || !e.data) return;
      if (e.data.lio === "go") void this.go(String(e.data.url), String(e.data.method), String(e.data.body ?? ""));
      else if (e.data.lio === "fetch") void this.page(e.data);
    });
    this.render();
  }

  setBoard(board: Board): void {
    if (this.board === board) {
      this.render();
      return;
    }
    this.unsub?.();
    this.board = board;
    board.setWifi(wifiSettings());
    this.unsub = board.on("net", () => this.render());
    this.frame.srcdoc = "";
    this.note.textContent = "";
    this.path = this.url.value = "/";
    this.render();
  }

  /** External network bridge for `Cluster.lan.externalOutside` (preserves VirtualLan routing). */
  externalOutside(board: Board | undefined): NetOutside | null {
    if (!board) return null;
    let bridge = this.bridges.get(board);
    if (!bridge) {
      const pushLog = (line: string) => {
        this.aiLines.push(line);
        if (this.aiLines.length > 40) this.aiLines.shift();
        this.render();
      };
      const preferRaw = () => !HOSTED && this.allow.checked;
      const raw = new Bridge(board, preferRaw);
      const httpProxy = new HttpProxyOutside(board, raw, preferRaw, pushLog);
      bridge = new LlmGatewayOutside(board, httpProxy, () => this.currentLlm(), (line) => pushLog(`AI ${line}`));
      this.bridges.set(board, bridge);
    }
    return bridge;
  }

  private currentLlm(): LlmConfig {
    return {
      provider: (this.llmProvider.value as LlmProvider) || "builtin",
      apiKey: this.llmKey.value,
      model: this.llmModel.value,
    };
  }

  private saveLlm(): void {
    const cfg = this.currentLlm();
    const isByok = cfg.provider !== "builtin";
    this.llmKey.hidden = !isByok;
    this.llmModel.hidden = !isByok;
    saveLlmConfig(cfg);
  }

  currentWifi(): WifiSettings {
    return wifiSettings();
  }

  private setWifi(): void {
    const w = { ssid: this.wifi.ssid.value || DEFAULT_WIFI.ssid, password: this.wifi.password.value, apPassword: this.wifi.apPassword.value };
    localStorage.setItem("lioslab.wifi", JSON.stringify(w));
    if (this.onWifiChange) this.onWifiChange(w);
    else this.board?.setWifi(w);
  }

  private async sendUdp(): Promise<void> {
    try {
      await this.board?.udp(Number(this.udpPort.value), new TextEncoder().encode(this.udpText.value));
      this.note.textContent = "";
    } catch (err) {
      this.note.textContent = tl(err instanceof Error ? err.message : String(err));
    }
  }

  private render(): void {
    const n = this.board?.net;
    this.state.textContent = !n || (!n.station && !n.accessPoint)
      ? t("Not connected.")
      : n.station ? (n.address ? t("Connected as {0}", n.address) : t("Connected, no address yet")) : n.address ? t("Joined the board's access point, board at {0}", n.address) : t("Joined the board's access point");
    this.lines.textContent = [...(n?.log ?? []), ...this.aiLines].join("\n");
    this.lines.scrollTop = this.lines.scrollHeight;
  }

  private resolve(url: string): string {
    try {
      const u = new URL(url, `http://board${this.path}`);
      return u.pathname + u.search;
    } catch {
      return "/";
    }
  }

  private ask(path: string, method: string, body: string): Promise<HttpReply> {
    if (!this.board?.running) return Promise.reject(new Error(t("The board is not running.")));
    return this.board.http(path, {
      method, body: new TextEncoder().encode(body),
      headers: body ? [["Content-Type", "application/x-www-form-urlencoded"]] : [],
    });
  }

  private async go(url: string, method = "GET", body = "", hops = 0): Promise<void> {
    const path = this.resolve(url);
    this.url.value = path;
    this.note.textContent = t("Loading…");
    try {
      const r = await this.ask(path, method, body);
      const to = r.headers.find(([k]) => k === "location")?.[1];
      this.path = path;
      if (r.status >= 300 && r.status < 400 && to && hops < 5) return this.go(to, "GET", "", hops + 1);
      const type = r.headers.find(([k]) => k === "content-type")?.[1] ?? "text/html";
      this.note.textContent = `${r.status} · ${type} · ${t("{0} bytes", r.body.length)}`;
      let text = new TextDecoder().decode(r.body);
      if (!/html/i.test(type)) text = `<pre>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`;
      this.frame.srcdoc = `<script>${PAGE_SCRIPT}</script>${text}`;
    } catch (err) {
      this.note.textContent = tl(err instanceof Error ? err.message : String(err));
    }
  }

  private async page(m: { id: number; url: string; method: string; body: string }): Promise<void> {
    const to = this.frame.contentWindow;
    try {
      const r = await this.ask(this.resolve(String(m.url)), String(m.method), String(m.body));
      to?.postMessage({ id: m.id, status: r.status, body: r.body, headers: r.headers.filter(([k]) => k === "content-type") }, "*");
    } catch (err) {
      to?.postMessage({ id: m.id, error: String(err) }, "*");
    }
  }
}

function wifiSettings(): WifiSettings {
  const out = { ...DEFAULT_WIFI };
  try {
    const saved = JSON.parse(localStorage.getItem("lioslab.wifi") ?? "{}");
    for (const k of Object.keys(out) as (keyof WifiSettings)[]) if (typeof saved?.[k] === "string") out[k] = saved[k];
  } catch {
    // Not ours; the defaults do.
  }
  return out;
}

/** Carries the board's connections and datagrams through the development server. */
class Bridge implements NetOutside {
  private readonly board: Board;
  private readonly allowed: () => boolean;
  /** Per connection: the server's number for it, and data in order. */
  private readonly conns = new Map<number, { ready: Promise<string>; tail: Promise<unknown>; abort: AbortController }>();

  constructor(board: Board, allowed: () => boolean) {
    this.board = board;
    this.allowed = allowed;
  }

  connect(conn: number, host: string, port: number, udp: boolean): void {
    if (!this.allowed()) return this.board.netClosed(conn, true);
    const abort = new AbortController();
    const open = fetch(`/api/net/open?host=${encodeURIComponent(host)}&port=${port}${udp ? "&udp=1" : ""}`, { headers: { "x-lioslab": "1" }, signal: abort.signal });
    const ready = open.then((r) => {
      const id = r.headers.get("x-conn");
      if (!r.ok || !id) throw new Error("refused");
      return id;
    });
    this.conns.set(conn, { ready, tail: ready, abort });
    void (async () => {
      try {
        const reader = (await open).body!.getReader();
        await ready;
        this.board.netOpened(conn);
        let rest = new Uint8Array(0);
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!udp) {
            this.board.netData(conn, value);
            continue;
          }
          // Datagrams, each with its length in front.
          const all = new Uint8Array(rest.length + value.length);
          all.set(rest);
          all.set(value, rest.length);
          let at = 0;
          while (at + 2 <= all.length) {
            const end = at + 2 + ((all[at] << 8) | all[at + 1]);
            if (end > all.length) break;
            this.board.netData(conn, all.slice(at + 2, end));
            at = end;
          }
          rest = all.slice(at);
        }
        this.board.netClosed(conn);
      } catch {
        this.board.netClosed(conn, true);
        this.conns.delete(conn);
      }
    })();
  }

  private post(conn: number, what: string, body?: Uint8Array): void {
    const c = this.conns.get(conn);
    if (!c) return;
    c.tail = c.tail.then(() => c.ready).then((id) =>
      fetch(`/api/net/${what}?conn=${id}`, { method: "POST", headers: { "x-lioslab": "1" }, body: body as BodyInit | undefined })).catch(() => {});
  }

  data(conn: number, bytes: Uint8Array): void {
    this.post(conn, "send", bytes);
  }

  close(conn: number, half: boolean): void {
    this.post(conn, "end");
    if (half) return;
    const c = this.conns.get(conn);
    this.conns.delete(conn);
    void c?.tail.finally(() => c.abort.abort());
  }
}
