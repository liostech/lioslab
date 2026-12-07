// Offline mode & PWA install manager for Lioslab workbench.

import { t } from "./lang.ts";
import { allOfflineUrls, formatMegabytes, normalizeAssetBase, PIO_OFFLINE_BOARDS } from "./offline-assets.ts";
import { clearOffline, forget, keeper, offlineStatus, precacheOffline, type OfflineStatus } from "./pio/keep.ts";
import { h } from "./svg.ts";

export * from "./offline-assets.ts";

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export class OfflineDialog {
  readonly el = h("dialog", { className: "deploy offline-dlg" });
  readonly badge = h("button", {
    className: "offline-pill",
    hidden: true,
    title: "Offline mode & PWA cache",
    onclick: () => void this.open(),
  }, "Offline") as HTMLButtonElement;

  onCacheBoardCompiler: (board: string) => Promise<boolean> = async () => false;

  private readonly assets: string;
  private deferredInstall: BeforeInstallPromptEvent | null = null;
  private busy = false;
  private status: OfflineStatus | null = null;

  private readonly netBadge = h("span", { className: "bridge-pill" });
  private readonly storageLine = h("p", { className: "muted small offline-storage" });
  private readonly checkCore = h("span", { className: "offline-state" });
  private readonly checkAvr = h("span", { className: "offline-state" });
  private readonly checkMpy = h("span", { className: "offline-state" });
  private readonly downloadBtn = h("button", {
    className: "primary",
    "data-icon": "down2",
    onclick: () => void this.downloadPack(),
  }, "Download for Offline (~18 MB)") as HTMLButtonElement;
  private readonly installBtn = h("button", {
    "data-icon": "down2",
    hidden: true,
    onclick: () => void this.installApp(),
  }, "Install App (PWA)") as HTMLButtonElement;
  private readonly clearBtn = h("button", {
    className: "quiet",
    onclick: () => void this.clearAll(),
  }, "Clear cache") as HTMLButtonElement;
  private readonly boardButtons = new Map<string, HTMLButtonElement>();
  private readonly msg = h("p", { className: "muted small", role: "status" });

  constructor(assets: string) {
    this.assets = assets;
    const boardRow = h("div", { className: "offline-boards" },
      ...PIO_OFFLINE_BOARDS.map((b) => {
        const btn = h("button", {
          type: "button",
          className: "quiet small",
          title: t("Cache {0} C++ compiler ({1})", b.label, b.sizeHint),
          onclick: () => void this.cacheBoard(b.id, b.label),
        }, `${b.label} (${b.sizeHint})`) as HTMLButtonElement;
        this.boardButtons.set(b.id, btn);
        return btn;
      }),
    );

    const closeBtn = h("button", {
      className: "icon quiet",
      "data-icon": "x",
      title: "Close",
      "aria-label": "Close",
      onclick: () => this.el.close(),
    });

    this.el.append(
      h("header", { className: "share-head" },
        h("h2", {}, "Offline & PWA"),
        h("div", { className: "row" }, this.netBadge, closeBtn),
      ),
      h("p", { className: "muted small" }, "Run circuits, Arduino C++, and MicroPython + LVGL without internet. Install as an app for instant offline launch."),
      this.storageLine,
      h("div", { className: "offline-list" },
        h("div", { className: "offline-item" },
          h("span", {}, "Emulator engines & ROMs (~2.4 MB)"),
          this.checkCore,
        ),
        h("div", { className: "offline-item" },
          h("span", {}, "Arduino Uno/Mega C++ compiler & libraries (~6.6 MB)"),
          this.checkAvr,
        ),
        h("div", { className: "offline-item" },
          h("span", {}, "MicroPython + LVGL 9.4 runtimes (~9.3 MB)"),
          this.checkMpy,
        ),
      ),
      h("div", { className: "row offline-actions" }, this.downloadBtn, this.installBtn),
      h("div", { className: "offline-extra" },
        h("p", { className: "small muted" }, "Optional: cache C++ compilers for 32-bit boards (large downloads)"),
        boardRow,
      ),
      this.msg,
      h("div", { className: "buttons" },
        this.clearBtn,
        h("span", { className: "spacer" }),
        h("button", { onclick: () => this.el.close() }, "Close"),
      ),
    );
    document.body.append(this.el);
  }

  /** Register service worker and listen for PWA install & network events. */
  init(): void {
    void keeper(this.assets);
    this.syncOnline();
    window.addEventListener("online", () => this.syncOnline());
    window.addEventListener("offline", () => this.syncOnline());
    window.addEventListener("beforeinstallprompt", (ev) => {
      ev.preventDefault();
      this.deferredInstall = ev as BeforeInstallPromptEvent;
      this.installBtn.hidden = false;
    });
    window.addEventListener("appinstalled", () => {
      this.deferredInstall = null;
      this.installBtn.hidden = true;
      this.msg.textContent = t("App installed. You can launch Lioslab from your home screen or desktop.");
    });
  }

  private syncOnline(): void {
    const online = typeof navigator === "undefined" ? true : navigator.onLine;
    this.badge.hidden = online;
    this.netBadge.textContent = online ? t("Online") : t("Offline");
    this.netBadge.classList.toggle("lan", online);
    this.netBadge.classList.toggle("uart", !online);
  }

  private setBusy(on: boolean): void {
    this.busy = on;
    this.downloadBtn.disabled = on;
    this.clearBtn.disabled = on;
    for (const btn of this.boardButtons.values()) btn.disabled = on;
  }

  private renderStatus(): void {
    const s = this.status;
    if (!s) {
      this.storageLine.textContent = t("Service worker unavailable in this context (requires HTTPS or localhost).");
      this.checkCore.textContent = "—";
      this.checkAvr.textContent = "—";
      this.checkMpy.textContent = "—";
      return;
    }
    this.storageLine.textContent = t(
      "Cached in browser: {0} app & runtimes, {1} C++ compilers ({2} files).",
      formatMegabytes(s.offlineBytes),
      formatMegabytes(s.compilerBytes),
      s.cachedCount,
    );
    const mark = (el: HTMLElement, ready: boolean) => {
      el.textContent = ready ? t("Ready") : t("Not downloaded");
      el.classList.toggle("ready", ready);
    };
    mark(this.checkCore, s.hasCore);
    mark(this.checkAvr, s.hasAvr);
    mark(this.checkMpy, s.hasMicroPython);
  }

  async refresh(): Promise<void> {
    this.syncOnline();
    this.status = await offlineStatus(this.assets);
    this.renderStatus();
  }

  async open(): Promise<void> {
    this.msg.textContent = "";
    this.syncOnline();
    this.el.showModal();
    await this.refresh();
  }

  async downloadPack(): Promise<void> {
    if (this.busy) return;
    if (!navigator.onLine) {
      this.msg.textContent = t("You are offline. Connect to the internet to download the offline pack.");
      return;
    }
    this.setBusy(true);
    this.msg.textContent = t("Downloading emulator engines, Arduino C++, and MicroPython runtimes…");
    try {
      await navigator.storage?.persist?.().catch(() => false);
      let libs: { file?: string }[] = [];
      try {
        const res = await fetch(new URL("avr/libs.json", normalizeAssetBase(this.assets, location.href)).href);
        if (res.ok) {
          const parsed = await res.json();
          if (Array.isArray(parsed)) libs = parsed;
        }
      } catch {
        // Optional built-in library pack; core offline pack still works without it.
      }
      const urls = allOfflineUrls(this.assets, document, location.href, libs);
      const result = await precacheOffline(this.assets, urls);
      if (!result) {
        this.msg.textContent = t("Offline caching is unavailable in this browser.");
        return;
      }
      this.status = result;
      this.renderStatus();
      this.msg.textContent = result.failed > 0
        ? t("Offline pack downloaded ({0} files ready, {1} skipped).", result.cached + result.skipped, result.failed)
        : t("Ready for offline use ({0} files cached).", result.cached + result.skipped);
    } finally {
      this.setBusy(false);
    }
  }

  private async cacheBoard(board: string, label: string): Promise<void> {
    if (this.busy) return;
    if (!navigator.onLine) {
      this.msg.textContent = t("You are offline. Connect to the internet to download the offline pack.");
      return;
    }
    this.setBusy(true);
    this.msg.textContent = t("Downloading {0} C++ compiler…", label);
    try {
      await navigator.storage?.persist?.().catch(() => false);
      const ok = await this.onCacheBoardCompiler(board);
      await this.refresh();
      this.msg.textContent = ok
        ? t("{0} C++ compiler is cached for offline use.", label)
        : t("Could not cache {0} C++ compiler in this browser.", label);
    } catch {
      this.msg.textContent = t("Could not cache {0} C++ compiler in this browser.", label);
    } finally {
      this.setBusy(false);
    }
  }

  async installApp(): Promise<void> {
    if (!this.deferredInstall) return;
    await this.deferredInstall.prompt();
    const { outcome } = await this.deferredInstall.userChoice;
    if (outcome === "accepted") {
      this.deferredInstall = null;
      this.installBtn.hidden = true;
    }
  }

  private async clearAll(): Promise<void> {
    if (this.busy) return;
    this.setBusy(true);
    try {
      await clearOffline(this.assets);
      await forget(this.assets);
      await this.refresh();
      this.msg.textContent = t("Offline cache cleared.");
    } finally {
      this.setBusy(false);
    }
  }
}
