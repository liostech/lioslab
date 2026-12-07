// The commands PlatformIO runs for a sketch, so that the next change to it
// needs only those and not PlatformIO, which takes long to make up its mind.

export interface Recipe {
  /** By source file, below the project. */
  compile: Record<string, string>;
  /** Linking, and what makes the firmware of it. */
  finish: string[];
  /** What the program may take of the flash, if the linker does not see to it. */
  room?: number;
  /** Arduino.h in the image, compiled with the options of these commands. */
  ahead?: string;
}

const COMMAND = /^"?(?:\/opt\/platformio\/[^\s"]+\/)?[\w.+-]+"?\s/;

/** From the output of `pio run -v`. Null: it does not say. */
export function recipeOf(log: string, sources: string[]): Recipe | null {
  const lines = log.split("\n").map((l) => l.trim());
  const compile: Record<string, string> = {};
  for (const s of sources) {
    const line = lines.find((l) => / -c /.test(l) && COMMAND.test(l) && l.includes(`/src/${s.slice(4)}.o `) && l.endsWith(` ${s}`));
    if (!line) return null;
    compile[s] = line;
  }
  const at = lines.findIndex((l) => COMMAND.test(l) && / -o \S+\/firmware\.elf /.test(l) && !/ -c /.test(l));
  if (at < 0) return null;
  // After it: tools called by name, that are given the program.
  const after = lines.slice(at + 1).filter((l) => /^"?(\/opt\/platformio\/\S+|[\w-]+-(objcopy|size))"? /.test(l) && /firmware\.(bin|uf2)/.test(l) && /firmware\.elf/.test(l));
  if (!after.length) return null;
  const room = /^Flash:.*from (\d+) bytes/m.exec(log)?.[1];
  return { compile, finish: [lines[at], ...after], ...(room ? { room: Number(room) } : {}) };
}

/** What decides the commands: the files there are, and what they include. */
export function shapeOf(files: Map<string, Uint8Array>): string {
  const dec = new TextDecoder();
  const out: string[] = [];
  for (const [path, data] of files) {
    if (/\.(cpp|cc|cxx|c|h|hh|hpp|ino)$/i.test(path) && path.startsWith("src/")) out.push(path, ...[...dec.decode(data).matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"\n]+)[>"]/gm)].map((m) => m[1]).filter((n) => n !== "Arduino.h").sort());
    // A library of one's own: any change is another one.
    else if (!path.startsWith("src/")) out.push(`${path} ${data.length} ${sum(data)}`);
  }
  return out.join("\n");
}

function sum(d: Uint8Array): number {
  let h = 0x811c9dc5;
  for (const b of d) h = Math.imul(h ^ b, 0x01000193);
  return h >>> 0;
}

/** The shape of a sketch that is one file and includes nothing. */
export const PLAIN = "src/sketch.cpp";

export const sourcesOf = (files: Map<string, Uint8Array>): string[] => [...files.keys()].filter((p) => p.startsWith("src/") && /\.(cpp|cc|cxx|c)$/i.test(p));

/** What a line of the output is about; null: nothing new. */
export function stageOf(line: string): string | null {
  if (/Scanning dependencies|Library Dependency Finder/.test(line)) return "Checking libraries";
  if (/ -c .*\/src\/\S+\.o|-o \S+\/src\/\S+\.o /.test(line)) return "Compiling";
  if (/ -o \S+\/firmware\.elf /.test(line)) return "Linking";
  if (/elf2image|-objcopy\b.*firmware|uf2 convert|elf2uf2/.test(line)) return "Making the firmware";
  if (/ -o \S+\.o -c /.test(line)) return "Compiling libraries";
  return null;
}

/** A line for people: the long commands by what they do. */
export function briefly(line: string): string | null {
  const l = line.trimEnd();
  if (!l || /^(MethodWrapper|<lambda>|CONFIGURATION:|DEBUG:|PACKAGES|LDF|Verbose|Advanced|Processing|-{5,}|\s*- )/.test(l)) return null;
  const made = /^\S+(?:g\+\+|gcc|ar|ranlib)\s.*?(?:-o\s+|rc\s+)(\S+)/.exec(l)?.[1] ?? (l.length > 200 ? / -o (\S+)/.exec(l)?.[1] : undefined);
  if (made) return `${made.endsWith(".elf") ? "Linking" : made.endsWith(".a") ? "Archiving" : "Compiling"} ${made.replace(/^.*?\.pio\/build\/[^/]+\//, "")}`;
  return l.length > 300 ? `${l.slice(0, 300)}…` : l;
}

