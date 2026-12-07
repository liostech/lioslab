// The components of the design.

import { html, nothing, type TemplateResult } from "lit-html";
import { ic, iconOf, type Icon } from "./icons.ts";
import { registerLioSelect } from "./select.ts";
import { C, COND, K, MONO, SANS, TYPE } from "./tokens.ts";

registerLioSelect();

export type View = TemplateResult | TemplateResult[] | string | number | typeof nothing | undefined | null | View[];

const KIND = {
  pri: `background: ${C.ink}; color: ${C.nota}; border: 2px solid ${C.ink}`,
  acc: `background: ${C.nota}; color: ${C.ink}; border: 2px solid ${C.ink}`,
  sec: `background: transparent; color: ${C.ink}; border: 2px solid ${C.ink}`,
  ghost: `background: transparent; color: ${C.mid}; border: 1.5px solid transparent`,
  bad: `background: ${C.white}; color: ${C.bad}; border: 2px solid ${C.bad}`,
  badFill: `background: ${C.bad}; color: #ffffff; border: 2px solid ${C.bad}`,
  dpri: `background: ${K.acc}; color: ${K.onacc}; border: 1.5px solid ${K.acc}`,
  dsec: `background: ${K.raised}; color: ${K.ink}; border: 1.5px solid ${K.edge}`,
};
export interface Btn {
  href?: string;
  on?: (ev: Event) => unknown;
  kind?: keyof typeof KIND;
  icon?: Icon;
  after?: Icon;
  /** Only the icon; the label is read out. */
  only?: boolean;
  /** Omit the automatic icon for quiet navigation actions. */
  noIcon?: boolean;
  full?: boolean;
  style?: string;
  disabled?: boolean;
  /** An address outside this site, or a file of it. */
  plain?: boolean;
}
export function btn(label: string, o: Btn = {}) {
  const kind = o.disabled ? `background: ${o.kind === "dpri" ? K.raised : C.raised}; color: ${o.kind === "dpri" ? K.dim : C.dim}; border: 1.5px solid ${o.kind === "dpri" ? K.line : C.line}` : KIND[o.kind ?? "pri"];
  const st = `min-height: 44px; box-sizing: border-box; display: ${o.full ? "flex" : "inline-flex"}; align-items: center; justify-content: center; gap: 8px; padding: 0 ${o.only ? 12 : 16}px; border-radius: 3px; ${kind}; ${TYPE}; font-size: 14px; font-weight: 700; text-decoration: none; cursor: ${o.disabled ? "not-allowed" : "pointer"}; white-space: nowrap; transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1), border-color 150ms cubic-bezier(0.22, 1, 0.36, 1), transform 120ms cubic-bezier(0.22, 1, 0.36, 1); ${o.style ?? ""}`;
  // Arrows go somewhere; chevrons open and shut.
  const arrow = (n: Icon): Icon => (n === "left" ? "back" : n === "right" ? "next" : n);
  const icon = o.noIcon ? undefined : (o.icon ?? (o.after ? undefined : iconOf(label)));
  const inner = html`${icon ? ic(arrow(icon)) : nothing}${o.only ? nothing : html`<span>${label}</span>`}${o.after ? ic(arrow(o.after)) : nothing}`;
  const aria = o.only ? label : nothing;
  return o.href
    ? html`<a href=${o.href} aria-label=${aria} ?data-plain=${o.plain} style=${st}>${inner}</a>`
    : html`<button type="button" aria-label=${aria} aria-disabled=${o.disabled ? "true" : nothing} @click=${(e: Event) => !o.disabled && o.on?.(e)} style=${st}>${inner}</button>`;
}
export const iconBtn = (label: string, icon: Icon, on?: (ev: Event) => unknown, size = 18) =>
  html`<button type="button" aria-label=${label} title=${label} @click=${on ?? (() => {})} style="width: 44px; height: 44px; border: 0; border-radius: 4px; background: transparent; color: ${C.mid}; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none">${ic(icon, size)}</button>`;

export const FIELD = `width: 100%; min-height: 44px; box-sizing: border-box; padding: 10px 14px; border: 1.5px solid ${C.edge}; border-radius: 3px; background: #ffffff; font: inherit; color: ${C.ink}`;
export const SEL = `min-height: 44px; box-sizing: border-box; padding: 0 12px; border: 1.5px solid ${C.edge}; border-radius: 3px; background: #ffffff; font: inherit; color: ${C.ink}; min-width: 0`;
export interface Field {
  value?: string | number;
  on?: (value: string) => unknown;
  onEnter?: () => unknown;
  type?: string;
  ph?: string;
  area?: number;
  hint?: View;
  err?: boolean;
  mono?: boolean;
  style?: string;
  max?: number;
  auto?: string;
  focus?: boolean;
  list?: string[];
}
let listId = 0;
export function field(label: string, o: Field = {}) {
  const set = (e: Event) => o.on?.((e.target as HTMLInputElement).value);
  const list = o.list ? `list${++listId}` : "";
  return html`<label style="display: flex; flex-direction: column; gap: 6px; ${o.style ?? ""}"><span style="font-weight: 500; font-size: 14px">${label}</span>${
    o.area
      ? html`<textarea rows=${o.area} maxlength=${o.max ?? nothing} placeholder=${o.ph ?? nothing} .value=${String(o.value ?? "")} @input=${set} style="${FIELD}; resize: vertical; ${o.mono ? `${MONO}; font-size: 13px; line-height: 1.6` : ""}"></textarea>`
      : html`<input type=${o.type ?? "text"} maxlength=${o.max ?? nothing} placeholder=${o.ph ?? nothing} autocomplete=${o.auto ?? "off"} ?autofocus=${o.focus} list=${list || nothing} aria-invalid=${o.err ? "true" : nothing} .value=${String(o.value ?? "")} @input=${set} @keydown=${(e: KeyboardEvent) => e.key === "Enter" && o.onEnter?.()} style=${FIELD}>${list ? html`<datalist id=${list}>${o.list!.map((x) => html`<option value=${x}></option>`)}</datalist>` : nothing}`
  }${o.hint ? html`<span role=${o.err ? "alert" : nothing} style="font-size: 13px; color: ${o.err ? C.bad : C.dim}">${o.hint}</span>` : nothing}</label>`;
}
export type Option = string | { value: string; label: string };
export const option = (x: Option) => (typeof x === "string" ? { value: x, label: x } : x);
export const options = (list: Option[], value?: string) => list.map(option).map((x) => html`<option value=${x.value} ?selected=${x.value === value}>${x.label}</option>`);
export const select = (label: string, list: Option[], o: { value?: string; on?: (value: string) => unknown; style?: string; hint?: string } = {}) =>
  html`<label style="display: flex; flex-direction: column; gap: 6px; ${o.style ?? ""}"><span style="font-weight: 500; font-size: 14px">${label}</span><lio-select data-tone="light" .value=${o.value ?? ""} @change=${(e: Event) => o.on?.((e.target as HTMLSelectElement).value)} style=${FIELD}>${options(list, o.value)}</lio-select>${o.hint ? html`<span style="font-size: 13px; color: ${C.dim}">${o.hint}</span>` : nothing}</label>`;
export const check = (label: string, value: boolean, o: { sub?: string; on?: (value: boolean) => unknown; disabled?: boolean } = {}) =>
  html`<label style="display: flex; align-items: flex-start; gap: 12px; min-height: 44px; box-sizing: border-box; padding: 10px 0; cursor: pointer"><input type="checkbox" .checked=${value} ?disabled=${o.disabled} @change=${(e: Event) => o.on?.((e.target as HTMLInputElement).checked)} style="width: 18px; height: 18px; margin: 2px 0 0; accent-color: ${C.acc}; flex: none"><span style="display: flex; flex-direction: column"><span>${label}</span>${o.sub ? html`<span style="font-size: 13px; color: ${C.dim}">${o.sub}</span>` : nothing}</span></label>`;

export const stamp = (label: View, tone: "red" | "blue" = "red", big = false) =>
  html`<span class="stamp ${tone === "blue" ? "blue" : ""} ${big ? "big" : ""}">${label}</span>`;

export const pads = (done: number, all: number, s = 10) => {
  // As many as there is room for; what they say stays true.
  const n = Math.min(all, 24);
  const lit = all > n ? Math.round((done / all) * n) : done;
  return html`<span role="img" aria-label="${done} dari ${all} selesai" style="display: inline-flex; flex: none; gap: 3px; align-items: center">${Array.from({ length: n }, (_, i) => html`<span style="width: ${s}px; height: ${s + 2}px; box-sizing: border-box; border-radius: 1.5px; border: 1.5px solid ${i === lit && done < all ? C.stamp : C.ink}; background: ${i < lit ? C.ink : i === lit && done < all ? C.stamp : "transparent"}"></span>`)}</span>`;
};
export type Tone = "ok" | "bad" | "warn" | "dim";
export const dot = (t: View, tone: Tone = "dim") =>
  html`<span style="display: inline-flex; align-items: center; gap: 8px; color: ${{ ok: C.acc, bad: C.bad, warn: C.warn, dim: C.dim }[tone]}; white-space: nowrap"><span aria-hidden="true" style="width: 7px; height: 7px; border-radius: 4px; background: ${{ ok: C.acc, bad: C.bad, warn: C.gold, dim: "#9aa39f" }[tone]}"></span>${t}</span>`;
export const dim = (t: View) => html`<span style="color: ${C.dim}">${t}</span>`;
export const mono = (t: View, st = "") => html`<span style="${MONO}; font-size: 13px; ${st}">${t}</span>`;
export const strong = (t: View) => html`<strong style="font-weight: 700">${t}</strong>`;
export const h1 = (t: View, s = 32) => html`<h1 tabindex="-1" style="margin: 0; ${TYPE}; font-size: ${s > 40 ? `clamp(28px, ${(s / 16).toFixed(1)}vw, ${s}px)` : `${s}px`}; line-height: 1.15; font-weight: 700; letter-spacing: -0.02em; text-wrap: balance; overflow-wrap: anywhere">${t}</h1>`;
export const h2 = (t: View) => html`<h2 style="margin: 0; ${TYPE}; font-size: 19px; line-height: 1.3; font-weight: 700; letter-spacing: -0.01em">${t}</h2>`;
export const p = (t: View, o: { c?: string; w?: number; s?: number } = {}) => html`<p style="margin: 0; color: ${o.c ?? C.mid}; max-width: ${o.w ?? 62}ch; ${o.s ? `font-size: ${o.s}px` : ""}">${t}</p>`;
export const head = (title: View, o: { crumb?: View; sub?: View; act?: View } = {}) =>
  html`<div style="display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 16px 24px; padding-bottom: 16px; border-bottom: 3px double ${C.ink}"><div style="display: flex; flex-direction: column; gap: 8px; min-width: 0">${o.crumb ? html`<span style="${COND}; font-weight: 600; font-size: 13px; color: ${C.dim}">${o.crumb}</span>` : nothing}${h1(title)}${o.sub ? p(o.sub) : nothing}</div><div style="display: flex; flex-wrap: wrap; gap: 8px">${o.act ?? nothing}</div></div>`;
export const card = (inner: View, o: { bg?: string; pad?: number; gap?: number; style?: string } = {}) =>
  html`<div style="box-sizing: border-box; background: ${o.bg ?? "#ffffff"}; border: 1.5px solid ${C.edge}; border-radius: 4px; padding: ${o.pad ?? 24}px; display: flex; flex-direction: column; gap: ${o.gap ?? 16}px; min-width: 0; box-shadow: 0 1px 2px rgba(0,0,0,.06), 0 8px 20px -12px rgba(40,44,30,.22); ${o.style ?? ""}">${inner}</div>`;
export const stack = (inner: View, g = 16, st = "") => html`<div style="display: flex; flex-direction: column; gap: ${g}px; min-width: 0; ${st}">${inner}</div>`;
export const rowx = (inner: View, g = 16, st = "") => html`<div style="display: flex; flex-wrap: wrap; gap: ${g}px; ${st}">${inner}</div>`;
export const grid = (min: number, inner: View, g = 16) => html`<div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(min(${min}px, 100%), 1fr)); gap: ${g}px">${inner}</div>`;
export const two = (a: View, b: View, l = "1 1 420px", r = "1 1 420px") =>
  html`<div style="display: flex; flex-wrap: wrap; gap: 32px 40px"><div style="flex: ${l}; min-width: 0; display: flex; flex-direction: column; gap: 20px">${a}</div><div style="flex: ${r}; min-width: 0; display: flex; flex-direction: column; gap: 20px">${b}</div></div>`;
export const kv = (rows: [string, View][]) => html`<dl style="margin: 0; display: grid; grid-template-columns: auto 1fr; gap: 12px 24px">${rows.map(([a, b]) => html`<dt style="color: ${C.dim}; ${COND}; font-weight: 600; font-size: 14px; align-self: center">${a}</dt><dd style="margin: 0; min-width: 0">${b}</dd>`)}</dl>`;

/** Rows of cells; on narrow screens it scrolls by itself. */
export function table(label: string, cols: string, heads: View[], rows: View[][], o: { min?: number; py?: number; right?: number[]; empty?: string } = {}) {
  const g = `display: grid; grid-template-columns: ${cols}; gap: 16px; align-items: center; box-sizing: border-box; min-width: ${o.min ?? 720}px; padding: ${o.py ?? 12}px 16px`;
  const al = (i: number) => (o.right?.includes(i) ? "text-align: right" : "min-width: 0");
  return html`<div tabindex="0" role="group" aria-label=${label} style="overflow-x: auto; background: rgba(255,255,255,.52); border-top: 2px solid ${C.ink}; border-bottom: 2px solid ${C.ink}"><div role="table" aria-label=${label}><div role="row" style="${g}; ${COND}; font-size: 13px; font-weight: 700; min-height: 40px; color: ${C.ink}; border-bottom: 1.5px solid ${C.ink}">${heads.map((x, i) => html`<span role="columnheader" style=${al(i)}>${x}</span>`)}</div>${
    rows.length ? rows.map((r) => html`<div role="row" style="${g}; min-height: 52px; border-top: 1px solid ${C.line}">${r.map((c, i) => html`<span role="cell" style=${al(i)}>${c}</span>`)}</div>`) : html`<div role="row" style="${g}; display: block; border-top: 1px solid ${C.line}; color: ${C.dim}"><span role="cell">${o.empty ?? "Belum ada"}</span></div>`
  }</div></div>`;
}
/** Lines between rows, names on the left. */
export const lines = (rows: View[], h = 52) => html`<div>${rows.map((r) => html`<div style="display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: center; min-height: ${h}px; border-top: 1px solid ${C.line}">${r}</div>`)}</div>`;

export const logo = (sub: string, href = "/", col: string = C.ink) =>
  html`<a href=${href} style="display: inline-flex; align-items: center; gap: 10px; min-height: 40px; color: ${col}; ${COND}; font-weight: 800; font-size: 18px; letter-spacing: .03em; text-decoration: none"><svg aria-hidden="true" width="24" height="24" viewBox="0 0 22 22"><rect width="22" height="22" rx="5" fill=${col}></rect><path d="M5.5 5.5h4.5v4.5H5.5zM12 5.5h4.5v4.5H12zM5.5 12h4.5v4.5H5.5z" fill=${C.nota}></path></svg><span>LIOSLAB${sub ? html` <span style="${TYPE}; font-weight: 700; font-size: 13px; color: ${C.stamp}; letter-spacing: 0">${sub}</span>` : nothing}</span></a>`;
export const root = (bg: string = C.bg) => `min-height: 100dvh; box-sizing: border-box; background: ${bg}; color: ${C.ink}; ${SANS}; font-size: 15px; line-height: 1.5; font-variant-numeric: tabular-nums`;

export type Nav = { icon: Icon; label: string; href: string; count?: number } | { title: string };
const navItem = (n: Extract<Nav, { icon: Icon }>, on: boolean) =>
  html`<a href=${n.href} aria-current=${on ? "page" : nothing} style="display: flex; align-items: center; gap: 10px; min-height: 36px; box-sizing: border-box; padding: 0 12px; border-radius: 3px; background: ${on ? C.ink : "transparent"}; color: ${on ? C.nota : C.ink}; ${COND}; font-size: 15px; font-weight: ${on ? 700 : 600}; text-decoration: none; transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1)">${ic(n.icon, 16)}<span style="flex: 1">${n.label}</span>${n.count ? html`<span style="${TYPE}; font-size: 11px; font-weight: 700; padding: 2px 6px; border-radius: 2px; border: 1.5px solid ${on ? C.nota : C.stamp}; color: ${on ? C.nota : C.stamp}">${n.count}</span>` : nothing}</a>`;

export interface Shell {
  nav: Nav[];
  active: string;
  brand?: string;
  home?: string;
  foot?: View;
  plain?: boolean;
  pad?: string;
  gap?: number;
}
export const shell = (o: Shell, inner: View) => html`<div style="${root()}; display: flex; flex-wrap: wrap; align-items: stretch">
<nav class="side" aria-label="Utama" style="flex: 1 1 240px; box-sizing: border-box; padding: 16px 12px; display: flex; flex-direction: column; gap: 4px">
<div style="padding: 0 12px 12px; margin-bottom: 8px; border-bottom: 1px solid ${C.line}">${logo(o.brand ?? "", o.home)}</div>
${o.nav.map((g) => ("title" in g ? html`<span style="padding: 24px 12px 8px; ${COND}; font-size: 13px; font-weight: 700; color: ${C.dim}; overflow-wrap: anywhere">${g.title}</span>` : navItem(g, g.label === o.active)))}
<span style="flex: 1"></span>${o.foot ?? nothing}
</nav>
<main id="main" class=${o.plain ? "" : "nota soft"} style="flex: 999 1 640px; min-width: 0; box-sizing: border-box; margin: ${o.plain ? "8px" : "20px 20px 24px 8px"}; ${o.plain ? `background: ${C.bg};` : ""} padding: ${o.pad ?? "32px clamp(20px, 3vw, 40px)"}; display: flex; flex-direction: column; gap: ${o.gap ?? 32}px">${inner}</main></div>`;

export const avatar = (name: string, s = 32, bg: string = C.ink) => html`<span aria-hidden="true" style="width: ${s}px; height: ${s}px; border-radius: 4px; background: ${bg}; color: ${C.nota}; ${TYPE}; display: flex; align-items: center; justify-content: center; font-size: ${s > 40 ? s * 0.38 : 13}px; font-weight: 700; flex: none">${(name || "?")[0].toUpperCase()}</span>`;
export const person = (name: string, role: string, href = "/akun") =>
  html`<a href=${href} style="display: flex; align-items: center; gap: 12px; min-height: 48px; padding: 12px 12px 4px; margin-top: 12px; border-top: 2px solid ${C.ink}; color: ${C.ink}; text-decoration: none">${avatar(name)}<span style="display: flex; flex-direction: column; line-height: 1.25; min-width: 0"><span style="${TYPE}; font-weight: 700; font-size: 13.5px; overflow-wrap: anywhere">${name || "Profil"}</span><span style="${COND}; font-size: 13px; font-weight: 600; color: ${C.dim}">${role}</span></span></a>`;

export const pub = (active: string, inner: View, right: View) => html`<div class="desk" style=${root(C.bg)}>
<header style="max-width: 1248px; margin: 0 auto; box-sizing: border-box; padding: 16px clamp(16px, 3vw, 32px) 12px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 24px">${logo("learn")}<nav aria-label="Utama" style="flex: 1; display: flex; justify-content: flex-end; gap: 4px">${[["Katalog", "/kursus"], ["Playground", "/playground"], ["Jadi kreator", "/kreator/daftar"]].map(([t, href]) => html`<a class=${t === "Katalog" ? "" : "wide"} href=${href} aria-current=${t === active ? "page" : nothing} style="min-height: 36px; display: flex; align-items: center; padding: 0 12px; ${COND}; font-size: 15.5px; font-weight: ${t === active ? 700 : 600}; color: ${C.ink}; text-decoration: ${t === active ? "underline" : "none"}; text-decoration-thickness: 2px; text-underline-offset: 5px; white-space: nowrap">${t}</a>`)}</nav>${right}</header>${inner}</div>`;
export const raw = (inner: View, o: { bg?: string; st?: string } = {}) => html`<main id="main" style="${root(o.bg)}; ${o.st ?? ""}">${inner}</main>`;

export const tabs = (label: string, list: { label: string; href: string; on: boolean }[]) =>
  html`<nav aria-label=${label} style="display: flex; gap: 24px; border-bottom: 2px solid ${C.ink}; margin-bottom: -16px; overflow-x: auto">${list.map((t) => html`<a href=${t.href} aria-current=${t.on ? "page" : nothing} style="min-height: 44px; display: flex; align-items: center; border-bottom: 3px solid ${t.on ? C.stamp : "transparent"}; margin-bottom: -2px; ${COND}; font-size: 15.5px; font-weight: ${t.on ? 700 : 600}; color: ${t.on ? C.ink : C.mid}; text-decoration: none; white-space: nowrap">${t.label}</a>`)}</nav>`;

/** A choice among a few, as buttons. */
export const chip = (label: string, on: boolean, pick: () => unknown) =>
  html`<button type="button" aria-pressed=${on} @click=${pick} style="min-height: 40px; padding: 0 14px; border-radius: 3px; border: 1.5px solid ${C.ink}; background: ${on ? C.ink : "transparent"}; color: ${on ? C.nota : C.ink}; ${COND}; font-size: 14.5px; font-weight: 700; cursor: pointer; transition: background-color 150ms cubic-bezier(0.22, 1, 0.36, 1), color 150ms cubic-bezier(0.22, 1, 0.36, 1)">${label}</button>`;
export const choice = (label: View, on: boolean, pick: () => unknown, o: { min?: number; disabled?: boolean } = {}) =>
  html`<button type="button" aria-pressed=${on} aria-disabled=${o.disabled ? "true" : nothing} @click=${pick} style="min-height: ${o.min ?? 56}px; padding: 12px 18px; border-radius: 3px; border: 2px solid ${on ? C.ink : C.edge}; background: ${on ? C.ink : "rgba(255,255,255,.7)"}; color: ${on ? C.soft : C.ink}; font: inherit; font-weight: ${on ? 600 : 500}; text-align: left; cursor: pointer">${label}</button>`;

export function dialog(title: string, body: View, acts: View, close: () => unknown) {
  return html`<dialog aria-label=${title} data-modal @cancel=${(e: Event) => (e.preventDefault(), close())} @click=${(e: Event) => e.target === e.currentTarget && close()} style="box-sizing: border-box; width: calc(100% - 48px); max-width: 480px; max-height: calc(100dvh - 48px); overflow: auto; border: 2px solid ${C.ink}; background: ${C.soft}; color: ${C.ink}; border-radius: 4px; padding: 0; ${SANS}; font-size: 15px; line-height: 1.5; box-shadow: 0 24px 48px -18px rgba(20,24,18,.55)"><div style="padding: 28px; display: flex; flex-direction: column; gap: 20px">${h2(title)}${body}<div style="display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px">${acts}</div></div></dialog>`;
}

export const note = (t: View, tone: "ok" | "bad" | "warn" | "dim" = "dim", role = "status") =>
  html`<div role=${role} style="padding: 14px 18px; border-radius: 3px; border-left: 3px solid ${{ ok: C.acc, bad: C.bad, warn: C.warn, dim: C.ink }[tone]}; background: ${{ ok: C.tint, bad: C.badTint, warn: C.warnTint, dim: C.raised }[tone]}; color: ${{ ok: C.acc, bad: C.bad, warn: C.warn, dim: C.ink }[tone]}">${t}</div>`;
/** Nothing here yet. */
export const empty = (title: View, text: View, act?: View) => html`<div style="flex: 1; display: flex; flex-direction: column; justify-content: center; align-items: flex-start; gap: 16px; padding: 40px 0; max-width: 480px">${h2(title)}${p(text)}${act ?? nothing}</div>`;
export const loading = () => html`<div role="status" aria-label="Memuat" style="display: flex; flex-direction: column; gap: 16px">${[60, 100, 100, 80].map((w) => html`<span class="bone" style="height: ${w === 60 ? 36 : 18}px; width: ${w}%; border-radius: 3px; background: ${C.raised}"></span>`)}</div>`;
