// A button that opens a short list below it (optionally searchable).

import { setIcon } from "./icons.ts";
import type { Icon } from "../../../packages/ui/src/lucide.ts";
import { t } from "./lang.ts";
import { h } from "./svg.ts";

export function menu(label: string, icon: Icon, attrs: { quiet?: boolean; end?: boolean; search?: boolean }, ...items: Node[]): HTMLElement {
  let searchInput: HTMLInputElement | null = null;
  let emptyEl: HTMLElement | null = null;
  let body: HTMLElement | null = null;
  const list = h("div", { className: `menu${attrs.search ? " menu-searchable" : ""}`, hidden: true });
  if (attrs.search) {
    const input = h("input", { type: "search", className: "menu-search-input", placeholder: "Search…", "aria-label": "Search…" });
    const empty = h("div", { className: "menu-empty", hidden: true }, "No matches");
    const scroll = h("div", { className: "menu-items" }, ...items, empty);
    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      let shown = 0;
      for (const child of Array.from(scroll.children)) {
        if (child === empty) continue;
        const el = child as HTMLElement;
        const match = !q || (el.textContent ?? "").toLowerCase().includes(q);
        el.hidden = !match;
        if (match) shown++;
      }
      empty.hidden = shown > 0;
    });
    list.append(h("div", { className: "menu-search" }, input), scroll);
    searchInput = input;
    emptyEl = empty;
    body = scroll;
  } else {
    list.append(...items);
  }

  const b = h("button", { className: attrs.quiet ? "icon" : "", "aria-expanded": "false", ...(attrs.quiet ? { "aria-label": label, title: label } : {}) }, attrs.quiet ? "" : label);
  setIcon(b, icon);
  const box = h("div", { className: `drop${attrs.end ? " end" : ""}` }, b, list);
  const open = (on: boolean) => {
    list.hidden = !on;
    b.setAttribute("aria-expanded", String(on));
    if (on && searchInput && body && emptyEl) {
      searchInput.value = "";
      for (const child of Array.from(body.children)) {
        if (child !== emptyEl) (child as HTMLElement).hidden = false;
      }
      emptyEl.hidden = true;
      searchInput.placeholder = t("Search…");
      requestAnimationFrame(() => searchInput?.focus({ preventScroll: true }));
    }
  };
  b.addEventListener("click", () => open(list.hidden));
  list.addEventListener("click", (e) => (e.target as HTMLElement).closest("button:not([data-stay])") && open(false));
  document.addEventListener("pointerdown", (e) => {
    if (list.hidden) return;
    const target = e.target as Element | null;
    if (target && (box.contains(target) || target.closest?.(".lio-select-pop"))) return;
    open(false);
  });
  box.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || list.hidden) return;
    e.stopPropagation();
    open(false);
    b.focus();
  });
  return box;
}
