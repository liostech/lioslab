// Turns the tabs of a sketch into C++, the way the Arduino IDE does.

export interface SourceFile {
  name: string;
  text: string;
}

/** The text with comments, strings and preprocessor lines blanked out, positions kept. */
export function blank(text: string): string {
  const out = text.split("");
  const wipe = (a: number, b: number) => {
    for (let i = a; i < b && i < out.length; i++) if (out[i] !== "\n") out[i] = " ";
  };
  /** Nothing but space on the line so far. */
  let fresh = true;
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    let end = i + 1;
    let space = /\s/.test(c);
    if (c === "/" && text[i + 1] === "/") {
      while (end < text.length && (text[end] !== "\n" || text[end - 1] === "\\")) end++;
      wipe(i, end);
      space = true;
    } else if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      end = e < 0 ? text.length : e + 2;
      wipe(i, end);
      space = true;
    } else if (c === "R" && text[i + 1] === '"' && !/\w/.test(text[i - 1] ?? "")) {
      const open = text.indexOf("(", i);
      const close = open < 0 ? "" : `)${text.slice(i + 2, open)}"`;
      const e = open < 0 ? -1 : text.indexOf(close, open);
      end = e < 0 ? text.length : e + close.length;
      wipe(i, end);
    } else if (c === '"' || (c === "'" && !/[0-9a-fA-F]/.test(text[i - 1] ?? ""))) {
      while (end < text.length && text[end] !== c && text[end] !== "\n") end += text[end] === "\\" ? 2 : 1;
      if (text[end] === c) end++;
      wipe(i, end);
    } else if (c === "#" && fresh) {
      while (end < text.length && (text[end] !== "\n" || /\\\r?$/.test(text.slice(end - 2, end)))) {
        if (text.startsWith("/*", end)) {
          const e = text.indexOf("*/", end + 2);
          end = e < 0 ? text.length : e + 2;
        } else end++;
      }
      wipe(i, end);
      space = true;
    }
    if (c === "\n") fresh = true;
    else if (!space) fresh = false;
    i = end;
  }
  return out.join("");
}

export interface Prototype {
  text: string;
  /** Where the definition starts. */
  at: number;
}

/** Declarations of the functions defined at the top level. */
export function prototypes(text: string): Prototype[] {
  const t = blank(text);
  const found: Prototype[] = [];
  let depth = 0;
  let start = 0;
  /** Blocks whose inside still is the top level: extern "C" { }. */
  const open: boolean[] = [];
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === "{") {
      const head = t.slice(start, i);
      const flat = depth === 0 && /^\s*extern\s*$/.test(head);
      open.push(flat);
      if (flat) start = i + 1;
      else {
        if (depth === 0) {
          const p = signature(head);
          if (p) found.push({ text: p, at: start + head.length - head.trimStart().length });
        }
        depth++;
      }
    } else if (c === "}") {
      if (!open.pop()) depth = Math.max(0, depth - 1);
      if (depth === 0) start = i + 1;
    } else if (c === ";" && depth === 0) start = i + 1;
  }
  return found;
}

function signature(head: string): string | null {
  const s = head.replace(/\s+/g, " ").trim();
  if (/^(class|struct|union|enum|namespace|template|typedef|using|static_assert)\b[^(]*$/.test(s) || /^(template|typedef|using)\b/.test(s)) return null;
  if (/\b(operator|constexpr)\b/.test(s) || !s.endsWith(")")) return null;
  // The parameters are in the last pair of brackets.
  let depth = 0;
  let open = s.length;
  while (open-- > 0) {
    if (s[open] === ")") depth++;
    else if (s[open] === "(" && --depth === 0) break;
  }
  if (open <= 0) return null;
  const before = s.slice(0, open).trimEnd();
  const m = /^(.*[\s*&>])([A-Za-z_]\w*)$/.exec(before);
  // A type, then a name; members of classes are declared in them, and macros such as ISR(...) have no type.
  if (!m || /[=(){}]|(^|[^:]):([^:]|$)/.test(m[1]) || /^(static\s+|inline\s+|const\s+|extern\s+)*$/.test(m[1])) return null;
  return `${before}(${withoutDefaults(s.slice(open + 1, -1))});`;
}

function withoutDefaults(params: string): string {
  let out = "";
  let depth = 0;
  let skip = false;
  for (const c of params) {
    if ("([{<".includes(c)) depth++;
    if (")]}>".includes(c)) depth--;
    if (c === "," && depth === 0) skip = false;
    if (c === "=" && depth === 0) skip = true;
    if (!skip) out += c;
  }
  return out.replace(/\s+/g, " ").replace(/ ,/g, ",").trim();
}

const lineOf = (text: string, at: number) => text.slice(0, at).split("\n").length;

/** All .ino tabs as one C++ file: the first as given, the others by name. */
export function merge(files: SourceFile[]): string {
  const [main, ...rest] = files.filter((f) => f.name.endsWith(".ino"));
  if (!main) return "";
  const tabs = [main, ...rest.sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1))];
  const lists = tabs.map((f) => prototypes(f.text));
  const all = lists.flatMap((l, i) => l.map((p) => `#line ${lineOf(tabs[i].text, p.at)} "${tabs[i].name}"\n${p.text}\n`));
  const out = ["#include <Arduino.h>\n"];
  let placed = all.length === 0;
  tabs.forEach((f, i) => {
    const first = lists[i][0]?.at;
    if (!placed && first !== undefined) {
      const bol = f.text.lastIndexOf("\n", first - 1) + 1;
      // From the start of the line, unless something else is on it.
      const at = blank(f.text).slice(bol, first).trim() ? first : bol;
      out.push(`#line 1 "${f.name}"\n${f.text.slice(0, at)}\n${all.join("")}#line ${lineOf(f.text, at)} "${f.name}"\n${f.text.slice(at)}\n`);
      placed = true;
    } else out.push(`#line 1 "${f.name}"\n${f.text}\n`);
  });
  return out.join("");
}

/** Headers a file includes. */
export function includes(text: string): string[] {
  const t = text.replace(/\/\*[\s\S]*?\*\//g, " ");
  return [...t.matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"\n]+)[>"]/gm)].map((m) => m[1]);
}
