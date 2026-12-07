// Bottom panels: serial monitor, logic analyzer, CPU state, log.

import { chipOf, BOARDS, KEYBOARD, Keys, MOUSE, decodeI2c, decodeSpi, decodeUart, formatWatchValue, lineForAddress, mouseReports, resolveWatchAddress, serializeVcd, watchWidth, type Board, type ClusterSummary, type DecodedFrame, type LoadResult, type Screen, type SourceLine, type TrafficEvent, type VcdChannel, type VcdScope, type WatchFormat } from "@lioslab/sdk";
import { t } from "./lang.ts";
import { h } from "./svg.ts";

export class SerialPanel {
  readonly el: HTMLElement;
  onSend: (uart: number, text: string) => void = () => {};
  onInterrupt: (uart: number) => void = () => {};
  private readonly out = h("pre", { className: "serial", tabIndex: 0 });
  private readonly pick = h("select", { "aria-label": "Port" });
  private readonly boardFilter = h("div", { className: "serial-filters", hidden: true });
  private readonly input = h("input", { placeholder: "Send to the board", "aria-label": "Send to the board", className: "grow" });
  private readonly ending = h("select", { "aria-label": "Line ending" }, ...[["LF", "\n"], ["CR LF", "\r\n"], ["CR", "\r"], ["None", ""]].map(([n, v]) => h("option", { value: v }, n)));
  private readonly ctrlCBtn = h("button", { className: "quiet", hidden: true, title: "Interrupt program and return to MicroPython REPL (Ctrl+C)", onclick: () => { this.onInterrupt(Number(this.pick.value)); this.input.focus(); } }, "Ctrl+C") as HTMLButtonElement;
  private text = new Map<string, string>();
  private allLines: string[] = [];
  private lineBuf = new Map<string, string>();
  private decoders = new Map<string, TextDecoder>();
  private dirty = false;
  /** The port shown unless the person picks one. */
  private preferred = 0;
  private picked = false;
  private replMode = false;
  private userEnding = false;
  private cmdHistory: string[] = [];
  private historyIdx = -1;
  private activeBoardId = "board";
  private lastDefId = "";
  private lastBoardSig = "";
  private filterId = "all";
  private boardLabels = new Map<string, string>();

  constructor() {
    const send = () => {
      const val = this.input.value;
      if (!val && !this.replMode) return;
      if (val && this.cmdHistory[this.cmdHistory.length - 1] !== val) {
        this.cmdHistory.push(val);
        if (this.cmdHistory.length > 50) this.cmdHistory.shift();
      }
      this.historyIdx = -1;
      this.onSend(Number(this.pick.value), val + this.ending.value);
      this.input.value = "";
    };
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        send();
      } else if (e.key === "ArrowUp" && this.cmdHistory.length) {
        e.preventDefault();
        this.historyIdx = this.historyIdx < 0 ? this.cmdHistory.length - 1 : Math.max(0, this.historyIdx - 1);
        this.input.value = this.cmdHistory[this.historyIdx] ?? "";
      } else if (e.key === "ArrowDown" && this.historyIdx >= 0) {
        e.preventDefault();
        this.historyIdx = this.historyIdx >= this.cmdHistory.length - 1 ? -1 : this.historyIdx + 1;
        this.input.value = this.historyIdx < 0 ? "" : (this.cmdHistory[this.historyIdx] ?? "");
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && this.replMode && this.input.selectionStart === this.input.selectionEnd) {
        e.preventDefault();
        this.onInterrupt(Number(this.pick.value));
      }
    });
    this.pick.addEventListener("change", () => {
      this.picked = true;
      this.paint();
    });
    this.ending.addEventListener("change", () => {
      this.userEnding = true;
    });
    this.el = h("div", { className: "panel" }, this.boardFilter, this.out,
      h("div", { className: "bar" }, this.pick, this.input, this.ending, this.ctrlCBtn, h("button", { onclick: send }, "Send"), h("button", { onclick: () => this.clear() }, "Clear")));
  }

  /** Enable or disable interactive MicroPython REPL ergonomics (CR line ending, REPL port, Ctrl+C button). */
  setReplMode(on: boolean, port?: number): void {
    this.replMode = on;
    this.ctrlCBtn.hidden = !on;
    if (on) {
      if (port !== undefined && !this.picked) this.pick.value = String(port);
      if (!this.userEnding) this.ending.value = "\r";
      this.input.placeholder = t("Python REPL (Enter to run, Ctrl+C to interrupt)");
    } else {
      if (!this.userEnding) this.ending.value = "\n";
      const curLabel = this.boardLabels.get(this.activeBoardId) ?? this.activeBoardId;
      this.input.placeholder = this.boardLabels.size > 1 ? t("Send to {0}", curLabel) : t("Send to the board");
    }
  }

  setBoard(id: string, boardId = "board", boards?: { id: string; label: string }[]): void {
    const b = BOARDS[id];
    const sig = boards ? boards.map((x) => `${x.id}:${x.label}`).join("|") : "";
    const sameBoard = this.activeBoardId === boardId && this.lastDefId === id;
    const sameList = sig === this.lastBoardSig;
    if (sameBoard && sameList) return;
    const switchedSingle = !boards || boards.length <= 1;
    this.preferred = b.serial;
    if (!sameBoard) this.picked = false;
    this.activeBoardId = boardId;
    this.lastDefId = id;
    this.lastBoardSig = sig;
    if (!sameBoard) {
      this.pick.replaceChildren(...chipOf(b).uarts.flatMap((n, i) => (n ? [h("option", { value: i, selected: i === b.serial }, n)] : [])));
    }
    this.boardLabels.clear();
    if (boards && boards.length > 1) {
      for (const x of boards) this.boardLabels.set(x.id, x.label);
      if (this.filterId !== "all" && !this.boardLabels.has(this.filterId)) this.filterId = "all";
      const curLabel = this.boardLabels.get(boardId) ?? boardId;
      this.input.placeholder = t("Send to {0}", curLabel);
      this.drawFilters(boards);
      this.boardFilter.hidden = false;
      this.paint();
    } else {
      this.filterId = boardId;
      this.input.placeholder = t("Send to the board");
      this.boardFilter.hidden = true;
      if (switchedSingle && !sameBoard) this.clear();
    }
  }

  flush(): void {
    if (!this.el.hidden) this.paint();
  }

  private drawFilters(boards: { id: string; label: string }[]): void {
    const btn = (id: string, text: string) => h("button", {
      className: `flt${this.filterId === id ? " on" : ""}`,
      onclick: () => {
        this.filterId = id;
        this.drawFilters(boards);
        this.paint();
      },
    }, text);
    this.boardFilter.replaceChildren(btn("all", "All"), ...boards.map((b) => btn(b.id, b.label)));
  }

  clear(): void {
    this.text.clear();
    this.allLines = [];
    this.lineBuf.clear();
    this.decoders.clear();
    this.out.textContent = "";
  }

  receive(uart: number, data: Uint8Array, boardId = "board"): void {
    const key = `${boardId}:${uart}`;
    let d = this.decoders.get(key);
    if (!d) this.decoders.set(key, (d = new TextDecoder()));
    const chunk = d.decode(data, { stream: true });
    this.text.set(key, ((this.text.get(key) ?? "") + chunk).slice(-40000));
    if (this.boardLabels.size > 1) {
      const label = this.boardLabels.get(boardId) ?? boardId;
      const combined = (this.lineBuf.get(key) ?? "") + chunk.replace(/\r/g, "");
      const parts = combined.split("\n");
      this.lineBuf.set(key, parts.pop() ?? "");
      for (const line of parts) {
        this.allLines.push(`[${label}] ${line}`);
        if (this.allLines.length > 500) this.allLines.shift();
      }
    }
    // A board whose console is elsewhere (USB) should not look silent.
    if (!this.picked && boardId === this.activeBoardId) {
      if (this.text.get(`${boardId}:${this.preferred}`)) this.pick.value = String(this.preferred);
      else if (!this.text.get(`${boardId}:${Number(this.pick.value)}`)) this.pick.value = String(uart);
    }
    if (!this.dirty) {
      this.dirty = true;
      requestAnimationFrame(() => this.paint());
    }
  }

  /** Return clean recent serial text from memory (works even while the Serial tab is hidden). */
  snapshot(maxChars = 2500): string {
    const clean = (s: string) => s.replace(/\r/g, "").replace(/\x1b(\[[0-9;?]*[a-zA-Z]|[78=>])/g, "");
    let raw = "";
    if (this.boardLabels.size > 1 && this.filterId === "all") {
      const tail = [...this.lineBuf.entries()]
        .filter(([, v]) => v.length > 0)
        .map(([k, v]) => `[${this.boardLabels.get(k.split(":")[0]) ?? k}] ${v}`);
      raw = [...this.allLines, ...tail].join("\n");
    } else {
      const targetBoard = this.boardLabels.size > 1 ? this.filterId : this.activeBoardId;
      const port = targetBoard === this.activeBoardId ? Number(this.pick.value) : 0;
      const direct = this.text.get(`${targetBoard}:${port}`);
      if (direct) {
        raw = direct;
      } else {
        // Combine any active UART/USB ports for this board so USB CDC or UART1 output is never missed.
        const entries = [...this.text.entries()].filter(([k, v]) => k.startsWith(`${targetBoard}:`) && v.length > 0);
        raw = entries.length === 1
          ? entries[0][1]
          : entries.map(([k, v]) => `[port ${k.split(":")[1]}]\n${v}`).join("\n");
      }
    }
    const text = clean(raw).trim();
    return text.length > maxChars ? text.slice(-maxChars) : text;
  }

  private paint(): void {
    this.dirty = false;
    if (this.el.hidden) return;
    const end = this.out.scrollTop + this.out.clientHeight >= this.out.scrollHeight - 20;
    let raw = "";
    if (this.boardLabels.size > 1 && this.filterId === "all") {
      const tail = [...this.lineBuf.entries()]
        .filter(([, v]) => v.length > 0)
        .map(([k, v]) => `[${this.boardLabels.get(k.split(":")[0]) ?? k}] ${v}`);
      raw = [...this.allLines, ...tail].join("\n");
    } else {
      const targetBoard = this.boardLabels.size > 1 ? this.filterId : this.activeBoardId;
      const port = targetBoard === this.activeBoardId ? Number(this.pick.value) : 0;
      raw = this.text.get(`${targetBoard}:${port}`)
        ?? [...this.text.entries()].find(([k]) => k.startsWith(`${targetBoard}:`))?.[1]
        ?? "";
    }
    this.out.textContent = raw.replace(/\r/g, "").replace(/\x1b(\[[0-9;?]*[a-zA-Z]|[78=>])/g, "");
    if (end) this.out.scrollTop = this.out.scrollHeight;
  }
}

export class TrafficPanel {
  readonly el: HTMLElement;
  private readonly out = h("pre", { className: "serial traffic-log", tabIndex: 0 });
  private readonly bridges = h("div", { className: "traffic-bridges" });
  private lines: string[] = [];
  private dirty = false;

  constructor() {
    this.el = h("div", { className: "panel" },
      h("div", { className: "bar" }, this.bridges, h("span", { className: "spacer" }), h("button", { onclick: () => this.clear() }, "Clear")),
      this.out);
  }

  setSummary(summary: ClusterSummary, labels: Map<string, string>): void {
    const short = (id: string) => (labels.get(id) ?? id).split(" ")[0];
    const badges: HTMLElement[] = [];
    for (const r of summary.uartRoutes) {
      badges.push(h("span", { className: "bridge-pill uart mono" }, `UART ${short(r.fromBoard)}→${short(r.toBoard)}`));
    }
    const spiPairs = new Set<string>();
    for (const r of summary.spiRoutes) {
      const pair = [r.masterBoard, r.slaveBoard].sort().join(":");
      if (spiPairs.has(pair)) continue;
      spiPairs.add(pair);
      badges.push(h("span", { className: "bridge-pill spi mono" }, `SPI ${short(r.masterBoard)}↔${short(r.slaveBoard)}`));
    }
    for (const g of summary.gpioNets) {
      const desc = g.endpoints.map((e) => `${short(e.boardId)}.${e.pin}`).join("↔");
      badges.push(h("span", { className: "bridge-pill gpio mono" }, `GPIO ${desc}`));
    }
    if (summary.lanNodes.length >= 2) {
      const desc = summary.lanNodes.map((n) => `${n.hostname} (.${n.ip.split(".").pop()})`).join(" · ");
      badges.push(h("span", { className: "bridge-pill lan mono" }, `LAN ${desc}`));
    }
    if (!badges.length) {
      this.bridges.replaceChildren(h("span", { className: "muted small" }, t("Wire pins between boards or add Wi-Fi boards to bridge traffic.")));
    } else {
      this.bridges.replaceChildren(...badges);
    }
  }

  add(ev: TrafficEvent, labels: Map<string, string>): void {
    const s = (ev.timeMs / 1000).toFixed(2).padStart(6, " ");
    const tag = ev.kind.toUpperCase().padEnd(4, " ");
    const from = labels.get(ev.from) ?? ev.from;
    const to = labels.get(ev.to) ?? ev.to;
    this.lines.push(`${s}s [${tag}] ${from} → ${to}  ${ev.summary}`);
    if (this.lines.length > 300) this.lines.shift();
    if (!this.dirty && !this.el.hidden) {
      this.dirty = true;
      requestAnimationFrame(() => this.paint());
    }
  }

  flush(): void {
    if (!this.el.hidden) this.paint();
  }

  snapshot(maxChars = 1200): string {
    if (!this.lines.length) return "";
    const text = this.lines.join("\n");
    return text.length > maxChars ? text.slice(-maxChars) : text;
  }

  private paint(): void {
    this.dirty = false;
    if (this.el.hidden) return;
    const end = this.out.scrollTop + this.out.clientHeight >= this.out.scrollHeight - 20;
    this.out.textContent = this.lines.join("\n");
    if (end) this.out.scrollTop = this.out.scrollHeight;
  }

  clear(): void {
    this.lines = [];
    this.dirty = false;
    this.out.textContent = "";
  }
}

export class DisplayPanel {
  readonly el: HTMLElement;
  private readonly canvas = h("canvas", { className: "display", hidden: true, tabIndex: 0, "aria-label": "HDMI display" });
  private readonly note = h("p", { className: "muted" }, "Nothing on the HDMI output. The firmware sets it up through the mailbox.");

  private readonly hint = h("p", { className: "muted small", hidden: true });
  private readonly keys = new Keys();
  /** Takes reports of the USB keyboard and mouse. */
  onInput: (device: number, report: Uint8Array) => void = () => {};

  constructor() {
    const c = this.canvas;
    this.el = h("div", { className: "panel" }, this.note, c, this.hint);
    const held = () => document.pointerLockElement === c;
    const label = () => {
      this.hint.textContent = t(held() ? "The mouse is the board's. Press Escape to get it back." : "Click the display to type into the board; double-click to lend it the mouse.");
    };
    label();
    const send = (r: Uint8Array | null) => r && this.onInput(KEYBOARD, r);
    c.addEventListener("keydown", (e) => {
      // The way out for those who move by keyboard.
      if (e.code === "Tab" && e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) send(this.keys.set(e.code, true));
    });
    c.addEventListener("keyup", (e) => {
      e.stopPropagation();
      send(this.keys.set(e.code, false));
    });
    c.addEventListener("blur", () => send(this.keys.clear()));
    c.addEventListener("dblclick", () => {
      if (!held()) void Promise.resolve(c.requestPointerLock()).catch(() => {});
    });
    document.addEventListener("pointerlockchange", label);
    const mouse = (e: MouseEvent, dx: number, dy: number, wheel = 0) => {
      if (!held()) return;
      // Page order is left, right, middle, as in the report.
      this.onInput(MOUSE, mouseReports(e.buttons, dx, dy, wheel));
    };
    c.addEventListener("mousemove", (e) => mouse(e, e.movementX, e.movementY));
    for (const name of ["mousedown", "mouseup"] as const) c.addEventListener(name, (e) => mouse(e, 0, 0));
    c.addEventListener("wheel", (e) => {
      if (!held()) return;
      e.preventDefault();
      mouse(e, 0, 0, -Math.sign(e.deltaY));
    }, { passive: false });
  }

  /** Returns true when the display just came on. */
  show(s: Screen | null): boolean {
    const was = !this.canvas.hidden;
    this.canvas.hidden = !s;
    this.note.hidden = !!s;
    this.hint.hidden = !s;
    if (!s) return false;
    if (this.canvas.width !== s.width) this.canvas.width = s.width;
    if (this.canvas.height !== s.height) this.canvas.height = s.height;
    const data = new ImageData(new Uint8ClampedArray(s.rgba.buffer as ArrayBuffer), s.width, s.height);
    this.canvas.getContext("2d")!.putImageData(data, 0, 0);
    return !was;
  }
}

const MAX_EDGES = 30_000;
const MAX_TOTAL_EDGES = 120_000;

interface BoardLogicState {
  boardId: string;
  defId: string;
  label: string;
  board: Board;
  names: Map<number, string>;
  traces: Map<number, { t: number[]; v: number[] }>;
  shown: Set<number>;
}

export class LogicPanel {
  readonly el: HTMLElement;
  private readonly canvas = h("canvas", { className: "logic" });
  private readonly info = h("span", { className: "muted mono small" });
  private readonly states = new Map<string, BoardLogicState>();
  private activeId = "board";
  private span = 0.05;
  /** Seconds; null follows live. */
  private end: number | null = null;
  private hover: number | null = null;
  private readonly picker = h("div", { className: "channels" });
  private readonly decodePick = h("select", { "aria-label": "Protocol decoder" },
    h("option", { value: "none" }, "No decode"),
    h("option", { value: "i2c" }, "I²C"),
    h("option", { value: "spi" }, "SPI"),
    h("option", { value: "uart-115200" }, "UART 115200"),
    h("option", { value: "uart-9600" }, "UART 9600"),
  ) as HTMLSelectElement;
  private readonly decodePins = h("span", { className: "decode-pins", hidden: true });
  private decodePinA = -1;
  private decodePinB = -1;
  private decodePinC = -1;
  private readonly exportRange = h("select", { "aria-label": "VCD export range" },
    h("option", { value: "all" }, "All capture"),
    h("option", { value: "view" }, "Current view"));

  constructor() {
    const spans = [1e-5, 1e-4, 1e-3, 5e-3, 0.05, 0.5, 5];
    const pick = h("select", { "aria-label": "Time span", onchange: () => { this.span = Number(pick.value); this.draw(); } },
      ...spans.map((s) => h("option", { value: s, selected: s === this.span }, s < 1e-3 ? `${Math.round(s * 1e6)} µs` : s < 1 ? `${s * 1e3} ms` : `${s} s`)));
    const follow = h("button", { onclick: () => { this.end = null; this.draw(); } }, "Follow");
    const exportBtn = h("button", { onclick: () => this.downloadVcd(), title: "Export recorded signals as a VCD file for PulseView or GTKWave" }, "Export .vcd");
    this.decodePick.onchange = () => { this.renderDecoderPins(); this.draw(); };
    this.el = h("div", { className: "panel" }, h("div", { className: "bar" }, pick, follow, h("button", { onclick: () => this.clearTraces() }, "Clear"), this.decodePick, this.decodePins, this.exportRange, exportBtn, this.info), this.picker, this.canvas);
    this.canvas.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const b = this.canvas.getBoundingClientRect();
      const f = Math.max(0, Math.min(1, (ev.clientX - b.left - 60) / (b.width - 60)));
      const now = this.end ?? this.now();
      const at = now - this.span * (1 - f);
      if (Math.abs(ev.deltaX) > Math.abs(ev.deltaY)) this.end = Math.max(0, now + (ev.deltaX / b.width) * this.span);
      else {
        this.span = Math.max(1e-6, Math.min(20, this.span * Math.exp(ev.deltaY * 0.002)));
        this.end = at + this.span * (1 - f);
      }
      this.draw();
    }, { passive: false });
    this.canvas.addEventListener("pointermove", (ev) => {
      this.hover = ev.clientX - this.canvas.getBoundingClientRect().left;
      this.draw();
    });
    this.canvas.addEventListener("pointerleave", () => { this.hover = null; this.draw(); });
  }

  private activeState(): BoardLogicState | undefined {
    return this.states.get(this.activeId);
  }

  private makeNames(defId: string, board: Board): Map<number, string> {
    const names = new Map<number, string>();
    const def = BOARDS[defId];
    if (def) {
      for (const p of def.pins) if (p.pad !== undefined) names.set(p.pad, p.name);
    } else {
      for (let i = 0; i < board.pinCount; i++) names.set(i, board.chip.pad(i));
    }
    return names;
  }

  /** Register or update a board instance for multi-board recording without wiping existing traces. */
  registerBoard(boardId: string, defId: string, board: Board, label = defId): void {
    const prev = this.states.get(boardId);
    if (prev && prev.board === board && prev.defId === defId) {
      prev.label = label;
      return;
    }
    this.states.set(boardId, {
      boardId,
      defId,
      label,
      board,
      names: this.makeNames(defId, board),
      traces: new Map(),
      shown: new Set(),
    });
  }

  /** Drop boards no longer in the project. */
  retainBoards(ids: Set<string>): void {
    for (const id of [...this.states.keys()]) {
      if (!ids.has(id)) this.states.delete(id);
    }
  }

  setBoard(id: string, board: Board, boardId = "board", label = id): void {
    this.activeId = boardId;
    this.registerBoard(boardId, id, board, label);
    this.renderPicker();
    this.draw();
  }

  clearTraces(): void {
    for (const st of this.states.values()) st.traces.clear();
    this.info.textContent = "";
    this.draw();
  }

  /** The board went back: later edges did not happen. */
  back(boardId = this.activeId): void {
    const st = this.states.get(boardId);
    if (!st) return;
    const now = st.board.secondsAt(st.board.cycles);
    for (const tr of st.traces.values()) {
      const n = tr.t.findIndex((t) => t > now);
      if (n >= 0) tr.t.length = tr.v.length = n;
    }
    if (boardId === this.activeId) {
      this.end = null;
      this.draw();
    }
  }

  private renderPicker(): void {
    const st = this.activeState();
    if (!st) {
      this.picker.replaceChildren();
      return;
    }
    this.picker.replaceChildren(...[...st.names].map(([pad, name]) => h("label", {}, h("input", {
      type: "checkbox", checked: st.shown.has(pad),
      onchange: (e: Event) => {
        if ((e.target as HTMLInputElement).checked) st.shown.add(pad);
        else st.shown.delete(pad);
        this.draw();
      },
    }), name)));
    this.renderDecoderPins();
  }

  private renderDecoderPins(): void {
    const mode = this.decodePick.value;
    const st = this.activeState();
    if (mode === "none" || !st) {
      this.decodePins.hidden = true;
      this.decodePins.replaceChildren();
      return;
    }
    this.decodePins.hidden = false;
    const opts = [...st.names].map(([pad, name]) => ({ pad, name }));
    const shown = [...st.shown];
    const pick = (label: string, cur: number, onSet: (v: number) => void, allowNone = false) => {
      const sel = h("select", { "aria-label": label, onchange: () => { onSet(Number(sel.value)); this.draw(); } },
        ...(allowNone ? [h("option", { value: -1, selected: cur === -1 }, "—")] : []),
        ...opts.map((o) => h("option", { value: o.pad, selected: o.pad === cur }, o.name)),
      ) as HTMLSelectElement;
      return h("label", { className: "small" }, `${label} `, sel);
    };
    if (this.decodePinA < 0 || !st.names.has(this.decodePinA)) this.decodePinA = shown[0] ?? opts[0]?.pad ?? -1;
    if (this.decodePinB < 0 || !st.names.has(this.decodePinB)) this.decodePinB = shown[1] ?? opts[1]?.pad ?? this.decodePinA;
    if (mode === "i2c") {
      this.decodePins.replaceChildren(
        pick("SCL", this.decodePinA, (v) => (this.decodePinA = v)),
        pick("SDA", this.decodePinB, (v) => (this.decodePinB = v)),
      );
    } else if (mode === "spi") {
      if (this.decodePinC >= 0 && !st.names.has(this.decodePinC)) this.decodePinC = -1;
      this.decodePins.replaceChildren(
        pick("CLK", this.decodePinA, (v) => (this.decodePinA = v)),
        pick("DATA", this.decodePinB, (v) => (this.decodePinB = v)),
        pick("CS", this.decodePinC, (v) => (this.decodePinC = v), true),
      );
    } else {
      this.decodePins.replaceChildren(pick("TX", this.decodePinA, (v) => (this.decodePinA = v)));
    }
  }

  private decodedFrames(st: BoardLogicState, start: number, end: number): { title: string; frames: DecodedFrame[] } | null {
    const mode = this.decodePick.value;
    if (mode === "none") return null;
    if (mode === "i2c") {
      const scl = st.traces.get(this.decodePinA);
      const sda = st.traces.get(this.decodePinB);
      return scl && sda ? { title: "I²C", frames: decodeI2c(scl, sda, start, end) } : { title: "I²C", frames: [] };
    }
    if (mode === "spi") {
      const clk = st.traces.get(this.decodePinA);
      const data = st.traces.get(this.decodePinB);
      const cs = this.decodePinC >= 0 ? st.traces.get(this.decodePinC) ?? null : null;
      return clk && data ? { title: "SPI", frames: decodeSpi(clk, data, cs, start, end) } : { title: "SPI", frames: [] };
    }
    const baud = mode === "uart-9600" ? 9600 : 115200;
    const tx = st.traces.get(this.decodePinA);
    return tx ? { title: "UART", frames: decodeUart(tx, start, end, baud) } : { title: "UART", frames: [] };
  }

  private now(): number {
    const st = this.activeState();
    return st ? st.board.secondsAt(st.board.cycles) : 0;
  }

  edge(pin: number, level: number, cycle: number, boardId = this.activeId): void {
    const st = this.states.get(boardId);
    if (!st) return;
    let tr = st.traces.get(pin);
    if (!tr) {
      st.traces.set(pin, (tr = { t: [], v: [] }));
      // Show the first few pins that do anything.
      if (st.names.has(pin) && st.shown.size < 6) {
        st.shown.add(pin);
        if (boardId === this.activeId) this.renderPicker();
      }
    }
    tr.t.push(st.board.secondsAt(cycle));
    tr.v.push(level);
    if (tr.t.length > MAX_EDGES * 1.2) {
      tr.t.splice(0, tr.t.length - MAX_EDGES);
      tr.v.splice(0, tr.v.length - MAX_EDGES);
    }
    this.enforceTotalEdgeBudget();
  }

  private edgeCount = 0;

  private enforceTotalEdgeBudget(): void {
    this.edgeCount++;
    if (this.edgeCount < 5000) return;
    this.edgeCount = 0;
    let total = 0;
    for (const st of this.states.values()) {
      for (const tr of st.traces.values()) total += tr.t.length;
    }
    if (total <= MAX_TOTAL_EDGES) return;
    const scale = (MAX_TOTAL_EDGES * 0.75) / total;
    for (const st of this.states.values()) {
      for (const tr of st.traces.values()) {
        const keep = Math.max(64, Math.floor(tr.t.length * scale));
        if (tr.t.length > keep) {
          tr.t.splice(0, tr.t.length - keep);
          tr.v.splice(0, tr.v.length - keep);
        }
      }
    }
  }

  /** Build a VCD document from recorded traces across active/all boards. */
  buildVcd(range: "all" | "view" = "all"): string | null {
    const scopes: VcdScope[] = [];
    for (const st of this.states.values()) {
      const pins = [...st.traces.keys()].sort((a, b) => a - b);
      if (!pins.length) continue;
      const channels: VcdChannel[] = pins.map((pin) => {
        const tr = st.traces.get(pin)!;
        return {
          name: st.names.get(pin) ?? st.board.chip.pad(pin),
          times: tr.t,
          values: tr.v,
        };
      });
      scopes.push({ name: st.label || st.defId, channels });
    }
    if (!scopes.length) return null;
    if (range === "view") {
      const end = this.end ?? this.now();
      const start = Math.max(0, end - this.span);
      return serializeVcd(scopes, { startSec: start, endSec: end });
    }
    return serializeVcd(scopes);
  }

  private downloadVcd(): void {
    const range = this.exportRange.value === "view" ? "view" : "all";
    const vcd = this.buildVcd(range);
    if (!vcd) {
      this.info.textContent = t("No signals recorded yet.");
      return;
    }
    const blob = new Blob([vcd], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = range === "view" ? "lioslab-logic-view.vcd" : "lioslab-logic.vcd";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.info.textContent = t("Exported .vcd");
  }

  private lastTheme = "";
  private themeColors: { ink: string; muted: string; accent: string; mono: string } | null = null;
  private lastCanvasW = 0;
  private lastCanvasH = 0;
  private lastCanvasDpr = 0;

  draw(): void {
    const c = this.canvas;
    if (!this.el.isConnected || this.el.hidden) return;
    const w = c.clientWidth;
    if (!w) return;
    const st = this.activeState();
    const pins = st ? [...st.shown].sort((a, b) => a - b) : [];
    const hasDecode = this.decodePick.value !== "none" && !!st;
    const rowH = 26;
    const height = Math.max(40, (pins.length + (hasDecode ? 1 : 0)) * rowH + 20);
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const g = c.getContext("2d")!;
    if (w !== this.lastCanvasW || height !== this.lastCanvasH || dpr !== this.lastCanvasDpr) {
      c.style.height = `${height}px`;
      c.width = Math.round(w * dpr);
      c.height = Math.round(height * dpr);
      this.lastCanvasW = w;
      this.lastCanvasH = height;
      this.lastCanvasDpr = dpr;
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, height);
    const themeKey = `${document.documentElement.dataset.host ?? ""}:${document.documentElement.dataset.theme ?? ""}`;
    if (!this.themeColors || themeKey !== this.lastTheme) {
      const css = getComputedStyle(c);
      this.themeColors = {
        ink: css.getPropertyValue("--ink").trim() || "#111",
        muted: css.getPropertyValue("--muted").trim() || "#666",
        accent: css.getPropertyValue("--accent").trim() || "#3b82f6",
        mono: css.getPropertyValue("--mono").trim() || "monospace",
      };
      this.lastTheme = themeKey;
    }
    const { ink, muted, accent, mono } = this.themeColors;
    g.font = `12px ${mono}`;
    const end = this.end ?? this.now();
    const start = end - this.span;
    const x = (t: number) => 60 + ((t - start) / this.span) * (w - 60);
    const find = (a: number[], t: number) => {
      let [lo, hi] = [0, a.length];
      while (lo < hi) {
        const m = (lo + hi) >> 1;
        if (a[m] <= t) lo = m + 1;
        else hi = m;
      }
      return lo;
    };
    let note = "";
    pins.forEach((pin, r) => {
      const top = 6 + r * rowH;
      const y = (v: number) => (v === 1 ? top + 3 : v === 0 ? top + 18 : top + 10.5);
      g.fillStyle = ink;
      g.fillText(st?.names.get(pin) ?? String(pin), 4, top + 15);
      const tr = st?.traces.get(pin);
      if (!tr) return;
      const from = find(tr.t, start);
      g.strokeStyle = accent;
      g.beginPath();
      let v = from > 0 ? tr.v[from - 1] : 0;
      g.moveTo(60, y(v));
      let lastX = -1;
      for (let i = from; i < tr.t.length && tr.t[i] <= end; i++) {
        const px = x(tr.t[i]);
        if (px - lastX > 0.3) {
          g.lineTo(px, y(v));
          g.lineTo(px, y(tr.v[i]));
          lastX = px;
        }
        v = tr.v[i];
      }
      g.lineTo(w, y(v));
      g.stroke();
      if (this.hover !== null && this.hover > 60) {
        const time = start + ((this.hover - 60) / (w - 60)) * this.span;
        const i = find(tr.t, time);
        if (i > 0 && i < tr.t.length && Math.abs(r * rowH + 16 - 0) >= 0) {
          const width = tr.t[i] - tr.t[i - 1];
          note += ` ${st?.names.get(pin) ?? pin}: ${width < 1e-3 ? `${(width * 1e6).toFixed(2)} µs` : `${(width * 1e3).toFixed(3)} ms`}`;
        }
      }
    });
    if (st && hasDecode) {
      const dec = this.decodedFrames(st, start, end);
      if (dec) {
        const top = 6 + pins.length * rowH;
        g.fillStyle = ink;
        g.fillText(dec.title, 4, top + 15);
        const palette: Record<DecodedFrame["kind"], string> = {
          start: "#16a34a",
          stop: "#dc2626",
          addr: "#d97706",
          data: "#2563eb",
          nack: "#dc2626",
        };
        g.font = `11px ${mono}`;
        for (const f of dec.frames) {
          const x0 = Math.max(60, x(f.t0));
          const x1 = Math.max(x0 + 14, Math.min(w, x(f.t1)));
          const bw = x1 - x0;
          g.fillStyle = palette[f.kind];
          g.globalAlpha = 0.22;
          g.fillRect(x0, top + 2, bw, 18);
          g.globalAlpha = 1;
          g.strokeStyle = palette[f.kind];
          g.strokeRect(x0, top + 2, bw, 18);
          if (bw >= 20) {
            g.fillStyle = ink;
            g.save();
            g.beginPath();
            g.rect(x0 + 2, top + 2, bw - 4, 18);
            g.clip();
            g.fillText(f.label, x0 + 4, top + 15);
            g.restore();
          }
        }
        g.font = `12px ${mono}`;
      }
    }
    g.fillStyle = muted;
    if (!pins.length && !hasDecode) g.fillText(t("Pins that toggle show up here."), 64, 20);
    if (this.hover !== null && this.hover > 60) {
      g.strokeStyle = muted;
      g.beginPath();
      g.moveTo(this.hover, 0);
      g.lineTo(this.hover, height);
      g.stroke();
      const time = start + ((this.hover - 60) / (w - 60)) * this.span;
      this.info.textContent = `${(time * 1000).toFixed(4)} ms${note ? ` · ${t("pulse")}${note}` : ""}`;
    }
  }
}

interface WatchEntry {
  expr: string;
  format: WatchFormat;
}

export class CpuPanel {
  readonly el: HTMLElement;
  private board: Board | null = null;
  private symbols: LoadResult["symbols"] = [];
  private lines: SourceLine[] = [];
  private last: bigint[] = [];
  private readonly regs = h("div", { className: "regs mono" });
  private readonly where = h("p", { className: "mono small" });
  private readonly stack = h("p", { className: "mono small muted" });
  private readonly mem = h("pre", { className: "mem mono" });
  private readonly addr = h("input", { value: "", placeholder: "address or symbol", "aria-label": "Memory address", className: "mono" });
  private readonly bp = h("input", { placeholder: "address or function", "aria-label": "Breakpoint", className: "mono" });
  private readonly bps = h("div", { className: "chips" });
  private readonly watchInput = h("input", { placeholder: "variable or address", "aria-label": "Watch variable", className: "mono" });
  private readonly watchFmt = h("select", { "aria-label": "Watch format" },
    ...(["u16", "i16", "u8", "i8", "u32", "i32", "hex"] as WatchFormat[]).map((f) => h("option", { value: f }, f)));
  private readonly watchesEl = h("div", { className: "chips" });
  private watches: WatchEntry[] = [];
  private cells: HTMLElement[] = [];
  private busy = false;
  private watchBusy = false;

  constructor() {
    this.addr.addEventListener("change", () => void this.readMemory());
    const add = () => {
      const a = this.resolve(this.bp.value);
      if (a === null || !this.board) return;
      this.board.setBreakpoints([...this.board.breakpoints, a]);
      this.bp.value = "";
      this.listBreakpoints();
    };
    this.bp.addEventListener("keydown", (e) => e.key === "Enter" && add());
    const addWatch = () => {
      const expr = this.watchInput.value.trim();
      if (!expr) return;
      const format = this.watchFmt.value as WatchFormat;
      if (!this.watches.some((w) => w.expr === expr && w.format === format)) {
        this.watches.push({ expr, format });
      }
      this.watchInput.value = "";
      void this.updateWatches();
    };
    this.watchInput.addEventListener("keydown", (e) => e.key === "Enter" && addWatch());
    this.el = h("div", { className: "panel cpu" },
      h("div", {}, this.where, this.stack, this.regs),
      h("div", {}, h("div", { className: "bar" }, h("span", {}, "Memory"), this.addr), this.mem),
      h("div", {},
        h("div", { className: "bar" }, h("span", {}, "Watch"), this.watchInput, this.watchFmt, h("button", { onclick: addWatch }, "Add")),
        this.watchesEl,
        h("div", { className: "bar" }, h("span", {}, "Breakpoints"), this.bp, h("button", { onclick: add }, "Add")),
        this.bps));
  }

  setBoard(board: Board): void {
    if (this.board === board) return;
    this.board = board;
    this.symbols = [];
    this.lines = [];
    this.last = [];
    this.cells = board.chip.regs.map((n) => {
      const v = h("b", {}, "");
      return h("span", {}, `${n} `, v);
    });
    this.regs.replaceChildren(...this.cells);
    this.addr.value = `0x${(board.regions[1]?.base ?? 0).toString(16)}`;
    this.listBreakpoints();
    void this.updateWatches();
  }

  setSymbols(s: LoadResult["symbols"], lines: SourceLine[] = []): void {
    this.symbols = [...s].sort((a, b) => a.address - b.address);
    this.lines = lines;
    this.listBreakpoints();
    void this.updateWatches();
  }

  refreshBreakpoints(): void {
    this.listBreakpoints();
  }

  private lineOf(addr: number): string {
    const loc = lineForAddress(this.lines, addr);
    if (!loc) return "";
    const base = loc.file.replace(/^.*\//, "").replace(/\.ino\.cpp$/, ".ino");
    return `${base}:${loc.line}`;
  }

  private resolve(text: string): number | null {
    const t = text.trim();
    const sym = this.symbols.find((s) => s.name === t);
    if (sym) return sym.address;
    const n = Number(/^[0-9a-f]+$/i.test(t) ? `0x${t}` : t);
    return t && Number.isFinite(n) && n >= 0 ? n : null;
  }

  private nameOf(addr: number): string {
    const s = this.symbols.findLast((x) => x.func && (x.address & ~1) <= addr);
    return s && addr < (s.address & ~1) + Math.max(s.size, 2) ? `${s.name}+${addr - (s.address & ~1)}` : "";
  }

  private listBreakpoints(): void {
    this.bps.replaceChildren(...(this.board?.breakpoints ?? []).map((a) => h("button", {
      title: "Remove",
      onclick: () => {
        this.board!.setBreakpoints(this.board!.breakpoints.filter((x) => x !== a));
        this.listBreakpoints();
      },
    }, `0x${a.toString(16)} ${this.lineOf(a & ~1) || this.nameOf(a & ~1)} ×`)));
  }

  update(): void {
    const b = this.board;
    if (!b || this.el.hidden || !b.regs.length) return;
    b.regs.forEach((v, i) => {
      const cell = this.cells[i]?.lastElementChild as HTMLElement | undefined;
      if (!cell) return;
      if (this.last[i] !== v) {
        cell.textContent = v.toString(16);
        const rname = b.chip.regs[i] ?? "";
        if ((b.chip.id === "rp2350" && /^s\d+$/.test(rname)) || (b.chip.id === "esp32p4" && /^f\d+$/.test(rname))) {
          const dv = new DataView(new ArrayBuffer(4));
          dv.setUint32(0, Number(v & 0xffff_ffffn), true);
          cell.title = `0x${v.toString(16)} (${dv.getFloat32(0, true)})`;
        }
      }
      cell.classList.toggle("changed", this.last[i] !== undefined && this.last[i] !== v && !b.running);
      this.last[i] = v;
    });
    const pc = Number(b.regs[b.chip.pc]);
    const st = b.stats;
    const loc = this.lineOf(pc);
    this.where.textContent =
      `pc 0x${pc.toString(16)} ${this.nameOf(pc)}${loc ? ` · ${loc}` : ""}${st.sleeping ? ` · ${t("sleeping")}` : ""}${st.lockedUp ? ` · ${t("locked up")}` : ""}` +
      (st.unmodelledCount ? ` · ${t("{0} accesses to unmodelled registers, last {1}", st.unmodelledCount, `0x${st.unmodelledLast.toString(16)}`)}` : "");
    this.stack.textContent = this.callStackText(b, pc);
    void this.readMemory();
    void this.updateWatches();
  }

  private callStackText(b: Board, pc: number): string {
    const frames: string[] = [];
    const cur = this.nameOf(pc) || `0x${pc.toString(16)}`;
    const curLoc = this.lineOf(pc);
    frames.push(`#0 ${cur}${curLoc ? ` (${curLoc})` : ""}`);
    const lrIdx = b.chip.regs.findIndex((r) => r === "lr" || r === "ra" || r === "x30" || r === "a0");
    if (lrIdx >= 0 && lrIdx < b.regs.length) {
      const raw = Number(b.regs[lrIdx]) >>> 0;
      const lr = b.chip.regs[lrIdx] === "a0"
        ? (((pc & 0xc000_0000) | (raw & 0x3fff_ffff)) >>> 0)
        : (raw & ~1) >>> 0;
      if (lr > 0 && lr < 0xffff_ff00) {
        const caller = this.nameOf(lr);
        const callerLoc = this.lineOf(lr);
        if (caller || callerLoc) frames.push(`#1 ${caller || `0x${lr.toString(16)}`}${callerLoc ? ` (${callerLoc})` : ""}`);
      }
    }
    return frames.length > 1 || this.symbols.length ? `${t("Frame")}: ${frames.join(" ← ")}` : "";
  }

  private async updateWatches(): Promise<void> {
    const b = this.board;
    if (!b || !this.watches.length) {
      this.watchesEl.replaceChildren();
      return;
    }
    if (this.watchBusy) return;
    this.watchBusy = true;
    try {
      const chips: HTMLElement[] = [];
      for (const w of this.watches) {
        const sym = this.symbols.find((s) => s.name === w.expr);
        const rawAddr = sym ? sym.address : this.resolve(w.expr);
        let text = "?";
        if (rawAddr !== null) {
          const guestAddr = resolveWatchAddress(rawAddr, b.chip.family);
          const len = watchWidth(w.format, sym?.size ?? 0);
          try {
            const bytes = await b.readMemory(guestAddr, len);
            text = formatWatchValue(bytes, w.format);
          } catch {
            text = "err";
          }
        }
        chips.push(h("button", {
          title: "Remove",
          onclick: () => {
            this.watches = this.watches.filter((x) => x !== w);
            void this.updateWatches();
          },
        }, `${w.expr} (${w.format}) = ${text} ×`));
      }
      this.watchesEl.replaceChildren(...chips);
    } finally {
      this.watchBusy = false;
    }
  }

  private async readMemory(): Promise<void> {
    const a = this.resolve(this.addr.value);
    if (a === null || !this.board || this.busy) return;
    this.busy = true;
    try {
      const base = a - (a % 16);
      const m = await this.board.readMemory(base, 128);
      const lines: string[] = [];
      for (let o = 0; o < m.length; o += 16) {
        const row = m.subarray(o, o + 16);
        lines.push(`${(base + o).toString(16).padStart(8, "0")}  ${[...row].map((x) => x.toString(16).padStart(2, "0")).join(" ")}  ${[...row].map((x) => (x >= 32 && x < 127 ? String.fromCharCode(x) : "·")).join("")}`);
      }
      this.mem.textContent = lines.join("\n");
    } catch (err) {
      this.mem.textContent = String(err);
    } finally {
      this.busy = false;
    }
  }
}

export class LogPanel {
  readonly el: HTMLElement;
  private readonly out = h("pre", { className: "serial" });
  count = 0;
  constructor() {
    this.el = h("div", { className: "panel" }, this.out);
  }
  add(text: string): void {
    this.count++;
    this.out.append(`${text}\n`);
    while (this.out.childNodes.length > 500) this.out.firstChild!.remove();
    this.out.scrollTop = this.out.scrollHeight;
  }
  snapshot(maxChars = 1200): string {
    const text = (this.out.textContent ?? "").trim();
    return text.length > maxChars ? text.slice(-maxChars) : text;
  }
}
