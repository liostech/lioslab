// Compiles a sketch with PlatformIO in a Linux that runs in the page (unkernel).
// The image is made by scripts/build-pio.mjs.

import type { KernelHandle } from "unkernel/web";
import { parseProblems, type LibraryInfo, type Problem } from "../avr/build.ts";
import { unpack } from "../avr/pack.ts";
import { includes, merge, type SourceFile } from "../avr/sketch.ts";
import { artifactKey, defaultPioCache, objectHash, recipeKey, type PioCacheStore } from "./cache.ts";
import { fetchAhead, keeper, mayFetch } from "./keep.ts";
import { PLAIN, briefly, recipeOf, shapeOf, sourcesOf, stageOf, type Recipe } from "./recipe.ts";

export type PioCacheHit = "artifact" | "recipe-incremental" | "recipe" | "full";

export interface PioResult {
  image?: Uint8Array;
  log: string;
  problems: Problem[];
  /** Which cache tier served this build (for diagnostics & UI feedback). */
  cache?: PioCacheHit;
}

interface Info {
  size: number;
  platformio: string;
  platform: string;
  libraries: string[];
  /** For a sketch that includes nothing. */
  recipe?: Recipe;
  /** When the image was made. */
  built?: number;
  /** How much of its beginning compiling a plain sketch reads, and how much PlatformIO does. */
  hot?: number;
  warm?: number;
}

/** What happens, as it does. */
export interface Progress {
  step(what: string): void;
  /** One more line of the output. */
  line?(text: string): void;
  /** Bytes of the compiler read so far, from the network or the browser's cache. */
  loaded?(bytes: number): void;
}

/** What the builder makes for each board, and where it lies in the flash; `at` null: it is the image. */
const PARTS: Record<string, [string, number | null][]> = {
  esp32: [["bootloader.bin", 0x1000], ["partitions.bin", 0x8000], ["firmware.bin", 0x10000]],
  esp32c3: [["bootloader.bin", 0], ["partitions.bin", 0x8000], ["firmware.bin", 0x10000]],
  esp32s3: [["bootloader.bin", 0], ["partitions.bin", 0x8000], ["firmware.bin", 0x10000]],
  pico: [["firmware.bin", null]],
  bluepill: [["firmware.bin", null]],
};
const PIO_ALIAS: Record<string, string> = {
  esp32cyd: "esp32",
  esp32s3cyd: "esp32s3",
  "m5stack-core": "esp32",
  esp32cam: "esp32",
  esp32c3supermini: "esp32c3",
  "xiao-esp32c3": "esp32c3",
  "xiao-esp32s3": "esp32s3",
  "xiao-esp32s3-sense": "esp32s3",
  "nano-esp32": "esp32s3",
  "m5stack-cardputer": "esp32s3",
  "xiao-rp2040": "pico",
  picow: "pico",
};
const pioBoard = (board: string): string => PIO_ALIAS[board] ?? board;
export const PIO_BOARDS = [...Object.keys(PARTS), ...Object.keys(PIO_ALIAS)];

const MEMORY = [2048, 1536, 1024];
export const ROOT = "/pio/root";
export const ENV = "HOME=/root TERM=dumb LANG=C.UTF-8 PATH=/opt/pio/bin:/usr/bin:/bin:/usr/sbin:/sbin PLATFORMIO_CORE_DIR=/opt/platformio PLATFORMIO_SETTING_ENABLE_TELEMETRY=no PLATFORMIO_SETTING_CHECK_PLATFORMIO_INTERVAL=36500 PLATFORMIO_NO_ANSI=true";

export const MOUNT = `set -e
mkdir -p /pio/ro /pio/rw ${ROOT}
mount -t squashfs -o ro /dev/wda /pio/ro
mount -t tmpfs -o size=75% tmpfs /pio/rw
mkdir -p /pio/rw/up /pio/rw/work
mount -t overlay -o lowerdir=/pio/ro,upperdir=/pio/rw/up,workdir=/pio/rw/work overlay ${ROOT}
for d in proc dev sys; do mount --rbind /$d ${ROOT}/$d; done
`;

/** The compilers on the path, as PlatformIO puts them. */
export const TOOLS = "for d in /opt/platformio/packages/toolchain-*/bin; do PATH=$PATH:$d; done; export PATH";

/** What a precompiled header depends on: the options, not the folders to look in. */
const aheadKey = (command: string): string => command.replace(/ -I\S+/g, "");

function base64(d: Uint8Array): string {
  let s = "";
  for (let i = 0; i < d.length; i += 0x6000) s += btoa(String.fromCharCode(...d.subarray(i, i + 0x6000))) + "\n";
  return s;
}

/** A shell script that writes files below the project. */
export function writing(files: Map<string, Uint8Array>): string {
  const dirs = new Set<string>();
  const out: string[] = [];
  for (const [path, data] of files) {
    if (!/^[\w.+ -]+(\/[\w.+ -]+)*$/.test(path) || path.split("/").some((p) => p === "." || p === "..")) throw new Error(`cannot use a file named ${path}`);
    dirs.add(path.split("/").slice(0, -1).join("/"));
    out.push(`base64 -d > '${path}' <<'LIOSLAB_END'\n${base64(data)}LIOSLAB_END\n`);
  }
  return [...dirs].filter(Boolean).map((d) => `mkdir -p '${d}'\n`).join("") + out.join("");
}

/** Auto-initializes ESP32-S3 Quad PSRAM before setup() so CAMERA_FB_IN_PSRAM and heap_caps_malloc(MALLOC_CAP_SPIRAM) work out of the box. */
const ESP32S3_PSRAM_PRELUDE = `extern "C" {
  int esp_psram_init(void);
  bool esp_psram_is_initialized(void);
  int esp_psram_extram_add_to_heap_allocator(void);
}
__attribute__((constructor(101))) static void __lioslab_esp32s3_psram_init(void) {
  if (!esp_psram_is_initialized() && esp_psram_init() == 0) {
    esp_psram_extram_add_to_heap_allocator();
  }
}
`;

/** What goes into the project: the sketch as PlatformIO wants it, and the person's libraries. */
export function projectFiles(files: SourceFile[], extra: LibraryInfo[], board?: string): Map<string, Uint8Array> {
  const enc = new TextEncoder();
  const code = files.filter((f) => !/\.(?:txt|md|json)$/i.test(f.name));
  const merged = merge(code);
  const sketchCpp = board === "esp32s3" && !merged.includes("__lioslab_esp32s3_psram_init")
    ? `${merged}\n${ESP32S3_PSRAM_PRELUDE}`
    : merged;
  const out = new Map<string, Uint8Array>([["src/sketch.cpp", enc.encode(sketchCpp)]]);
  for (const f of code) {
    if (f.name.endsWith(".ino")) continue;
    const dest = /^(?:src|include|lib)\//.test(f.name) ? f.name : `src/${f.name}`;
    out.set(dest, enc.encode(f.text));
  }
  for (const [i, l] of extra.entries()) for (const [name, data] of l.files ?? []) out.set(`lib/own${i}/${name}`, data);
  return out;
}

/** Libraries the framework of these boards brings itself, or that are only for AVR: never taken from the page. */
const OWN_FRAMEWORK = new Set(["Wire", "SPI", "EEPROM", "SD", "HID", "SoftwareSerial", "Servo"]);

/** One flash image, from address 0. */
export function flashImage(parts: { at: number; data: Uint8Array }[]): Uint8Array {
  const image = new Uint8Array(Math.max(...parts.map((p) => p.at + p.data.length))).fill(0xff);
  for (const p of parts) image.set(p.data, p.at);
  return image;
}

/** File names as the person knows them, without the builder's own lines. */
export function tidyLog(log: string): string {
  return log.replace(/(?:\/opt\/project\/)?\bsrc\/(?=[\w.+-]+[:\s])/g, "").split("\n").filter((l) => !/^(Verbose mode|CONFIGURATION:|PLATFORM:|HARDWARE:|DEBUG:|PACKAGES:| - |LDF|Dependency Graph|Found \d+ compatible|Scanning dep|No dependencies|Building in|Retrieved|Compiling |Archiving|Indexing|Linking |Processing |Checking size|Advanced Memory|\*{5,}|-{5,})/.test(l)).join("\n").trim();
}

export class PioClient {
  private readonly assets: string;
  private readonly cache: PioCacheStore;
  private readonly infos = new Map<string, Promise<Info | null>>();
  private vm: Promise<KernelHandle> | null = null;
  /** The board that the Linux now running is for. */
  private board = "";
  private vmCpus = 1;
  private generation = 0;
  private placed: string[] = [];
  /** What PlatformIO needs was asked for. */
  private ready = false;
  /** Persistent-safe recipes (built-in libs only), keyed per board so board switches never wipe them. */
  private readonly recipesByBoard = new Map<string, Map<string, Recipe>>();
  /** Session-only recipes for sketches using user/third-party `lib/own*` libraries living in tmpfs. */
  private readonly vmRecipes = new Map<string, Recipe>();
  /** Incremental `.o` hashes currently valid inside the running VM (cleared on VM stop/switch or shape change). */
  private readonly compiledObjs = new Map<string, string>();
  private lastRecipeShape = "";
  /** Arduino.h compiled ahead, by the options it was compiled with. */
  private readonly ahead = new Map<string, Promise<string | null>>();

  constructor(assets: string, cache: PioCacheStore = defaultPioCache()) {
    this.assets = assets;
    this.cache = cache;
  }

  private boardRecipes(board: string, builtVersion: number): Map<string, Recipe> {
    const k = `${board}:${builtVersion}`;
    let m = this.recipesByBoard.get(k);
    if (!m) this.recipesByBoard.set(k, (m = new Map()));
    return m;
  }

  async clearCache(): Promise<void> {
    this.recipesByBoard.clear();
    this.vmRecipes.clear();
    this.compiledObjs.clear();
    this.lastRecipeShape = "";
    await this.cache.clear();
  }

  private url(name: string): string {
    return new URL(`${this.assets}pio/${name}`, location.href).href;
  }

  private image(board: string, info: Info | null): string {
    return this.url(`${board}.squashfs${info?.built ? `?v=${info.built}` : ""}`);
  }

  /** Gets what compiling and linking will need, if the connection is not one to spare (or when forced by user). Without the libraries
   * the linker reads them block by block over the network, which is most of a first ESP32 build. */
  async prepare(board: string, force = false): Promise<boolean> {
    board = pioBoard(board);
    const info = await this.available(board);
    if (!info?.built || !info.hot || (!force && !mayFetch())) return false;
    const res = await fetchAhead(this.assets, this.image(board, info), info.warm && info.warm > info.hot ? info.warm : info.hot);
    return !!res.ok;
  }

  /** What the image holds; null when there is none, or the browser cannot run it. */
  available(board: string): Promise<Info | null> {
    board = pioBoard(board);
    if (!("Suspending" in WebAssembly) || !Object.hasOwn(PARTS, board)) return Promise.resolve(null);
    let info = this.infos.get(board);
    // A dev server answers with the page for what is not there.
    if (!info) this.infos.set(board, (info = fetch(this.url(`${board}.json`)).then((r) => (r.ok && (r.headers.get("content-type") ?? "").includes("json") ? (r.json() as Promise<Info>) : null)).catch(() => null)));
    return info;
  }

  protected async kernel(board: string): Promise<KernelHandle> {
    const info = await this.available(board);
    // What it keeps need not be fetched again.
    if (info?.built) await keeper(this.assets);
    const { createKernel } = await import("unkernel/web");
    this.vmCpus = crossOriginIsolated ? Math.min(4, Math.max(1, navigator.hardwareConcurrency - 1)) : 1;
    return createKernel({
      worker: true, cpus: this.vmCpus,
      memoryMiB: MEMORY[0], memoryFallbackMiB: MEMORY.slice(1),
      // All of what a sketch needs in one stream: asking for each piece takes longer than the piece.
      disks: [{ kind: "http", url: this.image(board, info), readOnly: true, prefetch: info?.hot ?? false }],
    });
  }

  /** The commands for a plain sketch, once it was compiled. */
  recipeNow(board = this.board): Recipe | undefined {
    const prefix = `${pioBoard(board)}:`;
    for (const [k, m] of this.recipesByBoard) {
      if (k.startsWith(prefix) && m.has(PLAIN)) return m.get(PLAIN);
    }
    return undefined;
  }

  private async boot(board: string): Promise<KernelHandle> {
    const vm = await this.kernel(board);
    const r = await vm.exec("sh", ["-s"], { user: "root", input: MOUNT });
    if (r.exitCode) {
      vm.stop?.();
      throw new Error(`The compiler's disk cannot be used: ${r.stderr.trim()}`);
    }
    return vm;
  }

  private offeredList: Promise<LibraryInfo[]> | null = null;
  private readonly packs = new Map<string, Promise<LibraryInfo["files"]>>();

  /**
   * The libraries that come with the page (the same as for the Uno) that the sketch includes,
   * and those they include in turn; the person's own come first.
   */
  async offered(files: SourceFile[], own: LibraryInfo[]): Promise<LibraryInfo[]> {
    if (!this.offeredList) {
      this.offeredList = fetch(`${this.assets}avr/libs.json`).then((r) => (r.ok ? (r.json() as Promise<LibraryInfo[]>) : []));
      this.offeredList.catch(() => (this.offeredList = null));
    }
    const list = (await this.offeredList).filter((l) => l.file && !OWN_FRAMEWORK.has(l.file));
    const dec = new TextDecoder();
    const used: LibraryInfo[] = [];
    const queue = files.flatMap((f) => includes(f.text));
    const seen = new Set<string>();
    while (queue.length) {
      const header = queue.shift()!;
      if (seen.has(header)) continue;
      seen.add(header);
      if (files.some((f) => f.name === header) || own.some((l) => l.files?.has(header)) || used.some((l) => l.files!.has(header))) continue;
      const fit = list.filter((l) => l.headers.includes(header)).sort((a, b) => Number(b.name.toLowerCase().replace(/[^a-z0-9_]/g, "_") === header.replace(/\.h(pp)?$/, "").toLowerCase()) - Number(a.name.toLowerCase().replace(/[^a-z0-9_]/g, "_") === header.replace(/\.h(pp)?$/, "").toLowerCase()))[0];
      if (!fit || used.some((l) => l.file === fit.file)) continue;
      let pack = this.packs.get(fit.file!);
      if (!pack) {
        pack = fetch(`${this.assets}avr/libs/${fit.file}.z`).then(async (r) => {
          if (!r.ok) throw new Error(`library ${fit.name}: ${r.status}`);
          return unpack(new Uint8Array(await r.arrayBuffer()));
        });
        this.packs.set(fit.file!, pack);
        pack.catch(() => this.packs.delete(fit.file!));
      }
      const all = (await pack)!;
      const kept = new Map([...all].filter(([n]) => !n.startsWith("licence/")));
      used.push({ ...fit, files: kept });
      for (const d of kept.values()) queue.push(...includes(dec.decode(d)));
    }
    return used;
  }

  async build(board: string, files: SourceFile[], extra: LibraryInfo[], signal: AbortSignal, on: Progress): Promise<PioResult> {
    board = pioBoard(board);
    extra = [...extra, ...(await this.offered(files, extra))];
    const info = await this.available(board);
    const builtVersion = info?.built ?? 0;
    const project = projectFiles(files, extra, board);
    const artKey = artifactKey(board, builtVersion, project);

    // Tier 1: Exact binary artifact cache (instant <10 ms, does NOT boot or disturb any running VM!).
    const cachedArt = await this.cache.getArtifact(artKey);
    if (cachedArt) {
      if (signal.aborted) throw new Error("Stopped.");
      on.step("Cached");
      on.line?.("Loaded compiled firmware from cache.");
      return { ...cachedArt, cache: "artifact" };
    }

    // One Linux at a time: it takes a lot of memory.
    if (this.vm && this.board !== board) this.stop();
    const generation = this.generation;
    const boardRecs = this.boardRecipes(board, builtVersion);
    if (!this.vm) {
      this.board = board;
      on.step("Starting Linux");
      const vm = this.boot(board);
      this.vm = vm;
      vm.catch(() => this.vm === vm && (this.vm = null));
      const plain = info?.recipe;
      if (plain) {
        boardRecs.set(PLAIN, plain);
        const main = plain.compile["src/sketch.cpp"];
        if (plain.ahead && main) this.ahead.set(aheadKey(main), Promise.resolve(plain.ahead));
      }
    } else if (info?.recipe?.ahead && info.recipe.compile["src/sketch.cpp"]) {
      const k = aheadKey(info.recipe.compile["src/sketch.cpp"]);
      if (!this.ahead.has(k)) this.ahead.set(k, Promise.resolve(info.recipe.ahead));
    }

    const stopped = new Promise<never>((_, fail) => signal.addEventListener("abort", () => fail(new Error("Stopped.")), { once: true }));
    const vm = await Promise.race([this.vm, stopped]);
    if (signal.aborted || generation !== this.generation) throw new Error("Stopped.");
    const counting = setInterval(() => void vm.exec("cat", ["/sys/block/wda/stat"], { user: "root" }).then((r) => {
      const sectors = Number(r.stdout.trim().split(/\s+/)[2]);
      if (sectors && generation === this.generation) on.loaded?.(sectors * 512);
    }, () => {}), 1500);
    try {
      const shape = shapeOf(project);
      const sources = sourcesOf(project);
      const canPersistRecipe = extra.length === 0;
      const recKey = recipeKey(board, builtVersion, shape);

      // Tier 2: Lookup recipe (RAM -> IndexedDB persistent cache for built-in-lib sketches).
      let known = canPersistRecipe ? boardRecs.get(shape) : this.vmRecipes.get(shape);
      if (!known && canPersistRecipe) {
        const persisted = await this.cache.getRecipe(recKey);
        if (persisted) {
          boardRecs.set(shape, persisted);
          known = persisted;
        }
      }

      // Compute which source `.o` files are still valid in this VM (incremental object caching).
      const out = `.pio/build/${board}`;
      const reuseObjs = Boolean(known && shape === this.lastRecipeShape);
      const dirtySources: string[] = [];
      const nextHashes = new Map<string, string>();
      if (known) {
        for (const s of sources) {
          const cmd = known.compile[s];
          const h = cmd ? objectHash(s, cmd, project) : "";
          nextHashes.set(s, h);
          if (!reuseObjs || !h || this.compiledObjs.get(s) !== h) dirtySources.push(s);
        }
      }

      const gone = this.placed.filter((p) => !project.has(p)).map((p) => `rm -f '${p}'\n`).join("");
      const goneObjs = this.placed
        .filter((p) => p.startsWith("src/") && /\.(cpp|cc|cxx|c)$/i.test(p) && !project.has(p))
        .map((p) => `rm -f '${out}/src/${p.slice(4)}.o'\n`)
        .join("");
      this.placed = [...project.keys()];

      // Only delete `.o` files that actually need recompilation when following an incremental recipe;
      // wipe all user `.o` files only when falling back to full `pio run` or switching shapes.
      const cleanObjs = known && reuseObjs
        ? goneObjs + dirtySources.map((s) => `rm -f '${out}/src/${s.slice(4)}.o'\n`).join("")
        : `[ ! -d ${out}/src ] || find ${out}/src -name '*.o' ! -name 'lioslab_*' -exec rm -f {} +\n`;

      const put = await vm.exec("sh", ["-s"], {
        user: "root",
        signal,
        input: `set -e\ncd ${ROOT}/opt/project\nrm -f ${out}/firmware.*\n${cleanObjs}${gone}${writing(project)}`,
      });
      if (put.exitCode) throw new Error(put.stderr.trim());

      let cacheTier: PioCacheHit = "full";
      let r: { code: number; log: string } | null = null;
      if (known) {
        const toCompile = reuseObjs ? dirtySources : sources;
        const skippedCount = sources.length - toCompile.length;
        r = await this.follow(vm, known, toCompile, signal, on);
        cacheTier = skippedCount > 0 ? "recipe-incremental" : "recipe";
      }

      // It may be that the recipe does not do; the builder has the last word, unless the code is wrong.
      if (known && r && r.code !== 0 && !parseProblems(tidyLog(r.log)).some((p) => p.severity === "error") && !/undefined reference|region .* overflowed/.test(r.log)) {
        if (canPersistRecipe) {
          boardRecs.delete(shape);
          await this.cache.deleteRecipe(recKey);
        } else {
          this.vmRecipes.delete(shape);
        }
        this.compiledObjs.clear();
        this.lastRecipeShape = "";
        r = null;
      }

      if (!r) {
        cacheTier = "full";
        // Ensure clean src/*.o before full `pio run` if we previously attempted an incremental build.
        if (known && reuseObjs) {
          await vm.exec("sh", ["-c", `cd ${ROOT}/opt/project && [ ! -d ${out}/src ] || find ${out}/src -name '*.o' ! -name 'lioslab_*' -exec rm -f {} +`], { user: "root", signal });
        }
        on.step("Checking libraries");
        await this.read(vm, board);
        const jobs = Math.max(1, this.vmCpus);
        r = await this.run(vm, `pio run -e ${board} -j ${jobs} -v`, signal, on);
        const made = r.code === 0 ? recipeOf(r.log, sources) : null;
        if (made) {
          if (canPersistRecipe) {
            boardRecs.set(shape, made);
            await this.cache.putRecipe(recKey, made);
          } else {
            this.vmRecipes.set(shape, made);
          }
          nextHashes.clear();
          for (const s of sources) {
            const cmd = made.compile[s];
            if (cmd) nextHashes.set(s, objectHash(s, cmd, project));
          }
        }
      }

      const log = tidyLog(r.log.split("\n").map(briefly).filter((l) => l !== null).join("\n"));
      const result: PioResult = { log, problems: parseProblems(log), cache: cacheTier };
      if (r.code !== 0) {
        // Invalidate dirty object hashes on compile failure so next retry recompiles them.
        for (const s of dirtySources) this.compiledObjs.delete(s);
        return result;
      }

      // Record successfully compiled object hashes for incremental builds on the next edit.
      this.compiledObjs.clear();
      for (const [s, h] of nextHashes) if (h) this.compiledObjs.set(s, h);
      this.lastRecipeShape = shape;

      const activeRecipe = canPersistRecipe ? boardRecs.get(shape) : this.vmRecipes.get(shape);
      const parts: { at: number; data: Uint8Array }[] = [];
      for (const [name, at] of PARTS[board]) {
        const got = await vm.exec("cat", [`${ROOT}/opt/project/${out}/${name}`], { user: "root", encoding: "buffer", signal });
        if (got.exitCode) throw new Error(`the compiler made no ${name}`);
        const room = activeRecipe?.room;
        if (known && at !== null && name === "firmware.bin" && room && got.stdout.length > room) return { log: `${log}\nerror: the program is ${got.stdout.length} bytes, and ${room} fit`.trim(), problems: [], cache: cacheTier };
        if (at === null) parts.length = 0;
        parts.push({ at: at ?? 0, data: got.stdout });
      }
      if (generation !== this.generation) throw new Error("Stopped.");
      const image = flashImage(parts);
      await this.cache.putArtifact(artKey, { image, log, problems: result.problems });
      // While the person looks at what it does.
      if (activeRecipe) void this.precompiled(vm, activeRecipe);
      return { ...result, image };
    } finally {
      clearInterval(counting);
    }
  }

  /** The commands themselves, without PlatformIO. Compiles dirty sources (in parallel when >1 CPU). */
  private async follow(vm: KernelHandle, recipe: Recipe, sourcesToCompile: string[], signal: AbortSignal, on: Progress): Promise<{ code: number; log: string }> {
    const main = recipe.compile["src/sketch.cpp"];
    const waiting = setTimeout(() => on.step("Preparing Arduino.h"), 200);
    const header = main ? await (this.ahead.get(aheadKey(main)) ?? null) : null;
    const lines = sourcesToCompile.map((s) => (s === "src/sketch.cpp" && header ? recipe.compile[s].replace(" -c ", ` -include ${header} -c `) : recipe.compile[s]));
    if (lines.some((l) => !l)) return { code: 1, log: "" };
    clearTimeout(waiting);
    if (signal.aborted) throw new Error("Stopped.");
    const say = (what: string) => `echo '@@ ${what}'`;
    const shown = (l: string) => `cat <<'LIOSLAB_END'\n$$ ${l.length > 300 ? `${l.slice(0, 140)} … ${l.slice(-140)}` : l}\nLIOSLAB_END\n${l}`;
    const compileStep: string[] = [];
    if (lines.length === 1) {
      compileStep.push(say("Compiling"), shown(lines[0]));
    } else if (lines.length > 1 && this.vmCpus > 1) {
      // Run independent `.cpp` compilations concurrently across VM cores.
      compileStep.push(say("Compiling"));
      const pids: string[] = [];
      lines.forEach((l, i) => {
        compileStep.push(`cat <<'LIOSLAB_END'\n$$ ${l.length > 300 ? `${l.slice(0, 140)} … ${l.slice(-140)}` : l}\nLIOSLAB_END`);
        compileStep.push(`(${l}) & _p${i}=$!`);
        pids.push(`wait $_p${i}`);
      });
      compileStep.push(...pids);
    } else if (lines.length > 1) {
      compileStep.push(say("Compiling"), ...lines.map(shown));
    }
    const script = ["set -e", TOOLS, ...compileStep, say("Linking"), shown(recipe.finish[0]), say("Making the firmware"), ...recipe.finish.slice(1).map(shown)].join("\n");
    return this.run(vm, script, signal, on);
  }

  /** Begins to read what PlatformIO needs, in order rather than as it asks for it. */
  private async read(vm: KernelHandle, board: string): Promise<void> {
    const info = await this.available(board);
    if (!info?.hot || !info.warm || info.warm <= info.hot || this.ready) return;
    this.ready = true;
    const at = info.hot >> 20;
    void vm.exec("sh", ["-c", `dd if=/dev/wda of=/dev/null bs=1M skip=${at} count=${Math.ceil(info.warm / 2 ** 20) - at}`], { user: "root" }).catch(() => {});
  }

  /** Arduino.h compiled ahead with the options of the sketch. */
  private precompiled(vm: KernelHandle, recipe: Recipe): Promise<string | null> {
    const main = recipe.compile["src/sketch.cpp"];
    if (!main) return Promise.resolve(null);
    const key = aheadKey(main);
    let made = this.ahead.get(key);
    if (!made) {
      const path = `/tmp/ahead${this.ahead.size}.h`;
      const command = main.replace(/ -o \S+ -c /, ` -o ${path}.gch -x c++-header -c `).replace(/ src\/sketch\.cpp$/, ` ${path}`);
      const script = `${TOOLS}\necho '#include <Arduino.h>' > ${path}\n${command}`;
      this.ahead.set(key, (made = vm.exec("chroot", this.inside(script), { user: "root" }).then((r) => (r.exitCode === 0 ? path : null), () => null)));
    }
    return made;
  }

  private inside(script: string): string[] {
    return [ROOT, "/usr/bin/env", "-i", ...ENV.split(" "), "sh", "-c", `cd /opt/project\n${script}`];
  }

  /** Runs a script in the compiler's Linux and tells what it says while it runs. */
  private async run(vm: KernelHandle, script: string, signal: AbortSignal, on: Progress): Promise<{ code: number; log: string }> {
    const p = await vm.spawn("chroot", this.inside(`exec 2>&1\n${script}`), { pty: false, user: "root", signal });
    const end = () => {
      p.kill("KILL");
      void p.close().catch(() => {});
    };
    signal.addEventListener("abort", end, { once: true });
    try {
      void p.stderr.cancel().catch(() => {});
      void p.stdin.close().catch(() => {});
      const dec = new TextDecoder();
      const reader = p.stdout.getReader();
      let log = "";
      let rest = "";
      const take = (line: string) => {
        const said = /^@@ (.+)/.exec(line)?.[1];
        const stage = said ?? stageOf(line);
        if (stage) on.step(stage);
        if (said) return on.line?.(`${said}…`);
        if (line.startsWith("$$ ")) return on.line?.(line.slice(1));
        log += `${line}\n`;
        const brief = briefly(line);
        if (brief) on.line?.(brief);
      };
      for (;;) {
        const { done, value } = await reader.read();
        rest += value ? dec.decode(value, { stream: true }) : "";
        const lines = rest.split("\n");
        rest = lines.pop()!;
        lines.forEach(take);
        if (done) break;
      }
      if (rest) take(rest);
      await p.ended.catch(() => {});
      if (signal.aborted) throw new Error("Stopped.");
      return { code: p.exitCode ?? 1, log };
    } catch (err) {
      if (signal.aborted) throw new Error("Stopped.");
      throw err;
    } finally {
      signal.removeEventListener("abort", end);
    }
  }

  /** Give the Linux VM memory back (keeps persistent recipes & firmware artifact cache intact!). */
  stop(): void {
    this.generation++;
    this.placed = [];
    this.ready = false;
    this.vmRecipes.clear();
    this.compiledObjs.clear();
    this.lastRecipeShape = "";
    this.ahead.clear();
    const vm = this.vm;
    this.vm = null;
    void vm?.then((k) => k.stop?.()).catch(() => {});
  }
}
