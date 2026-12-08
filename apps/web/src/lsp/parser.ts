// Fast, high-precision C++ / Arduino Header & MicroPython symbol indexer and syntax checker.
// Preserves exact character offsets so Go-to-Definition and Diagnostics stay pixel-accurate.

import type { LspDiagnostic, LspLocation, LspSymbolKind } from "./types.ts";

export interface IndexedFunction {
  name: string;
  params: string[];
  returns: string;
  doc?: string;
  location: LspLocation;
}

export interface IndexedVariable {
  name: string;
  type: string;
  /** Optional constant initializer (e.g. "11", "A4") for pin-aware hover! */
  value?: string;
  kind: "variable" | "constant";
  location: LspLocation;
}

export interface IndexedMember {
  name: string;
  kind: "method" | "property";
  params?: string[];
  returns?: string;
  location: LspLocation;
}

export interface IndexedClass {
  name: string;
  base?: string;
  members: Map<string, IndexedMember>;
  location: LspLocation;
}

export interface FileIndex {
  file: string;
  functions: Map<string, IndexedFunction>;
  variables: Map<string, IndexedVariable>;
  classes: Map<string, IndexedClass>;
  /** For Python: `import machine as m` -> alias "m" -> "machine" */
  aliases: Map<string, string>;
}

/** Build a fast line-start offset table to convert character offsets -> (line, col). */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

export function offsetToLoc(file: string, starts: readonly number[], offset: number): LspLocation {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { file, line: lo + 1, col: Math.max(0, offset - starts[lo]), offset };
}

/**
 * Replace comments and string/char literals with spaces (keeping `\n` intact) so regex/token
 * indexing has ZERO false positives while keeping 1-to-1 character offsets with the original source!
 */
export function maskCppCommentsAndStrings(src: string): string {
  const out: string[] = new Array(src.length);
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < n && src[i] !== "\n") {
        out[i] = " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < n) {
        if (src[i] === "*" && src[i + 1] === "/") {
          out[i] = " ";
          out[i + 1] = " ";
          i += 2;
          break;
        }
        out[i] = src[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out[i] = " ";
      i++;
      while (i < n) {
        const c = src[i];
        if (c === "\\" && i + 1 < n) {
          out[i] = " ";
          out[i + 1] = src[i + 1] === "\n" ? "\n" : " ";
          i += 2;
          continue;
        }
        out[i] = c === "\n" ? "\n" : " ";
        i++;
        if (c === quote || c === "\n") break;
      }
      continue;
    }
    out[i] = ch;
    i++;
  }
  return out.join("");
}

export function maskPythonCommentsAndStrings(src: string): string {
  const out: string[] = new Array(src.length);
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === "#") {
      while (i < n && src[i] !== "\n") {
        out[i] = " ";
        i++;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = src[i + 1] === ch && src[i + 2] === ch;
      const delim = triple ? ch + ch + ch : ch;
      for (let k = 0; k < delim.length; k++) out[i + k] = " ";
      i += delim.length;
      while (i < n) {
        if (!triple && src[i] === "\\" && i + 1 < n) {
          out[i] = " ";
          out[i + 1] = src[i + 1] === "\n" ? "\n" : " ";
          i += 2;
          continue;
        }
        if (triple && src.startsWith(delim, i)) {
          for (let k = 0; k < 3; k++) out[i + k] = " ";
          i += 3;
          break;
        }
        if (!triple && (src[i] === ch || src[i] === "\n")) {
          out[i] = src[i] === "\n" ? "\n" : " ";
          i++;
          break;
        }
        out[i] = src[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    out[i] = ch;
    i++;
  }
  return out.join("");
}

const CPP_SKIP_WORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "else", "sizeof", "alignof", "decltype",
  "case", "default", "break", "continue", "goto", "delete", "new", "typedef", "using", "namespace",
  "public", "private", "protected", "class", "struct", "enum", "union", "template", "typename",
  "virtual", "override", "inline", "extern", "static", "const", "constexpr", "volatile",
]);

function splitParams(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "void") return [];
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed[i];
    if (c === "(" || c === "<" || c === "[") depth++;
    else if (c === ")" || c === ">" || c === "]") depth = Math.max(0, depth - 1);
    if (c === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim().replace(/\s+/g, " "));
      cur = "";
    } else {
      cur += c;
    }
  }
  if (cur.trim()) out.push(cur.trim().replace(/\s+/g, " "));
  return out;
}

/** Find matching closing brace `}` starting from the index of `{`. */
function findMatchingBrace(masked: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i++) {
    if (masked[i] === "{") depth++;
    else if (masked[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return masked.length - 1;
}

/** Index a C++ / Arduino `.ino` / `.h` / `.cpp` file into symbols, classes, functions, and typed variables. */
export function indexCppFile(file: string, text: string): FileIndex {
  const idx: FileIndex = {
    file,
    functions: new Map(),
    variables: new Map(),
    classes: new Map(),
    aliases: new Map(),
  };
  const starts = lineStarts(text);
  const masked = maskCppCommentsAndStrings(text);

  // 1. #define macros (constants & function-like macros)
  const defineRe = /^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)(?:\(([^)]*)\))?(?:[ \t]+([^\r\n]*))?/gm;
  for (let m: RegExpExecArray | null; (m = defineRe.exec(masked)); ) {
    const name = m[1];
    const nameOff = m.index + m[0].indexOf(name);
    const loc = offsetToLoc(file, starts, nameOff);
    if (m[2] !== undefined) {
      idx.functions.set(name, { name, params: splitParams(m[2]), returns: "macro", location: loc });
    } else {
      const val = text.slice(m.index, m.index + m[0].length).replace(/^[ \t]*#[ \t]*define[ \t]+\w+[ \t]*/, "").replace(/\/\/.*$/, "").trim().slice(0, 40);
      idx.variables.set(name, { name, type: "#define", value: val || undefined, kind: "constant", location: loc });
    }
  }

  // 2. Class & Struct definitions + their member methods & fields
  const classRe = /\b(?:class|struct)\s+([A-Za-z_]\w*)(?:\s*:\s*(?:public|private|protected)?\s*([A-Za-z_]\w*))?\s*\{/g;
  const classRanges: [number, number][] = [];
  for (let m: RegExpExecArray | null; (m = classRe.exec(masked)); ) {
    const name = m[1];
    const base = m[2];
    const braceStart = m.index + m[0].length - 1;
    const braceEnd = findMatchingBrace(masked, braceStart);
    classRanges.push([braceStart, braceEnd]);
    const loc = offsetToLoc(file, starts, m.index + m[0].indexOf(name));
    const cls: IndexedClass = idx.classes.get(name) ?? { name, base, members: new Map(), location: loc };
    if (base && !cls.base) cls.base = base;
    idx.classes.set(name, cls);

    const body = masked.slice(braceStart + 1, braceEnd);
    const bodyBase = braceStart + 1;

    // Methods inside class/struct
    const methodRe = /(?:^|[;{}])\s*(?:(?:virtual|static|inline|const|explicit|unsigned|signed)\s+)*([A-Za-z_]\w*(?:\s*<[^>{};]+>)?(?:\s*[*&])?)\s+([A-Za-z_]\w*)\s*\(([^(){};]*)\)\s*(?:const\s*)?(?:override\s*)?(?:=\s*0\s*)?[;{]/gm;
    for (let mm: RegExpExecArray | null; (mm = methodRe.exec(body)); ) {
      const ret = mm[1].trim();
      const mName = mm[2];
      if (CPP_SKIP_WORDS.has(mName) || CPP_SKIP_WORDS.has(ret) || mName === name) continue;
      const off = bodyBase + mm.index + mm[0].indexOf(mName);
      cls.members.set(mName, {
        name: mName,
        kind: "method",
        params: splitParams(mm[3]),
        returns: ret,
        location: offsetToLoc(file, starts, off),
      });
    }

    // Fields inside class/struct (e.g., `float x, y;` or `int speed;`)
    const fieldRe = /(?:^|[;{}])\s*(?:(?:static|const|volatile|unsigned|signed)\s+)*([A-Za-z_]\w*(?:\s*<[^>{};]+>)?(?:\s*[*&])?)\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?:=[^;{}]+)?;/gm;
    for (let fm: RegExpExecArray | null; (fm = fieldRe.exec(body)); ) {
      const fType = fm[1].trim();
      if (CPP_SKIP_WORDS.has(fType)) continue;
      for (const part of fm[2].split(",")) {
        const fName = part.trim();
        if (!fName || CPP_SKIP_WORDS.has(fName) || cls.members.has(fName)) continue;
        const off = bodyBase + fm.index + fm[0].indexOf(fName);
        cls.members.set(fName, { name: fName, kind: "property", returns: fType, location: offsetToLoc(file, starts, off) });
      }
    }
  }

  const inClass = (off: number) => classRanges.some(([a, b]) => off > a && off < b);

  // 3. Enums (`enum Foo { A, B = 2 };`)
  const enumRe = /\benum(?:\s+class)?(?:\s+([A-Za-z_]\w*))?\s*\{([^}]*)\}/g;
  for (let m: RegExpExecArray | null; (m = enumRe.exec(masked)); ) {
    const enumName = m[1] || "enum";
    const bodyOff = m.index + m[0].indexOf("{") + 1;
    for (const item of m[2].split(",")) {
      const em = /^\s*([A-Za-z_]\w*)(?:\s*=\s*([^\s,]+))?/.exec(item);
      if (!em) continue;
      const off = bodyOff + m[2].indexOf(em[1]);
      idx.variables.set(em[1], {
        name: em[1],
        type: enumName,
        value: em[2],
        kind: "constant",
        location: offsetToLoc(file, starts, off),
      });
    }
  }

  // 4. Free functions (definitions & prototypes)
  const fnRe = /(?:^|[;}\n])[ \t]*(?:(?:static|inline|extern|const|unsigned|signed|volatile)\s+)*([A-Za-z_]\w*(?:\s*<[^>{};]+>)?(?:\s*[*&])?)\s+([A-Za-z_]\w*)\s*\(([^(){};]*)\)\s*(?:const\s*)?[;{]/gm;
  for (let m: RegExpExecArray | null; (m = fnRe.exec(masked)); ) {
    const ret = m[1].trim();
    const fnName = m[2];
    if (CPP_SKIP_WORDS.has(fnName) || CPP_SKIP_WORDS.has(ret)) continue;
    const off = m.index + m[0].indexOf(fnName);
    if (inClass(off)) continue;
    const params = splitParams(m[3]);
    idx.functions.set(fnName, { name: fnName, params, returns: ret, location: offsetToLoc(file, starts, off) });

    // Also index parameters as typed variables (great for completing param members!)
    for (const p of params) {
      const pm = /^(?:(?:const|unsigned|signed|volatile)\s+)*([A-Za-z_]\w*)\s*[*&]?\s*([A-Za-z_]\w*)/.exec(p);
      if (pm && !CPP_SKIP_WORDS.has(pm[1]) && !CPP_SKIP_WORDS.has(pm[2])) {
        if (!idx.variables.has(pm[2])) {
          idx.variables.set(pm[2], { name: pm[2], type: pm[1], kind: "variable", location: offsetToLoc(file, starts, off) });
        }
      }
    }
  }

  // 5. Variable & object declarations (`Servo sBase, sTilt;`, `const int TRIG = 11;`, `Adafruit_SSD1306 oled(128, 64, &Wire, -1);`)
  const varRe = /(?:^|[;{}\n])[ \t]*((?:(?:const|constexpr|static|volatile|extern|unsigned|signed)\s+)*)([A-Za-z_]\w*)(?:\s*<[^>;\n]+>)?\s*[*&]?\s+([A-Za-z_]\w*(?:\s*(?:\[[^\]]*\]|\([^;{}\n]*\)|=\s*[^,;\n]+))?(?:\s*,\s*[*&]?\s*[A-Za-z_]\w*(?:\s*(?:\[[^\]]*\]|\([^;{}\n]*\)|=\s*[^,;\n]+))?)*)\s*;/gm;
  for (let m: RegExpExecArray | null; (m = varRe.exec(masked)); ) {
    const quals = m[1] || "";
    const typeName = m[2];
    if (CPP_SKIP_WORDS.has(typeName)) continue;
    const declBase = m.index + m[0].indexOf(m[3]);
    if (inClass(declBase)) continue;
    const isConst = /\b(const|constexpr)\b/.test(quals);
    // Split declarator list cleanly respecting nested parens
    let depth = 0;
    let start = 0;
    const declStr = m[3];
    const parts: { raw: string; pos: number }[] = [];
    for (let i = 0; i <= declStr.length; i++) {
      const c = declStr[i];
      if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
      if ((c === "," && depth === 0) || i === declStr.length) {
        parts.push({ raw: declStr.slice(start, i), pos: declBase + start });
        start = i + 1;
      }
    }
    for (const part of parts) {
      const vm = /^\s*[*&]?\s*([A-Za-z_]\w*)(?:\s*=\s*([^\n,;]+))?/.exec(part.raw);
      if (!vm) continue;
      const vName = vm[1];
      if (CPP_SKIP_WORDS.has(vName)) continue;
      const off = part.pos + part.raw.indexOf(vName);
      const val = vm[2]?.trim();
      idx.variables.set(vName, {
        name: vName,
        type: typeName,
        value: val && val.length <= 32 ? val : undefined,
        kind: isConst ? "constant" : "variable",
        location: offsetToLoc(file, starts, off),
      });
    }
  }

  return idx;
}

/** Index a MicroPython `.py` file: imports, classes, methods, functions, and inferred variable types. */
export function indexPythonFile(file: string, text: string): FileIndex {
  const idx: FileIndex = {
    file,
    functions: new Map(),
    variables: new Map(),
    classes: new Map(),
    aliases: new Map(),
  };
  const starts = lineStarts(text);
  const masked = maskPythonCommentsAndStrings(text);
  const lines = masked.split("\n");
  let currentClass: IndexedClass | null = null;
  let classIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineOff = starts[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = line.length - line.trimStart().length;
    if (currentClass && indent <= classIndent) {
      currentClass = null;
      classIndent = -1;
    }

    // `import machine` / `import time as t`
    const imp = /^import\s+([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?/.exec(trimmed);
    if (imp) {
      const mod = imp[1] === "utime" ? "time" : imp[1];
      const alias = imp[2] || imp[1];
      idx.aliases.set(alias, mod);
      continue;
    }
    // `from machine import Pin, PWM as P`
    const fImp = /^from\s+([A-Za-z_][\w.]*)\s+import\s+(.+)$/.exec(trimmed);
    if (fImp) {
      for (const item of fImp[2].split(",")) {
        const im = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?/.exec(item);
        if (im) idx.aliases.set(im[2] || im[1], im[1]);
      }
      continue;
    }

    // `class Bot(Base):`
    const cm = /^class\s+([A-Za-z_]\w*)(?:\s*\(\s*([A-Za-z_]\w*)\s*\))?\s*:/.exec(trimmed);
    if (cm) {
      const off = lineOff + line.indexOf(cm[1]);
      currentClass = { name: cm[1], base: cm[2], members: new Map(), location: offsetToLoc(file, starts, off) };
      classIndent = indent;
      idx.classes.set(cm[1], currentClass);
      continue;
    }

    // `def foo(a, b):` or method inside class
    const dm = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/.exec(trimmed);
    if (dm) {
      const fnName = dm[1];
      const off = lineOff + line.indexOf(fnName);
      const params = splitParams(dm[2]);
      if (currentClass && indent > classIndent) {
        currentClass.members.set(fnName, {
          name: fnName,
          kind: "method",
          params: params[0] === "self" ? params.slice(1) : params,
          location: offsetToLoc(file, starts, off),
        });
      } else {
        idx.functions.set(fnName, { name: fnName, params, returns: "", location: offsetToLoc(file, starts, off) });
      }
      continue;
    }

    // `self.attr = ...` inside class
    if (currentClass && indent > classIndent) {
      const sm = /^self\.([A-Za-z_]\w*)\s*=/.exec(trimmed);
      if (sm && !currentClass.members.has(sm[1])) {
        const off = lineOff + line.indexOf(sm[1]);
        currentClass.members.set(sm[1], { name: sm[1], kind: "property", location: offsetToLoc(file, starts, off) });
      }
    }

    // Assignment with constructor/type inference: `led = Pin(2, Pin.OUT)` or `i2c = machine.I2C(0)`
    const am = /^([A-Za-z_]\w*)\s*(?::\s*([A-Za-z_]\w*))?\s*=\s*(.+)$/.exec(trimmed);
    if (am && !am[1].startsWith("__")) {
      const vName = am[1];
      const ann = am[2];
      const rhs = am[3].trim();
      let inferred = ann || "var";
      if (!ann) {
        const call = /^(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)\s*\(/.exec(rhs);
        if (call) {
          const callee = call[2];
          inferred = idx.aliases.get(callee) ?? callee;
          if (inferred === "SoftI2C") inferred = "I2C";
        } else if (/^\d+$/.test(rhs)) {
          inferred = "int";
        }
      }
      const off = lineOff + line.indexOf(vName);
      const rawRhs = text.slice(lineOff + line.indexOf("=") + 1, lineOff + line.length).replace(/#.*$/, "").trim();
      idx.variables.set(vName, {
        name: vName,
        type: inferred,
        value: rawRhs.length <= 28 ? rawRhs : undefined,
        kind: /^[A-Z0-9_]+$/.test(vName) ? "constant" : "variable",
        location: offsetToLoc(file, starts, off),
      });
    }
  }

  return idx;
}

/** High-precision, zero-false-positive live syntax diagnostics (unclosed brackets/strings & missing local includes). */
export function checkSyntaxDiagnostics(
  language: "cpp" | "py",
  text: string,
  availableHeaders?: readonly string[],
): LspDiagnostic[] {
  const diags: LspDiagnostic[] = [];
  const stack: { ch: string; pos: number }[] = [];
  const match: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  const closeFor: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    // Comments
    if (language === "cpp" && ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (language === "cpp" && ch === "/" && text[i + 1] === "*") {
      const start = i;
      i += 2;
      let closed = false;
      while (i < n) {
        if (text[i] === "*" && text[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        diags.push({ from: start, to: Math.min(n, start + 2), severity: "error", message: "Unterminated block comment `/* ... */`.", source: "lioslab-lsp" });
      }
      continue;
    }
    if (language === "py" && ch === "#") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    // Strings / chars
    if (ch === '"' || ch === "'") {
      const triple = language === "py" && text[i + 1] === ch && text[i + 2] === ch;
      const start = i;
      i += triple ? 3 : 1;
      let closed = false;
      while (i < n) {
        if (text[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (triple) {
          if (text[i] === ch && text[i + 1] === ch && text[i + 2] === ch) {
            i += 3;
            closed = true;
            break;
          }
          i++;
          continue;
        }
        if (text[i] === ch) {
          i++;
          closed = true;
          break;
        }
        if (text[i] === "\n") break;
        i++;
      }
      if (!closed) {
        diags.push({
          from: start,
          to: Math.min(n, i),
          severity: "error",
          message: `Unterminated string literal (${triple ? ch.repeat(3) : ch}).`,
          source: "lioslab-lsp",
        });
      }
      continue;
    }

    // Brackets
    if (ch === "(" || ch === "[" || ch === "{") {
      stack.push({ ch, pos: i });
    } else if (ch === ")" || ch === "]" || ch === "}") {
      const top = stack[stack.length - 1];
      if (!top) {
        diags.push({ from: i, to: i + 1, severity: "error", message: `Unmatched closing \`${ch}\`.`, source: "lioslab-lsp" });
      } else if (top.ch !== match[ch]) {
        diags.push({
          from: i,
          to: i + 1,
          severity: "error",
          message: `Mismatched \`${ch}\` — expected \`${closeFor[top.ch]}\`.`,
          source: "lioslab-lsp",
        });
      } else {
        stack.pop();
      }
    }
    i++;
  }

  for (const open of stack) {
    diags.push({
      from: open.pos,
      to: open.pos + 1,
      severity: "error",
      message: `Unclosed \`${open.ch}\` — missing \`${closeFor[open.ch]}\`.`,
      source: "lioslab-lsp",
    });
  }

  // Warn on local `#include "missing.h"` when header list is supplied
  if (language === "cpp" && availableHeaders && availableHeaders.length > 0) {
    const known = new Set(availableHeaders.map((h) => h.toLowerCase()));
    const incRe = /^[ \t]*#[ \t]*include[ \t]*"([^"\r\n]+)"/gm;
    for (let m: RegExpExecArray | null; (m = incRe.exec(text)); ) {
      const hdr = m[1].trim();
      if (hdr && !known.has(hdr.toLowerCase())) {
        const from = m.index + m[0].indexOf(hdr);
        diags.push({
          from,
          to: from + hdr.length,
          severity: "warning",
          message: `Header "${hdr}" not found in project tabs or installed libraries.`,
          source: "lioslab-lsp",
        });
      }
    }
  }

  return diags;
}

export function kindLabel(k: LspSymbolKind): string {
  return k;
}
