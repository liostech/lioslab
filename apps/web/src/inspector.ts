// Floating icon tooltip anchored below the selected board/part, with expandable Info & Configure popover.

import { LEARN } from "./host.ts";
import { BOARDS, LIBRARY, assignLanNodes, boardsOf, chipOf, csvPoints, expand, feedNote, gpxPoints, takesFeed, propsOf, type ChipDef, type Feed, type PartControl, type PartDef, type PartInstance, type PartPin, type PropValue } from "@lioslab/sdk";
import { canLink, type CardFolders } from "./card-folder.ts";
import { canUseWebcam, type CamInput } from "./cam-input.ts";
import { canUseMic, micControlOf, type MicInput } from "./mic-input.ts";
import { canUsePcmMic, type PcmMic, type PcmPlayer } from "./pcm-audio.ts";
import type { BenchView, Selection } from "./bench-view.ts";
import { controlRow, refreshRow } from "./controls.ts";
import type { Store } from "./store.ts";
import { t, tl } from "./lang.ts";
import { h } from "./svg.ts";

type PanelMode = "info" | "config" | null;

const ESP_FLASH_SIZES = [1, 2, 4, 8, 16] as const;

function archLabel(chip: ChipDef): string {
  const g = (chip.gdbArch ?? "").toLowerCase();
  if (g.includes("avr")) return "AVR 8-bit";
  if (g.includes("xtensa")) return chip.id === "esp32s3" ? "Xtensa LX7 (32-bit)" : "Xtensa LX6 (32-bit)";
  if (g.includes("riscv")) return "RISC-V (32-bit)";
  if (g.includes("aarch64")) return "ARM Cortex-A53 (64-bit)";
  if (chip.id === "rp2040") return "ARM Cortex-M0+ Dual";
  if (chip.id === "rp2350") return "ARM Cortex-M33 Dual";
  if (chip.family === "stm32") return "ARM Cortex-M3 (32-bit)";
  return chip.family.toUpperCase();
}

function flashLabel(bytes: number | undefined): string {
  if (!bytes) return "—";
  if (bytes >= 1 << 20) return `${Math.round(bytes / (1 << 20))} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export class Inspector {
  onEditPart: (def: PartDef) => void = () => {};
  /** Open the chip to see inside it, or its datasheet. */
  onOpenChip: (id: string, def: PartDef, what: "inside" | "data") => void = () => {};
  /** Make a chip of the parts selected. */
  onMakeChip: (ids: string[]) => void = () => {};
  /** Update a part's live value feed (manual, random, or track) without rebuilding the circuit. */
  onFeed: (partId: string, feed: Feed | undefined) => void = () => {};
  /** Dynamically change ESP32 flash size (bytes) on a live board. */
  onSetFlashSize: (boardId: string, bytes: number) => void = () => {};
  /** Read the current effective flash size (bytes) for a board. */
  onGetFlashSize: (boardId: string) => number | undefined = () => undefined;
  /** Inside a chip being made: no copying, no making chips of chips. */
  plain = false;
  /** Folders of the computer linked to microSD cards; none where files cannot be reached. */
  cards: CardFolders | null = null;
  /** Live browser microphone bridge for microphone, sound sensor, and custom mic parts. */
  mic: MicInput | null = null;
  /** Live 16 kHz PCM microphone bridge for INMP441 I2S microphone parts. */
  pcmMic: PcmMic | null = null;
  /** Live PCM audio playback bridge for MAX98357A I2S speaker parts. */
  pcmOut: PcmPlayer | null = null;
  /** Live browser webcam & uploaded photo bridge for OV2640 camera parts / camera boards. */
  camInput: CamInput | null = null;
  private micMeterFill: HTMLElement | null = null;
  private micMeterText: HTMLElement | null = null;
  private camPreviewPartId: string | null = null;
  private camPreviewImg: HTMLImageElement | null = null;
  private camPreviewText: HTMLElement | null = null;
  private readonly host: HTMLElement;
  private readonly store: Store;
  private readonly view: BenchView;
  private warning: HTMLElement | null = null;
  /** Currently selected target & whether its detail popover is expanded ("info" | "config" | null). */
  private currentSel: Selection = null;
  private activeKey: string | null = null;
  private panelMode: PanelMode = null;
  /** Rows of controls shown, by "part.key", to follow values that change by themselves. */
  private live: [string, HTMLElement][] = [];
  private lastTick = 0;

  constructor(host: HTMLElement, store: Store, view: BenchView) {
    this.host = host;
    this.store = store;
    this.view = view;
  }

  private keyOf(s: Selection): string | null {
    if (!s) return null;
    if (s.kind === "board") return `board:${s.id ?? "board"}`;
    if (s.kind === "part") return `part:${s.id}`;
    if (s.kind === "wire") return `wire:${s.index}`;
    return "group";
  }

  private setMode(next: PanelMode): void {
    this.panelMode = this.panelMode === next ? null : next;
    this.render(this.currentSel);
  }

  render(s: Selection): void {
    this.currentSel = s;
    this.warning = null;
    this.live = [];
    this.micMeterFill = null;
    this.micMeterText = null;
    this.camPreviewPartId = null;
    this.camPreviewImg = null;
    this.camPreviewText = null;
    const key = this.keyOf(s);
    if (!key || key !== this.activeKey) {
      this.activeKey = key;
      this.panelMode = null;
    }
    const side = this.host.parentElement!;
    side.hidden = !s;
    side.classList.toggle("anchored", !!s);
    side.classList.toggle("expanded", !!s && this.panelMode !== null);
    if (!s) {
      this.host.replaceChildren();
      return;
    }

    let content: HTMLElement | null = null;
    if (s.kind === "wire") content = this.wireView(s.index);
    else if (s.kind === "group") content = this.groupView();
    else if (s.kind === "board") content = this.boardView(s.id ?? "board");
    else {
      const inst = this.store.project.parts.find((p) => p.id === s.id);
      const def = inst && this.store.def(inst.type);
      if (inst && def) content = this.partView(inst, def);
    }

    if (!content) {
      side.hidden = true;
      this.host.replaceChildren();
      return;
    }
    this.host.replaceChildren(content);
    this.reposition();
  }

  /** Keep the floating icon pill & popover anchored directly below the selected item on the stage. */
  reposition(): void {
    const side = this.host.parentElement;
    if (!side || side.hidden || !this.currentSel) return;
    if (window.innerWidth <= 900) {
      side.style.left = "";
      side.style.top = "";
      return;
    }
    const stage = side.parentElement;
    const box = this.view.selectionBounds(this.currentSel);
    if (!stage || !box) return;
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    const pw = side.offsetWidth || (this.panelMode ? 304 : 112);
    const ph = side.offsetHeight || 34;
    const pad = 10;

    if (!this.panelMode) {
      // Compact icon pill: strongly prefer directly below the selected board/part.
      const left = Math.max(pad, Math.min(sw - pw - pad, Math.round(box.cx - pw / 2)));
      const belowY = Math.round(box.bottom + 8);
      const aboveY = Math.round(box.top - ph - 8);
      const top = belowY + ph <= sh - 6
        ? belowY
        : (aboveY >= pad ? aboveY : Math.max(pad, sh - ph - 8));
      side.style.left = `${left}px`;
      side.style.top = `${top}px`;
      return;
    }

    // Expanded Info/Configure popover: place below if room, else neatly to the right/left of the selection.
    const centeredLeft = Math.max(pad, Math.min(sw - pw - pad, Math.round(box.cx - pw / 2)));
    const belowY = Math.round(box.bottom + 8);
    if (belowY + ph <= sh - pad) {
      side.style.left = `${centeredLeft}px`;
      side.style.top = `${belowY}px`;
      return;
    }
    const rightX = Math.round(box.right + 12);
    const leftX = Math.round(box.left - pw - 12);
    const sideLeft = rightX + pw <= sw - pad
      ? rightX
      : leftX >= pad
        ? leftX
        : Math.max(pad, sw - pw - pad);
    const sideTop = Math.max(pad, Math.min(sh - ph - pad, Math.round(box.top)));
    side.style.left = `${sideLeft}px`;
    side.style.top = `${sideTop}px`;
  }

  /** Refresh only what changes while running (throttled to ~10 Hz and skipped when closed). */
  tick(s: Selection): void {
    if (!s || this.host.parentElement?.hidden || (!this.live.length && !this.warning && !this.micMeterFill)) return;
    const now = performance.now();
    if (now - this.lastTick < 100) return;
    this.lastTick = now;
    for (const [key, row] of this.live) {
      const v = this.view.controls.get(key);
      if (v !== undefined) refreshRow(row, v);
    }
    if (this.mic && this.micMeterFill && s.kind === "part" && this.mic.isActive(s.id)) {
      this.micMeterFill.style.width = `${this.mic.level}%`;
      if (this.micMeterText) {
        this.micMeterText.textContent = this.mic.freqHz
          ? t("Live: {0}% · {1} Hz", this.mic.level, this.mic.freqHz)
          : t("Live: {0}%", this.mic.level);
      }
    } else if (this.pcmMic && this.micMeterFill && s.kind === "part" && this.pcmMic.isActive(s.id)) {
      this.micMeterFill.style.width = `${this.pcmMic.level}%`;
      if (this.micMeterText) this.micMeterText.textContent = t("Live I2S PCM: {0}%", this.pcmMic.level);
    }
    if (s.kind === "part" && this.warning) {
      const w = tl(this.view.warnings.get(s.id) ?? "");
      if (this.warning.textContent !== w) this.warning.textContent = w;
      this.warning.hidden = !w;
    }
  }

  private pillBtn(icon: string, title: string, onClick: () => void, opts: { active?: boolean; disabled?: boolean; danger?: boolean } = {}): HTMLButtonElement {
    return h("button", {
      type: "button",
      className: `icon quiet sel-btn${opts.danger ? " danger" : ""}`,
      "data-icon": icon,
      title,
      "aria-label": title,
      "aria-pressed": opts.active !== undefined ? String(opts.active) : undefined,
      disabled: opts.disabled,
      onclick: onClick,
    }) as HTMLButtonElement;
  }

  private popoverHead(title: string, badge = "", hasTabs = false): HTMLElement {
    return h("div", { className: "sel-pop-head" },
      h("div", { className: "sel-pop-title" },
        h("h2", {}, title),
        badge ? h("span", { className: "muted mono small" }, badge) : null,
      ),
      h("div", { className: "sel-pop-acts" },
        hasTabs ? h("div", { className: "sel-seg", role: "tablist" },
          h("button", { type: "button", role: "tab", "aria-selected": String(this.panelMode === "info"), onclick: () => { this.panelMode = "info"; this.render(this.currentSel); } }, "Info"),
          h("button", { type: "button", role: "tab", "aria-selected": String(this.panelMode === "config"), onclick: () => { this.panelMode = "config"; this.render(this.currentSel); } }, "Configure"),
        ) : null,
        h("button", { type: "button", className: "icon quiet sel-close", "data-icon": "x", title: "Close", "aria-label": "Close", onclick: () => { this.panelMode = null; this.render(this.currentSel); } }),
      ),
    );
  }

  private boardView(boardId: string): HTMLElement {
    const all = boardsOf(this.store.project);
    const idx = Math.max(0, all.findIndex((x) => x.id === boardId));
    const inst = all[idx];
    const b = BOARDS[inst.board];
    const chip = chipOf(b);
    const lan = assignLanNodes(all).find((n) => n.boardId === inst.id);
    const rows = b.fixed.map((f) => LIBRARY[f.part.type]).filter(Boolean);
    const multi = all.length > 1;
    const locked = this.view.editLocked;
    const ioCount = b.pins.filter((p) => p.pad !== undefined).length;
    const controls = b.fixed.flatMap((f) => {
      const partId = inst.id === "board" ? f.part.id : `${inst.id}/${f.part.id}`;
      return (LIBRARY[f.part.type]?.controls ?? []).map((c) => this.controlRow(partId, c, String(f.part.props?.label ?? c.label)));
    });
    const fixedCams = b.fixed
      .filter((f) => f.part.type === "ov2640-cam" || f.part.type === "ov2640-module")
      .map((f) => (inst.id === "board" ? f.part.id : `${inst.id}/${f.part.id}`));
    const camPanel = fixedCams.flatMap((partId) => this.cameraRows(partId));

    const pill = h("div", { className: "sel-pill", role: "toolbar", "aria-label": b.name },
      this.pillBtn("cpu", "Board info & pins", () => this.setMode("info"), { active: this.panelMode === "info" }),
      this.pillBtn("gear", "Configure board", () => this.setMode("config"), { active: this.panelMode === "config" }),
      fixedCams.length ? this.pillBtn("video", "Camera source (webcam / photo)", () => this.setMode("config"), {
        active: fixedCams.some((id) => this.camInput?.isWebcam(id)),
      }) : null,
      this.view.readOnly ? null : this.pillBtn("turn", "Rotate", () => this.view.rotateSelection(), { disabled: locked }),
      multi ? this.pillBtn("trash", "Remove board", () => {
        if (this.view.editLocked) return;
        this.view.select(null);
        this.store.removeBoard(inst.id);
      }, { disabled: locked, danger: true }) : null,
    );

    if (!this.panelMode) return h("div", { className: "sel-wrap" }, pill);

    const title = multi ? `#${idx + 1} ${inst.label || b.name}` : (inst.label || b.name);
    let body: HTMLElement;
    if (this.panelMode === "info") {
      const curFlash = this.onGetFlashSize(inst.id) ?? chip.flashSize;
      const specs: [string, string][] = [
        ["MCU", chip.name],
        ["Architecture", archLabel(chip)],
        ["Voltage", `${(chip.vcc / 1000).toFixed(1)} V`],
        ...(curFlash ? [["Flash", flashLabel(curFlash)] as [string, string]] : []),
        ["I/O Pins", String(ioCount)],
        ["UART", String(chip.uarts.length)],
        ...(b.network ? [["Network", lan ? `${lan.ip} (${lan.hostname})` : "Wi-Fi / BLE"] as [string, string]] : []),
      ];
      body = h("div", { className: "sel-pop-body" },
        h("dl", { className: "spec-grid" },
          ...specs.flatMap(([k, v]) => [h("dt", {}, k), h("dd", { className: "mono" }, v)]),
        ),
        rows.length ? h("p", { className: "muted small" }, t("On board: {0}", rows.map((r) => t(r.name)).join(", "))) : null,
        h("h3", {}, t("Pins ({0})", b.pins.length)),
        this.pins(inst.id, b.pins),
      );
    } else {
      const labelInput = h("input", {
        type: "text",
        value: inst.label ?? "",
        placeholder: b.name,
        maxLength: 24,
        disabled: locked,
        "aria-label": "Board label",
        onchange: () => {
          if (this.view.editLocked) return;
          const next = labelInput.value.trim();
          this.store.edit("board", (p) => {
            if (p.boards?.length) {
              const target = p.boards.find((x) => x.id === inst.id);
              if (target) {
                if (next) target.label = next;
                else delete target.label;
              }
            }
          });
        },
      }) as HTMLInputElement;

      const isEsp = chip.family === "esp";
      const curFlashMb = Math.round((this.onGetFlashSize(inst.id) ?? chip.flashSize ?? (4 << 20)) / (1 << 20));
      const flashPick = isEsp
        ? h("select", {
            "aria-label": "Flash size",
            onchange: (e: Event) => {
              const mb = Number((e.target as HTMLSelectElement).value);
              if (Number.isFinite(mb) && mb > 0) this.onSetFlashSize(inst.id, mb << 20);
            },
          }, ...ESP_FLASH_SIZES.map((mb) => h("option", { value: String(mb), selected: mb === curFlashMb }, `${mb} MB`))) as HTMLSelectElement
        : null;

      body = h("div", { className: "sel-pop-body" },
        multi ? h("label", { className: "row" }, "Board label", labelInput) : null,
        flashPick ? h("label", { className: "row" }, "Flash size", flashPick) : null,
        lan ? h("p", { className: "mono small muted" }, `${lan.ip} · ${lan.hostname}`) : null,
        camPanel.length ? h("h3", {}, "Camera") : null,
        ...camPanel,
        controls.length ? h("h3", {}, "Controls") : null,
        ...controls,
        !this.view.readOnly || multi ? h("div", { className: "buttons" },
          this.view.readOnly ? null : h("button", { disabled: locked, onclick: () => this.view.rotateSelection() }, "Rotate"),
          multi ? h("button", {
            className: "danger",
            disabled: locked,
            onclick: () => {
              if (this.view.editLocked) return;
              this.view.select(null);
              this.store.removeBoard(inst.id);
            },
          }, "Remove board") : null,
        ) : null,
        this.view.locked && !this.view.readOnly ? h("p", { className: "muted small" }, "Pause the simulation to edit the circuit.") : null,
      );
    }

    return h("div", { className: "sel-wrap" },
      pill,
      h("div", { className: "sel-popover" },
        this.popoverHead(title, b.id, true),
        body,
      ),
    );
  }

  /** What each pin is for, and where its wires go. */
  private pins(id: string, pins: PartPin[]): HTMLElement {
    const wires = this.store.project.wires;
    const other = (pin: string) => wires.flatMap((w) => (w.from === pin ? [w.to] : w.to === pin ? [w.from] : []));
    const point = (pin: string, on: boolean) => this.view.pointAt(on ? pin : null);
    const list = pins.length > 120 ? pins.filter((p) => other(`${id}.${p.name}`).length) : pins;
    return h("dl", { className: "pins" },
      list.length < pins.length ? h("dd", { className: "muted" }, t("{0} holes. Point at one to see what it is joined to.", pins.length)) : null,
      ...list.flatMap((p) => {
        const pin = `${id}.${p.name}`;
        const to = other(pin);
        return [
          h("dt", { className: p.kind ?? "io", onmouseenter: () => point(pin, true), onmouseleave: () => point(pin, false) }, p.name),
          h("dd", { onmouseenter: () => point(pin, true), onmouseleave: () => point(pin, false) }, tl(p.info ?? ""), to.length ? h("span", { className: "mono" }, `→ ${to.join(", ")}`) : null),
        ];
      }));
  }

  private wireView(index: number): HTMLElement {
    const w = this.store.project.wires[index];
    if (!w) return h("div");
    const locked = this.view.editLocked;
    const pill = h("div", { className: "sel-pill", role: "toolbar", "aria-label": "Wire" },
      this.pillBtn("gear", "Configure wire", () => this.setMode("config"), { active: this.panelMode === "config" }),
      this.pillBtn("trash", "Remove wire", () => this.view.deleteSelection(), { disabled: locked, danger: true }),
    );
    if (!this.panelMode) return h("div", { className: "sel-wrap" }, pill);

    return h("div", { className: "sel-wrap" },
      pill,
      h("div", { className: "sel-popover" },
        this.popoverHead("Wire"),
        h("div", { className: "sel-pop-body" },
          h("p", { className: "mono small" }, `${w.from} → ${w.to}`),
          h("p", { className: "muted small" }, locked ? "Pause the simulation to edit the circuit." : "Drag any wire segment to slide 90°, or double-click to add a bend."),
          h("label", { className: "row" }, "Color", h("input", {
            type: "color", value: /^#[0-9a-f]{6}$/i.test(w.color ?? "") ? w.color : "#555555",
            disabled: locked,
            onchange: (e: Event) => {
              if (this.view.editLocked) return;
              this.store.edit("layout", (p) => void (p.wires[index].color = (e.target as HTMLInputElement).value));
            },
          })),
          h("div", { className: "buttons" },
            w.via?.length ? h("button", { disabled: locked, onclick: () => !this.view.editLocked && this.store.edit("layout", (p) => { delete p.wires[index]?.via; }) }, "Clear bends") : null,
            h("button", { className: "danger", disabled: locked, onclick: () => this.view.deleteSelection() }, "Remove wire"),
          ),
        ),
      ),
    );
  }

  private partView(inst: PartInstance, def: PartDef): HTMLElement {
    const values = propsOf(def, inst);
    const locked = this.view.editLocked;
    this.warning = h("p", { className: "warning", hidden: true });
    const title = def.custom ? def.name : t(def.name);

    const pill = h("div", { className: "sel-pill", role: "toolbar", "aria-label": title },
      this.pillBtn("doc", "Part info & pins", () => this.setMode("info"), { active: this.panelMode === "info" }),
      this.pillBtn("gear", "Configure part", () => this.setMode("config"), { active: this.panelMode === "config" }),
      this.pillBtn("turn", "Rotate", () => this.view.rotateSelection(), { disabled: locked }),
      this.pillBtn("copy", "Duplicate", () => this.view.duplicateSelection(), { disabled: locked }),
      this.pillBtn("trash", "Remove", () => this.view.deleteSelection(), { disabled: locked, danger: true }),
    );

    if (!this.panelMode) return h("div", { className: "sel-wrap" }, pill);

    const visiblePins = def.pins.filter((p) => !p.hidden);
    let body: HTMLElement;
    if (this.panelMode === "info") {
      body = h("div", { className: "sel-pop-body" },
        def.description ? h("p", { className: "small" }, def.description) : null,
        def.package && !this.plain ? h("div", { className: "buttons" },
          h("button", { className: "primary", disabled: def.hideInside && LEARN, title: def.hideInside && LEARN ? "The teacher hid what is inside" : undefined, onclick: () => this.onOpenChip(inst.id, def, "inside") }, def.hideInside && LEARN ? "Inside hidden by the teacher" : "Open the chip"),
          h("button", { onclick: () => this.onOpenChip(inst.id, def, "data") }, "Datasheet"),
        ) : null,
        h("h3", {}, t("Pins ({0})", visiblePins.length)),
        this.pins(inst.id, visiblePins),
      );
    } else {
      const setProp = (key: string, v: PropValue) => {
        if (this.view.editLocked) return;
        this.store.edit("circuit", (p) => {
          const x = p.parts.find((q) => q.id === inst.id)!;
          x.props = { ...x.props, [key]: v };
        });
      };
      const props = (def.props ?? []).map((p) => {
        const v = values[p.key];
        const input =
          p.type === "bool"
            ? h("input", { type: "checkbox", checked: v === true, disabled: locked, onchange: (e: Event) => setProp(p.key, (e.target as HTMLInputElement).checked) })
            : p.type === "select"
              ? h("select", { disabled: locked, onchange: (e: Event) => setProp(p.key, (e.target as HTMLSelectElement).value) },
                  ...(p.options ?? []).map((o) => h("option", { value: o, selected: o === v }, o)))
              : h("input", {
                  type: p.type === "number" ? "number" : p.type === "color" ? "color" : "text", value: String(v), min: p.min, max: p.max, step: p.step ?? (p.type === "number" ? "any" : undefined),
                  disabled: locked,
                  onchange: (e: Event) => {
                    const field = e.target as HTMLInputElement;
                    if (p.type !== "number") return setProp(p.key, field.value);
                    let n = Number(field.value);
                    if (!Number.isFinite(n)) n = Number(p.default);
                    if (p.min !== undefined) n = Math.max(p.min, n);
                    if (p.max !== undefined) n = Math.min(p.max, n);
                    field.value = String(n);
                    setProp(p.key, n);
                  },
                });
        return h("label", { className: "row" }, p.unit ? `${t(p.label)} (${p.unit})` : p.label, input);
      });
      const controls = [...(def.controls ?? []).map((c) => this.controlRow(inst.id, c, c.label)), ...this.innerControls(inst, def)];
      const micPanel = this.micRows(inst, def);
      const i2sPanel = this.i2sAudioRows(inst);
      const camPanel = inst.type === "ov2640-module" || inst.type === "ov2640-cam" ? this.cameraRows(inst.id) : [];
      const feeds = this.feedRows(inst, def);
      const cards = this.cardRows(inst);

      body = h("div", { className: "sel-pop-body" },
        this.warning,
        controls.length ? h("h3", {}, "Controls") : null, ...controls,
        ...feeds,
        ...micPanel,
        ...i2sPanel,
        ...camPanel,
        ...cards,
        props.length ? h("h3", {}, "Settings") : null, ...props,
        h("div", { className: "buttons" },
          h("button", { disabled: locked, onclick: () => this.view.rotateSelection() }, "Rotate"),
          h("button", { disabled: locked, onclick: () => this.view.duplicateSelection() }, "Duplicate"),
          LEARN || this.plain || def.package ? null : h("button", { disabled: locked, onclick: () => !this.view.editLocked && this.onEditPart(def) }, def.custom ? "Edit part" : "Copy as custom part"),
          def.circuit && !this.plain && !(def.hideInside && LEARN) ? h("button", { disabled: locked, onclick: () => !this.view.editLocked && this.view.selectGroup(this.store.takeApart(inst.id)) }, "Take apart") : null,
          h("button", { className: "danger", disabled: locked, onclick: () => this.view.deleteSelection() }, "Remove"),
        ),
        this.view.locked && !this.view.readOnly ? h("p", { className: "muted small" }, "Pause the simulation to edit the circuit.") : null,
      );
    }

    return h("div", { className: "sel-wrap" },
      pill,
      h("div", { className: "sel-popover" },
        this.popoverHead(title, inst.id, true),
        body,
      ),
    );
  }

  /** Where the values of the sliders come from: a person, chance, or a file such as a GPX route. */
  private feedRows(inst: PartInstance, def: PartDef): HTMLElement[] {
    if (this.plain || !takesFeed(def)) return [];
    const feed = inst.feed;
    const problem = h("p", { className: "warning", hidden: true });
    const set = (f: Feed | null) => {
      this.store.edit("layout", (p) => {
        const x = p.parts.find((q) => q.id === inst.id)!;
        if (f) x.feed = f;
        else delete x.feed;
      });
      this.onFeed(inst.id, f ?? undefined);
    };
    const gps = def.type === "gps";
    const file = h("input", {
      type: "file", hidden: true, accept: gps ? ".gpx,.csv,.txt" : ".csv,.txt",
      onchange: async () => {
        const f = file.files?.[0];
        file.value = "";
        if (!f) return;
        const text = await f.text();
        let points = gps && /<(trkpt|rtept|wpt)\b/.test(text) ? gpxPoints(text) : csvPoints(text, def);
        if (!points.length) {
          problem.textContent = t(gps ? "No points in {0}: a GPX route, or a CSV with a column t and columns such as lat, lon." : "No points in {0}: a CSV with a column t (seconds) and a column for each slider, named by its key or label.", f.name);
          problem.hidden = false;
          return;
        }
        if (points.length > 5000) {
          const k = Math.ceil(points.length / 5000);
          points = points.filter((_, i) => i % k === 0 || i === points.length - 1);
        }
        set({ kind: "track", points, name: f.name });
      },
    });
    const activeKind = feed?.kind ?? "manual";
    const seg = h("div", { className: "feed-seg", role: "group", "aria-label": "Values" },
      h("button", { type: "button", "aria-pressed": String(activeKind === "manual"), onclick: () => set(null) }, "By hand"),
      h("button", { type: "button", "aria-pressed": String(activeKind === "random"), onclick: () => set({ kind: "random" }) }, "Random"),
      h("button", { type: "button", "aria-pressed": String(activeKind === "track"), onclick: () => file.click() }, gps ? "GPX…" : "File…"),
    );
    const time = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.round(ms / 1000) % 60).padStart(2, "0")}`;
    const about = !feed
      ? null
      : feed.kind === "random"
        ? h("p", { className: "muted small feed-note" }, feedNote(def.type))
        : h("p", { className: "muted small feed-note" }, t("{0}: {1} points, {2}, over and over", feed.name ?? "", feed.points.length, time(feed.points[feed.points.length - 1].t - feed.points[0].t)));
    const picks = feed?.kind === "random"
      ? (def.controls ?? []).filter((c) => c.type === "slider").map((c) => {
        const fixed = feed.fixed ?? [];
        return h("label", { className: "row" }, t("Random: {0}", t(c.label)), h("input", {
          type: "checkbox", checked: !fixed.includes(c.key),
          onchange: (e: Event) => {
            const on = (e.target as HTMLInputElement).checked;
            const next = on ? fixed.filter((k) => k !== c.key) : [...fixed, c.key];
            set({ ...feed, fixed: next.length ? next : undefined });
          },
        }));
      })
      : [];
    return [h("div", { className: "feed-box" }, h("div", { className: "feed-bar" }, h("span", { className: "muted small" }, "Mode"), seg), ...(about ? [about] : []), ...picks, problem, file)];
  }

  /** Live browser microphone capture control for mic/sound/custom mic parts. */
  private micRows(inst: PartInstance, def: PartDef): HTMLElement[] {
    if (this.plain || !this.mic) return [];
    const ctrl = micControlOf(def);
    if (!ctrl) return [];
    const m = this.mic;
    const on = m.isActive(inst.id);
    const fill = h("div", { className: "mic-fill", style: `width:${on ? m.level : 0}%` });
    const readout = h("span", { className: "small muted mono" }, on ? t("Live: {0}%", m.level) : t("Real microphone off"));
    if (on) {
      this.micMeterFill = fill;
      this.micMeterText = readout;
    }
    const toggle = () => {
      if (m.isActive(inst.id)) {
        m.stop(inst.id);
      } else {
        void m.start(inst.id, ctrl, () => {
          const cur = this.store.project.parts.find((p) => p.id === inst.id);
          const vals = cur ? propsOf(def, cur) : propsOf(def, inst);
          const g = Number(vals.gain);
          return Number.isFinite(g) && g > 0 ? g : 2;
        });
      }
    };
    return [
      h("div", { className: `mic-box${on ? " live" : ""}` },
        h("div", { className: "mic-row" },
          h("span", { className: "mic-dot", hidden: !on }),
          readout,
          h("button", {
            className: on ? "danger small" : "primary small",
            disabled: !canUseMic && !on,
            onclick: toggle,
          }, on ? "Stop microphone" : "Use real microphone"),
        ),
        h("div", { className: "mic-meter", hidden: !on }, fill),
        m.error ? h("p", { className: "warning small" }, tl(m.error)) : null,
      ),
    ];
  }

  /** Live I2S PCM microphone / speaker controls for INMP441 & MAX98357A. */
  private i2sAudioRows(inst: PartInstance): HTMLElement[] {
    if (this.plain) return [];
    if (inst.type === "inmp441" && this.pcmMic) {
      const m = this.pcmMic;
      const on = m.isActive(inst.id);
      const fill = h("div", { className: "mic-fill", style: `width:${on ? m.level : 0}%` });
      const readout = h("span", { className: "small muted mono" }, on ? t("Live I2S PCM: {0}%", m.level) : t("Real microphone off"));
      if (on) {
        this.micMeterFill = fill;
        this.micMeterText = readout;
      }
      return [
        h("div", { className: `mic-box${on ? " live" : ""}` },
          h("div", { className: "mic-row" },
            h("span", { className: "mic-dot", hidden: !on }),
            readout,
            h("button", {
              className: on ? "danger small" : "primary small",
              disabled: !canUsePcmMic && !on,
              onclick: () => (on ? m.stop(inst.id) : void m.start(inst.id)),
            }, on ? "Stop microphone" : "Use real microphone"),
          ),
          h("div", { className: "mic-meter", hidden: !on }, fill),
          m.error ? h("p", { className: "warning small" }, tl(m.error)) : null,
        ),
      ];
    }
    if (inst.type === "max98357a" && this.pcmOut) {
      const playing = this.pcmOut.isPlaying(inst.id);
      const rate = this.pcmOut.sampleRate(inst.id);
      return [
        h("div", { className: `mic-box${playing ? " live" : ""}` },
          h("div", { className: "mic-row" },
            h("span", { className: "mic-dot", hidden: !playing }),
            h("span", { className: "small muted mono" }, playing ? t("Playing I2S · {0} Hz", rate) : t("I2S speaker idle")),
          ),
        ),
      ];
    }
    return [];
  }

  /** Lightweight update for live webcam preview image without re-rendering Inspector DOM. */
  updateCamPreview(partId: string, url: string, bytes: number): void {
    if (this.camPreviewPartId !== partId) return;
    if (this.camPreviewImg) {
      this.camPreviewImg.src = url;
      this.camPreviewImg.hidden = !url;
    }
    if (this.camPreviewText) {
      this.camPreviewText.textContent = t("Live webcam · 320×240 · {0} KB", (bytes / 1024).toFixed(1));
    }
  }

  /** Real browser webcam & custom image source controls for OV2640 cameras (standalone & onboard). */
  private cameraRows(partId: string): HTMLElement[] {
    if (this.plain || !this.camInput) return [];
    const c = this.camInput;
    const mode = c.mode(partId);
    const live = c.isWebcam(partId);
    const bytes = c.lastBytes(partId);
    const previewUrl = c.previewUrl(partId);

    const statusText = live
      ? (bytes > 0 ? t("Live webcam · 320×240 · {0} KB", (bytes / 1024).toFixed(1)) : t("Starting webcam…"))
      : mode === "image"
        ? t("Image: {0} · {1} KB", c.fileName(partId) || "photo", (bytes / 1024).toFixed(1))
        : t("Test pattern (320×240 Color Bars)");

    const readout = h("span", { className: "small muted mono" }, statusText);
    const img = h("img", {
      className: "cam-preview",
      alt: "OV2640 camera feed preview",
      src: previewUrl || "",
      hidden: !previewUrl,
    }) as HTMLImageElement;

    this.camPreviewPartId = partId;
    this.camPreviewImg = img;
    this.camPreviewText = readout;

    const fileInput = h("input", {
      type: "file",
      accept: "image/*",
      hidden: true,
      onchange: () => {
        const f = fileInput.files?.[0];
        fileInput.value = "";
        if (f) void c.setImageFile(partId, f);
      },
    }) as HTMLInputElement;

    const deviceSelect = live && c.devices.length > 1
      ? h("select", {
          className: "cam-device",
          "aria-label": "Camera device",
          onchange: (e: Event) => {
            const devId = (e.target as HTMLSelectElement).value;
            void c.startWebcam(partId, devId);
          },
        }, ...c.devices.map((d) => h("option", { value: d.deviceId, selected: d.deviceId === c.deviceId(partId) }, d.label)))
      : null;

    const mirrorToggle = live
      ? h("label", { className: "cam-mirror small muted" },
          h("input", {
            type: "checkbox",
            checked: c.isMirror(partId),
            onchange: (e: Event) => c.setMirror(partId, (e.target as HTMLInputElement).checked),
          }),
          "Mirror",
        )
      : null;

    return [
      h("div", { className: `mic-box cam-box${live ? " live" : ""}` },
        h("div", { className: "mic-row" },
          h("span", { className: "mic-dot", hidden: !live }),
          readout,
        ),
        img,
        h("div", { className: "cam-actions" },
          h("button", {
            type: "button",
            className: live ? "danger small" : "primary small",
            disabled: !canUseWebcam && !live,
            onclick: () => (live ? c.resetToPattern(partId) : void c.startWebcam(partId)),
          }, live ? "Stop camera" : "Use real camera"),
          h("button", {
            type: "button",
            className: "small",
            onclick: () => fileInput.click(),
          }, "Upload image"),
          mode === "image"
            ? h("button", {
                type: "button",
                className: "small",
                onclick: () => c.resetToPattern(partId),
              }, "Test pattern")
            : null,
          fileInput,
        ),
        deviceSelect || mirrorToggle
          ? h("div", { className: "cam-opt-row" }, deviceSelect, mirrorToggle)
          : null,
        c.error ? h("p", { className: "warning small" }, tl(c.error)) : null,
      ),
    ];
  }

  /** A folder of the computer for a microSD card. */
  private cardRows(inst: PartInstance): HTMLElement[] {
    if (inst.type !== "sdcard" || this.plain || !this.cards) return [];
    if (!canLink) return [h("h3", {}, "Folder of the computer"), h("p", { className: "muted small" }, "This browser cannot reach a folder of the computer; Chrome and Edge can. The card holds the file of its settings.")];
    const c = this.cards;
    const name = c.name(inst.id);
    const note = c.notes.get(inst.id);
    const rows: (HTMLElement | null)[] = [
      h("h3", {}, "Folder of the computer"),
      h("p", { className: "small" }, name ? t("Linked to {0}. Its files are on the card when the circuit starts, and what the sketch writes is saved there. Nothing is deleted.", name) : t("Not linked: the card holds the file of its settings, and starts over each time.")),
      note ? h("p", { className: "muted small" }, t(note[0], ...note.slice(1))) : null,
      h("div", { className: "buttons" },
        c.waiting(inst.id) ? h("button", { className: "primary", onclick: () => void c.allowAll() }, "Allow the folder again") : null,
        h("button", { "data-icon": "folder", onclick: () => void c.link(inst.id) }, name ? "Another folder" : "Choose a folder"),
        name ? h("button", { onclick: () => void c.forget(inst.id) }, "Unlink") : null),
    ];
    return rows.filter((x): x is HTMLElement => x !== null);
  }

  private controlRow(id: string, c: PartControl, label: string): HTMLElement {
    const row = controlRow(c, label, this.view.controls.get(`${id}.${c.key}`) ?? c.default, (v) => this.view.control(id, c.key, v));
    if (c.type !== "button") this.live.push([`${id}.${c.key}`, row]);
    return row;
  }

  /** Controls of the parts inside, under their own ids. */
  private innerControls(inst: PartInstance, def: PartDef): HTMLElement[] {
    let all: { inst: PartInstance; def: PartDef }[] = [];
    try {
      all = expand(inst, def, (t) => this.store.def(t)).parts;
    } catch {
      // Too deep; the bench says so.
    }
    return all.flatMap(({ inst: p, def: d }) => (d.controls ?? []).map((c) => this.controlRow(p.id, c, `${p.id.slice(inst.id.length + 1)}: ${t(c.label)}`)));
  }

  private groupView(): HTMLElement {
    const ids = this.view.selectedParts();
    const locked = this.view.editLocked;
    const pill = h("div", { className: "sel-pill", role: "toolbar", "aria-label": t("{0} parts", ids.length) },
      this.pillBtn("gear", "Group actions", () => this.setMode("config"), { active: this.panelMode === "config" }),
      this.pillBtn("turn", "Rotate", () => this.view.rotateSelection(), { disabled: locked }),
      this.pillBtn("copy", "Duplicate", () => this.view.duplicateSelection(), { disabled: locked }),
      this.pillBtn("trash", "Remove", () => this.view.deleteSelection(), { disabled: locked, danger: true }),
    );
    if (!this.panelMode) return h("div", { className: "sel-wrap" }, pill);

    const name = h("input", { value: t("My module"), "aria-label": "Name of the new part", disabled: locked });
    const problem = h("p", { className: "warning", hidden: true });
    return h("div", { className: "sel-wrap" },
      pill,
      h("div", { className: "sel-popover" },
        this.popoverHead(t("{0} parts", ids.length)),
        h("div", { className: "sel-pop-body" },
          h("p", { className: "muted small" }, locked ? "Pause the simulation to edit the circuit." : "Drag one of them to move them all."),
          h("h3", {}, "One part of them"),
          h("p", { className: "small" }, "Wires to other parts or the board become its pins. It is added to your parts."),
          h("label", { className: "row" }, "Name", name), problem,
          h("div", { className: "buttons" },
            h("button", { disabled: locked, onclick: () => this.view.rotateSelection() }, "Rotate"),
            h("button", { disabled: locked, onclick: () => this.view.duplicateSelection() }, "Duplicate"),
            h("button", { className: "primary", disabled: locked, onclick: () => {
              if (this.view.editLocked) return;
              try {
                this.view.select({ kind: "part", id: this.store.combine(ids, name.value) });
              } catch (err) {
                problem.textContent = err instanceof Error ? err.message : String(err);
                problem.hidden = false;
              }
            } }, "Combine"),
            this.plain ? null : h("button", { className: "primary", disabled: locked, onclick: () => !this.view.editLocked && this.onMakeChip(ids) }, "Make a chip…"),
            h("button", { className: "danger", disabled: locked, onclick: () => this.view.deleteSelection() }, "Remove"),
          ),
        ),
      ),
    );
  }
}
