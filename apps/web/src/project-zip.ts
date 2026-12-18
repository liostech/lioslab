// Pure-TypeScript ZIP archive builder & project exporter for PlatformIO, Arduino IDE, MicroPython, and ESP-IDF.

import { merge, type SourceFile } from "./avr/sketch.ts";
import type { ExportTarget } from "./frameworks.ts";
import { filterCodeFiles, findManifestFile, formatLibrarySpec, parseLibrariesTxt } from "./libraries/manifest.ts";

export interface ZipEntry {
  path: string;
  data: Uint8Array | string;
}

export interface ProjectExportOptions {
  target: ExportTarget;
  board: string;
  boardName?: string;
  projectName?: string;
  files: readonly SourceFile[];
  /** Installed MicroPython packages whose `.py` files should be bundled into `lib/` for MicroPython ZIP export. */
  pythonLibs?: readonly { name: string; files: readonly { path: string; text: string }[] }[];
  /** Optional LiosLab circuit JSON payload to include as `diagram.lioslab.json`. */
  circuitJson?: Record<string, unknown> | null;
}

interface PioBoardSpec {
  env: string;
  platform: string;
  board: string;
  extra?: string[];
}

const PIO_SPECS: Record<string, PioBoardSpec> = {
  uno: { env: "uno", platform: "atmelavr", board: "uno" },
  nano: { env: "nanoatmega328", platform: "atmelavr", board: "nanoatmega328" },
  mega: { env: "megaatmega2560", platform: "atmelavr", board: "megaatmega2560" },
  attiny85: { env: "attiny85", platform: "atmelavr", board: "attiny85" },
  esp32: { env: "esp32dev", platform: "espressif32", board: "esp32dev" },
  esp32cyd: { env: "esp32dev", platform: "espressif32", board: "esp32dev" },
  "m5stack-core": { env: "m5stack-core-esp32", platform: "espressif32", board: "m5stack-core-esp32" },
  esp32cam: { env: "esp32cam", platform: "espressif32", board: "esp32cam" },
  esp32c3: { env: "esp32-c3-devkitm-1", platform: "espressif32", board: "esp32-c3-devkitm-1" },
  esp32c3supermini: { env: "esp32-c3-devkitm-1", platform: "espressif32", board: "esp32-c3-devkitm-1" },
  "xiao-esp32c3": { env: "seeed_xiao_esp32c3", platform: "espressif32", board: "seeed_xiao_esp32c3" },
  esp32s3: { env: "esp32-s3-devkitc-1", platform: "espressif32", board: "esp32-s3-devkitc-1" },
  esp32s3cyd: { env: "esp32-s3-devkitc-1", platform: "espressif32", board: "esp32-s3-devkitc-1" },
  "xiao-esp32s3": { env: "seeed_xiao_esp32s3", platform: "espressif32", board: "seeed_xiao_esp32s3" },
  "xiao-esp32s3-sense": { env: "seeed_xiao_esp32s3", platform: "espressif32", board: "seeed_xiao_esp32s3" },
  "nano-esp32": { env: "arduino_nano_esp32", platform: "espressif32", board: "arduino_nano_esp32" },
  "m5stack-cardputer": { env: "m5stack-stamps3", platform: "espressif32", board: "m5stack-stamps3" },
  esp32c6: { env: "esp32-c6-devkitc-1", platform: "espressif32", board: "esp32-c6-devkitc-1" },
  "xiao-esp32c6": { env: "seeed_xiao_esp32c6", platform: "espressif32", board: "seeed_xiao_esp32c6" },
  esp32h2: { env: "esp32-h2-devkitm-1", platform: "espressif32", board: "esp32-h2-devkitm-1" },
  esp32p4: { env: "esp32-p4", platform: "espressif32", board: "esp32-p4" },
  pico: {
    env: "pico",
    platform: "https://github.com/maxgerhardt/platform-raspberrypi.git",
    board: "pico",
    extra: ["board_build.core = earlephilhower"],
  },
  picow: {
    env: "rpipicow",
    platform: "https://github.com/maxgerhardt/platform-raspberrypi.git",
    board: "rpipicow",
    extra: ["board_build.core = earlephilhower"],
  },
  "xiao-rp2040": {
    env: "seeed_xiao_rp2040",
    platform: "https://github.com/maxgerhardt/platform-raspberrypi.git",
    board: "seeed_xiao_rp2040",
    extra: ["board_build.core = earlephilhower"],
  },
  pico2: {
    env: "rpipico2",
    platform: "https://github.com/maxgerhardt/platform-raspberrypi.git",
    board: "rpipico2",
    extra: ["board_build.core = earlephilhower"],
  },
  badger2350: {
    env: "rpipico2",
    platform: "https://github.com/maxgerhardt/platform-raspberrypi.git",
    board: "rpipico2",
    extra: ["board_build.core = earlephilhower"],
  },
  "galactic-unicorn": {
    env: "rpipico2",
    platform: "https://github.com/maxgerhardt/platform-raspberrypi.git",
    board: "rpipico2",
    extra: ["board_build.core = earlephilhower"],
  },
  bluepill: { env: "bluepill_f103c8", platform: "ststm32", board: "bluepill_f103c8" },
  blackpill: { env: "blackpill_f411ce", platform: "ststm32", board: "blackpill_f411ce" },
  microbit: { env: "bbcmicrobit_v2", platform: "nordicnrf52", board: "bbcmicrobit_v2" },
};

const IDF_TARGETS: Record<string, string> = {
  esp32: "esp32",
  esp32cyd: "esp32",
  "m5stack-core": "esp32",
  esp32cam: "esp32",
  esp32c3: "esp32c3",
  esp32c3supermini: "esp32c3",
  "xiao-esp32c3": "esp32c3",
  esp32s3: "esp32s3",
  esp32s3cyd: "esp32s3",
  "xiao-esp32s3": "esp32s3",
  "xiao-esp32s3-sense": "esp32s3",
  "nano-esp32": "esp32s3",
  "m5stack-cardputer": "esp32s3",
  esp32c6: "esp32c6",
  "xiao-esp32c6": "esp32c6",
  esp32h2: "esp32h2",
  esp32p4: "esp32p4",
};

export function sanitizeProjectSlug(raw: string | undefined, fallback: string): string {
  const clean = (raw ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return clean || fallback || "lioslab-project";
}

function formatPioLibDeps(files: readonly SourceFile[]): string[] {
  const manifest = findManifestFile(files);
  if (!manifest) return [];
  const specs = parseLibrariesTxt(manifest.text).filter((s) => s.kind !== "py");
  return specs.map((s) => formatLibrarySpec({ name: s.name, version: s.version }));
}

/** Build the directory layout & file contents for a target local toolchain. */
export function buildProjectExportFiles(opts: ProjectExportOptions): ZipEntry[] {
  const slug = sanitizeProjectSlug(opts.projectName, opts.board);
  const root = `${slug}-${opts.target}`;
  const codeFiles = filterCodeFiles(opts.files);
  const manifest = findManifestFile(opts.files);
  const userReadme = opts.files.find((f) => f.name.toLowerCase() === "readme.md");
  const entries: ZipEntry[] = [];
  const added = new Set<string>();
  const push = (rel: string, data: Uint8Array | string) => {
    const clean = rel.replace(/^\/+/, "");
    const full = `${root}/${clean}`;
    if (added.has(full)) return;
    added.add(full);
    entries.push({ path: full, data });
  };

  if (opts.target === "platformio") {
    const spec = PIO_SPECS[opts.board] ?? PIO_SPECS.esp32;
    const libDeps = formatPioLibDeps(opts.files);
    const iniLines = [
      `; PlatformIO Project Configuration File (exported from LiosLab)`,
      `[env:${spec.env}]`,
      `platform = ${spec.platform}`,
      `board = ${spec.board}`,
      `framework = arduino`,
      `monitor_speed = 115200`,
      ...(spec.extra ?? []),
    ];
    if (libDeps.length) {
      iniLines.push("lib_deps =");
      for (const dep of libDeps) iniLines.push(`  ${dep}`);
    }
    push("platformio.ini", `${iniLines.join("\n")}\n`);

    const inoFiles = codeFiles.filter((f) => f.name.endsWith(".ino"));
    if (inoFiles.length) {
      push("src/main.cpp", merge(inoFiles));
    }
    for (const f of codeFiles) {
      if (f.name.endsWith(".ino") || f.name.endsWith(".py")) continue;
      if (/^(?:src|include|lib)\//.test(f.name)) push(f.name, f.text);
      else if (/\.h(pp)?$/.test(f.name)) push(`include/${f.name}`, f.text);
      else push(`src/${f.name}`, f.text);
    }
    if (manifest) push("libraries.txt", manifest.text);
    push(
      "README.md",
      userReadme?.text ?? [
        `# ${opts.projectName || opts.boardName || opts.board} (PlatformIO)`,
        "",
        "Exported from LiosLab.",
        "",
        "## Build & Upload",
        "```bash",
        "pio run",
        "pio run -t upload",
        "pio device monitor -b 115200",
        "```",
        "",
      ].join("\n"),
    );
  } else if (opts.target === "arduino") {
    const arduinoSlug = slug.replace(/[^a-zA-Z0-9_]/g, "_");
    const sketchDir = arduinoSlug || "sketch";
    const inoFiles = codeFiles.filter((f) => f.name.endsWith(".ino"));
    if (inoFiles.length) {
      push(`${sketchDir}/${sketchDir}.ino`, inoFiles[0].text);
      for (const extraIno of inoFiles.slice(1)) {
        const leaf = extraIno.name.split("/").pop()!;
        push(`${sketchDir}/${leaf}`, extraIno.text);
      }
    }
    for (const f of codeFiles) {
      if (f.name.endsWith(".ino") || f.name.endsWith(".py")) continue;
      push(`${sketchDir}/${f.name}`, f.text);
    }
    if (manifest) push("libraries.txt", manifest.text);
    const deps = formatPioLibDeps(opts.files);
    push(
      "README.md",
      userReadme?.text ?? [
        `# ${opts.projectName || opts.boardName || opts.board} (Arduino IDE)`,
        "",
        `Open \`${sketchDir}/${sketchDir}.ino\` in Arduino IDE 2.x.`,
        ...(deps.length
          ? [
              "",
              "## Required Libraries (from `libraries.txt`)",
              ...deps.map((d) => `- \`${d}\``),
              "",
              "Or install via `arduino-cli`:",
              "```bash",
              ...deps.map((d) => `arduino-cli lib install "${d}"`),
              "```",
            ]
          : []),
        "",
      ].join("\n"),
    );
  } else if (opts.target === "micropython") {
    const pyFiles = codeFiles.filter((f) => f.name.endsWith(".py"));
    if (pyFiles.length) {
      const hasMain = pyFiles.some((f) => f.name.toLowerCase() === "main.py");
      for (const [i, f] of pyFiles.entries()) {
        const dest = !hasMain && i === 0 ? "main.py" : f.name;
        push(dest, f.text);
      }
    } else {
      push("main.py", "# MicroPython entry point\nprint('Hello from LiosLab')\n");
    }
    for (const pkg of opts.pythonLibs ?? []) {
      for (const file of pkg.files) {
        const rel = file.path.replace(/^\/+/, "");
        push(rel.startsWith("lib/") ? rel : `lib/${rel}`, file.text);
      }
    }
    if (manifest) push("libraries.txt", manifest.text);
    push(
      "README.md",
      userReadme?.text ?? [
        `# ${opts.projectName || opts.boardName || opts.board} (MicroPython)`,
        "",
        "Exported from LiosLab.",
        "",
        "## Run on Hardware (`mpremote`)",
        "```bash",
        "mpremote fs cp -r . :",
        "mpremote reset",
        "```",
        "",
      ].join("\n"),
    );
  } else {
    // ESP-IDF project template for ESP32 family boards.
    const idfTarget = IDF_TARGETS[opts.board] ?? "esp32";
    const idfName = slug.replace(/[^a-zA-Z0-9_]/g, "_") || "lioslab_app";
    const mainSources: string[] = [];

    const inoFiles = codeFiles.filter((f) => f.name.endsWith(".ino"));
    const otherCpp = codeFiles.filter((f) => !f.name.endsWith(".ino") && !f.name.endsWith(".py"));

    if (inoFiles.length) {
      const merged = inoFiles.map((f) => f.text).join("\n\n");
      const hasAppMain = /\bapp_main\s*\(/.test(merged);
      const body = hasAppMain
        ? merged
        : [
            "// Exported from LiosLab Arduino sketch for ESP-IDF.",
            "// To build with Arduino APIs under ESP-IDF, add espressif/arduino-esp32 component,",
            "// or replace setup()/loop() with native ESP-IDF driver calls inside app_main().",
            "#include <stdio.h>",
            '#include "freertos/FreeRTOS.h"',
            '#include "freertos/task.h"',
            "",
            merged,
            "",
            'extern "C" void app_main(void) {',
            "  setup();",
            "  while (true) {",
            "    loop();",
            "    vTaskDelay(1);",
            "  }",
            "}",
            "",
          ].join("\n");
      push("main/main.cpp", body);
      mainSources.push("main.cpp");
    }

    for (const f of otherCpp) {
      const rel = f.name.replace(/^(?:src|include)\//, "");
      push(`main/${rel}`, f.text);
      if (/\.(?:c|cpp|S)$/.test(rel)) mainSources.push(rel);
    }
    if (!mainSources.length) {
      push(
        "main/main.c",
        '#include <stdio.h>\n#include "freertos/FreeRTOS.h"\n#include "freertos/task.h"\n\nvoid app_main(void) {\n  printf("Hello from LiosLab ESP-IDF\\n");\n}\n',
      );
      mainSources.push("main.c");
    }

    push(
      "CMakeLists.txt",
      [
        "cmake_minimum_required(VERSION 3.16)",
        "include($ENV{IDF_PATH}/tools/cmake/project.cmake)",
        `project(${idfName})`,
        "",
      ].join("\n"),
    );
    const incDirs = [...new Set([".", ...otherCpp.map((f) => f.name.replace(/^(?:src|include)\//, "")).filter((n) => n.includes("/")).map((n) => n.slice(0, n.lastIndexOf("/")))])];
    push(
      "main/CMakeLists.txt",
      `idf_component_register(\n  SRCS ${mainSources.map((s) => `"${s}"`).join(" ")}\n  INCLUDE_DIRS ${incDirs.map((d) => `"${d}"`).join(" ")}\n)\n`,
    );
    push("sdkconfig.defaults", `CONFIG_IDF_TARGET="${idfTarget}"\n`);
    push(
      "README.md",
      userReadme?.text ?? [
        `# ${opts.projectName || opts.boardName || opts.board} (ESP-IDF)`,
        "",
        "Exported from LiosLab.",
        "",
        "## Build & Flash",
        "```bash",
        `idf.py set-target ${idfTarget}`,
        "idf.py build flash monitor",
        "```",
        "",
      ].join("\n"),
    );
  }

  if (opts.circuitJson) {
    push("diagram.lioslab.json", `${JSON.stringify(opts.circuitJson, null, 2)}\n`);
  }

  return entries;
}

// ---- Pure TypeScript PKZIP (STORE, UTF-8 filenames, CRC-32) ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Create a standard PKZIP archive from file entries (zero external dependencies). */
export function createZip(entries: readonly ZipEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const prepared = entries.map((e) => {
    const nameBytes = enc.encode(e.path.replace(/^\/+/, ""));
    const dataBytes = typeof e.data === "string" ? enc.encode(e.data) : e.data;
    return { nameBytes, dataBytes, crc: crc32(dataBytes) };
  });

  let localTotal = 0;
  let centralTotal = 0;
  for (const f of prepared) {
    localTotal += 30 + f.nameBytes.length + f.dataBytes.length;
    centralTotal += 46 + f.nameBytes.length;
  }

  const out = new Uint8Array(localTotal + centralTotal + 22);
  const view = new DataView(out.buffer);
  const offsets: number[] = [];
  let at = 0;

  // Local file headers + file data
  for (const f of prepared) {
    offsets.push(at);
    view.setUint32(at, 0x04034b50, true); // local header signature
    view.setUint16(at + 4, 20, true);     // version needed (2.0)
    view.setUint16(at + 6, 0x0800, true); // UTF-8 filename flag
    view.setUint16(at + 8, 0, true);      // method 0 = STORE
    view.setUint16(at + 10, 0, true);     // mod time
    view.setUint16(at + 12, 0x5421, true); // mod date
    view.setUint32(at + 14, f.crc, true);
    view.setUint32(at + 18, f.dataBytes.length, true);
    view.setUint32(at + 22, f.dataBytes.length, true);
    view.setUint16(at + 26, f.nameBytes.length, true);
    view.setUint16(at + 28, 0, true);     // extra length
    out.set(f.nameBytes, at + 30);
    at += 30 + f.nameBytes.length;
    out.set(f.dataBytes, at);
    at += f.dataBytes.length;
  }

  // Central directory headers
  const centralStart = at;
  for (let i = 0; i < prepared.length; i++) {
    const f = prepared[i];
    view.setUint32(at, 0x02014b50, true); // central header signature
    view.setUint16(at + 4, 20, true);     // version made by
    view.setUint16(at + 6, 20, true);     // version needed
    view.setUint16(at + 8, 0x0800, true); // UTF-8 flag
    view.setUint16(at + 10, 0, true);     // STORE
    view.setUint16(at + 12, 0, true);
    view.setUint16(at + 14, 0x5421, true);
    view.setUint32(at + 16, f.crc, true);
    view.setUint32(at + 20, f.dataBytes.length, true);
    view.setUint32(at + 24, f.dataBytes.length, true);
    view.setUint16(at + 28, f.nameBytes.length, true);
    view.setUint16(at + 30, 0, true);
    view.setUint16(at + 32, 0, true);
    view.setUint16(at + 34, 0, true);
    view.setUint16(at + 36, 0, true);
    view.setUint32(at + 38, 0, true);
    view.setUint32(at + 42, offsets[i], true);
    out.set(f.nameBytes, at + 46);
    at += 46 + f.nameBytes.length;
  }

  // End of central directory record
  view.setUint32(at, 0x06054b50, true);
  view.setUint16(at + 4, 0, true);
  view.setUint16(at + 6, 0, true);
  view.setUint16(at + 8, prepared.length, true);
  view.setUint16(at + 10, prepared.length, true);
  view.setUint32(at + 12, centralTotal, true);
  view.setUint32(at + 16, centralStart, true);
  view.setUint16(at + 20, 0, true);

  return out;
}

export function exportProjectZip(opts: ProjectExportOptions): { fileName: string; bytes: Uint8Array; entries: ZipEntry[] } {
  const entries = buildProjectExportFiles(opts);
  const slug = sanitizeProjectSlug(opts.projectName, opts.board);
  return {
    fileName: `${slug}-${opts.target}.zip`,
    bytes: createZip(entries),
    entries,
  };
}
