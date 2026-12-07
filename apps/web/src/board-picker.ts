// Visual board selector dialog with live SVG previews, search, and family tabs.

import {
  BOARD_LIST, BOARDS, LIBRARY, MICROPYTHON_RUNTIMES, NO_BOARD, chipOf, propsOf,
  type BoardDef,
} from "@lioslab/sdk";
import { LEARN } from "./host.ts";
import { t } from "./lang.ts";
import { draw, h, svg } from "./svg.ts";

type CategoryId = "all" | "avr" | "esp" | "rp" | "stm32" | "other" | "mpy";

const CATEGORIES: { id: CategoryId; label: string; switchOnly?: boolean }[] = [
  { id: "all", label: "All" },
  { id: "avr", label: "Arduino / AVR" },
  { id: "esp", label: "ESP32" },
  { id: "rp", label: "RP2040 / RP2350" },
  { id: "stm32", label: "STM32" },
  { id: "other", label: "micro:bit & Pi" },
  { id: "mpy", label: "MicroPython", switchOnly: true },
];

const CHIP_BADGE: Record<string, string> = {
  atmega328p: "ATmega328P",
  atmega2560: "ATmega2560",
  attiny85: "ATtiny85",
  rp2040: "RP2040",
  rp2350: "RP2350",
  stm32f103: "STM32F103",
  stm32f411: "STM32F411",
  bcm2837: "BCM2837",
  nrf52833: "nRF52833",
  esp32: "ESP32",
  esp32c3: "ESP32-C3",
  esp32s3: "ESP32-S3",
  esp32c6: "ESP32-C6",
  esp32h2: "ESP32-H2",
  esp32p4: "ESP32-P4",
};

const thumbCache = new Map<string, SVGSVGElement>();

/** Render a crisp, reusable SVG preview of a board including its soldered fixed parts. */
export function boardThumb(def: BoardDef): SVGSVGElement {
  let tpl = thumbCache.get(def.id);
  if (!tpl) {
    if (def.id === NO_BOARD.id || def.width <= 0 || def.height <= 0) {
      tpl = svg("svg", { viewBox: "0 0 48 32", "aria-hidden": "true", class: "bp-svg" },
        svg("rect", { x: 4, y: 4, width: 40, height: 24, rx: 4, fill: "none", stroke: "currentColor", "stroke-width": 1.5, "stroke-dasharray": "3 2", opacity: 0.55 }),
        svg("path", { d: "M12 16h6l2-5 4 10 4-10 2 5h6", fill: "none", stroke: "currentColor", "stroke-width": 1.8, "stroke-linecap": "round", "stroke-linejoin": "round" }),
      );
    } else {
      const pad = 6;
      const root = svg("svg", {
        viewBox: `${-pad} ${-pad} ${def.width + pad * 2} ${def.height + pad * 2}`,
        "aria-hidden": "true",
        class: "bp-svg",
      });
      root.append(draw(def.svg, {}, `bp-${def.id}`));
      for (const { part } of def.fixed) {
        const partDef = LIBRARY[part.type];
        if (!partDef) continue;
        const g = draw(partDef.svg, propsOf(partDef, part), `bp-${def.id}-${part.id}`);
        root.append(svg("g", { transform: `translate(${part.x} ${part.y})` }, g));
      }
      tpl = root;
    }
    thumbCache.set(def.id, tpl);
  }
  return tpl.cloneNode(true) as SVGSVGElement;
}

function matchesCategory(def: BoardDef, cat: CategoryId): boolean {
  if (cat === "all") return true;
  if (cat === "mpy") return Object.hasOwn(MICROPYTHON_RUNTIMES, def.id);
  if (def.id === NO_BOARD.id) return false;
  const family = chipOf(def).family;
  if (cat === "avr") return family === "avr" || def.id === "nano-esp32";
  if (cat === "esp") return family === "esp";
  if (cat === "rp") return family === "rp2040";
  if (cat === "stm32") return family === "stm32";
  if (cat === "other") return family === "nrf52" || family === "bcm";
  return true;
}

function searchHaystack(def: BoardDef): string {
  const parts = [def.id, def.name, def.chip, CHIP_BADGE[def.chip] ?? ""];
  if (def.network) parts.push("wifi wi-fi wireless");
  if (Object.hasOwn(MICROPYTHON_RUNTIMES, def.id)) parts.push("micropython python");
  for (const { part } of def.fixed) {
    parts.push(part.type);
    if (part.type.includes("cam")) parts.push("camera ov2640");
    if (part.type.includes("display") || part.type.includes("tft") || part.type.includes("cyd-tft")) parts.push("tft lcd screen display");
    if (part.type.includes("epaper")) parts.push("epaper e-paper eink e-ink display");
    if (part.type.includes("matrix")) parts.push("led matrix rgb display");
    if (part.type.includes("kb")) parts.push("keyboard qwerty");
  }
  return parts.join(" ").toLowerCase();
}

export interface BoardPickerHandle {
  /** Toolbar trigger button (keeps `.pick.board-pick` class and fires `"change"` on selection). */
  el: HTMLButtonElement;
  /** Current value (`"<boardId>"` or `"mpy:<boardId>"`). */
  value: string;
  /** Open the visual picker to switch the active board. */
  openSwitch(): void;
  /** Open the visual picker to add another board in multi-board mode. */
  openAdd(onPick: (boardId: string) => void): void;
}

export function createBoardPicker(onChange: (value: string) => void): BoardPickerHandle {
  let currentValue = "uno";
  let mode: "switch" | "add" = "switch";
  let addCallback: ((boardId: string) => void) | null = null;
  let activeCat: CategoryId = "all";

  // Toolbar trigger button with mini board SVG + active name + chevron
  const thumbWrap = h("span", { className: "bp-trig-thumb" });
  const labelEl = h("span", { className: "bp-trig-label" });
  const mpyBadge = h("span", { className: "bp-trig-mpy", hidden: true }, "Py");
  const chevron = svg("svg", { viewBox: "0 0 12 12", width: 10, height: 10, class: "bp-trig-chev", "aria-hidden": "true" },
    svg("path", { d: "M3 4.5l3 3 3-3", fill: "none", stroke: "currentColor", "stroke-width": 1.6, "stroke-linecap": "round", "stroke-linejoin": "round" }),
  );
  const trigger = h("button", {
    type: "button",
    className: "pick board-pick bp-trigger",
    "aria-label": "Board",
    "aria-haspopup": "dialog",
    onclick: () => open("switch"),
  }, thumbWrap, labelEl, mpyBadge, chevron);

  // Modal dialog
  const heading = h("h2", { className: "bp-title" }, "Choose board");
  const closeBtn = h("button", {
    type: "button",
    className: "icon quiet bp-close",
    "aria-label": "Close",
    onclick: () => dlg.close(),
  }, "×");
  const searchInput = h("input", {
    type: "search",
    className: "bp-search",
    placeholder: "Search boards, chips, Wi-Fi, camera…",
    "aria-label": "Search boards",
  });
  const tabsBar = h("div", { className: "bp-tabs", role: "tablist" });
  const grid = h("div", { className: "bp-grid" });
  const emptyMsg = h("div", { className: "bp-empty muted", hidden: true }, "No matching boards");

  const dlg = h("dialog", { className: "deploy bp-dialog" },
    h("div", { className: "bp-head" }, heading, closeBtn),
    h("div", { className: "bp-controls" }, searchInput, tabsBar),
    h("div", { className: "bp-scroll" }, grid, emptyMsg),
  );
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg) dlg.close();
  });

  function syncTrigger(): void {
    const isMpy = currentValue.startsWith("mpy:");
    const id = isMpy ? currentValue.slice(4) : currentValue;
    const def = BOARDS[id] ?? BOARDS.uno;
    thumbWrap.replaceChildren(boardThumb(def));
    labelEl.textContent = def.name;
    mpyBadge.hidden = !isMpy;
    trigger.title = isMpy ? `${def.name} (MicroPython)` : def.name;
  }

  function pickValue(val: string): void {
    dlg.close();
    if (mode === "add") {
      const id = val.startsWith("mpy:") ? val.slice(4) : val;
      addCallback?.(id);
      return;
    }
    currentValue = val;
    syncTrigger();
    trigger.dispatchEvent(new Event("change", { bubbles: true }));
    onChange(val);
  }

  function renderTabs(): void {
    tabsBar.replaceChildren(
      ...CATEGORIES
        .filter((c) => mode === "switch" || !c.switchOnly)
        .map((c) => h("button", {
          type: "button",
          role: "tab",
          className: `bp-tab${activeCat === c.id ? " on" : ""}`,
          "aria-selected": String(activeCat === c.id),
          onclick: () => {
            activeCat = c.id;
            renderTabs();
            renderGrid();
          },
        }, c.label)),
    );
  }

  function availableBoards(): BoardDef[] {
    return BOARD_LIST.filter((b) => {
      if (LEARN && b.id === "rpi3") return false;
      if (mode === "add" && b.id === NO_BOARD.id) return false;
      return true;
    });
  }

  function renderGrid(): void {
    const q = searchInput.value.trim().toLowerCase();
    const isMpyTab = mode === "switch" && activeCat === "mpy";
    const activeIsMpy = currentValue.startsWith("mpy:");
    const activeId = activeIsMpy ? currentValue.slice(4) : currentValue;

    const list = availableBoards().filter((b) => {
      if (!matchesCategory(b, activeCat)) return false;
      if (q && !searchHaystack(b).includes(q)) return false;
      return true;
    });

    const cards = list.map((def) => {
      const hasMpy = Object.hasOwn(MICROPYTHON_RUNTIMES, def.id);
      const val = isMpyTab ? `mpy:${def.id}` : def.id;
      const selected = mode === "switch" && def.id === activeId && (isMpyTab ? activeIsMpy : !activeIsMpy);

      const badges: Node[] = [];
      if (def.id !== NO_BOARD.id) {
        badges.push(h("span", { className: "bp-badge" }, CHIP_BADGE[def.chip] ?? def.chip));
      }
      if (def.network) badges.push(h("span", { className: "bp-badge wifi" }, "Wi-Fi"));
      if (isMpyTab) {
        badges.push(h("span", { className: "bp-badge mpy" }, "MicroPython"));
      } else if (hasMpy && mode === "switch") {
        badges.push(h("button", {
          type: "button",
          className: "bp-badge mpy pick-mpy",
          title: t("Open in MicroPython mode"),
          onclick: (e: MouseEvent) => {
            e.stopPropagation();
            pickValue(`mpy:${def.id}`);
          },
        }, "MicroPython"));
      }

      const stage = h("div", { className: "bp-stage" }, boardThumb(def));
      const meta = h("div", { className: "bp-meta" },
        h("div", { className: "bp-name" }, def.name),
        badges.length ? h("div", { className: "bp-badges" }, ...badges) : null,
      );
      return h("div", {
        role: "button",
        tabIndex: 0,
        className: `bp-card${selected ? " active" : ""}`,
        "data-board": val,
        "aria-current": selected ? "true" : undefined,
        onclick: () => pickValue(val),
        onkeydown: (e: KeyboardEvent) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            pickValue(val);
          }
        },
      }, stage, meta);
    });

    grid.replaceChildren(...cards);
    emptyMsg.hidden = cards.length > 0;
  }

  searchInput.addEventListener("input", () => renderGrid());
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const first = grid.querySelector<HTMLElement>(".bp-card");
      if (first?.dataset.board) {
        e.preventDefault();
        pickValue(first.dataset.board);
      }
    }
  });

  function open(nextMode: "switch" | "add", onAdd?: (boardId: string) => void): void {
    mode = nextMode;
    addCallback = onAdd ?? null;
    heading.textContent = t(mode === "add" ? "Add board" : "Choose board");
    searchInput.value = "";
    activeCat = mode === "switch" && currentValue.startsWith("mpy:") ? "mpy" : "all";
    renderTabs();
    renderGrid();
    if (!dlg.isConnected) document.body.append(dlg);
    if (!dlg.open) dlg.showModal();
    requestAnimationFrame(() => searchInput.focus({ preventScroll: true }));
  }

  syncTrigger();

  return {
    el: trigger,
    get value() { return currentValue; },
    set value(v: string) {
      if (v === currentValue) return;
      currentValue = v;
      syncTrigger();
    },
    openSwitch: () => open("switch"),
    openAdd: (onPick) => open("add", onPick),
  };
}
