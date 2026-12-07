// The languages of this page. What is written in the code is English; the
// other has a list of the same texts.

import { HOSTED, LEARN } from "./host.ts";
import { PARTS } from "./lang/id-parts.ts";
import { PAGE } from "./lang/id.ts";

export type Lang = "en" | "id";
export const LANGS: [Lang, string][] = [["id", "Indonesia"], ["en", "English"]];

const KEY = "lioslab.lang";
const page = typeof document === "undefined" ? null : document.documentElement;

function chosen(): Lang {
  if (!page) return "en";
  // Pages without a language switcher (e.g. Indonesian course lessons in apps/learn) stay Indonesian.
  if (page.lang === "id" && !HOSTED) return "id";
  try {
    const q = new URLSearchParams(location.search).get("lang");
    if (q === "id" || q === "en") {
      localStorage.setItem(KEY, q);
      return q;
    }
  } catch {
    // Ignore storage/URL errors.
  }
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(KEY);
  } catch {
    // Not kept, then.
  }
  return saved === "id" || saved === "en" ? saved : (page.lang === "id" || LEARN ? "id" : "en");
}

export const LANG: Lang = chosen();
if (page && HOSTED) page.lang = LANG;

/** What was made is kept, so the page can start over in the other language. */
export function setLang(to: Lang): void {
  if (to === LANG) return;
  localStorage.setItem(KEY, to);
  location.reload();
}

const ID = new Map(Object.entries({ ...PARTS, ...PAGE }));

/** A text with {0}, {1}… filled in. */
export function t(text: string, ...values: unknown[]): string {
  const said = (LANG === "id" ? ID.get(text) : undefined) ?? text;
  return values.length ? said.replace(/\{(\d)\}/g, (_, n) => String(values[Number(n)])) : said;
}

const NUMBER = /\d+(?:\.\d+)?/g;

/** With its numbers as #, which stay in order. */
export function indonesian(text: string): string | undefined {
  const exact = ID.get(text);
  if (exact !== undefined) return exact;
  const numbers = text.match(NUMBER) ?? [];
  let n = 0;
  return ID.get(text.replace(NUMBER, "#"))?.replace(/#/g, () => numbers[n++] ?? "");
}

/** A sentence of the library: what a pin is for, a warning of a part. */
export function tl(text: string): string {
  if (LANG !== "id" || !text) return text;
  const whole = indonesian(text);
  if (whole !== undefined) return whole;
  // Pins of boards: what they are, then a list of what they can do.
  const pin = /^(Input(?: and output)?)( [\w.]+)?, ([\d.]+ V)(?:: (.*))?\.$/.exec(text);
  const each = (s: string) => s.split(/( · |; |: |\. )/).map((x) => indonesian(x) ?? x).join("");
  if (pin) return `${indonesian(pin[1])}${pin[2] ?? ""}, ${pin[3]}${pin[4] ? `: ${each(pin[4])}` : ""}.`;
  return each(text.replace(/\.$/, "")) + (text.endsWith(".") ? "." : "");
}
