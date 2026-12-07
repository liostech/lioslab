import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

import {
  allOfflineUrls,
  AVR_OFFLINE_PATHS,
  avrLibraryUrls,
  avrOfflineUrls,
  CORE_OFFLINE_PATHS,
  coreOfflineUrls,
  formatMegabytes,
  MICROPYTHON_OFFLINE_PATHS,
  micropythonOfflineUrls,
  pageAssetUrls,
} from "../src/offline-assets.ts";

const WEB_PUBLIC = new URL("../public/", import.meta.url);
const LAB_PUBLIC = new URL("../../lab/public/", import.meta.url);

test("every offline pack file exists on disk in apps/web/public", () => {
  for (const rel of [...CORE_OFFLINE_PATHS, ...AVR_OFFLINE_PATHS, ...MICROPYTHON_OFFLINE_PATHS]) {
    assert.ok(existsSync(new URL(rel, WEB_PUBLIC)), `missing offline asset: ${rel}`);
  }
});

test("URL builders produce deduplicated same-origin URLs", () => {
  const base = "https://lioslab.dev/";
  const core = coreOfflineUrls(base);
  const avr = avrOfflineUrls(base);
  const mpy = micropythonOfflineUrls(base);
  assert.equal(core.length, CORE_OFFLINE_PATHS.length);
  assert.equal(avr.length, AVR_OFFLINE_PATHS.length);
  assert.equal(mpy.length, MICROPYTHON_OFFLINE_PATHS.length);
  assert.ok(core.includes("https://lioslab.dev/engines/esp.wasm"));
  assert.ok(avr.includes("https://lioslab.dev/avr/cc1plus.z"));
  assert.ok(mpy.includes("https://lioslab.dev/runtimes/micropython-esp32s3.bin"));

  const libs = avrLibraryUrls(base, [{ file: "Servo" }, { file: "../evil" }, { file: "Wire" }, {}]);
  assert.deepEqual(libs, ["https://lioslab.dev/avr/libs/Servo.z", "https://lioslab.dev/avr/libs/Wire.z"]);

  const fakeDoc = {
    querySelectorAll() {
      return [
        { getAttribute: (k: string) => (k === "src" ? "/assets/main-abc.js" : null) },
        { getAttribute: (k: string) => (k === "href" ? "/assets/style-abc.css" : null) },
        { getAttribute: (k: string) => (k === "href" ? "https://external.example/app.js" : null) },
        { getAttribute: (k: string) => (k === "href" ? "/api/health" : null) },
        { getAttribute: (k: string) => (k === "href" ? "data:image/svg+xml,foo" : null) },
      ];
    },
  };
  const page = pageAssetUrls(fakeDoc, "https://lioslab.dev/bench?demo=blink");
  assert.deepEqual(page, [
    "https://lioslab.dev/bench",
    "https://lioslab.dev/assets/main-abc.js",
    "https://lioslab.dev/assets/style-abc.css",
  ]);

  const all = allOfflineUrls(base, fakeDoc, "https://lioslab.dev/bench", [{ file: "Servo" }]);
  assert.equal(all.length, new Set(all).size);
  assert.ok(all.includes("https://lioslab.dev/bench"));
  assert.ok(all.includes("https://lioslab.dev/avr/libs/Servo.z"));
  assert.ok(all.includes("https://lioslab.dev/runtimes/micropython-pico.uf2"));
});

test("formatMegabytes formats bytes cleanly", () => {
  assert.equal(formatMegabytes(0), "0 MB");
  assert.equal(formatMegabytes(-5), "0 MB");
  assert.equal(formatMegabytes(512 * 1024), "512 KB");
  assert.equal(formatMegabytes(18.4 * 1024 * 1024), "18.4 MB");
});

test("compilers-sw.js parses cleanly and preserves compiler + offline caching handlers", () => {
  const swSource = readFileSync(new URL("compilers-sw.js", WEB_PUBLIC), "utf8");
  assert.doesNotThrow(() => new vm.Script(swSource, { filename: "compilers-sw.js" }));
  assert.match(swSource, /const STORE = "lioslab-compilers-1"/);
  assert.match(swSource, /const OFFLINE_STORE = "lioslab-offline-v1"/);
  assert.match(swSource, /t === "precache"/);
  assert.match(swSource, /t === "offline-status"/);
  assert.match(swSource, /t === "clear-offline"/);
});

test("web and lab PWA manifests are valid and reference existing icons", () => {
  for (const [label, dir, expectedStart] of [
    ["web", WEB_PUBLIC, "/"],
    ["lab", LAB_PUBLIC, "/bench"],
  ] as const) {
    const manifestPath = new URL("manifest.webmanifest", dir);
    assert.ok(existsSync(manifestPath), `${label} manifest.webmanifest missing`);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      name: string;
      short_name: string;
      start_url: string;
      display: string;
      icons: { src: string; sizes: string; type: string }[];
    };
    assert.ok(manifest.name.length > 0, `${label} manifest missing name`);
    assert.ok(manifest.short_name.length > 0, `${label} manifest missing short_name`);
    assert.equal(manifest.start_url, expectedStart);
    assert.equal(manifest.display, "standalone");
    const sizes = new Set(manifest.icons.map((i) => i.sizes));
    assert.ok(sizes.has("192x192"), `${label} manifest missing 192x192 icon`);
    assert.ok(sizes.has("512x512"), `${label} manifest missing 512x512 icon`);
    for (const icon of manifest.icons) {
      const rel = icon.src.replace(/^\//, "");
      assert.ok(existsSync(new URL(rel, dir)), `${label} icon missing on disk: ${rel}`);
    }
  }
});
