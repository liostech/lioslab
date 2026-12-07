// Cohesive, searchable custom dropdown (<lio-select>) used across Lab, Playground, and Learn.
// Preserves light-DOM <option> and <optgroup> children (compatible with both lit-html and DOM h()),
// renders a sleek theme-matched trigger in Shadow DOM, and opens a fixed-position searchable popover
// mounted in the nearest <dialog> (top-layer safe) or document.body.

export interface SelectLabels {
  search: string;
  empty: string;
  clear: string;
}

const LABELS: SelectLabels = {
  search: "Cari…",
  empty: "Tidak ada yang cocok",
  clear: "Bersihkan pencarian",
};

/** Override default search/empty strings (used by apps/web for EN/ID switching). */
export function setSelectLabels(labels: Partial<SelectLabels>): void {
  Object.assign(LABELS, labels);
}

interface ParsedOption {
  el: HTMLOptionElement;
  value: string;
  label: string;
  group: string;
  disabled: boolean;
  selected: boolean;
}

const CHEVRON_SVG = `<svg class="chev" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>`;
const SEARCH_SVG = `<svg class="ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`;
const CHECK_SVG = `<svg class="chk" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;
const CLEAR_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`;

const SHADOW_CSS = `
:host {
  display: inline-flex;
  align-items: center;
  box-sizing: border-box;
  position: relative;
  min-width: 0;
  max-width: 100%;
  vertical-align: middle;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
  transition: border-color 140ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 140ms cubic-bezier(0.22, 1, 0.36, 1);
}
:host([hidden]) {
  display: none !important;
}
:host([disabled]) {
  opacity: 0.45;
  pointer-events: none;
  cursor: not-allowed;
}
:host([data-open="true"]) {
  border-color: var(--accent, #26337c) !important;
}
:host(:focus-within) {
  outline: 2px solid var(--accent, #26337c);
  outline-offset: 1px;
}
button {
  all: unset;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 7px;
  flex: 1 1 auto;
  align-self: stretch;
  width: 100%;
  min-width: 0;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: inherit;
}
.label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.label.placeholder {
  color: var(--muted, #5d679e);
}
.chev {
  flex: none;
  color: var(--muted, #5d679e);
  transition: transform 160ms cubic-bezier(0.22, 1, 0.36, 1), color 140ms ease;
}
:host(:hover) .chev,
:host([data-open="true"]) .chev {
  color: var(--ink, currentColor);
}
:host([data-open="true"]) .chev {
  transform: rotate(180deg);
}
`;

const POPOVER_CSS = `
.lio-select-pop {
  position: fixed;
  z-index: 10000;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  background: var(--panel, #ffffff);
  color: var(--ink, #26337c);
  border: 1px solid var(--edge, rgba(38, 51, 124, 0.34));
  border-radius: 10px;
  box-shadow: var(--lift, 0 2px 6px rgba(20, 24, 18, 0.08), 0 14px 30px -10px rgba(30, 34, 24, 0.28));
  font-family: var(--sans, "Sofia Sans Variable", system-ui, sans-serif);
  font-size: 13.5px;
  line-height: 1.35;
  overflow: hidden;
  animation: lio-select-in 130ms cubic-bezier(0.22, 1, 0.36, 1);
}
html[data-host="lab"] .lio-select-pop {
  border-radius: 4px;
}
.lio-select-pop[data-tone="dark"] {
  --panel: #1c1c19;
  --raised: #252521;
  --code-bg: #181815;
  --ink: #f1efe6;
  --mid: #bdb9ac;
  --muted: #8d8a7e;
  --line: #2d2d28;
  --edge: #42423a;
  --accent: #f6e59b;
  --accent-ink: #1a2356;
  --tint: rgba(246, 229, 155, 0.14);
  --lift: 0 2px 6px rgba(0, 0, 0, 0.32), 0 16px 32px rgba(0, 0, 0, 0.55);
  border-radius: 4px;
}
.lio-select-pop[data-tone="light"] {
  --panel: #ffffff;
  --raised: #f8f2d4;
  --code-bg: #faf9f6;
  --ink: #26337c;
  --mid: #3b478c;
  --muted: #5d679e;
  --line: rgba(38, 51, 124, 0.16);
  --edge: rgba(38, 51, 124, 0.34);
  --accent: #26337c;
  --accent-ink: #f6e59b;
  --tint: rgba(38, 51, 124, 0.1);
  border-radius: 4px;
}
@keyframes lio-select-in {
  from { opacity: 0; transform: translateY(-4px) scale(0.99); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.lio-select-pop[data-side="top"] {
  animation-name: lio-select-in-up;
}
@keyframes lio-select-in-up {
  from { opacity: 0; transform: translateY(4px) scale(0.99); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .lio-select-pop { animation: none; }
}
.lio-select-search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  background: var(--code-bg, var(--raised, #faf9f6));
  border-bottom: 1px solid var(--line, rgba(38, 51, 124, 0.16));
}
.lio-select-search .ico {
  flex: none;
  color: var(--muted, #5d679e);
}
.lio-select-input {
  all: unset;
  flex: 1 1 auto;
  min-width: 0;
  font: inherit;
  font-size: 13px;
  color: var(--ink, #26337c);
  background: transparent;
  padding: 2px 0;
}
.lio-select-input::placeholder {
  color: var(--muted, #5d679e);
}
.lio-select-clear {
  all: unset;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 3px;
  color: var(--muted, #5d679e);
  cursor: pointer;
  flex: none;
}
.lio-select-clear:hover {
  color: var(--ink, #26337c);
  background: var(--raised, rgba(38, 51, 124, 0.08));
}
.lio-select-clear[hidden] {
  display: none;
}
.lio-select-list {
  overflow-y: auto;
  overscroll-behavior: contain;
  max-height: min(280px, 44vh);
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  scrollbar-width: thin;
  scrollbar-color: var(--edge, rgba(38, 51, 124, 0.34)) transparent;
}
.lio-select-group {
  padding: 7px 8px 3px;
  font-family: var(--cond, var(--sans, system-ui, sans-serif));
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--muted, #5d679e);
  user-select: none;
}
.lio-select-group:not(:first-child) {
  margin-top: 4px;
  padding-top: 8px;
  border-top: 1px solid var(--line, rgba(38, 51, 124, 0.14));
}
.lio-select-opt {
  all: unset;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 6px 9px;
  border-radius: 6px;
  font: inherit;
  color: var(--ink, #26337c);
  cursor: pointer;
  transition: background-color 90ms ease, color 90ms ease;
}
html[data-host="lab"] .lio-select-opt,
.lio-select-pop[data-tone] .lio-select-opt {
  border-radius: 3px;
}
.lio-select-opt:hover:not([aria-disabled="true"]),
.lio-select-opt[data-active="true"]:not([aria-disabled="true"]) {
  background: var(--raised, #f8f2d4);
}
.lio-select-opt[aria-selected="true"] {
  background: var(--tint, rgba(38, 51, 124, 0.1));
  font-weight: 600;
}
.lio-select-opt[aria-selected="true"][data-active="true"] {
  background: color-mix(in srgb, var(--tint, rgba(38, 51, 124, 0.12)) 75%, var(--raised, #f8f2d4));
}
.lio-select-opt[aria-disabled="true"] {
  opacity: 0.45;
  cursor: not-allowed;
}
.lio-select-opt .txt {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.lio-select-opt .chk {
  flex: none;
  color: var(--accent, #26337c);
  opacity: 0;
}
.lio-select-opt[aria-selected="true"] .chk {
  opacity: 1;
}
.lio-select-empty {
  padding: 14px 10px;
  text-align: center;
  font-size: 12.5px;
  color: var(--muted, #5d679e);
}
@media (pointer: coarse) {
  .lio-select-input { font-size: 16px; }
  .lio-select-opt { padding: 9px 10px; min-height: 38px; }
}
`;

let stylesInjected = false;
function ensurePopoverStyles(): void {
  if (stylesInjected || typeof document === "undefined") return;
  stylesInjected = true;
  if (document.getElementById("lio-select-styles")) return;
  const s = document.createElement("style");
  s.id = "lio-select-styles";
  s.textContent = POPOVER_CSS;
  document.head.append(s);
}

let activeOpen: LioSelect | null = null;
let popUid = 0;

function optValue(o: HTMLOptionElement): string {
  return o.hasAttribute("value") ? o.getAttribute("value") ?? "" : (o.textContent ?? "");
}

function optLabel(o: HTMLOptionElement): string {
  return (o.label || o.textContent || "").trim();
}

const BaseHTMLElement = (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) as typeof HTMLElement;

export class LioSelect extends BaseHTMLElement {
  static formAssociated = true;
  static observedAttributes = ["disabled", "aria-label", "placeholder", "data-tone"];

  private readonly btn: HTMLButtonElement;
  private readonly labelEl: HTMLSpanElement;
  private readonly observer: MutationObserver;
  private _explicitValue: string | undefined;
  private _value = "";
  private _open = false;
  private pop: HTMLDivElement | null = null;
  private searchInput: HTMLInputElement | null = null;
  private clearBtn: HTMLButtonElement | null = null;
  private listEl: HTMLDivElement | null = null;
  private visibleRows: { el: HTMLButtonElement; opt: ParsedOption }[] = [];
  private activeIdx = -1;
  private cleanupDoc: (() => void) | null = null;
  private readonly listId = `lio-sel-list-${++popUid}`;

  constructor() {
    super();
    const root = this.attachShadow({ mode: "open", delegatesFocus: true });
    const style = document.createElement("style");
    style.textContent = SHADOW_CSS;

    this.labelEl = document.createElement("span");
    this.labelEl.className = "label";

    this.btn = document.createElement("button");
    this.btn.type = "button";
    this.btn.setAttribute("part", "trigger");
    this.btn.setAttribute("role", "combobox");
    this.btn.setAttribute("aria-haspopup", "listbox");
    this.btn.setAttribute("aria-expanded", "false");
    this.btn.setAttribute("aria-controls", this.listId);
    this.btn.append(this.labelEl);
    this.btn.insertAdjacentHTML("beforeend", CHEVRON_SVG);

    const slot = document.createElement("slot");
    slot.hidden = true;
    slot.addEventListener("slotchange", () => this.syncFromDom(false));

    root.append(style, this.btn, slot);

    this.btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.disabled) return;
      if (this._open) this.close(true);
      else this.open();
    });

    this.btn.addEventListener("keydown", (e) => {
      if (this.disabled) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        if (!this._open) this.open();
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        // Start searching immediately when typing directly on the focused trigger.
        e.preventDefault();
        e.stopPropagation();
        this.open(e.key);
      }
    });

    this.observer = new MutationObserver((records) => {
      const resetSelection = records.some(
        (r) =>
          (r.type === "attributes" && r.attributeName === "selected") ||
          (r.type === "childList" && r.removedNodes.length > 0 && r.addedNodes.length > 0),
      );
      this.syncFromDom(resetSelection);
    });
  }

  connectedCallback(): void {
    ensurePopoverStyles();
    if (!this.hasAttribute("data-stay")) this.setAttribute("data-stay", "");
    this.syncAttributes();
    this.observer.observe(this, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ["selected", "disabled", "value", "label"],
    });
    this.syncFromDom(false);
  }

  disconnectedCallback(): void {
    this.observer.disconnect();
    this.close(false);
  }

  attributeChangedCallback(): void {
    this.syncAttributes();
  }

  private syncAttributes(): void {
    const dis = this.hasAttribute("disabled");
    this.btn.disabled = dis;
    const aria = this.getAttribute("aria-label");
    if (aria) this.btn.setAttribute("aria-label", aria);
    else this.btn.removeAttribute("aria-label");
    if (this.pop) {
      const tone = this.getAttribute("data-tone");
      if (tone) this.pop.dataset.tone = tone;
      else delete this.pop.dataset.tone;
    }
  }

  get options(): HTMLOptionElement[] {
    return Array.from(this.querySelectorAll("option"));
  }

  get value(): string {
    return this._value;
  }

  set value(v: string) {
    const next = String(v ?? "");
    this._explicitValue = next;
    this._value = next;
    this.applySelectedToDom(next);
    this.updateTriggerLabel();
    if (this._open) this.renderList(this.searchInput?.value ?? "");
  }

  get selectedIndex(): number {
    return this.options.findIndex((o) => optValue(o) === this._value);
  }

  set selectedIndex(idx: number) {
    const list = this.options;
    if (idx < 0 || idx >= list.length) {
      this._explicitValue = "";
      this._value = "";
    } else {
      const v = optValue(list[idx]);
      this._explicitValue = v;
      this._value = v;
      this.applySelectedToDom(v);
    }
    this.updateTriggerLabel();
    if (this._open) this.renderList(this.searchInput?.value ?? "");
  }

  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }

  set disabled(v: boolean) {
    if (v) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }

  get name(): string {
    return this.getAttribute("name") ?? "";
  }

  set name(v: string) {
    if (v) this.setAttribute("name", v);
    else this.removeAttribute("name");
  }

  override focus(options?: FocusOptions): void {
    this.btn.focus(options);
  }

  private parseOptions(): ParsedOption[] {
    const out: ParsedOption[] = [];
    for (const child of Array.from(this.children)) {
      if (child instanceof HTMLOptGroupElement) {
        const group = child.label || child.getAttribute("label") || "";
        for (const o of Array.from(child.children)) {
          if (o instanceof HTMLOptionElement) {
            out.push({
              el: o,
              value: optValue(o),
              label: optLabel(o),
              group,
              disabled: o.disabled || child.disabled,
              selected: o.hasAttribute("selected") || o.selected,
            });
          }
        }
      } else if (child instanceof HTMLOptionElement) {
        out.push({
          el: child,
          value: optValue(child),
          label: optLabel(child),
          group: "",
          disabled: child.disabled,
          selected: child.hasAttribute("selected") || child.selected,
        });
      }
    }
    return out;
  }

  private applySelectedToDom(val: string): void {
    for (const o of this.options) {
      o.selected = optValue(o) === val;
    }
  }

  private syncFromDom(selectedAttrChanged: boolean): void {
    const items = this.parseOptions();
    if (!items.length) {
      this._value = this._explicitValue ?? "";
      this.updateTriggerLabel(items);
      if (this._open) this.renderList(this.searchInput?.value ?? "");
      return;
    }
    if (selectedAttrChanged) {
      const marked = items.find((o) => o.el.hasAttribute("selected"));
      if (marked) {
        this._explicitValue = undefined;
        this._value = marked.value;
        this.updateTriggerLabel(items);
        if (this._open) this.renderList(this.searchInput?.value ?? "");
        return;
      }
    }
    if (this._explicitValue !== undefined && items.some((o) => o.value === this._explicitValue)) {
      this._value = this._explicitValue;
    } else {
      const marked = items.find((o) => o.el.hasAttribute("selected")) ?? items.find((o) => o.selected);
      if (marked) this._value = marked.value;
      else if (items.some((o) => o.value === this._value)) {
        // Keep current value if still valid.
      } else {
        this._value = items[0].value;
      }
    }
    this.updateTriggerLabel(items);
    if (this._open) this.renderList(this.searchInput?.value ?? "");
  }

  private updateTriggerLabel(items = this.parseOptions()): void {
    const found = items.find((o) => o.value === this._value) ?? items[0];
    const text = found ? found.label : (this.getAttribute("placeholder") ?? "");
    this.labelEl.textContent = text;
    this.labelEl.classList.toggle("placeholder", !found || (found.value === "" && items.length > 1));
    this.btn.title = text;
  }

  open(initialQuery = ""): void {
    if (this._open || this.disabled) return;
    if (activeOpen && activeOpen !== this) activeOpen.close(false);
    activeOpen = this;
    this._open = true;
    this.dataset.open = "true";
    this.btn.setAttribute("aria-expanded", "true");

    const pop = document.createElement("div");
    pop.className = "lio-select-pop";
    pop.setAttribute("data-stay", "");
    const tone = this.getAttribute("data-tone");
    if (tone) pop.dataset.tone = tone;

    const searchWrap = document.createElement("div");
    searchWrap.className = "lio-select-search";
    searchWrap.insertAdjacentHTML("beforeend", SEARCH_SVG);

    const input = document.createElement("input");
    input.type = "text";
    input.className = "lio-select-input";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = this.getAttribute("data-search-placeholder") || LABELS.search;
    input.setAttribute("aria-label", input.placeholder);
    input.value = initialQuery;

    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "lio-select-clear";
    clear.setAttribute("aria-label", LABELS.clear);
    clear.innerHTML = CLEAR_SVG;
    clear.hidden = !initialQuery;
    clear.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      input.value = "";
      clear.hidden = true;
      this.renderList("");
      input.focus();
    });

    searchWrap.append(input, clear);

    const list = document.createElement("div");
    list.className = "lio-select-list";
    list.id = this.listId;
    list.setAttribute("role", "listbox");

    pop.append(searchWrap, list);

    const host = this.closest("dialog") ?? document.body;
    host.append(pop);

    this.pop = pop;
    this.searchInput = input;
    this.clearBtn = clear;
    this.listEl = list;

    this.renderList(initialQuery);
    this.position();

    input.addEventListener("input", () => {
      clear.hidden = !input.value;
      this.renderList(input.value);
      this.position();
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.close(true);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        this.moveActive(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        this.moveActive(-1);
      } else if (e.key === "Home") {
        e.preventDefault();
        this.setActive(this.findFirstEnabled());
      } else if (e.key === "End") {
        e.preventDefault();
        this.setActive(this.findLastEnabled());
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        const row = this.visibleRows[this.activeIdx];
        if (row && !row.opt.disabled) this.commit(row.opt.value);
      } else if (e.key === "Tab") {
        this.close(false);
      }
    };
    pop.addEventListener("keydown", onKey);

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (pop.contains(target) || this.contains(target) || e.composedPath().includes(this)) return;
      this.close(false);
    };
    const onReflow = () => {
      if (!this.isConnected) {
        this.close(false);
        return;
      }
      this.position();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);

    this.cleanupDoc = () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
    };

    const finePointer = typeof matchMedia !== "undefined" ? matchMedia("(pointer: fine)").matches : true;
    if (finePointer || initialQuery) {
      requestAnimationFrame(() => {
        input.focus({ preventScroll: true });
        if (initialQuery) input.setSelectionRange(initialQuery.length, initialQuery.length);
      });
    }
  }

  close(refocus = false): void {
    if (!this._open) return;
    this._open = false;
    delete this.dataset.open;
    this.btn.setAttribute("aria-expanded", "false");
    if (activeOpen === this) activeOpen = null;
    this.cleanupDoc?.();
    this.cleanupDoc = null;
    this.pop?.remove();
    this.pop = null;
    this.searchInput = null;
    this.clearBtn = null;
    this.listEl = null;
    this.visibleRows = [];
    this.activeIdx = -1;
    if (refocus) this.btn.focus({ preventScroll: true });
  }

  private commit(val: string): void {
    const changed = val !== this._value;
    this._explicitValue = val;
    this._value = val;
    this.applySelectedToDom(val);
    this.updateTriggerLabel();
    this.close(true);
    if (changed) {
      this.dispatchEvent(new Event("input", { bubbles: true }));
      this.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  private renderList(query: string): void {
    const list = this.listEl;
    if (!list) return;
    list.replaceChildren();
    this.visibleRows = [];

    const q = query.trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
    const items = this.parseOptions();
    const filtered = tokens.length
      ? items.filter((o) => {
          const hay = `${o.label} ${o.group} ${o.value}`.toLowerCase();
          return tokens.every((tok) => hay.includes(tok));
        })
      : items;

    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "lio-select-empty";
      empty.textContent = LABELS.empty;
      list.append(empty);
      this.activeIdx = -1;
      return;
    }

    let lastGroup = "";
    let selectedRowIdx = -1;
    for (const opt of filtered) {
      if (opt.group && opt.group !== lastGroup) {
        const g = document.createElement("div");
        g.className = "lio-select-group";
        g.textContent = opt.group;
        list.append(g);
        lastGroup = opt.group;
      } else if (!opt.group && lastGroup) {
        lastGroup = "";
      }

      const row = document.createElement("button");
      row.type = "button";
      row.className = "lio-select-opt";
      row.setAttribute("role", "option");
      const isSelected = opt.value === this._value;
      row.setAttribute("aria-selected", String(isSelected));
      if (opt.disabled) row.setAttribute("aria-disabled", "true");

      const txt = document.createElement("span");
      txt.className = "txt";
      txt.textContent = opt.label;
      row.append(txt);
      row.insertAdjacentHTML("beforeend", CHECK_SVG);

      const idx = this.visibleRows.length;
      if (isSelected && !opt.disabled) selectedRowIdx = idx;

      row.addEventListener("pointerenter", () => {
        if (!opt.disabled) this.setActive(idx, false);
      });
      row.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!opt.disabled) this.commit(opt.value);
      });

      list.append(row);
      this.visibleRows.push({ el: row, opt });
    }

    const startIdx = !q && selectedRowIdx >= 0 ? selectedRowIdx : this.findFirstEnabled();
    this.setActive(startIdx, !q);
  }

  private findFirstEnabled(): number {
    return this.visibleRows.findIndex((r) => !r.opt.disabled);
  }

  private findLastEnabled(): number {
    for (let i = this.visibleRows.length - 1; i >= 0; i--) {
      if (!this.visibleRows[i].opt.disabled) return i;
    }
    return -1;
  }

  private moveActive(delta: number): void {
    const n = this.visibleRows.length;
    if (!n) return;
    let i = this.activeIdx;
    for (let step = 0; step < n; step++) {
      i = i < 0 ? (delta > 0 ? 0 : n - 1) : (i + delta + n) % n;
      if (!this.visibleRows[i].opt.disabled) {
        this.setActive(i, true);
        return;
      }
    }
  }

  private setActive(idx: number, scroll = true): void {
    if (this.activeIdx >= 0 && this.visibleRows[this.activeIdx]) {
      delete this.visibleRows[this.activeIdx].el.dataset.active;
    }
    this.activeIdx = idx;
    const row = this.visibleRows[idx];
    if (!row) return;
    row.el.dataset.active = "true";
    if (scroll) row.el.scrollIntoView({ block: "nearest" });
  }

  private position(): void {
    const pop = this.pop;
    if (!pop) return;
    const rect = this.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;
    const gap = 5;

    const width = Math.min(Math.max(rect.width, 210), vw - margin * 2);
    pop.style.width = `${Math.round(width)}px`;

    const left = Math.max(margin, Math.min(rect.left, vw - width - margin));
    pop.style.left = `${Math.round(left)}px`;

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const popHeight = Math.min(pop.scrollHeight || 260, 340);

    if (spaceBelow >= Math.min(popHeight, 220) || spaceBelow >= spaceAbove) {
      pop.dataset.side = "bottom";
      pop.style.top = `${Math.round(rect.bottom + gap)}px`;
      pop.style.bottom = "";
      if (this.listEl) this.listEl.style.maxHeight = `${Math.max(110, Math.min(280, Math.floor(spaceBelow - 52)))}px`;
    } else {
      pop.dataset.side = "top";
      pop.style.top = "";
      pop.style.bottom = `${Math.round(vh - rect.top + gap)}px`;
      if (this.listEl) this.listEl.style.maxHeight = `${Math.max(110, Math.min(280, Math.floor(spaceAbove - 52)))}px`;
    }
  }
}

export function registerLioSelect(): void {
  if (typeof customElements === "undefined") return;
  if (!customElements.get("lio-select")) customElements.define("lio-select", LioSelect);
}

registerLioSelect();
