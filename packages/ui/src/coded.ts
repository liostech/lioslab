// Plain text with code in it, as in the questions of a quiz: only fences and `…` mean anything.

import { html, nothing } from "lit-html";
import { hl, indent, type Lang } from "./code.ts";
import { FIELD, type View } from "./kit.ts";
import { ic } from "./icons.ts";
import { C, K, MONO } from "./tokens.ts";

type Piece = { code: string; lang: Lang } | { text: string };
const LANGS = ["cpp", "json", "sh", "diff", "text"] as const;

export function pieces(src: string): Piece[] {
  const out: Piece[] = [];
  let text: string[] = [];
  const flush = () => {
    const t = text.join("\n").replace(/^\s*\n|\s+$/g, "");
    if (t) out.push({ text: t });
    text = [];
  };
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const fence = /^```(\w*)\s*$/.exec(lines[i]);
    if (!fence) {
      text.push(lines[i]);
      continue;
    }
    flush();
    const code: string[] = [];
    while (++i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i]);
    out.push({ code: code.join("\n"), lang: LANGS.find((x) => x === fence[1]) ?? "cpp" });
  }
  flush();
  return out;
}

export const hasCode = (src: string) => pieces(src).some((x) => "code" in x);
/** In one line, for lists. */
export const uncoded = (src: string) => pieces(src).map((x) => ("text" in x ? x.text.replace(/`([^`\n]+)`/g, "$1") : "")).filter(Boolean).join(" ").trim() || (src.trim() ? "Kode" : "");

const inline = (text: string): View[] =>
  text.split(/(`[^`\n]+`)/).map((x) => (x.length > 2 && x.startsWith("`") && x.endsWith("`") ? html`<code style="${MONO}; font-size: .88em; background: ${C.raised}; border-radius: 5px; padding: 1px 5px; color: ${C.ink}">${x.slice(1, -1)}</code>` : x));
const line = (text: string): View => html`<span style="display: block; white-space: pre-wrap; overflow-wrap: anywhere">${inline(text)}</span>`;
// Of spans, for it also stands in buttons; long lines wrap, for nothing in a button can be scrolled by keyboard.
const block = (x: { code: string; lang: Lang }): View => html`<span style="display: block; box-sizing: border-box; width: 100%; padding: 14px 16px; border-radius: 10px; background: ${K.panel}; color: ${K.ink}; ${MONO}; font-size: 13px; font-weight: 400; letter-spacing: 0; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; text-align: left">${hl(x.code, x.lang)}</span>`;

export function coded(src: string): View {
  const list = pieces(src);
  if (list.length === 1 && "text" in list[0]) return line(list[0].text);
  return html`<span style="display: flex; flex-direction: column; gap: 10px; min-width: 0">${list.map((x) => ("text" in x ? line(x.text) : block(x)))}</span>`;
}

/** A question: what comes before the code is its heading. */
export function question(src: string, n: number): View {
  const list = pieces(src);
  const big = "margin: 0; font-size: 28px; line-height: 1.25; font-weight: 600; letter-spacing: -0.02em";
  const first = list[0] && "text" in list[0] ? list.shift() as { text: string } : null;
  return html`<div style="display: flex; flex-direction: column; gap: 16px; min-width: 0">${first ? html`<h1 tabindex="-1" style=${big}>${line(first.text)}</h1>` : html`<h1 tabindex="-1" class="sr">Pertanyaan ${n}</h1>`}${list.map((x) => ("text" in x ? html`<div style="font-size: 17px">${line(x.text)}</div>` : block(x)))}</div>`;
}

const inFence = (el: HTMLTextAreaElement) => el.value.slice(0, el.selectionStart).split("\n").filter((l) => l.startsWith("```")).length % 2 === 1;

/** A field for such text, with a button for a block of code. `preview`: how it will look, under it. */
export function codeArea(label: string, o: { value: string; on: (text: string) => unknown; rows?: number; ph?: string; hint?: View; max?: number; preview?: (src: string) => View; quiet?: boolean; st?: string }): View {
  const code = hasCode(o.value);
  const insert = (ev: Event) => {
    const el = (ev.currentTarget as HTMLElement).closest("[data-coded]")!.querySelector("textarea")!;
    const { selectionStart: a, selectionEnd: b } = el;
    const before = a && el.value[a - 1] !== "\n" ? "\n" : "";
    const after = el.value[b] === "\n" || b === el.value.length ? "" : "\n";
    el.setRangeText(`${before}\`\`\`cpp\n${el.value.slice(a, b)}\n\`\`\`${after}`, a, b, "start");
    const at = a + before.length + 7;
    o.on(el.value);
    el.focus();
    el.setSelectionRange(at, at + (b - a));
  };
  const name = html`<span class=${o.quiet ? "sr" : ""} style="font-weight: 500; font-size: 14px">${label}</span>`;
  const add = html`<button type="button" aria-label="Tambah blok kode di ${label}" title="Tambah blok kode" @click=${insert} style="display: inline-flex; align-items: center; gap: 6px; min-height: 44px; padding: 0 10px; border: 0; border-radius: 10px; background: transparent; color: ${C.mid}; font: inherit; font-size: 13px; cursor: pointer; white-space: nowrap">${ic("code", 16)}Blok kode</button>`;
  return html`<div data-coded style="display: flex; flex-direction: column; gap: 6px; min-width: 0; ${o.st ?? ""}"><div style="display: flex; align-items: ${o.quiet ? "flex-start" : "center"}; gap: 8px; min-width: 0">${o.quiet ? nothing : html`<span style="flex: 1">${name}</span>`}${o.quiet ? html`<div style="flex: 1; min-width: 0">${area()}</div>` : nothing}${add}</div>${o.quiet ? nothing : area()}${o.hint ? html`<span style="font-size: 13px; color: ${C.dim}">${o.hint}</span>` : nothing}${code ? html`<div aria-label="Tampilan ${label}" role="group" style="padding: 12px 14px; border-radius: 10px; background: ${C.raised}">${(o.preview ?? coded)(o.value)}</div>` : nothing}</div>`;
  function area(): View {
    return html`<textarea aria-label=${label} rows=${Math.max(o.rows ?? 1, Math.min(18, o.value.split("\n").length))} maxlength=${o.max ?? nothing} placeholder=${o.ph ?? nothing} .value=${o.value} @input=${(e: Event) => o.on((e.target as HTMLTextAreaElement).value)} @keydown=${(e: KeyboardEvent) => inFence(e.currentTarget as HTMLTextAreaElement) && indent(e, o.on)} style="${FIELD}; display: block; resize: vertical; ${code ? `${MONO}; font-size: 13px; line-height: 1.6` : ""}"></textarea>`;
  }
}
