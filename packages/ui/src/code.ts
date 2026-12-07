// Coloured code.

import { html } from "lit-html";
import { K, MONO, S } from "./tokens.ts";

export type Lang = "cpp" | "json" | "sh" | "diff" | "text";
const KEY = /^(if|else|for|while|do|switch|case|break|continue|return|const|volatile|static|struct|class|public|private|new|delete|enum|typedef|sizeof|async|await|function|let|throw|default|unsigned|signed|using|namespace|template|virtual|override|constexpr)$/;
const TYPE = /^(void|int|long|short|char|bool|boolean|byte|word|float|double|String|auto|u?int(8|16|32|64)_t|size_t|Servo|LiquidCrystal|DHT|Adafruit_\w+)$/;
const CONST = /^(true|false|null|HIGH|LOW|INPUT|OUTPUT|INPUT_PULLUP|LED_BUILTIN|RISING|FALLING|CHANGE|A[0-5]|IRAM_ATTR)$/;

export function tok(src: string, lang: Lang = "cpp"): { t: string; c: string }[] {
  const ink = K.ink;
  if (lang === "text") return [{ t: src, c: ink }];
  const out: { t: string; c: string }[] = [];
  const put = (t: string, c: string) => {
    const l = out[out.length - 1];
    if (l && l.c === c) l.t += t;
    else out.push({ t, c });
  };
  const re = lang === "json" ? /("(?:[^"\\]|\\.)*"\s*:)|("(?:[^"\\]|\\.)*")|(-?\b\d+(?:\.\d+)?\b)|(\b(?:true|false|null)\b)|([\s\S])/g : lang === "sh" ? /(#[^\n]*)|("(?:[^"\\]|\\.)*")|((?:^|\s)--?[\w-]+)|(^[\w.-]+)|([\s\S])/gm : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?)|(^[ \t]*(?:[+] )?#\w+(?:[^\n/]|\/(?!\/))*)|(\b(?:0[xX][\da-fA-F]+|\d+(?:\.\d+)?)[uUlLfF]*\b)|([A-Za-z_]\w*(?=\s*\()?)|([\s\S])/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    if (lang === "json") put(m[0], m[1] ? S.type : m[2] ? S.str : m[3] ? S.num : m[4] ? S.key : ink);
    else if (lang === "sh") put(m[0], m[1] ? S.com : m[2] ? S.str : m[3] ? S.macro : m[4] ? S.fn : ink);
    else if (m[1]) put(m[0], S.com);
    else if (m[2]) put(m[0], S.str);
    else if (m[3]) put(m[0], S.macro);
    else if (m[4]) put(m[0], S.num);
    else if (m[5]) put(m[0], KEY.test(m[0]) ? S.key : TYPE.test(m[0]) ? S.type : CONST.test(m[0]) ? S.num : /^\s*\(/.test(src.slice(re.lastIndex)) ? S.fn : ink);
    else if (lang === "diff" && /[+?-]/.test(m[0]) && (m.index === 0 || src[m.index - 1] === "\n")) put(m[0], m[0] === "?" ? S.macro : m[0] === "-" ? K.bad : K.acc);
    else put(m[0], ink);
  }
  return out;
}

export const hl = (s: string, lang?: Lang) => tok(s, lang ?? (/^\s*[{[]/.test(s) ? "json" : "cpp")).map(({ t, c }) => (c === K.ink ? t : html`<span style="color: ${c}">${t}</span>`));

export const codeBlock = (s: string, o: { lang?: Lang; st?: string } = {}) =>
  html`<pre tabindex="0" style="margin: 0; padding: 18px 20px; border-radius: 4px; border: 1px solid #2d3531; background: ${K.panel}; color: ${K.ink}; ${MONO}; font-size: 13px; line-height: 1.65; overflow-x: auto; white-space: pre; ${o.st ?? ""}">${hl(s, o.lang)}</pre>`;

/** Tab and Enter as code wants them. */
export function indent(ev: KeyboardEvent, edit: (text: string) => void): void {
  const el = ev.currentTarget as HTMLTextAreaElement;
  // Escape first lets the keyboard leave the field.
  if (ev.key === "Escape") el.dataset.leave = "1";
  else if (ev.key === "Tab" && !ev.shiftKey && !el.dataset.leave) {
    ev.preventDefault();
    const { selectionStart: a, selectionEnd: b } = el;
    el.setRangeText("  ", a, b, "end");
    edit(el.value);
  } else if (ev.key === "Enter" && !ev.ctrlKey && !ev.metaKey) {
    const line = el.value.slice(0, el.selectionStart).split("\n").at(-1)!;
    const pad = /^[ \t]*/.exec(line)![0] + (/\{\s*$/.test(line) ? "  " : "");
    if (!pad) return;
    ev.preventDefault();
    el.setRangeText(`\n${pad}`, el.selectionStart, el.selectionEnd, "end");
    edit(el.value);
  } else if (ev.key !== "Shift") delete el.dataset.leave;
}

/** A field for code: its text is see-through, over a coloured copy. */
export function editor(o: { value: string; edit: (text: string) => void; label?: string; id?: string; st?: string; errLines?: number[]; lang?: Lang; readonly?: boolean }) {
  const lines = o.value.split("\n");
  return html`<div style="${o.st ?? ""}; overflow: auto; background: ${K.panel}; display: grid; grid-template-columns: auto minmax(0, 1fr); ${MONO}; font-size: 14px; line-height: 24px"><pre aria-hidden="true" style="margin: 0; padding: 12px 12px 20px 16px; text-align: right; color: ${K.dim}; font: inherit; user-select: none">${lines.map((_, i) => i + 1).join("\n")}</pre><div style="position: relative; display: grid; min-width: max-content">${(o.errLines ?? []).map((l) => html`<span aria-hidden="true" style="position: absolute; left: 0; right: 0; top: ${12 + (l - 1) * 24}px; height: 24px; background: ${K.err}; border-radius: 4px"></span>`)}<pre aria-hidden="true" style="grid-area: 1 / 1; position: relative; margin: 0; padding: 12px 20px 20px 4px; font: inherit; white-space: pre; pointer-events: none; color: ${K.ink}">${hl(o.value, o.lang ?? "cpp")}
 </pre><textarea id=${o.id ?? ""} aria-label=${o.label ?? "Kode"} spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off" ?readonly=${o.readonly} .value=${o.value} @input=${(e: Event) => o.edit((e.target as HTMLTextAreaElement).value)} @keydown=${(e: KeyboardEvent) => indent(e, o.edit)} style="grid-area: 1 / 1; position: relative; width: 100%; height: 100%; box-sizing: border-box; padding: 12px 20px 20px 4px; border: 0; resize: none; overflow: hidden; background: transparent; color: transparent; -webkit-text-fill-color: transparent; caret-color: ${K.ink}; font: inherit; white-space: pre"></textarea></div></div>`;
}
