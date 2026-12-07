// Compiles a sketch for an AVR board: GCC and binutils as WebAssembly, run one
// after the other as the avr-gcc driver would run them.

import { unpack, unzipped, type Files } from "./pack.ts";
import { includes, merge, type SourceFile } from "./sketch.ts";
import type { MakeTool, Tool } from "./tools/tool.js";

export interface Problem {
  file: string;
  line: number;
  column: number;
  severity: "error" | "warning" | "note";
  message: string;
}

export interface BuildResult {
  ok: boolean;
  /** Intel HEX. */
  hex: string;
  /** Linked ELF with symbols & DWARF line info for source-level debugging. */
  elf?: Uint8Array;
  log: string;
  problems: Problem[];
  flash: number;
  flashMax: number;
  ram: number;
  ramMax: number;
  libraries: string[];
}

export interface LibraryInfo {
  name: string;
  version: string;
  about: string;
  headers: string[];
  /** Name of its archive, for those that come with the page. */
  file?: string;
  files?: Files;
  /** `index`: installed from the library index, not from a ZIP file. */
  origin?: "index";
}

export type ToolName = "cc1plus" | "as" | "ld" | "objcopy";

export interface Environment {
  /** A file below public/avr/. */
  asset(path: string): Promise<Uint8Array>;
  tools: Record<ToolName, MakeTool>;
}

interface Target {
  arch: string;
  mcu: string;
  flashPages: number;
  data: string;
  board: string;
  variant: string;
  pack?: string;
  flash: number;
  ram: number;
}

/** Sizes without the bootloader, as arduino-cli counts them. */
export const TARGETS: Record<string, Target> = {
  uno: { arch: "avr5", mcu: "ATmega328P", flashPages: 1, data: "0x800100", board: "AVR_UNO", variant: "standard", flash: 32256, ram: 2048 },
  nano: { arch: "avr5", mcu: "ATmega328P", flashPages: 1, data: "0x800100", board: "AVR_NANO", variant: "standard", pack: "uno", flash: 30720, ram: 2048 },
  mega: { arch: "avr6", mcu: "ATmega2560", flashPages: 4, data: "0x800200", board: "AVR_MEGA2560", variant: "mega", flash: 253952, ram: 8192 },
};

class Failed extends Error {}

const text = (d: Uint8Array) => new TextDecoder().decode(d);
const COMPILED = /\.(cpp|c|S)$/;
const PROBLEM = /^(.*?):(\d+):(?:(\d+):)? (?:fatal )?(error|warning|note): (.*)$/;

export function parseProblems(log: string): Problem[] {
  return log.split("\n").flatMap((l) => {
    const m = PROBLEM.exec(l.trim());
    return m ? [{ file: m[1], line: Number(m[2]), column: Number(m[3] ?? 1), severity: m[4] as Problem["severity"], message: m[5] }] : [];
  });
}

export class AvrCompiler {
  private readonly env: Environment;
  private readonly modules = new Map<string, Promise<WebAssembly.Module>>();
  private readonly packs = new Map<string, Promise<Files>>();
  private offered: Promise<LibraryInfo[]> | null = null;
  /** Objects of libraries, by everything that went into them. */
  private readonly objects = new Map<string, Uint8Array>();

  constructor(env: Environment) {
    this.env = env;
  }

  libraries(): Promise<LibraryInfo[]> {
    if (!this.offered) {
      this.offered = this.env.asset("libs.json").then((d) => JSON.parse(text(d)) as LibraryInfo[]);
      this.offered.catch(() => (this.offered = null));
    }
    return this.offered;
  }

  private pack(name: string): Promise<Files> {
    let p = this.packs.get(name);
    if (!p) {
      p = this.env.asset(name).then(unpack);
      this.packs.set(name, p);
      p.catch(() => this.packs.delete(name));
    }
    return p;
  }

  private async run(name: ToolName, files: Iterable<[string, Uint8Array | string]>, args: string[], out: string, log: (line: string) => void): Promise<Uint8Array | null> {
    let module = this.modules.get(name);
    if (!module) {
      module = this.env.asset(`${name}.z`).then(unzipped).then((d) => WebAssembly.compile(d as Uint8Array<ArrayBuffer>));
      this.modules.set(name, module);
      module.catch(() => this.modules.delete(name));
    }
    const compiled = await module;
    let failed: (e: unknown) => void = () => {};
    const trouble = new Promise<never>((_, no) => (failed = no));
    const tool: Tool = await Promise.race([trouble, this.env.tools[name]({
      instantiateWasm: (imports, done) => {
        WebAssembly.instantiate(compiled, imports).then((i) => done(i, compiled), failed);
        return {};
      },
      print: log, printErr: log, thisProgram: name,
    })]);
    for (const [path, data] of files) {
      tool.FS.mkdirTree(path.slice(0, path.lastIndexOf("/")) || "/");
      tool.FS.writeFile(path, data);
    }
    let code: number;
    try {
      code = tool.callMain(args);
    } catch (err) {
      // Emscripten leaves main by throwing.
      const status = (err as { status?: number }).status;
      if (status === undefined) throw new Error(`the compiler's ${name} crashed: ${err instanceof Error ? err.message : String(err)}`);
      code = status;
    }
    return code === 0 ? tool.FS.readFile(out) : null;
  }

  /** `extra`: libraries of the person's own; they come before those on offer. */
  async build(board: string, sources: SourceFile[], extra: LibraryInfo[] = [], onStep: (what: string) => void = () => {}): Promise<BuildResult> {
    const target = Object.hasOwn(TARGETS, board) ? TARGETS[board] : undefined;
    if (!target) throw new Error(`there is no compiler for ${board} in the page`);
    const lines: string[] = [];
    const used: { info: LibraryInfo; files: Files }[] = [];
    const log = (l: string) => {
      lines.push(l.replaceAll("/src/", "").replace(/\/lib\/(\d+)\//g, (_, i) => `${used[Number(i)]?.info.name}/`));
    };
    const result = (ok: boolean, more: Partial<BuildResult> = {}): BuildResult => ({
      ok, hex: "", flash: 0, flashMax: target.flash, ram: 0, ramMax: target.ram, libraries: used.map((u) => `${u.info.name} ${u.info.version}`.trim()),
      log: lines.join("\n"), problems: parseProblems(lines.join("\n")), ...more,
    });
    try {
      onStep("Loading the compiler");
      const [headers, device] = await Promise.all([this.pack("headers.z"), this.pack(`${target.pack ?? board}.z`)]);
      const codeSources = sources.filter((f) => !/\.(?:txt|md|json)$/i.test(f.name));
      const src = new Map(codeSources.filter((f) => !f.name.endsWith(".ino")).map((f) => [f.name, f.text]));
      const ino = merge(codeSources);
      await this.resolve([ino, ...src.values()], src, headers, extra, used);

      const system = [...headers].map(([n, d]): [string, Uint8Array] => [`/sys/${n}`, d]);
      const libs = used.flatMap((u, i) => [...u.files].map(([n, d]): [string, Uint8Array] => [`/lib/${i}/${n}`, d]));
      const own = [...src].map(([n, t]): [string, string] => [`/src/${n}`, t]);
      const srcDirs = [...new Set([...src.keys()].map((n) => n.includes("/") ? n.slice(0, n.lastIndexOf("/")) : "").filter(Boolean))].map((d) => `-I/src/${d}`);
      const utility = (i: number) => ([...used[i].files.keys()].some((n) => n.startsWith("utility/")) ? [`-I/lib/${i}/utility`] : []);
      const compile = async (path: string, code: string, files: [string, Uint8Array | string][], lib: number, name: string): Promise<Uint8Array> => {
        onStep(`Compiling ${name}`);
        const asm = path.endsWith(".S");
        // There is only a C++ compiler here. C goes through it as if it were C.
        const c = path.endsWith(".c");
        const input = c || asm ? `${path}.cpp` : path;
        const shown = path.replace(/^\/src\//, "");
        const s = await this.run("cc1plus", [...system, ...files, [input, c ? `extern "C" {\n#line 1 "${shown}"\n${code}\n}\n` : code]], [
          "-quiet", "-nostdinc", "-nostdinc++",
          "-I/sys/core", `-I/sys/variants/${target.variant}`, ...(lib < 0 ? ["-I/src", ...srcDirs] : [`-I/lib/${lib}`, ...utility(lib)]),
          ...used.flatMap((_, i) => (i === lib ? [] : [`-I/lib/${i}`])), "-isystem", "/sys/gcc", "-isystem", "/sys/libc",
          "-imultilib", target.arch, `-D__AVR_${target.mcu}__`, `-D__AVR_DEVICE_NAME__=${target.mcu.toLowerCase()}`,
          "-DF_CPU=16000000L", "-DARDUINO=10607", `-DARDUINO_${target.board}`, "-DARDUINO_ARCH_AVR",
          ...(asm ? ["-E", "-lang-asm", "-D__ASSEMBLER__"] : []), ...(asm || c ? ["-U__cplusplus"] : []), ...(c ? ["-D_Bool=bool"] : []),
          input, `-mn-flash=${target.flashPages}`, "-mno-skip-bug", `-mmcu=${target.arch}`, "-dumpbase", input.slice(input.lastIndexOf("/") + 1),
          "-Os", ...(lib < 0 && !asm ? ["-gdwarf-4"] : []), "-std=gnu++11", "-fpermissive", "-fno-exceptions", "-ffunction-sections", "-fdata-sections", "-fno-threadsafe-statics",
          "-Wno-error=narrowing", "-fno-rtti", "-fno-enforce-eh-specs", "-fdiagnostics-color=never", ...(lib < 0 && !c ? ["-Wall"] : ["-w"]), "-o", "/out.s",
        ], "/out.s", log);
        if (!s) throw new Failed();
        const o = await this.run("as", [["/out.s", s]], [`-mmcu=${target.arch}`, "-mno-skip-bug", "-o", "/out.o", "/out.s"], "/out.o", log);
        if (!o) throw new Failed();
        return o;
      };

      const objects: [string, Uint8Array][] = [];
      if (ino) objects.push(["/o/sketch.o", await compile("/src/sketch.ino.cpp", ino, [...own, ...libs], -1, "the sketch")]);
      for (const [n, t] of src) {
        if (COMPILED.test(n)) objects.push([`/o/own-${objects.length}.o`, await compile(`/src/${n}`, t, [...own, ...libs], -1, n)]);
      }
      const config = used.map((u) => `${u.info.name}@${u.info.version}@${u.info.file ?? hash(u.files)}`).join();
      for (const [i, u] of used.entries()) {
        for (const [n, d] of u.files) {
          if (!COMPILED.test(n)) continue;
          const key = `${board} ${config} ${i} ${n}`;
          let o = this.objects.get(key);
          if (!o) {
            o = await compile(`/lib/${i}/${n}`, text(d), libs, i, `${u.info.name}: ${n}`);
            if (this.objects.size > 400) this.objects.clear();
            this.objects.set(key, o);
          }
          objects.push([`/o/${objects.length}.o`, o]);
        }
      }

      onStep("Linking");
      const elf = await this.run("ld", [...objects, ...[...device].map(([n, d]): [string, Uint8Array] => [`/dev-files/${n}`, d])], [
        `-m${target.arch}`, "-T", "/dev-files/ld.x", "-Tdata", target.data, "--gc-sections", "-o", "/out.elf", "/dev-files/crtdev.o", ...objects.map(([n]) => n),
        "--start-group", ...["core", "libgcc", "libm", "libc", "libdev"].map((a) => `/dev-files/${a}.a`), "--end-group",
      ], "/out.elf", log);
      if (!elf) throw new Failed();
      const hex = await this.run("objcopy", [["/in.elf", elf]], ["-O", "ihex", "-R", ".eeprom", "/in.elf", "/out.hex"], "/out.hex", log);
      if (!hex) throw new Failed();
      const { flash, ram } = sizes(elf);
      if (flash > target.flash) lines.push(`The program needs ${flash} bytes of flash; the board has ${target.flash}.`);
      if (ram > target.ram) lines.push(`Global variables need ${ram} bytes of memory; the board has ${target.ram}.`);
      return result(flash <= target.flash && ram <= target.ram, { hex: text(hex), elf, flash, ram });
    } catch (err) {
      if (err instanceof Failed) return result(false);
      throw err;
    }
  }

  /** Find the libraries the sketch includes, and those they include. */
  private async resolve(texts: string[], src: Map<string, string>, headers: Files, extra: LibraryInfo[], used: { info: LibraryInfo; files: Files }[]): Promise<void> {
    const offered = [...extra, ...(await this.libraries())];
    const builtIn = (name: string) => ["libc", "gcc", "core", "variants/standard"].some((d) => headers.has(`${d}/${name}`));
    const queue = texts.flatMap(includes);
    const seen = new Set<string>();
    while (queue.length) {
      const name = queue.shift()!;
      if (seen.has(name)) continue;
      seen.add(name);
      if (src.has(name) || builtIn(name) || used.some((u) => u.files.has(name))) continue;
      const fit = offered.filter((l) => l.headers.includes(name)).sort((a, b) => fitness(b, name) - fitness(a, name))[0];
      if (!fit) continue;
      const all = fit.files ?? (await this.pack(`libs/${fit.file}.z`));
      const files = new Map([...all].filter(([n]) => !n.startsWith("licence/")));
      used.push({ info: fit, files });
      for (const d of files.values()) queue.push(...includes(text(d)));
    }
  }
}

/** Of several libraries with a header: the person's own, then the one named after it. */
function fitness(l: LibraryInfo, header: string): number {
  const stem = header.replace(/\.h(pp)?$/, "").toLowerCase();
  return (l.files ? 2 : 0) + (l.name.toLowerCase().replace(/[^a-z0-9_]/g, "_") === stem ? 1 : 0);
}

function hash(files: Files): number {
  let h = 0;
  for (const [n, d] of files) {
    for (let i = 0; i < n.length; i++) h = (Math.imul(h, 31) + n.charCodeAt(i)) | 0;
    for (const b of d) h = (Math.imul(h, 31) + b) | 0;
  }
  return h;
}

/** Bytes of flash and of memory a program takes, from its sections. */
export function sizes(elf: Uint8Array): { flash: number; ram: number } {
  const v = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
  const at = v.getUint32(32, true);
  const each = v.getUint16(46, true);
  let flash = 0;
  let ram = 0;
  for (let i = 0; i < v.getUint16(48, true); i++) {
    const s = at + i * each;
    const addr = v.getUint32(s + 12, true);
    const length = v.getUint32(s + 20, true);
    // Allocated only; from 0x810000 is the EEPROM.
    if (!(v.getUint32(s + 8, true) & 2) || addr >= 0x810000) continue;
    if (addr >= 0x800000) ram += length;
    // Not the zeros.
    if (v.getUint32(s + 4, true) !== 8) flash += length;
  }
  return { flash, ram };
}
