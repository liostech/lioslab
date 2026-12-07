// The service worker that keeps the compilers in the browser.

let begun: Promise<ServiceWorker | null> | null = null;

/** The worker once it answers for this page; null where there is none. */
export function keeper(assets: string): Promise<ServiceWorker | null> {
  if (!("serviceWorker" in navigator) || !isSecureContext) return Promise.resolve(null);
  return (begun ??= (async () => {
    const base = new URL(assets, location.href);
    await navigator.serviceWorker.register(new URL("compilers-sw.js", base), { scope: base.pathname, updateViaCache: "none" });
    await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 3000))]);
    for (let i = 0; i < 20 && !navigator.serviceWorker.controller; i++) await new Promise((r) => setTimeout(r, 50));
    return navigator.serviceWorker.controller;
  })().catch(() => null));
}

export interface OfflineStatus {
  ok?: boolean;
  offlineBytes: number;
  compilerBytes: number;
  cachedCount: number;
  hasCore: boolean;
  hasAvr: boolean;
  hasMicroPython: boolean;
  error?: string;
}

export interface PrecacheResult extends OfflineStatus {
  cached: number;
  skipped: number;
  failed: number;
}

async function ask<T extends { ok?: boolean; error?: string } = { ok?: boolean; bytes?: number; error?: string }>(assets: string, m: object): Promise<Partial<T>> {
  const w = await keeper(assets);
  if (!w) return {};
  return new Promise((done) => {
    const c = new MessageChannel();
    c.port1.onmessage = (ev) => {
      c.port1.close();
      done(ev.data ?? {});
    };
    w.postMessage(m, [c.port2]);
  });
}

/** Whether something may be fetched that was not asked for. */
export function mayFetch(): boolean {
  const c = (navigator as { connection?: { saveData?: boolean; type?: string; effectiveType?: string } }).connection;
  return !c?.saveData && c?.type !== "cellular" && !/2g|3g/.test(c?.effectiveType ?? "");
}

export const fetchAhead = (assets: string, url: string, bytes: number): Promise<{ ok?: boolean }> => ask(assets, { t: "fetch", url, bytes });
/** How much is kept in this browser. */
export const keptBytes = async (assets: string): Promise<number> => (await ask(assets, { t: "size" })).bytes ?? 0;
export const forget = (assets: string): Promise<unknown> => ask(assets, { t: "clear" });

/** Query offline & compiler cache status from the service worker. */
export async function offlineStatus(assets: string): Promise<OfflineStatus | null> {
  const res = await ask<OfflineStatus>(assets, { t: "offline-status" });
  if (!res.ok) return null;
  return {
    ok: true,
    offlineBytes: res.offlineBytes ?? 0,
    compilerBytes: res.compilerBytes ?? 0,
    cachedCount: res.cachedCount ?? 0,
    hasCore: !!res.hasCore,
    hasAvr: !!res.hasAvr,
    hasMicroPython: !!res.hasMicroPython,
  };
}

/** Pre-cache a list of same-origin URLs in the offline CacheStorage bucket. */
export async function precacheOffline(assets: string, urls: string[]): Promise<PrecacheResult | null> {
  const res = await ask<PrecacheResult>(assets, { t: "precache", urls });
  if (!res.ok) return null;
  return {
    ok: true,
    cached: res.cached ?? 0,
    skipped: res.skipped ?? 0,
    failed: res.failed ?? 0,
    offlineBytes: res.offlineBytes ?? 0,
    compilerBytes: res.compilerBytes ?? 0,
    cachedCount: res.cachedCount ?? 0,
    hasCore: !!res.hasCore,
    hasAvr: !!res.hasAvr,
    hasMicroPython: !!res.hasMicroPython,
  };
}

/** Delete the offline app/runtime CacheStorage bucket. */
export const clearOffline = (assets: string): Promise<unknown> => ask(assets, { t: "clear-offline" });
