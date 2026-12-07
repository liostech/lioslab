// Pure offline asset URL builders & formatting helpers (DOM-independent for Node tests).

export const CORE_OFFLINE_PATHS = [
  "engines/avr.wasm",
  "engines/esp.wasm",
  "engines/rp2040.wasm",
  "engines/stm32.wasm",
  "engines/bcm.wasm",
  "roms/esp32.bin",
  "roms/esp32c3.bin",
  "roms/esp32s3.bin",
  "roms/rp2040.bin",
  "boot/esp32.bin",
  "boot/esp32c3.bin",
  "boot/esp32s3.bin",
  "manifest.webmanifest",
  "icon-192.png",
  "icon-512.png",
] as const;

export const AVR_OFFLINE_PATHS = [
  "avr/cc1plus.z",
  "avr/as.z",
  "avr/ld.z",
  "avr/objcopy.z",
  "avr/headers.z",
  "avr/uno.z",
  "avr/mega.z",
  "avr/libs.json",
] as const;

export const MICROPYTHON_OFFLINE_PATHS = [
  "runtimes/micropython-esp32.bin",
  "runtimes/micropython-esp32c3.bin",
  "runtimes/micropython-esp32s3.bin",
  "runtimes/micropython-pico.uf2",
] as const;

export const PIO_OFFLINE_BOARDS: readonly { id: string; label: string; sizeHint: string }[] = [
  { id: "esp32", label: "ESP32", sizeHint: "~101 MB" },
  { id: "esp32s3", label: "ESP32-S3", sizeHint: "~104 MB" },
  { id: "esp32c3", label: "ESP32-C3", sizeHint: "~98 MB" },
  { id: "pico", label: "Pico", sizeHint: "~59 MB" },
  { id: "bluepill", label: "Blue Pill", sizeHint: "~52 MB" },
];

export interface DocLike {
  querySelectorAll(selector: string): Iterable<{ getAttribute(name: string): string | null }>;
}

export function normalizeAssetBase(assets: string, fallback = "https://lioslab.local/"): URL {
  const base = new URL(assets || "/", fallback);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  return base;
}

export function coreOfflineUrls(assets: string, fallback?: string): string[] {
  const base = normalizeAssetBase(assets, fallback);
  return CORE_OFFLINE_PATHS.map((p) => new URL(p, base).href);
}

export function avrOfflineUrls(assets: string, fallback?: string): string[] {
  const base = normalizeAssetBase(assets, fallback);
  return AVR_OFFLINE_PATHS.map((p) => new URL(p, base).href);
}

export function micropythonOfflineUrls(assets: string, fallback?: string): string[] {
  const base = normalizeAssetBase(assets, fallback);
  return MICROPYTHON_OFFLINE_PATHS.map((p) => new URL(p, base).href);
}

export function avrLibraryUrls(assets: string, libs: readonly { file?: string }[], fallback?: string): string[] {
  const base = normalizeAssetBase(assets, fallback);
  const out: string[] = [];
  for (const lib of libs) {
    if (!lib.file || !/^[\w.-]+$/.test(lib.file)) continue;
    out.push(new URL(`avr/libs/${lib.file}.z`, base).href);
  }
  return out;
}

/** Collect same-origin app shell URLs (page HTML + active Vite JS/CSS bundles). */
export function pageAssetUrls(doc: DocLike | null | undefined, currentUrl: string): string[] {
  const page = new URL(currentUrl);
  const urls: string[] = [new URL(page.pathname || "/", page.origin).href];
  if (!doc) return urls;
  for (const el of doc.querySelectorAll("script[src], link[href]")) {
    const raw = el.getAttribute("src") ?? el.getAttribute("href");
    if (!raw || raw.startsWith("data:") || raw.startsWith("blob:")) continue;
    try {
      const resolved = new URL(raw, page.href);
      if (resolved.origin !== page.origin) continue;
      if (/^\/api\//.test(resolved.pathname)) continue;
      urls.push(resolved.href);
    } catch {
      // Ignore malformed attribute values.
    }
  }
  return [...new Set(urls)];
}

export function allOfflineUrls(
  assets: string,
  doc?: DocLike | null,
  currentUrl?: string,
  avrLibs: readonly { file?: string }[] = [],
): string[] {
  const fallback = currentUrl ?? "https://lioslab.local/";
  const combined = [
    ...(currentUrl ? pageAssetUrls(doc, currentUrl) : []),
    ...coreOfflineUrls(assets, fallback),
    ...avrOfflineUrls(assets, fallback),
    ...avrLibraryUrls(assets, avrLibs, fallback),
    ...micropythonOfflineUrls(assets, fallback),
  ];
  return [...new Set(combined)];
}

export function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
