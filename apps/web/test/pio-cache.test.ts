// Comprehensive local verification of PioClient multi-board caching, persistent recipes,
// binary artifact cache, incremental `.o` compilation, library changes, and error recovery.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { KernelHandle } from "unkernel/web";
import type { LibraryInfo } from "../src/avr/build.ts";
import type { SourceFile } from "../src/avr/sketch.ts";
import { MemoryPioCache, artifactKey, objectHash, recipeKey } from "../src/pio/cache.ts";
import { PioClient, ROOT, projectFiles, type PioResult, type Progress } from "../src/pio/client.ts";

interface MockVmMetrics {
  boots: number;
  stops: number;
  pioRuns: number;
  compiles: string[]; // source paths compiled via g++ -c in follow()
  links: number;
  lastRunScript: string;
}

/**
 * Deterministic in-process mock of `KernelHandle` that faithfully models:
 * - tmpfs file state (`.o` files, `firmware.bin`, `bootloader.bin`, `partitions.bin`)
 * - `pio run -v` verbose command emission (so `recipeOf` parses real commands)
 * - `follow()` script execution (checking which `.o` files are compiled vs preserved)
 * - Optional injected compile error or non-code stale-recipe failure
 */
class FakeKernel {
  readonly board: string;
  readonly objs = new Set<string>();
  readonly metrics: MockVmMetrics;
  failNextFollowWith = "";
  failNextCompileWith = "";
  buildSeq = 0;

  constructor(board: string, metrics: MockVmMetrics) {
    this.board = board;
    this.metrics = metrics;
  }

  asHandle(): KernelHandle {
    const self = this;
    const handle = {
      async exec(cmd: string, args: string[], opts?: { input?: string; encoding?: string }) {
        if (cmd === "sh" && args[0] === "-s") {
          const script = opts?.input ?? "";
          // Simulate `MOUNT`
          if (script.includes("mount -t squashfs")) return { exitCode: 0, stdout: "", stderr: "" };
          // Simulate `put`: track `.o` deletions accurately
          if (script.includes("find ") && script.includes("-name '*.o'")) {
            self.objs.clear();
          }
          for (const m of script.matchAll(/rm -f '\.pio\/build\/[^/]+\/src\/([^']+\.o)'/g)) {
            self.objs.delete(m[1]);
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "sh" && args[0] === "-c") {
          if (args[1]?.includes("-name '*.o'")) self.objs.clear();
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd === "cat") {
          const p = args[0] ?? "";
          if (p === "/sys/block/wda/stat") return { exitCode: 0, stdout: "0 0 100 0", stderr: "" };
          if (p.endsWith("bootloader.bin") || p.endsWith("partitions.bin") || p.endsWith("firmware.bin")) {
            // Deterministic binary encoding board + seq + compiled object set
            const tag = `${self.board}:${self.buildSeq}:${[...self.objs].sort().join(",")}`;
            const bytes = new TextEncoder().encode(tag);
            return { exitCode: 0, stdout: opts?.encoding === "buffer" ? bytes : tag, stderr: "" };
          }
        }
        if (cmd === "chroot") {
          // Precompiled Arduino.h background task
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async spawn(_cmd: string, args: string[]) {
        const script = args[args.length - 1] ?? "";
        self.metrics.lastRunScript = script;
        let out = "";
        let exitCode = 0;

        if (script.includes("pio run -e ")) {
          self.metrics.pioRuns++;
          self.buildSeq++;
          // Discover sources written in this project via `PioClient`'s `placed` tracked on subclass
          const sources = self.currentSources;
          const compileLines: string[] = [];
          for (const s of sources) {
            const obj = `${s.slice(4)}.o`;
            self.objs.add(obj);
            compileLines.push(
              `xtensa-${self.board}-elf-g++ -o .pio/build/${self.board}/src/${obj} -c -Os -Isrc ${s}`,
            );
          }
          const objArgs = sources.map((s) => `.pio/build/${self.board}/src/${s.slice(4)}.o`).join(" ");
          out = [
            "Scanning dependencies...",
            ...compileLines,
            `xtensa-${self.board}-elf-g++ -o .pio/build/${self.board}/firmware.elf -Wl,--gc-sections ${objArgs} -lc`,
            `Flash: [==        ]  20.0% (used 262144 bytes from 1310720 bytes)`,
            `"/opt/platformio/packages/tool-esptool/esptool" --chip ${self.board} elf2image -o .pio/build/${self.board}/firmware.bin .pio/build/${self.board}/firmware.elf`,
            `Successfully created ${self.board} image.`,
            "",
          ].join("\n");
        } else {
          // `follow()` recipe fast-path execution
          if (self.failNextFollowWith) {
            out = self.failNextFollowWith;
            self.failNextFollowWith = "";
            exitCode = 1;
          } else if (self.failNextCompileWith) {
            out = self.failNextCompileWith;
            self.failNextCompileWith = "";
            exitCode = 1;
          } else {
            self.buildSeq++;
            for (const m of script.matchAll(/ -o \.pio\/build\/[^/]+\/src\/(\S+\.o) (?:-include \S+ )?-c .* (src\/\S+)/g)) {
              // Avoid double-counting echoed `$$` lines: only count actual executed lines outside heredoc
              void m;
            }
            const realLines = script.split("\n").filter((l) => !l.startsWith("$$ ") && !l.startsWith("echo "));
            for (const l of realLines) {
              const cm = / -o \.pio\/build\/[^/]+\/src\/(\S+\.o) .*?(src\/[\w./+-]+)\)?(?:\s*&.*)?$/.exec(l);
              if (cm) {
                self.objs.add(cm[1]);
                self.metrics.compiles.push(cm[2]);
              }
              if (/ -o \.pio\/build\/[^/]+\/firmware\.elf /.test(l)) {
                self.metrics.links++;
              }
            }
            out = "@@ Compiling\n@@ Linking\n@@ Making the firmware\n";
          }
        }

        const encoded = new TextEncoder().encode(out);
        let readOnce = false;
        return {
          stdout: new ReadableStream<Uint8Array>({
            pull(ctrl) {
              if (!readOnce) {
                readOnce = true;
                ctrl.enqueue(encoded);
              } else {
                ctrl.close();
              }
            },
          }),
          stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
          stdin: new WritableStream<Uint8Array>(),
          exitCode,
          ended: Promise.resolve(),
          kill() {},
          async close() {},
        };
      },
      stop() {
        self.metrics.stops++;
      },
    };
    return handle as unknown as KernelHandle;
  }

  currentSources: string[] = ["src/sketch.cpp"];
}

/** Test harness subclass of `PioClient` backed by `FakeKernel` & injectable `MemoryPioCache`. */
class TestPioClient extends PioClient {
  readonly metrics: MockVmMetrics = { boots: 0, stops: 0, pioRuns: 0, compiles: [], links: 0, lastRunScript: "" };
  builtByBoard: Record<string, number> = { esp32: 1000, esp32s3: 1000, pico: 1000 };
  activeVm: FakeKernel | null = null;
  pendingSources: string[] = ["src/sketch.cpp"];

  constructor(cache: MemoryPioCache) {
    super("http://localhost/", cache);
  }

  override async available(board: string) {
    const canon = board === "esp32cyd" ? "esp32" : board;
    return {
      size: 100,
      platformio: "6.1",
      platform: canon,
      libraries: ["WiFi", "WebServer", "Wire", "SPI"],
      built: this.builtByBoard[canon] ?? 1000,
    };
  }

  override async offered() {
    return [];
  }

  protected override async kernel(board: string): Promise<KernelHandle> {
    this.metrics.boots++;
    const fk = new FakeKernel(board, this.metrics);
    fk.currentSources = this.pendingSources;
    this.activeVm = fk;
    return fk.asHandle();
  }

  async runBuild(board: string, files: SourceFile[], extra: LibraryInfo[] = []): Promise<PioResult> {
    const project = projectFiles(files, extra);
    this.pendingSources = [...project.keys()].filter((p) => p.startsWith("src/") && /\.(cpp|cc|cxx|c)$/i.test(p));
    if (this.activeVm) this.activeVm.currentSources = this.pendingSources;
    const steps: string[] = [];
    const on: Progress = { step: (w) => steps.push(w), line: () => {} };
    return this.build(board, files, extra, new AbortController().signal, on);
  }
}

test("Scenario 1 & 2: Cold build -> identical re-run hits artifact cache (0 VM work) -> code edit hits fast recipe (0 pio run)", async () => {
  const cache = new MemoryPioCache();
  const pio = new TestPioClient(cache);
  const wifiV1 = [{ name: "sketch.ino", text: '#include <WiFi.h>\n#include <WebServer.h>\nvoid setup(){ Serial.begin(115200); }\nvoid loop(){}\n' }];

  // 1. Cold build (no recipe yet for WiFi+WebServer)
  const r1 = await pio.runBuild("esp32s3", wifiV1);
  assert.ok(r1.image && r1.image.length > 0);
  assert.equal(r1.cache, "full");
  assert.equal(pio.metrics.boots, 1);
  assert.equal(pio.metrics.pioRuns, 1);

  // 2. Identical re-run -> instant artifact cache HIT!
  const r2 = await pio.runBuild("esp32s3", wifiV1);
  assert.equal(r2.cache, "artifact");
  assert.deepEqual(r2.image, r1.image);
  assert.equal(pio.metrics.pioRuns, 1);
  assert.equal(pio.metrics.compiles.length, 0);
  assert.equal(pio.metrics.links, 0);

  // 3. Edit code (same #includes, no new dependency) -> recipe fast path (0 pio run!)
  const wifiV2 = [{ name: "sketch.ino", text: '#include <WiFi.h>\n#include <WebServer.h>\nvoid setup(){ Serial.begin(9600); }\nvoid loop(){ delay(10); }\n' }];
  const r3 = await pio.runBuild("esp32s3", wifiV2);
  assert.ok(r3.image);
  assert.equal(r3.cache, "recipe");
  assert.equal(pio.metrics.pioRuns, 1, "Must NOT re-run pio when only sketch body changed");
  assert.deepEqual(pio.metrics.compiles, ["src/sketch.cpp"]);
  assert.equal(pio.metrics.links, 1);
});

test("Scenario 3: Multi-board (ESP32 <-> ESP32-S3) preserves recipes across VM switches and avoids VM teardown on cached re-run", async () => {
  const cache = new MemoryPioCache();
  const pio = new TestPioClient(cache);

  const b1Code1 = [{ name: "sketch.ino", text: '#include <WiFi.h>\nvoid setup(){ /* client v1 */ }\nvoid loop(){}\n' }];
  const b2Code1 = [{ name: "sketch.ino", text: '#include <WiFi.h>\n#include <WebServer.h>\nvoid setup(){ /* server v1 */ }\nvoid loop(){}\n' }];

  // Build Board 1 (esp32)
  const a1 = await pio.runBuild("esp32", b1Code1);
  assert.equal(a1.cache, "full");
  assert.equal(pio.metrics.boots, 1);
  assert.equal(pio.metrics.pioRuns, 1);

  // Build Board 2 (esp32s3) -> stops esp32 VM, boots esp32s3 VM
  const b1 = await pio.runBuild("esp32s3", b2Code1);
  assert.equal(b1.cache, "full");
  assert.equal(pio.metrics.boots, 2);
  assert.equal(pio.metrics.stops, 1);
  assert.equal(pio.metrics.pioRuns, 2);

  // Re-run Board 1 unchanged -> artifact cache HIT without killing esp32s3 VM!
  const a1Cached = await pio.runBuild("esp32", b1Code1);
  assert.equal(a1Cached.cache, "artifact");
  assert.equal(pio.metrics.boots, 2, "Artifact hit must NOT reboot esp32 VM");
  assert.equal(pio.metrics.stops, 1, "Artifact hit must NOT stop esp32s3 VM");

  // Edit Board 1 (esp32, still WiFi.h) -> switches VM to esp32, HITS persisted esp32 recipe (0 pio run!)
  const b1Code2 = [{ name: "sketch.ino", text: '#include <WiFi.h>\nvoid setup(){ /* client v2 */ }\nvoid loop(){}\n' }];
  const a2 = await pio.runBuild("esp32", b1Code2);
  assert.equal(a2.cache, "recipe");
  assert.equal(pio.metrics.pioRuns, 2, "Persisted esp32 recipe must survive board switch!");

  // Edit Board 2 (esp32s3, still WiFi+WebServer) -> switches VM back to esp32s3, HITS persisted esp32s3 recipe (0 pio run!)
  const b2Code2 = [{ name: "sketch.ino", text: '#include <WiFi.h>\n#include <WebServer.h>\nvoid setup(){ /* server v2 */ }\nvoid loop(){}\n' }];
  const b2 = await pio.runBuild("esp32s3", b2Code2);
  assert.equal(b2.cache, "recipe");
  assert.equal(pio.metrics.pioRuns, 2, "Persisted esp32s3 recipe must survive board switch!");
});

test("Scenario 4: Page reload (fresh PioClient with same cache store) hits artifact & persistent recipes", async () => {
  const sharedStore = new MemoryPioCache();
  const sketchV1 = [{ name: "sketch.ino", text: '#include <Wire.h>\nvoid setup(){ Wire.begin(); }\nvoid loop(){}\n' }];
  const sketchV2 = [{ name: "sketch.ino", text: '#include <Wire.h>\nvoid setup(){ Wire.begin(21, 22); }\nvoid loop(){}\n' }];

  const session1 = new TestPioClient(sharedStore);
  const r1 = await session1.runBuild("esp32", sketchV1);
  assert.equal(r1.cache, "full");
  assert.equal(session1.metrics.pioRuns, 1);

  // Simulate full browser reload: brand new PioClient instance!
  const session2 = new TestPioClient(sharedStore);
  const r2 = await session2.runBuild("esp32", sketchV1);
  assert.equal(r2.cache, "artifact");
  assert.equal(session2.metrics.boots, 0, "Reload + identical sketch should not even boot VM!");

  // Edit code after reload -> boots VM once, skips `pio run` using persisted recipe!
  const r3 = await session2.runBuild("esp32", sketchV2);
  assert.equal(r3.cache, "recipe");
  assert.equal(session2.metrics.boots, 1);
  assert.equal(session2.metrics.pioRuns, 0, "Reload + code edit must reuse persisted recipe without pio run!");
});

test("Scenario 5: Multi-file project performs incremental `.o` compilation and invalidates on header edit", async () => {
  const cache = new MemoryPioCache();
  const pio = new TestPioClient(cache);

  const makeFiles = (sketch: string, helper: string, hdr: string): SourceFile[] => [
    { name: "sketch.ino", text: `#include "helper.h"\n${sketch}` },
    { name: "helper.cpp", text: `#include "helper.h"\n${helper}` },
    { name: "helper.h", text: hdr },
  ];

  // 1. Cold build compiles both sketch.cpp and helper.cpp
  const r1 = await pio.runBuild("esp32s3", makeFiles("void setup(){ f(); } void loop(){}", "void f(){}", "void f();"));
  assert.equal(r1.cache, "full");
  assert.equal(pio.metrics.pioRuns, 1);

  // 2. Edit ONLY sketch.ino -> incremental: compiles ONLY src/sketch.cpp (skips src/helper.cpp!)
  pio.metrics.compiles.length = 0;
  const r2 = await pio.runBuild("esp32s3", makeFiles("void setup(){ f(); delay(1); } void loop(){}", "void f(){}", "void f();"));
  assert.equal(r2.cache, "recipe-incremental");
  assert.deepEqual(pio.metrics.compiles, ["src/sketch.cpp"]);

  // 3. Edit ONLY helper.cpp -> incremental: compiles ONLY src/helper.cpp (skips src/sketch.cpp!)
  pio.metrics.compiles.length = 0;
  const r3 = await pio.runBuild("esp32s3", makeFiles("void setup(){ f(); delay(1); } void loop(){}", "void f(){ int x=1; (void)x; }", "void f();"));
  assert.equal(r3.cache, "recipe-incremental");
  assert.deepEqual(pio.metrics.compiles, ["src/helper.cpp"]);

  // 4. Edit helper.h -> safely invalidates & recompiles BOTH translation units!
  pio.metrics.compiles.length = 0;
  const r4 = await pio.runBuild("esp32s3", makeFiles("void setup(){ f(); delay(1); } void loop(){}", "void f(){ int x=1; (void)x; }", "void f(); // v2"));
  assert.equal(r4.cache, "recipe");
  assert.deepEqual(pio.metrics.compiles.sort(), ["src/helper.cpp", "src/sketch.cpp"]);
  assert.equal(pio.metrics.pioRuns, 1, "All 3 edits stayed on recipe fast path (0 extra pio runs)");
});

test("Scenario 6: Adding/editing libraries invalidates shape safely and isolates 3rd-party tmpfs libs across reloads", async () => {
  const store = new MemoryPioCache();
  const pio = new TestPioClient(store);

  const libV1: LibraryInfo = {
    name: "MySensor", version: "1.0.0", about: "", headers: ["MySensor.h"],
    files: new Map([["MySensor.h", new TextEncoder().encode("int readS();")], ["MySensor.cpp", new TextEncoder().encode("int readS(){return 1;}")]]),
  };
  const libV2: LibraryInfo = {
    ...libV1,
    files: new Map([["MySensor.h", new TextEncoder().encode("int readS();")], ["MySensor.cpp", new TextEncoder().encode("int readS(){return 42;}")]]),
  };

  // 1. Build with 3rd-party lib -> full pio run
  const r1 = await pio.runBuild("esp32", [{ name: "sketch.ino", text: '#include "MySensor.h"\nvoid setup(){ readS(); }\nvoid loop(){}\n' }], [libV1]);
  assert.equal(r1.cache, "full");
  assert.equal(pio.metrics.pioRuns, 1);

  // 2. Edit sketch in SAME VM with same 3rd-party lib -> hits VM-session recipe (0 pio run!)
  const r2 = await pio.runBuild("esp32", [{ name: "sketch.ino", text: '#include "MySensor.h"\nvoid setup(){ int v = readS(); (void)v; }\nvoid loop(){}\n' }], [libV1]);
  assert.equal(r2.cache, "recipe");
  assert.equal(pio.metrics.pioRuns, 1);

  // 3. Modify 3rd-party library file -> shape hash changes -> triggers full pio run!
  const r3 = await pio.runBuild("esp32", [{ name: "sketch.ino", text: '#include "MySensor.h"\nvoid setup(){ int v = readS(); (void)v; }\nvoid loop(){}\n' }], [libV2]);
  assert.equal(r3.cache, "full");
  assert.equal(pio.metrics.pioRuns, 2);

  // 4. Reload (new VM) + edited sketch with 3rd-party lib -> does NOT reuse stale tmpfs recipe, cleanly runs pio run!
  const reloaded = new TestPioClient(store);
  const r4 = await reloaded.runBuild("esp32", [{ name: "sketch.ino", text: '#include "MySensor.h"\nvoid setup(){ delay(5); readS(); }\nvoid loop(){}\n' }], [libV2]);
  assert.equal(r4.cache, "full");
  assert.equal(reloaded.metrics.pioRuns, 1);
});

test("Scenario 7, 8 & 9: Toolchain version invalidation, compile error & stale-recipe fallback, CYD alias, and LRU eviction", async () => {
  const store = new MemoryPioCache();
  const pio = new TestPioClient(store);
  const code = [{ name: "sketch.ino", text: '#include <SPI.h>\nvoid setup(){ SPI.begin(); }\nvoid loop(){}\n' }];

  // Build on esp32cyd (aliases to esp32)
  const cyd1 = await pio.runBuild("esp32cyd", code);
  assert.equal(cyd1.cache, "full");
  // Same sketch on esp32 hits the exact same artifact cache!
  const esp1 = await pio.runBuild("esp32", code);
  assert.equal(esp1.cache, "artifact");

  // Bump squashfs built timestamp -> invalidates old artifact & old recipe!
  pio.builtByBoard.esp32 = 2000;
  const espNew = await pio.runBuild("esp32", code);
  assert.equal(espNew.cache, "full");
  assert.equal(pio.metrics.pioRuns, 2);

  // Compile error: does not cache failed build and leaves recipe intact
  pio.activeVm!.failNextCompileWith = "src/sketch.cpp:2:1: error: expected ';' before '}' token\n";
  const bad = await pio.runBuild("esp32", [{ name: "sketch.ino", text: '#include <SPI.h>\nvoid setup(){ broken }\nvoid loop(){}\n' }]);
  assert.equal(bad.image, undefined);
  assert.equal(bad.problems.length, 1);
  assert.equal(pio.metrics.pioRuns, 2, "Syntax error must NOT trigger unnecessary pio run fallback");

  // Stale non-code recipe failure (e.g. missing archive) -> deletes stale recipe and auto-recovers via pio run!
  pio.activeVm!.failNextFollowWith = "ld: cannot find -lmissing_archive\n";
  const recovered = await pio.runBuild("esp32", [{ name: "sketch.ino", text: '#include <SPI.h>\nvoid setup(){ SPI.begin(14,12,13,15); }\nvoid loop(){}\n' }]);
  assert.ok(recovered.image, "Must recover automatically via pio run");
  assert.equal(recovered.cache, "full");
  assert.equal(pio.metrics.pioRuns, 3);

  // Verify cache key isolation & LRU cap
  const pA = projectFiles([{ name: "sketch.ino", text: "a" }], []);
  const pB = projectFiles([{ name: "sketch.ino", text: "b" }], []);
  assert.notEqual(artifactKey("esp32", 1, pA), artifactKey("esp32", 1, pB));
  assert.notEqual(artifactKey("esp32", 1, pA), artifactKey("esp32s3", 1, pA));
  assert.notEqual(recipeKey("esp32", 1, "s"), recipeKey("esp32", 2, "s"));
  assert.notEqual(objectHash("src/sketch.cpp", "g++ -c", pA), objectHash("src/sketch.cpp", "g++ -c", pB));

  const lru = new MemoryPioCache({ maxRecipes: 2, maxArtifactBytes: 100 });
  await lru.putArtifact("k1", { image: new Uint8Array(60), log: "", problems: [] });
  await lru.putArtifact("k2", { image: new Uint8Array(60), log: "", problems: [] });
  assert.equal(await lru.getArtifact("k1"), null, "LRU must evict oldest artifact when exceeding byte cap");
  assert.ok(await lru.getArtifact("k2"));
});
