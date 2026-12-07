// The inputs with which a person operates a part.

import type { PartControl } from "@lioslab/sdk";
import { h } from "./svg.ts";

/** Rows that show a value which may change by itself, and how to show a new one. */
const shows = new WeakMap<HTMLElement, (v: number) => void>();

/** Shows a value that changed without the person, as when a feed moves a slider. Not while it is being held. */
export function refreshRow(row: HTMLElement, v: number): void {
  shows.get(row)?.(v);
}

export function controlRow(c: PartControl, label: string, now: number, set: (v: number) => void): HTMLElement {
  if (c.type === "button") {
    const b = h("button", { className: "press" }, label);
    b.addEventListener("pointerdown", (e) => {
      b.setPointerCapture(e.pointerId);
      set(1);
    });
    for (const n of ["pointerup", "pointercancel"]) b.addEventListener(n, () => set(0));
    b.addEventListener("keydown", (e) => {
      if ((e.key === " " || e.key === "Enter") && !e.repeat) set(1);
    });
    b.addEventListener("keyup", (e) => {
      if (e.key === " " || e.key === "Enter") set(0);
    });
    return b;
  }
  if (c.type === "toggle") {
    const box = h("input", { type: "checkbox", checked: now !== 0, onchange: (e: Event) => set((e.target as HTMLInputElement).checked ? 1 : 0) });
    const row = h("label", { className: "row" }, label, box);
    shows.set(row, (v) => void (box.checked = v !== 0));
    return row;
  }
  const unit = /^[a-zµΩ°]/i.test(c.unit ?? "") ? ` ${c.unit}` : c.unit ?? "";
  // As many decimals as the step has, so a value that moved by itself reads as the slider's own.
  const decimals = Math.min(6, (String(c.step ?? 1).split(".")[1] ?? "").length);
  const text = (v: number) => `${Number(v.toFixed(decimals))}${unit}`;
  const out = h("output", {}, text(now));
  const range = h("input", {
    type: "range", min: c.min ?? 0, max: c.max ?? 100, step: c.step ?? 1, value: String(now),
    oninput: (e: Event) => {
      const v = Number((e.target as HTMLInputElement).value);
      out.textContent = text(v);
      set(v);
    },
  });
  const row = h("label", { className: "slider" }, h("span", {}, label, out), range);
  shows.set(row, (v) => {
    if (document.activeElement === range) return;
    const t = text(v);
    if (out.textContent !== t) out.textContent = t;
    range.value = String(v);
  });
  return row;
}
