// In-browser LSP-shaped Language Engine for Arduino C++ and MicroPython.
// Provides Completion (including dot/arrow members, installed .h libraries, and Circuit-Aware pins),
// Hover docs, Signature Help, Go-to-Definition across tabs, and Live Syntax Diagnostics.

import {
  CPP_BUILTIN_CLASSES,
  CPP_CONSTANTS,
  CPP_CORE_FUNCTIONS,
  CPP_KEYWORDS,
  CPP_SINGLETONS,
  CPP_TYPES,
  PY_BUILTIN_CLASSES,
  PY_CORE_FUNCTIONS,
  PY_KEYWORDS,
  PY_MODULES,
  type BuiltinClass,
  type BuiltinMember,
} from "./builtins.ts";
import {
  checkSyntaxDiagnostics,
  indexCppFile,
  indexPythonFile,
  type FileIndex,
  type IndexedClass,
  type IndexedFunction,
  type IndexedMember,
  type IndexedVariable,
} from "./parser.ts";
import type {
  LspCircuitPin,
  LspCompletionItem,
  LspCompletionResult,
  LspDiagnostic,
  LspDocumentContext,
  LspHover,
  LspLocation,
  LspProvider,
  LspSignatureHelp,
} from "./types.ts";

interface MergedIndex {
  functions: Map<string, IndexedFunction>;
  variables: Map<string, IndexedVariable>;
  classes: Map<string, IndexedClass>;
  aliases: Map<string, string>;
}

const PIN_CALL_NAMES = new Set([
  "pinMode", "digitalWrite", "digitalRead", "analogWrite", "analogRead",
  "pulseIn", "tone", "noTone", "attach", "digitalPinToInterrupt",
  "Pin", "PWM", "ADC",
]);

function makeFnSnippet(name: string, params: readonly string[]): { insertText: string; snippet: boolean } {
  if (!params.length) return { insertText: `${name}()`, snippet: false };
  const placeholders = params.map((p) => {
    const clean = p.replace(/=.*$/, "").trim();
    const parts = clean.split(/[\s*&]+/).filter(Boolean);
    const label = parts[parts.length - 1] || clean;
    return `\${${label}}`;
  });
  return { insertText: `${name}(${placeholders.join(", ")})`, snippet: true };
}

function formatSignature(name: string, params: readonly string[], returns?: string): string {
  const sig = `${name}(${params.join(", ")})`;
  return returns ? `${returns} ${sig}` : sig;
}

/** Find word boundaries [from, to] touching `pos`. */
function wordAt(text: string, pos: number): { word: string; from: number; to: number } | null {
  const isIdent = (c: string) => /[A-Za-z0-9_]/.test(c);
  let from = pos;
  while (from > 0 && isIdent(text[from - 1])) from--;
  let to = pos;
  while (to < text.length && isIdent(text[to])) to++;
  if (from === to) return null;
  return { word: text.slice(from, to), from, to };
}

/** Detect if `pos` is inside an unclosed function call `callee(arg0, arg1, |`. */
function enclosingCall(
  text: string,
  pos: number,
): { receiver?: string; callee: string; activeParam: number; openParen: number } | null {
  let depth = 0;
  let activeParam = 0;
  let inStr: string | null = null;
  const startScan = Math.max(0, pos - 400);

  for (let i = pos - 1; i >= startScan; i--) {
    const c = text[i];
    if (inStr) {
      if (c === inStr && text[i - 1] !== "\\") inStr = null;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = c;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth++;
    } else if (c === "(") {
      if (depth === 0) {
        const before = text.slice(Math.max(0, i - 96), i);
        const m = /(?:([A-Za-z_]\w*)\s*(?:\.|->|::)\s*)?([A-Za-z_]\w*)\s*$/.exec(before);
        if (!m) return null;
        return { receiver: m[1], callee: m[2], activeParam, openParen: i };
      }
      depth--;
    } else if (c === "," && depth === 0) {
      activeParam++;
    } else if (c === ";" && depth === 0) {
      return null;
    }
  }
  return null;
}

export class BrowserLanguageEngine implements LspProvider {
  private fileCache = new Map<string, { text: string; index: FileIndex }>();

  private indexFileCached(lang: "cpp" | "py", name: string, text: string): FileIndex {
    const key = `${lang}:${name}`;
    const cached = this.fileCache.get(key);
    if (cached && cached.text === text) return cached.index;
    const index = lang === "py" ? indexPythonFile(name, text) : indexCppFile(name, text);
    if (this.fileCache.size > 160) this.fileCache.clear();
    this.fileCache.set(key, { text, index });
    return index;
  }

  private buildMergedIndex(ctx: LspDocumentContext): MergedIndex {
    const merged: MergedIndex = {
      functions: new Map(),
      variables: new Map(),
      classes: new Map(),
      aliases: new Map(),
    };

    const mergeInto = (idx: FileIndex, isPriority: boolean) => {
      for (const [k, v] of idx.classes) {
        const existing = merged.classes.get(k);
        if (!existing) {
          merged.classes.set(k, { name: v.name, base: v.base, location: v.location, members: new Map(v.members) });
        } else {
          if (v.base && !existing.base) existing.base = v.base;
          for (const [mk, mv] of v.members) {
            if (isPriority || !existing.members.has(mk)) existing.members.set(mk, mv);
          }
        }
      }
      for (const [k, v] of idx.functions) {
        if (isPriority || !merged.functions.has(k)) merged.functions.set(k, v);
      }
      for (const [k, v] of idx.variables) {
        if (isPriority || !merged.variables.has(k)) merged.variables.set(k, v);
      }
      for (const [k, v] of idx.aliases) {
        if (isPriority || !merged.aliases.has(k)) merged.aliases.set(k, v);
      }
    };

    // 1. Installed third-party library `.h`/`.hpp` headers (lowest priority, cached by content)
    if (ctx.language === "cpp" && ctx.libraryHeaders?.length) {
      for (const hdr of ctx.libraryHeaders) {
        mergeInto(this.indexFileCached("cpp", `lib:${hdr.name}`, hdr.text), false);
      }
    }

    // 2. Other project tabs
    for (const f of ctx.files) {
      if (f.name === ctx.activeFile) continue;
      if (ctx.language === "cpp" && !/\.(ino|h|hpp|c|cpp)$/i.test(f.name)) continue;
      if (ctx.language === "py" && !/\.py$/i.test(f.name)) continue;
      mergeInto(this.indexFileCached(ctx.language, f.name, f.text), false);
    }

    // 3. Active file (highest priority)
    const active = ctx.files.find((f) => f.name === ctx.activeFile);
    if (active) {
      mergeInto(this.indexFileCached(ctx.language, active.name, active.text), true);
    }

    return merged;
  }

  /** Resolve a receiver identifier (e.g. `sPan`, `Serial`, `led`, `oled`, `machine`) to its class/module name. */
  private resolveReceiverType(name: string, lang: "cpp" | "py", idx: MergedIndex): string | null {
    if (lang === "cpp") {
      const singleton = CPP_SINGLETONS.find((s) => s.name === name);
      if (singleton?.className) return singleton.className;
      const v = idx.variables.get(name);
      if (v && v.type && v.type !== "#define") return v.type.replace(/[*&]/g, "").trim();
      if (idx.classes.has(name) || Object.hasOwn(CPP_BUILTIN_CLASSES, name)) return name;
      return null;
    }
    // Python
    if (name === "utime") return "time";
    if (Object.hasOwn(PY_BUILTIN_CLASSES, name)) return name;
    const aliased = idx.aliases.get(name);
    if (aliased && (Object.hasOwn(PY_BUILTIN_CLASSES, aliased) || idx.classes.has(aliased))) return aliased;
    const v = idx.variables.get(name);
    if (v && v.type && v.type !== "var" && v.type !== "int") return v.type;
    if (idx.classes.has(name)) return name;
    return null;
  }

  /** Collect all members of a class/module (combining parsed headers, user classes, inheritance, and built-ins). */
  private resolveMembers(typeName: string, lang: "cpp" | "py", idx: MergedIndex): {
    builtin: BuiltinMember[];
    indexed: IndexedMember[];
  } {
    const builtin: BuiltinMember[] = [];
    const indexed: IndexedMember[] = [];
    const seen = new Set<string>();
    const builtinsMap: Record<string, BuiltinClass> = lang === "py" ? PY_BUILTIN_CLASSES : CPP_BUILTIN_CLASSES;

    let cur: string | undefined = typeName;
    for (let hop = 0; cur && hop < 6; hop++) {
      const cls = idx.classes.get(cur);
      if (cls) {
        for (const m of cls.members.values()) {
          if (seen.has(m.name)) continue;
          seen.add(m.name);
          indexed.push(m);
        }
      }
      const bi = Object.hasOwn(builtinsMap, cur) ? builtinsMap[cur] : undefined;
      if (bi) {
        for (const m of bi.members) {
          if (seen.has(m.name)) continue;
          seen.add(m.name);
          builtin.push(m);
        }
      }
      cur = cls?.base;
    }
    return { builtin, indexed };
  }

  private circuitPinForLiteral(pins: readonly LspCircuitPin[] | undefined, literal: string): LspCircuitPin | undefined {
    if (!pins?.length) return undefined;
    const clean = literal.trim();
    return pins.find((p) => p.codeLiteral === clean || p.pin.toUpperCase() === clean.toUpperCase());
  }

  private circuitPinCompletions(pins: readonly LspCircuitPin[] | undefined, boost = 90): LspCompletionItem[] {
    if (!pins?.length) return [];
    const seen = new Set<string>();
    const out: LspCompletionItem[] = [];
    for (const p of pins) {
      if (seen.has(p.codeLiteral)) continue;
      seen.add(p.codeLiteral);
      out.push({
        label: p.codeLiteral,
        kind: "pin",
        detail: `→ ${p.target} (${p.partType})`,
        documentation: `Wired on 2D bench: ${p.pin} ↔ ${p.target} (${p.partType})`,
        boost,
      });
    }
    return out;
  }

  // ---- 1. Autocompletion ----

  complete(ctx: LspDocumentContext, pos: number, explicit = false): LspCompletionResult | null {
    const active = ctx.files.find((f) => f.name === ctx.activeFile);
    if (!active) return null;
    const text = active.text;
    const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
    const lineBefore = text.slice(lineStart, pos);

    // A. C++ `#include <...>` / `#include "..."`
    if (ctx.language === "cpp") {
      const inc = /#\s*include\s*([<"])([\w./+-]*)$/.exec(lineBefore);
      if (inc) {
        const from = pos - inc[2].length;
        const headers = ctx.availableHeaders ?? [];
        return {
          from,
          validFor: /^[\w./+-]*$/,
          items: headers.map((h) => ({ label: h, kind: "module", detail: "header", boost: 60 })),
        };
      }
    }

    // B. Python `from <mod> import ...` or `import ...`
    if (ctx.language === "py") {
      const fromImp = /^\s*from\s+([A-Za-z_]\w*)\s+import\s+([\w,\s]*)$/.exec(lineBefore);
      if (fromImp) {
        const mod = fromImp[1] === "utime" ? "time" : fromImp[1];
        const cls = Object.hasOwn(PY_BUILTIN_CLASSES, mod) ? PY_BUILTIN_CLASSES[mod] : undefined;
        const tail = /([A-Za-z_]\w*)?$/.exec(fromImp[2])?.[1] ?? "";
        if (cls) {
          return {
            from: pos - tail.length,
            validFor: /^\w*$/,
            items: cls.members.map((m) => ({
              label: m.name,
              kind: m.kind === "constant" ? "constant" : "class",
              detail: mod,
              documentation: m.doc,
              boost: 70,
            })),
          };
        }
      }
      const imp = /^\s*(?:import|from)\s+([A-Za-z_]\w*)?$/.exec(lineBefore);
      if (imp) {
        const tail = imp[1] ?? "";
        return {
          from: pos - tail.length,
          validFor: /^\w*$/,
          items: PY_MODULES.map((m) => ({ label: m, kind: "module", detail: "module", boost: 60 })),
        };
      }
    }

    const idx = this.buildMergedIndex(ctx);

    // C. Member completion (`obj.prefix`, `obj->prefix`, `Class::prefix`)
    const memberRe = ctx.language === "cpp"
      ? /([A-Za-z_]\w*)\s*(?:\.|->|::)\s*([A-Za-z_]\w*)?$/
      : /([A-Za-z_]\w*)\s*\.\s*([A-Za-z_]\w*)?$/;
    const mm = memberRe.exec(lineBefore);
    if (mm) {
      const receiver = mm[1];
      const prefix = mm[2] ?? "";
      const typeName = this.resolveReceiverType(receiver, ctx.language, idx);
      if (typeName) {
        const { builtin, indexed } = this.resolveMembers(typeName, ctx.language, idx);
        const items: LspCompletionItem[] = [];
        for (const m of indexed) {
          if (m.kind === "method") {
            const sn = makeFnSnippet(m.name, m.params ?? []);
            items.push({
              label: m.name,
              kind: "method",
              insertText: sn.insertText,
              snippet: sn.snippet,
              detail: formatSignature(m.name, m.params ?? [], m.returns),
              documentation: `Defined in ${m.location.file}:${m.location.line}`,
              boost: 85,
            });
          } else {
            items.push({
              label: m.name,
              kind: "property",
              detail: m.returns || "field",
              documentation: `Member of ${typeName} (${m.location.file}:${m.location.line})`,
              boost: 80,
            });
          }
        }
        for (const m of builtin) {
          if (m.kind === "method") {
            const sn = makeFnSnippet(m.name, m.params ?? []);
            items.push({
              label: m.name,
              kind: "method",
              insertText: sn.insertText,
              snippet: sn.snippet,
              detail: m.returns ? `${m.returns} (${(m.params ?? []).join(", ")})` : `(${(m.params ?? []).join(", ")})`,
              documentation: m.doc,
              boost: 80,
            });
          } else {
            items.push({
              label: m.name,
              kind: m.kind,
              detail: typeName,
              documentation: m.doc,
              boost: 75,
            });
          }
        }
        if (items.length) {
          return { from: pos - prefix.length, validFor: /^\w*$/, items };
        }
      }
      return null;
    }

    // D. Check if cursor is in a Circuit-Aware Pin slot (e.g. `digitalWrite(|`, `const int TRIG = |`)
    const call = enclosingCall(text, pos);
    const inPinArg = Boolean(call && call.activeParam === 0 && PIN_CALL_NAMES.has(call.callee));
    const inPinAssign = ctx.language === "cpp"
      ? /\b(?:int|uint8_t|byte|define)\s+[A-Za-z_]\w*(?:PIN|TRIG|ECHO|LED|BTN|BUTTON|ENA|ENB|IN\d|SDA|SCL|RX|TX|SERVO|IR)[A-Za-z0-9_]*\s*(?:=\s*|\s+)([A-Za-z0-9_]*)$/i.test(lineBefore)
      : /\b[A-Za-z_]\w*(?:PIN|TRIG|ECHO|LED|BTN|SERVO|IR)[A-Za-z0-9_]*\s*=\s*([A-Za-z0-9_]*)$/i.test(lineBefore);

    const token = /([A-Za-z0-9_]+)$/.exec(lineBefore)?.[1] ?? "";
    if (!token && !explicit && !inPinArg && !inPinAssign) return null;
    // Don't auto-pop on pure numbers unless we are inside a pin slot or explicit Ctrl+Space
    if (token && /^\d+$/.test(token) && !inPinArg && !inPinAssign && !explicit) return null;

    const from = pos - token.length;
    const items: LspCompletionItem[] = [];
    const seen = new Set<string>();
    const push = (item: LspCompletionItem) => {
      const k = `${item.label}|${item.kind}`;
      if (seen.has(k)) return;
      seen.add(k);
      items.push(item);
    };

    // 1. Circuit-Aware wired pins first when in pin context (or always available with lower boost)
    if (inPinArg || inPinAssign) {
      for (const pinItem of this.circuitPinCompletions(ctx.circuitPins, 95)) push(pinItem);
    }

    // 2. Local & project variables/constants
    for (const v of idx.variables.values()) {
      const wired = v.value ? this.circuitPinForLiteral(ctx.circuitPins, v.value) : undefined;
      push({
        label: v.name,
        kind: v.kind,
        detail: wired ? `${v.value} → ${wired.target}` : v.value ? `${v.type} = ${v.value}` : v.type,
        documentation: wired
          ? `Wired on 2D bench: ${wired.pin} ↔ ${wired.target} (${wired.partType})\nDefined in ${v.location.file}:${v.location.line}`
          : `Defined in ${v.location.file}:${v.location.line}`,
        boost: wired && inPinArg ? 92 : 70,
      });
    }

    // 3. Local & project functions
    for (const f of idx.functions.values()) {
      const sn = makeFnSnippet(f.name, f.params);
      push({
        label: f.name,
        kind: "function",
        insertText: sn.insertText,
        snippet: sn.snippet,
        detail: formatSignature(f.name, f.params, f.returns),
        documentation: `Defined in ${f.location.file}:${f.location.line}`,
        boost: 68,
      });
    }

    // 4. Local & installed library classes/structs
    for (const c of idx.classes.values()) {
      push({
        label: c.name,
        kind: "class",
        detail: c.base ? `class : ${c.base}` : "class",
        documentation: `${c.members.size} member(s) — ${c.location.file}:${c.location.line}`,
        boost: 62,
      });
    }

    // 5. Built-ins
    if (ctx.language === "cpp") {
      for (const s of CPP_SINGLETONS) {
        push({ label: s.name, kind: s.kind, detail: s.detail, documentation: s.doc, boost: 58 });
      }
      for (const f of CPP_CORE_FUNCTIONS) {
        const sn = makeFnSnippet(f.name, f.params);
        push({
          label: f.name,
          kind: "function",
          insertText: sn.insertText,
          snippet: sn.snippet,
          detail: `${f.returns} (${f.params.join(", ")})`,
          documentation: f.doc,
          boost: 55,
        });
      }
      for (const c of CPP_CONSTANTS) {
        push({ label: c.name, kind: c.kind, detail: c.detail, documentation: c.doc, boost: 45 });
      }
      for (const tp of CPP_TYPES) push({ label: tp, kind: "type", boost: 35 });
      for (const kw of CPP_KEYWORDS) push({ label: kw, kind: "keyword", boost: 25 });
      push({ label: "for", kind: "snippet", insertText: "for (int ${i} = 0; ${i} < ${count}; ${i}++) {\n  ${}\n}", snippet: true, detail: "loop snippet", boost: 30 });
      push({ label: "if", kind: "snippet", insertText: "if (${condition}) {\n  ${}\n}", snippet: true, detail: "branch snippet", boost: 30 });
      push({ label: "while", kind: "snippet", insertText: "while (${condition}) {\n  ${}\n}", snippet: true, detail: "loop snippet", boost: 30 });
    } else {
      for (const f of PY_CORE_FUNCTIONS) {
        const sn = makeFnSnippet(f.name, f.params);
        push({
          label: f.name,
          kind: "function",
          insertText: sn.insertText,
          snippet: sn.snippet,
          detail: f.returns ? `-> ${f.returns}` : undefined,
          documentation: f.doc,
          boost: 55,
        });
      }
      for (const mod of PY_MODULES) push({ label: mod, kind: "module", detail: "module", boost: 45 });
      for (const kw of PY_KEYWORDS) push({ label: kw, kind: "keyword", boost: 25 });
      push({ label: "def", kind: "snippet", insertText: "def ${name}(${args}):\n    ${}", snippet: true, detail: "function snippet", boost: 30 });
      push({ label: "blink", kind: "snippet", insertText: "from machine import Pin\nimport time\n\nled = Pin(${2}, Pin.OUT)\nwhile True:\n    led.toggle()\n    time.sleep(${0.5})\n", snippet: true, detail: "MicroPython blink", boost: 28 });
    }

    return { from, validFor: /^[A-Za-z0-9_]*$/, items };
  }

  // ---- 2. Hover Documentation & Circuit Pin Wiring ----

  hover(ctx: LspDocumentContext, pos: number): LspHover | null {
    const active = ctx.files.find((f) => f.name === ctx.activeFile);
    if (!active) return null;
    const text = active.text;
    const hit = wordAt(text, pos);
    if (!hit) return null;

    const idx = this.buildMergedIndex(ctx);

    // Check if hovering a member access `receiver.word` or `receiver->word`
    const beforeWord = text.slice(Math.max(0, hit.from - 64), hit.from);
    const recvMatch = /([A-Za-z_]\w*)\s*(?:\.|->|::)\s*$/.exec(beforeWord);
    if (recvMatch) {
      const recvType = this.resolveReceiverType(recvMatch[1], ctx.language, idx);
      if (recvType) {
        const { builtin, indexed } = this.resolveMembers(recvType, ctx.language, idx);
        const im = indexed.find((m) => m.name === hit.word);
        if (im) {
          return {
            title: `${recvType}.${im.name}`,
            kind: im.kind,
            signature: im.kind === "method" ? formatSignature(`${recvType}::${im.name}`, im.params ?? [], im.returns) : `${im.returns ?? "field"} ${recvType}.${im.name}`,
            documentation: `Defined in ${im.location.file}:${im.location.line}`,
            from: hit.from,
            to: hit.to,
          };
        }
        const bm = builtin.find((m) => m.name === hit.word);
        if (bm) {
          return {
            title: `${recvType}.${bm.name}`,
            kind: bm.kind,
            signature: bm.kind === "method" ? formatSignature(`${recvType}.${bm.name}`, bm.params ?? [], bm.returns) : `${recvType}.${bm.name}`,
            documentation: bm.doc,
            from: hit.from,
            to: hit.to,
          };
        }
      }
    }

    // Check direct wired pin literal (e.g., hovering `11` or `A4` inside a call)
    const directPin = this.circuitPinForLiteral(ctx.circuitPins, hit.word);
    if (directPin && (/^\d+$/.test(hit.word) || /^A\d+$/.test(hit.word))) {
      return {
        title: `Pin ${directPin.pin}`,
        kind: "pin",
        signature: `${ctx.board.toUpperCase()} · ${directPin.pin}`,
        circuitNote: `Wired to ${directPin.target} (${directPin.partType})`,
        from: hit.from,
        to: hit.to,
      };
    }

    // Check local/project variables (and enrich with wired circuit note if value matches a pin!)
    const v = idx.variables.get(hit.word);
    if (v) {
      const wired = v.value ? this.circuitPinForLiteral(ctx.circuitPins, v.value) : undefined;
      return {
        title: v.name,
        kind: v.kind,
        signature: v.value ? `${v.type} ${v.name} = ${v.value}` : `${v.type} ${v.name}`,
        documentation: `Defined in ${v.location.file}:${v.location.line}`,
        circuitNote: wired ? `Wired on 2D bench: ${wired.pin} ↔ ${wired.target} (${wired.partType})` : undefined,
        from: hit.from,
        to: hit.to,
      };
    }

    // Check local/project functions
    const fn = idx.functions.get(hit.word);
    if (fn) {
      return {
        title: fn.name,
        kind: "function",
        signature: formatSignature(fn.name, fn.params, fn.returns),
        documentation: `Defined in ${fn.location.file}:${fn.location.line}`,
        from: hit.from,
        to: hit.to,
      };
    }

    // Check classes
    const cls = idx.classes.get(hit.word);
    if (cls) {
      return {
        title: cls.name,
        kind: "class",
        signature: cls.base ? `class ${cls.name} : ${cls.base}` : `class ${cls.name}`,
        documentation: `${cls.members.size} indexed member(s) — ${cls.location.file}:${cls.location.line}`,
        from: hit.from,
        to: hit.to,
      };
    }

    // Built-in functions, singletons, classes & constants
    const coreFns = ctx.language === "py" ? PY_CORE_FUNCTIONS : CPP_CORE_FUNCTIONS;
    const bfn = coreFns.find((f) => f.name === hit.word);
    if (bfn) {
      return {
        title: bfn.name,
        kind: "function",
        signature: formatSignature(bfn.name, bfn.params, bfn.returns),
        documentation: bfn.doc,
        from: hit.from,
        to: hit.to,
      };
    }

    if (ctx.language === "cpp") {
      const sg = CPP_SINGLETONS.find((s) => s.name === hit.word);
      if (sg) return { title: sg.name, kind: sg.kind, signature: `${sg.detail} ${sg.name}`, documentation: sg.doc, from: hit.from, to: hit.to };
      const c = CPP_CONSTANTS.find((x) => x.name === hit.word);
      if (c) return { title: c.name, kind: c.kind, signature: `${c.name} (${c.detail})`, documentation: c.doc, from: hit.from, to: hit.to };
      const bc = Object.hasOwn(CPP_BUILTIN_CLASSES, hit.word) ? CPP_BUILTIN_CLASSES[hit.word] : undefined;
      if (bc) return { title: bc.name, kind: "class", signature: `class ${bc.name}`, documentation: bc.doc, from: hit.from, to: hit.to };
    } else {
      const bc = Object.hasOwn(PY_BUILTIN_CLASSES, hit.word) ? PY_BUILTIN_CLASSES[hit.word] : undefined;
      if (bc) return { title: bc.name, kind: "class", signature: `class ${bc.name}`, documentation: bc.doc, from: hit.from, to: hit.to };
    }

    return null;
  }

  // ---- 3. Signature Help (active parameter highlight while typing arguments) ----

  signatureHelp(ctx: LspDocumentContext, pos: number): LspSignatureHelp | null {
    const active = ctx.files.find((f) => f.name === ctx.activeFile);
    if (!active) return null;
    const call = enclosingCall(active.text, pos);
    if (!call) return null;

    const idx = this.buildMergedIndex(ctx);

    if (call.receiver) {
      const recvType = this.resolveReceiverType(call.receiver, ctx.language, idx);
      if (recvType) {
        const { builtin, indexed } = this.resolveMembers(recvType, ctx.language, idx);
        const im = indexed.find((m) => m.name === call.callee && m.kind === "method");
        if (im) {
          const params = im.params ?? [];
          return {
            label: formatSignature(`${call.receiver}.${im.name}`, params, im.returns),
            parameters: params,
            activeParameter: Math.min(call.activeParam, Math.max(0, params.length - 1)),
            documentation: `Defined in ${im.location.file}:${im.location.line}`,
            pos: call.openParen,
          };
        }
        const bm = builtin.find((m) => m.name === call.callee && m.kind === "method");
        if (bm) {
          const params = bm.params ?? [];
          return {
            label: formatSignature(`${call.receiver}.${bm.name}`, params, bm.returns),
            parameters: params,
            activeParameter: Math.min(call.activeParam, Math.max(0, params.length - 1)),
            documentation: bm.doc,
            pos: call.openParen,
          };
        }
      }
      return null;
    }

    const fn = idx.functions.get(call.callee);
    if (fn) {
      return {
        label: formatSignature(fn.name, fn.params, fn.returns),
        parameters: fn.params,
        activeParameter: Math.min(call.activeParam, Math.max(0, fn.params.length - 1)),
        documentation: `Defined in ${fn.location.file}:${fn.location.line}`,
        pos: call.openParen,
      };
    }

    const coreFns = ctx.language === "py" ? PY_CORE_FUNCTIONS : CPP_CORE_FUNCTIONS;
    const bfn = coreFns.find((f) => f.name === call.callee);
    if (bfn) {
      return {
        label: formatSignature(bfn.name, bfn.params, bfn.returns),
        parameters: bfn.params,
        activeParameter: Math.min(call.activeParam, Math.max(0, bfn.params.length - 1)),
        documentation: bfn.doc,
        pos: call.openParen,
      };
    }

    return null;
  }

  // ---- 4. Go to Definition (within file or across project tabs) ----

  definition(ctx: LspDocumentContext, pos: number): LspLocation | null {
    const active = ctx.files.find((f) => f.name === ctx.activeFile);
    if (!active) return null;
    const hit = wordAt(active.text, pos);
    if (!hit) return null;

    const idx = this.buildMergedIndex(ctx);
    const projectFiles = new Set(ctx.files.map((f) => f.name));

    const beforeWord = active.text.slice(Math.max(0, hit.from - 64), hit.from);
    const recvMatch = /([A-Za-z_]\w*)\s*(?:\.|->|::)\s*$/.exec(beforeWord);
    if (recvMatch) {
      const recvType = this.resolveReceiverType(recvMatch[1], ctx.language, idx);
      if (recvType) {
        const { indexed } = this.resolveMembers(recvType, ctx.language, idx);
        const im = indexed.find((m) => m.name === hit.word && projectFiles.has(m.location.file));
        if (im) return im.location;
      }
    }

    const fn = idx.functions.get(hit.word);
    if (fn && projectFiles.has(fn.location.file)) return fn.location;
    const v = idx.variables.get(hit.word);
    if (v && projectFiles.has(v.location.file)) return v.location;
    const cls = idx.classes.get(hit.word);
    if (cls && projectFiles.has(cls.location.file)) return cls.location;
    return null;
  }

  // ---- 5. Live Syntax & Include Diagnostics ----

  diagnostics(ctx: LspDocumentContext): LspDiagnostic[] {
    const active = ctx.files.find((f) => f.name === ctx.activeFile);
    if (!active) return [];
    return checkSyntaxDiagnostics(ctx.language, active.text, ctx.availableHeaders);
  }
}

/** Shared default singleton instance for browser editors. */
export const defaultLspEngine = new BrowserLanguageEngine();
