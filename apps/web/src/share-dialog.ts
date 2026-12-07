// Share, Stats & JSON Import/Export dialog for the playground & standalone lab.

import {
  BOARDS, encodeShareHash, summarizeSharePayload,
  type ShareListResponse, type ShareStats,
} from "@lioslab/sdk";
import { LEARN } from "./host.ts";
import { LANG, t, tl } from "./lang.ts";
import { h } from "./svg.ts";

export interface SharePayloadInput {
  title: string;
  description: string;
  payload: Record<string, unknown>;
}

export interface ActiveShareMeta {
  id?: string;
  url?: string;
  title: string;
  description: string;
  views?: number;
  createdAt?: number;
}

const LOCAL_SHARES_KEY = "lioslab.shares";

function loadLocalShares(): (ShareStats & { url: string })[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_SHARES_KEY) ?? "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveLocalShare(item: ShareStats & { url: string }): void {
  try {
    const prev = loadLocalShares().filter((x) => x.id !== item.id);
    prev.unshift(item);
    localStorage.setItem(LOCAL_SHARES_KEY, JSON.stringify(prev.slice(0, 50)));
  } catch {
    // Storage unavailable.
  }
}

function formatDate(ms: number | null | undefined): string {
  if (!ms) return "—";
  try {
    return new Date(ms).toLocaleDateString(LANG === "id" ? "id-ID" : "en-US", { day: "numeric", month: "short", year: "numeric" });
  } catch {
    return "";
  }
}

function boardLabel(id: string): string {
  return BOARDS[id]?.name.replace(/^Arduino /, "") ?? id;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export class ShareDialog {
  readonly el = h("dialog", { className: "deploy share-dlg" });
  onLoadJson: (raw: Record<string, unknown>, meta?: ActiveShareMeta) => Promise<void> = async () => {};
  onOpenShareId: (id: string) => Promise<void> = async () => {};
  onImportFile: () => void = () => {};
  onDownloadJson: (title?: string, description?: string) => void = () => {};
  onShared: (meta: ActiveShareMeta) => void = () => {};

  private currentPayload: Record<string, unknown> = {};
  private currentMeta: ActiveShareMeta | null = null;
  private activeTab: "link" | "json" | "stats" = "link";
  private sortMode: "views" | "recent" = "views";
  private statsFilter = "";

  private readonly titleInput = h("input", { className: "grow", maxLength: 100, placeholder: "Project title" }) as HTMLInputElement;
  private readonly descInput = h("textarea", { rows: 2, maxLength: 280, placeholder: "Short description of what this project does" }) as HTMLTextAreaElement;
  private readonly summaryLine = h("div", { className: "share-pills" });
  private readonly linkInput = h("input", { className: "mono grow", readOnly: true, placeholder: "Click Create Share Link to generate a short URL" }) as HTMLInputElement;
  private readonly linkCopyBtn = h("button", { "data-icon": "copy", disabled: true, onclick: () => void this.copyLink() }, "Copy") as HTMLButtonElement;
  private readonly createBtn = h("button", { className: "primary", "data-icon": "link", onclick: () => void this.createLink() }, "Create Share Link") as HTMLButtonElement;
  private readonly offlineBtn = h("button", { onclick: () => void this.createOfflineLink() }, "Offline Link") as HTMLButtonElement;
  private readonly linkStatus = h("p", { className: "muted small", role: "status" });

  private readonly jsonArea = h("textarea", { className: "mono share-json", rows: 14, spellcheck: false, "aria-label": "Project JSON" }) as HTMLTextAreaElement;
  private readonly jsonStatus = h("p", { className: "muted small", role: "status" });

  private readonly statsHeader = h("div", { className: "share-stats-head" });
  private readonly statsSearch = h("input", { type: "search", className: "grow", placeholder: "Search shared projects", "aria-label": "Search shared projects" }) as HTMLInputElement;
  private readonly statsSort = h("select", { "aria-label": "Sort shared projects" },
    h("option", { value: "views", selected: true }, "Most viewed"),
    h("option", { value: "recent" }, "Most recent"),
  ) as HTMLSelectElement;
  private readonly statsList = h("div", { className: "share-stats-list" });
  private statsCache: ShareListResponse | null = null;
  private statsScope: "global" | "mine" = "mine";

  private readonly tabButtons: { id: "link" | "json" | "stats"; btn: HTMLButtonElement; pane: HTMLElement }[];

  constructor() {
    this.statsSearch.addEventListener("input", () => {
      this.statsFilter = this.statsSearch.value.trim().toLowerCase();
      this.renderStatsList();
    });
    this.statsSort.addEventListener("change", () => {
      this.sortMode = this.statsSort.value === "recent" ? "recent" : "views";
      void this.loadStats();
    });

    const linkPane = h("div", { className: "share-pane" },
      h("label", { className: "share-field" }, h("span", { className: "small muted" }, "Title"), this.titleInput),
      h("label", { className: "share-field" }, h("span", { className: "small muted" }, "Description"), this.descInput),
      this.summaryLine,
      h("div", { className: "bar" }, this.createBtn, this.offlineBtn),
      h("div", { className: "bar share-link-row" }, this.linkInput, this.linkCopyBtn),
      this.linkStatus,
    );

    const jsonPane = h("div", { className: "share-pane", hidden: true },
      this.jsonArea,
      h("div", { className: "bar" },
        h("button", { className: "primary", onclick: () => void this.loadFromJsonArea() }, "Load JSON"),
        h("button", { "data-icon": "copy", onclick: () => void this.copyJson() }, "Copy JSON"),
        h("button", { "data-icon": "down2", onclick: () => this.onDownloadJson(this.titleInput.value.trim(), this.descInput.value.trim()) }, "Export JSON"),
        h("button", { "data-icon": "folder", onclick: () => { this.el.close(); this.onImportFile(); } }, "Import file"),
      ),
      this.jsonStatus,
    );

    const statsPane = h("div", { className: "share-pane", hidden: true },
      this.statsHeader,
      h("div", { className: "bar" },
        this.statsSearch,
        this.statsSort,
        h("button", { className: "icon", "data-icon": "retry", title: "Refresh", "aria-label": "Refresh", onclick: () => void this.loadStats() }),
      ),
      this.statsList,
    );

    this.tabButtons = [
      { id: "link", btn: h("button", { role: "tab", "aria-selected": "true", onclick: () => this.showTab("link") }, "Share Link") as HTMLButtonElement, pane: linkPane },
      { id: "json", btn: h("button", { role: "tab", "aria-selected": "false", onclick: () => this.showTab("json") }, "JSON") as HTMLButtonElement, pane: jsonPane },
      { id: "stats", btn: h("button", { role: "tab", "aria-selected": "false", onclick: () => this.showTab("stats") }, "Stats") as HTMLButtonElement, pane: statsPane },
    ];

    this.el.append(
      h("header", { className: "share-head" },
        h("h2", {}, "Share & JSON"),
        h("button", { className: "icon quiet", "data-icon": "x", title: "Close", "aria-label": "Close", onclick: () => this.el.close() }),
      ),
      h("div", { className: "tabs share-tabs", role: "tablist", "aria-label": "Share tabs" }, ...this.tabButtons.map((x) => x.btn)),
      linkPane, jsonPane, statsPane,
    );
    document.body.append(this.el);
  }

  open(input: SharePayloadInput, meta: ActiveShareMeta | null = null, tab: "link" | "json" | "stats" = "link"): void {
    this.currentPayload = input.payload;
    this.currentMeta = meta;
    this.titleInput.value = meta?.title || input.title;
    this.descInput.value = meta?.description || input.description;
    this.linkInput.value = meta?.url || "";
    this.linkCopyBtn.disabled = !this.linkInput.value;
    this.linkStatus.textContent = meta?.id && meta.views !== undefined
      ? t("{0} views · {1}", meta.views, formatDate(meta.createdAt))
      : "";
    this.linkStatus.classList.remove("bad");
    this.jsonStatus.textContent = "";
    this.jsonStatus.classList.remove("bad");

    const sum = summarizeSharePayload(input.payload);
    this.summaryLine.replaceChildren(
      ...sum.boards.map((b) => h("span", { className: "bridge-pill lan mono" }, boardLabel(b))),
      h("span", { className: "bridge-pill mono" }, t("{0} parts", sum.parts)),
      h("span", { className: "bridge-pill mono" }, t("{0} wires", sum.wires)),
      h("span", { className: "bridge-pill mono" }, t("{0} files", sum.files)),
    );

    const exportObj = {
      ...(this.titleInput.value.trim() ? { title: this.titleInput.value.trim() } : {}),
      ...(this.descInput.value.trim() ? { description: this.descInput.value.trim() } : {}),
      ...input.payload,
    };
    this.jsonArea.value = JSON.stringify(exportObj, null, 2);

    this.showTab(tab);
    if (!this.el.open) this.el.showModal();
  }

  private showTab(id: "link" | "json" | "stats"): void {
    this.activeTab = id;
    for (const x of this.tabButtons) {
      const on = x.id === id;
      x.btn.setAttribute("aria-selected", String(on));
      x.pane.hidden = !on;
    }
    if (id === "json") {
      const exportObj = {
        ...(this.titleInput.value.trim() ? { title: this.titleInput.value.trim() } : {}),
        ...(this.descInput.value.trim() ? { description: this.descInput.value.trim() } : {}),
        ...this.currentPayload,
      };
      this.jsonArea.value = JSON.stringify(exportObj, null, 2);
    } else if (id === "stats") {
      void this.loadStats();
    }
  }

  private async createLink(): Promise<void> {
    this.createBtn.disabled = true;
    this.linkStatus.classList.remove("bad");
    this.linkStatus.textContent = t("Creating link…");
    const title = this.titleInput.value.trim();
    const description = this.descInput.value.trim();
    try {
      const res = await fetch("/api/share", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title, description, payload: this.currentPayload }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const data = await res.json() as { id: string; url: string; stats: ShareStats };
      this.linkInput.value = data.url;
      this.linkCopyBtn.disabled = false;
      saveLocalShare({ ...data.stats, url: data.url });
      const copied = await copyText(data.url);
      this.linkStatus.textContent = copied
        ? t("Link copied! {0} views · {1}", data.stats.views, formatDate(data.stats.createdAt))
        : t("Link ready. {0} views · {1}", data.stats.views, formatDate(data.stats.createdAt));
      const meta: ActiveShareMeta = {
        id: data.id,
        url: data.url,
        title: data.stats.title,
        description: data.stats.description,
        views: data.stats.views,
        createdAt: data.stats.createdAt,
      };
      this.currentMeta = meta;
      this.onShared(meta);
    } catch (err) {
      // Fall back cleanly to a stateless compressed #p= link when running offline/local without R2.
      try {
        await this.createOfflineLink(err instanceof Error ? err.message : String(err));
      } catch (e2) {
        this.linkStatus.classList.add("bad");
        this.linkStatus.textContent = tl(e2 instanceof Error ? e2.message : String(e2));
      }
    } finally {
      this.createBtn.disabled = false;
    }
  }

  private async createOfflineLink(fallbackReason?: string): Promise<void> {
    const title = this.titleInput.value.trim();
    const description = this.descInput.value.trim();
    const token = await encodeShareHash({
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      payload: this.currentPayload,
    });
    const base = `${location.origin}${LEARN ? "/playground" : "/"}`;
    const url = `${base}#p=${token}`;
    this.linkInput.value = url;
    this.linkCopyBtn.disabled = false;
    const copied = await copyText(url);
    this.linkStatus.classList.remove("bad");
    this.linkStatus.textContent = fallbackReason
      ? (copied ? t("Offline link copied ({0} chars).", url.length) : t("Offline link ready ({0} chars).", url.length))
      : (copied ? t("Offline link copied ({0} chars).", url.length) : t("Offline link ready ({0} chars).", url.length));
  }

  private async copyLink(): Promise<void> {
    if (!this.linkInput.value) return;
    const ok = await copyText(this.linkInput.value);
    if (ok) {
      this.linkStatus.classList.remove("bad");
      this.linkStatus.textContent = t("Copied to clipboard.");
    }
  }

  private async copyJson(): Promise<void> {
    const ok = await copyText(this.jsonArea.value);
    this.jsonStatus.classList.remove("bad");
    this.jsonStatus.textContent = ok ? t("JSON copied to clipboard.") : t("Could not copy to clipboard.");
  }

  private async loadFromJsonArea(): Promise<void> {
    this.jsonStatus.classList.remove("bad");
    try {
      const parsed = JSON.parse(this.jsonArea.value) as Record<string, unknown>;
      const title = typeof parsed.title === "string" ? parsed.title : "";
      const description = typeof parsed.description === "string" ? parsed.description : "";
      const payload = (parsed.payload && typeof parsed.payload === "object" && !Array.isArray(parsed.payload))
        ? parsed.payload as Record<string, unknown>
        : parsed;
      await this.onLoadJson(payload, title || description ? { title, description } : undefined);
      this.el.close();
    } catch (err) {
      this.jsonStatus.classList.add("bad");
      this.jsonStatus.textContent = tl(err instanceof Error ? err.message : String(err));
    }
  }

  private async loadStats(): Promise<void> {
    this.statsHeader.textContent = t("Loading stats…");
    this.statsList.replaceChildren();
    try {
      const res = await fetch(`/api/shares?sort=${this.sortMode}&limit=100`);
      if (res.ok) {
        this.statsScope = "global";
        this.statsCache = await res.json() as ShareListResponse;
        this.renderStatsList();
        return;
      }
    } catch {
      // Fall back to user's own shared links below.
    }
    this.statsScope = "mine";
    const local = loadLocalShares();
    const refreshed = await Promise.all(
      local.map(async (item) => {
        try {
          const r = await fetch(`/api/share/${encodeURIComponent(item.id)}?peek=1`);
          if (!r.ok) return item;
          const d = await r.json() as { url?: string; stats?: ShareStats };
          if (d.stats) {
            const next = { ...d.stats, url: d.url || item.url };
            saveLocalShare(next);
            return next;
          }
        } catch {
          // Keep cached copy if offline.
        }
        return item;
      }),
    );
    refreshed.sort((a, b) => (this.sortMode === "recent" ? b.createdAt - a.createdAt : (b.views - a.views) || (b.createdAt - a.createdAt)));
    this.statsCache = {
      totalShares: refreshed.length,
      totalViews: refreshed.reduce((s, x) => s + (x.views || 0), 0),
      items: refreshed,
    };
    this.renderStatsList();
  }

  private renderStatsList(): void {
    const data = this.statsCache;
    if (!data) return;
    this.statsHeader.replaceChildren(
      h("span", { className: "share-stat-num" }, h("strong", {}, String(data.totalShares)), " ", t("shared projects")),
      h("span", { className: "share-stat-num" }, h("strong", {}, String(data.totalViews)), " ", t("total views")),
      h("span", { className: "bridge-pill mono" }, this.statsScope === "global" ? t("All shares (Admin)") : t("Your shares")),
    );
    const q = this.statsFilter;
    const items = q
      ? data.items.filter((x) => `${x.title} ${x.description} ${x.boards.join(" ")} ${x.id}`.toLowerCase().includes(q))
      : data.items;
    if (!items.length) {
      this.statsList.replaceChildren(h("p", { className: "muted small" }, t("No shared projects yet.")));
      return;
    }
    this.statsList.replaceChildren(...items.map((item) => {
      const copyBtn = h("button", {
        className: "quiet",
        "data-icon": "copy",
        onclick: async () => {
          const ok = await copyText(item.url);
          if (ok) {
            const old = copyBtn.textContent;
            copyBtn.textContent = t("Copied");
            setTimeout(() => { copyBtn.textContent = old; }, 1200);
          }
        },
      }, "Copy") as HTMLButtonElement;
      return h("div", { className: "share-item" },
        h("div", { className: "share-item-top" },
          h("strong", { className: "share-item-title" }, item.title),
          h("span", { className: "bridge-pill lan mono" }, t("{0} views", item.views)),
        ),
        item.description ? h("p", { className: "small muted share-item-desc" }, item.description) : null,
        h("div", { className: "share-item-meta small muted" },
          ...item.boards.map((b) => h("span", { className: "mono" }, boardLabel(b))),
          h("span", {}, `${t("{0} parts", item.parts)} · ${t("{0} wires", item.wires)}`),
          h("span", {}, formatDate(item.createdAt)),
          item.lastViewedAt ? h("span", {}, t("last opened {0}", formatDate(item.lastViewedAt))) : null,
        ),
        h("div", { className: "share-item-actions" },
          h("button", {
            onclick: () => {
              this.el.close();
              void this.onOpenShareId(item.id);
            },
          }, "Open"),
          copyBtn,
        ),
      );
    }));
  }
}
