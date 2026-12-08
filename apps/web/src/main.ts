import { setIcon } from "./icons.ts";
import { Board, BOARD_LIST, BOARDS, Cluster, compileTsxScene, CTRL_A, CTRL_B, CTRL_C, IDLE_HEX, MAX_BOARDS, MICROPYTHON_CATALOG, MICROPYTHON_RUNTIMES, NO_BOARD, PALETTE, PYTHON_TEMPLATES, RawPasteUploader, Stop, addressForLine, assignLanNodes, boardsOf, bundlePythonModules, chipOf, decodeShareHash, defaultRobotScene, deployMethod, encodeRawReplExec, lineForAddress, partsTour, propsOf, seat, type BenchUpdate, type BoardInstance, type CardFile, type Feed, type LoadResult, type PartDef, type Project, type RobotScene, type SourceLine, type VirtualLink } from "@lioslab/sdk";
import { CardFolders } from "./card-folder.ts";
import { MicInput } from "./mic-input.ts";
import { CamInput } from "./cam-input.ts";
import { PcmMic, PcmPlayer, type PcmChunk } from "./pcm-audio.ts";
import { BenchView } from "./bench-view.ts";
import { createBoardPicker } from "./board-picker.ts";
import { Inspector } from "./inspector.ts";
import { CpuPanel, DisplayPanel, LogicPanel, LogPanel, SerialPanel, TrafficPanel } from "./panels.ts";
import { BtPanel } from "./bluetooth.ts";
import { DeployDialog } from "./deploy.ts";
import { NetPanel } from "./network.ts";
import { PartEditor } from "./part-editor.ts";
import { IcDesigner } from "./ic-designer.ts";
import { InsideView } from "./ic-inside.ts";
import { MakeChip } from "./ic-make.ts";
import { parseFiles, BLINK, MAIN } from "./files.ts";
import { demoSourceFor } from "./demo-sources.ts";
import { HOSTED, LAB, LEARN } from "./host.ts";
import { LANG, LANGS, setLang, t, tl } from "./lang.ts";
import { menu } from "./menu.ts";
import { MULTI_BOARD_PRESETS } from "./multi-demos.ts";
import { ROBOT_PRESETS } from "./robot-presets.ts";
import type { Robot3DPanel } from "./robot3d.ts";
import { OfflineDialog } from "./offline.ts";
import { confirmDialog } from "./prompt-dialog.ts";
import { CrashWatcher } from "./crash-reporter.ts";
import { parseLibrariesTxt, findManifestFile } from "./libraries/manifest.ts";
import { ShareDialog, type ActiveShareMeta } from "./share-dialog.ts";
import { SketchPanel } from "./sketch-panel.ts";
import { onSilence, setMuted, silence, tone } from "./sound.ts";
import { codeOf, emptyProject, parseProject, Store, withoutCode } from "./store.ts";
import { drawWhole, h, svg } from "./svg.ts";

// Shared links (`/s/<id>`) and standalone workbench (`/bench`) always resolve static assets from site root.
const ASSETS = new URL(/^\/(?:s\/[^/]+|bench)\/?$/.test(location.pathname) ? "/" : "./", document.baseURI).href;
const BOARD_COLORS = ["#60a5fa", "#34d399", "#f59e0b", "#c084fc"];
const store = new Store();
const cluster = new Cluster();
let activeBoardId = "board";
const firmwares = new Map<string, { name: string; bytes: Uint8Array; made: boolean; ran: number; symbols?: LoadResult["symbols"]; lines?: SourceLine[] }>();
const loadedBoards = new Set<string>();
let generation = 0;
let starting: Promise<void> = Promise.resolve();
let isStarting = false;

function activeInst(): BoardInstance {
  const list = boardsOf(store.project);
  return list.find((b) => b.id === activeBoardId) ?? list[0];
}
function activeBoard(): Board | null {
  return cluster.get(activeInst().id) ?? null;
}
function boardLabels(): { id: string; label: string; short: string; color: string; ip?: string }[] {
  const list = boardsOf(store.project);
  const lan = new Map(assignLanNodes(list).map((n) => [n.boardId, n.ip]));
  return list.map((inst, i) => {
    const def = BOARDS[inst.board];
    const short = (inst.label || def.name.replace(/^Arduino /, "")).slice(0, 14);
    return { id: inst.id, label: `#${i + 1} ${short}`, short, color: BOARD_COLORS[i % BOARD_COLORS.length], ip: lan.get(inst.id) };
  });
}

// ---- layout ----

const app = document.getElementById("app")!;
const status = h("span", { className: "status", role: "status" });
const note = h("div", { className: "note", hidden: true }, status, h("button", { className: "icon quiet", "data-icon": "x", title: "Close", "aria-label": "Close", onclick: () => say("") }));
const clock = h("span", { className: "clock mono" });
const livePill = h("button", { className: "live-pill", hidden: true, title: "Pause the simulation to edit the circuit.", onclick: () => act() }, h("span", { className: "live-dot" }), "LIVE · Pause to edit");
const stageStatus = h("div", { className: "stage-status" }, livePill, clock);
/** One button for it all: compile what is new and run it, pause, resume. */
const runBtn = h("button", { className: "primary run", onclick: () => act(), title: "Space, or Ctrl Enter in the code" }, "Run");
const freshBtn = h("button", { className: "again", "data-icon": "reload", hidden: true, onclick: () => void compileAllAndRun(true), title: "Ctrl Enter" }, "Run the new code");
let simStopped = true;
let timeOriginMs = 0;
const stepBtn = h("button", { "data-stay": "", onclick: () => { simStopped = false; activeBoard()?.step(); }, title: "Execute one instruction" }, "Step");
const backBtn = h("button", { "data-stay": "", onclick: () => activeBoard()?.back(Number(backPick.value) || "instruction"), title: "Go back in time and pause" }, "Back");
const backPick = h("select", { "aria-label": "How far back" }, ...[["", "1 instruction"], ["200000", "0.2 s"], ["1000000", "1 s"], ["5000000", "5 s"], ["1e12", "as far as possible"]].map(([v, n]) => h("option", { value: v, selected: v === "1000000" }, n)));
const resetBtn = h("button", { className: "icon transport-btn", "data-icon": "retry", title: "Restart from 0.000 s", "aria-label": "Restart", onclick: () => void restartBoards() });
const stopBtn = h("button", { className: "icon transport-btn stop-btn", "data-icon": "stop", title: "Stop simulation & reset", "aria-label": "Stop", onclick: () => stopBoards() });
const transport = h("div", { className: "transport", role: "group", "aria-label": "Simulation controls" }, runBtn, resetBtn, stopBtn);
const boardPick = createBoardPicker((val) => void changeBoard(val));
const addBoardBtnEl = h("button", {
  type: "button",
  "data-icon": "plus",
  title: "Add another board (multi-board)",
  "aria-label": "Add another board (multi-board)",
  onclick: () => boardPick.openAdd((id) => addAnotherBoard(id)),
}, "Board");
const addBoardMenu = h("div", { className: "drop add-board-drop" }, addBoardBtnEl);
const boardStrip = h("div", { className: "board-strip", hidden: true, "aria-label": "Boards" });
const demoPick = h("select", { "aria-label": "Example", className: "pick demos", onchange: () => void loadDemo(demoPick.value) });
const speedPick = h("select", { "aria-label": "Speed", onchange: () => cluster.setSpeed(Number(speedPick.value)) },
  ...[["0.01", "1% speed"], ["0.1", "10% speed"], ["0.5", "50% speed"], ["1", "Real time"], ["4", "4× speed"]].map(([v, n]) => h("option", { value: v, selected: v === "1" }, n)));
const fileInput = h("input", { type: "file", hidden: true, accept: ".bin,.uf2,.hex,.ihex,.elf,.img", onchange: () => fileInput.files?.[0] && void loadFile(fileInput.files[0]) });
const cardInput = h("input", { type: "file", hidden: true, accept: ".img", onchange: () => cardInput.files?.[0] && insertCard(cardInput.files[0]) });
const cardBtn = h("button", { onclick: () => cardInput.click(), title: "Boot from an SD card image. What is written to it is not kept." }, "SD card");
const deployBtn = h("button", { onclick: () => { const fw = firmwares.get(activeInst().id); const def = BOARDS[activeInst().board]; if (fw) deploy.open(chipOf(def), def.name, ASSETS, fw); }, title: "Write the loaded firmware to a real board" }, "Write to board");
const projectInput = h("input", { type: "file", hidden: true, accept: ".json", onchange: () => projectInput.files?.[0] && void openProject(projectInput.files[0]) });
const undoBtn = h("button", { className: "icon quiet", "data-icon": "undo", onclick: () => store.undo(), title: "Undo (Ctrl Z)", "aria-label": "Undo" });
const redoBtn = h("button", { className: "icon quiet", "data-icon": "redo", onclick: () => store.redo(), title: "Redo (Ctrl Shift Z)", "aria-label": "Redo" });

const palette = h("aside", { className: "palette", "aria-label": "Parts" });
const stage = h("main", { className: "stage" });
const side = h("aside", { className: "side", hidden: true, "aria-label": "Settings of what is selected" });
const dock = h("section", { className: "dock", "aria-label": "Output" });
const codeSide = h("section", { className: "code", "aria-label": "Sketch" });

const project = menu("Project", "folder", {},
  h("button", { onclick: () => newProject() }, "New"),
  h("button", { onclick: () => projectInput.click() }, "Open"), projectInput,
  h("button", { onclick: () => saveProject() }, "Save"),
  h("button", { "data-icon": "link", onclick: () => openShareDialog() }, "Share & JSON"),
  h("button", { onclick: () => view.exportSvg() }, "Export SVG"),
  h("button", { onclick: () => void view.exportPng() }, "Export PNG"),
  h("button", { "data-icon": "down2", onclick: () => sketch.openExportZip() }, "Export Project ZIP"),
  h("hr"),
  h("button", { "data-icon": "down2", onclick: () => void offline.open() }, "Offline & PWA"),
  h("hr"),
  h("button", { onclick: () => fileInput.click() }, "Load firmware"), fileInput, deployBtn, cardBtn, cardInput);
project.classList.add("project-drop");
const shareBtn = h("button", { className: "quiet", "data-icon": "link", title: "Share link, JSON & stats", onclick: () => openShareDialog() }, "Share");
const how = menu("Run options", "sliders", { quiet: true, end: true },
  h("label", { className: "row" }, "Speed", speedPick),
  h("div", { className: "row" }, stepBtn, h("span", { className: "muted small" }, "one instruction")),
  h("div", { className: "row" }, backBtn, backPick));
const langs = h("div", { className: "langs", role: "group", "aria-label": "Language" },
  ...LANGS.map(([id, name]) => h("button", { title: name, "aria-label": name, "aria-pressed": String(id === LANG), onclick: () => setLang(id) }, id.toUpperCase())));
const themeBtn = !LAB && !LEARN ? (() => {
  const root = document.documentElement;
  const saved = localStorage.getItem("lioslab-theme");
  const initial: "dark" | "light" =
    saved === "light" || saved === "dark" ? saved : (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  root.dataset.theme = initial;
  const btn = h("button", { type: "button", className: "icon quiet theme-toggle" }) as HTMLButtonElement;
  const paint = () => {
    const isLight = root.dataset.theme === "light";
    const lbl = isLight ? t("Switch to dark mode") : t("Switch to light mode");
    btn.title = lbl;
    btn.setAttribute("aria-label", lbl);
    btn.innerHTML = isLight
      ? '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
      : '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
  };
  btn.onclick = () => {
    const next: "dark" | "light" = root.dataset.theme === "light" ? "dark" : "light";
    root.dataset.theme = next;
    keep("lioslab-theme", next);
    paint();
  };
  paint();
  return btn;
})() : null;
const codeBtn = h("button", { className: "icon quiet codes", "data-icon": "panel", title: "Show or hide the code", "aria-label": "Code", onclick: () => showCode(app.dataset.code === "off") });
const moreBtn = h("button", { className: "icon more-btn", "data-icon": "menu", title: "More", "aria-label": "More", "aria-expanded": "false", onclick: () => showMore(!more.classList.contains("open")) });
const sep = () => h("span", { className: "top-sep", "aria-hidden": "true" });
const more = h("div", { className: "more" }, sep(), demoPick, project, shareBtn, sep(), undoBtn, redoBtn, langs, ...(themeBtn ? [themeBtn] : []), codeBtn);
function showMore(on: boolean): void {
  more.classList.toggle("open", on);
  moreBtn.setAttribute("aria-expanded", String(on));
}
more.addEventListener("click", (e) => (e.target as HTMLElement).closest(".menu button:not([data-stay])") && showMore(false));
document.addEventListener("pointerdown", (e) => {
  const target = e.target as Element | null;
  if (target && (more.contains(target) || target === moreBtn || target.closest?.(".lio-select-pop"))) return;
  showMore(false);
});

/** On a small screen, one of these at a time. */
type Place = "bench" | "code" | "parts" | "tools";
const PLACES: [Place, string, string][] = [["bench", "Circuit", "circuit"], ["parts", "Parts", "box"], ["code", "Code", "code"], ["tools", "Output", "term"]];
const nav = h("nav", { className: "places", "aria-label": "Views" }, ...PLACES.map(([id, name, icon]) => h("button", { "data-icon": icon, "data-place": id, onclick: () => go(id) }, name)));
function go(to: Place): void {
  app.dataset.view = to;
  for (const b of nav.children) b.setAttribute("aria-current", String((b as HTMLElement).dataset.place === to));
  if (to === "bench") requestAnimationFrame(() => view.fit());
  if (to === "tools") showDock(true);
  logic.draw();
}

const logoMark = svg("svg", { "aria-hidden": "true", width: 20, height: 20, viewBox: "0 0 22 22" },
  svg("rect", { width: 22, height: 22, rx: 4.5, fill: "var(--accent)" }),
  svg("path", { d: "M5.5 5.5h4.5v4.5H5.5zM12 5.5h4.5v4.5H12zM5.5 12h4.5v4.5H5.5z", fill: "var(--accent-ink)" }),
);
const topLeft = h("div", { className: "top-left" },
  LEARN ? h("a", { className: "logo", href: "/", title: "lioslab learn" }, "lioslab learn")
    : LAB ? h("a", { className: "logo", href: "/", title: "Lioslab" }, "Lioslab")
    : h("strong", { className: "logo" }, logoMark, h("span", {}, "lioslab")),
  boardPick.el, addBoardMenu, more,
);
const offline = new OfflineDialog(ASSETS);
const topRight = h("div", { className: "top-right" }, offline.badge, freshBtn, transport, how, moreBtn);
app.append(
  h("header", { className: "top" }, topLeft, topRight),
  boardStrip, palette, stage, codeSide, dock, nav,
);

const view = new BenchView(stage, store);
view.onEditBlocked = () => say("Pause the simulation to edit the circuit.");
const inspectorHost = h("div");
side.append(inspectorHost);
const inspector = new Inspector(inspectorHost, store, view);
inspector.onFeed = (partId, feed) => cluster.setFeed(partId, feed);
const boardFlashSizes = new Map<string, number>();
inspector.onGetFlashSize = (boardId) => boardFlashSizes.get(boardId);
inspector.onSetFlashSize = (boardId, bytes) => {
  boardFlashSizes.set(boardId, bytes);
  void cluster.get(boardId)?.setFlashSize(bytes).catch(() => {});
  inspector.render(view.selection);
};
view.onViewChange = () => inspector.reposition();
// Folders of the computer as microSD cards.
const cards = new CardFolders();
inspector.cards = cards;
cards.onChange = () => inspector.render(view.selection);
cards.onReady = (id) => { const b = activeBoard(); if (b) void fillCard(b, id); };
void cards.load();
// Live browser microphone bridge (Web Audio API) for microphone, sound sensor, and custom mic parts.
const mic = new MicInput();
inspector.mic = mic;
mic.onLevel = (partId, key, value) => {
  view.control(partId, key, value);
  inspector.tick(view.selection);
};
mic.onChange = () => inspector.render(view.selection);
// Live I2S PCM audio bridges (Web Audio API) for INMP441 mic and MAX98357A speaker.
const pcmOut = new PcmPlayer();
onSilence(() => pcmOut.stopAll());
inspector.pcmOut = pcmOut;
pcmOut.onChange = () => inspector.render(view.selection);
const pcmMic = new PcmMic();
inspector.pcmMic = pcmMic;
pcmMic.onPcm = (partId, rate, samples) => {
  for (const inst of boardsOf(store.project)) {
    cluster.get(inst.id)?.sendData(partId, { pcmIn: { rate, samples } });
  }
  inspector.tick(view.selection);
};
pcmMic.onChange = () => inspector.render(view.selection);
// Live browser webcam & uploaded photo bridge for OV2640 camera modules & camera boards.
const camInput = new CamInput();
inspector.camInput = camInput;
camInput.onFrame = (partId, jpeg, source) => {
  const slash = partId.indexOf("/");
  if (slash > 0) {
    const boardId = partId.slice(0, slash);
    const localId = partId.slice(slash + 1);
    cluster.get(boardId)?.sendData(localId, { camFrame: { jpeg, fmt: 0, source } });
    return;
  }
  for (const inst of boardsOf(store.project)) {
    cluster.get(inst.id)?.sendData(partId, { camFrame: { jpeg, fmt: 0, source } });
  }
};
camInput.onChange = () => inspector.render(view.selection);
camInput.onPreview = (partId, url, bytes) => inspector.updateCamPreview(partId, url, bytes);
const editor = new PartEditor(store);
const designer = new IcDesigner(store);
const inside = new InsideView();
const makeChip = new MakeChip(store);
const serial = new SerialPanel();
serial.onSend = (uart, text) => cluster.uartWrite(activeInst().id, uart, text);
serial.onInterrupt = (uart) => {
  const id = activeInst().id;
  const b = cluster.get(id);
  if (!b) return;
  if (!b.running) {
    simStopped = false;
    b.run();
  }
  const mpy = micropythonReady.get(id);
  if (mpy) {
    mpy.streamSeq++;
    mpy.uploader?.cancel();
    mpy.uploader = null;
    mpy.rawExecPending = false;
  }
  b.uartWrite(uart, new Uint8Array([CTRL_C, CTRL_C]));
  setTimeout(() => cluster.get(id)?.uartWrite(uart, new Uint8Array([CTRL_B])), 80);
};
const traffic = new TrafficPanel();
const logic = new LogicPanel();
const cpu = new CpuPanel();
const display = new DisplayPanel();
display.onInput = (device, report) => activeBoard()?.uartWrite(device, report);
const log = new LogPanel();
const net = new NetPanel();
cluster.lan.externalOutside = (boardId) => net.externalOutside(cluster.get(boardId));
net.onWifiChange = (w) => {
  for (const b of cluster.boards.values()) b.setWifi(w);
};
const bt = new BtPanel();
const deploy = new DeployDialog();
const shareDialog = new ShareDialog();
let activeShare: ActiveShareMeta | null = null;
const shareCard = h("div", { className: "share-card", hidden: true });
function renderShareCard(): void {
  if (!activeShare || (!activeShare.title && !activeShare.description)) {
    shareCard.hidden = true;
    shareCard.replaceChildren();
    return;
  }
  const s = activeShare;
  shareCard.hidden = false;
  shareCard.replaceChildren(
    h("div", { className: "share-card-top" },
      h("strong", { className: "share-card-title" }, s.title || t("Shared project")),
      s.views !== undefined ? h("span", { className: "bridge-pill lan mono" }, t("{0} views", s.views)) : null,
      h("button", { className: "quiet small", onclick: () => openShareDialog("stats") }, "Stats"),
      h("button", { className: "icon quiet", "data-icon": "x", title: "Close", "aria-label": "Close", onclick: () => { shareCard.hidden = true; } }),
    ),
    ...(s.description ? [h("p", { className: "small muted share-card-desc" }, s.description)] : []),
  );
}

const toggle = (label: string, icon: string, set: (on: boolean) => void) => {
  const b = h("button", { className: "icon", "data-icon": icon, title: label, "aria-label": label, "aria-pressed": "false", onclick: () => {
    const on = b.getAttribute("aria-pressed") !== "true";
    b.setAttribute("aria-pressed", String(on));
    set(on);
  } });
  return b;
};
const keys = h("dialog", { className: "deploy" }, h("h2", {}, "Keys"),
  h("dl", { className: "keys" }, ...[
    ["Space", "run or pause"], ["Ctrl Enter", "run the code being written"], ["Ctrl F / H", "find and replace in code"], ["Ctrl D", "select next occurrence"], ["Ctrl /", "toggle line comment"], ["Alt ↑ / ↓", "move line up or down"], ["Shift Alt F", "format code"],
    ["A", "toggle parts panel"], ["R", "rotate the selected part or board"], ["Delete", "remove the selection"], ["Shift", "click or drag to select several"], ["Ctrl A", "select all parts"], ["Ctrl Z", "undo"], ["F", "fit everything in view"], ["Esc", "let go of a wire"],
  ].flatMap(([k, what]) => [h("dt", {}, h("kbd", {}, k)), h("dd", {}, what)])),
  h("div", { className: "buttons" }, h("button", { onclick: () => keys.close() }, "Close")));
document.body.append(keys);
const FLOATING_PARTS = !LEARN;
const partsFab = h("button", {
  type: "button",
  className: "parts-fab",
  "data-icon": "plus",
  title: "Add parts (A)",
  "aria-label": "Add parts (A)",
  "aria-expanded": "false",
  hidden: !FLOATING_PARTS,
  onclick: () => showParts(app.dataset.parts !== "on", true),
}, "Parts", h("kbd", {}, "A"));
const muteBtn = h("button", {
  className: "icon",
  "data-icon": "sound",
  title: "Sound on — click to mute",
  "aria-label": "Sound on — click to mute",
  "aria-pressed": "false",
  onclick: () => {
    const muted = muteBtn.getAttribute("aria-pressed") !== "true";
    muteBtn.setAttribute("aria-pressed", String(muted));
    setIcon(muteBtn, muted ? "mute" : "sound");
    const tip = t(muted ? "Muted — click to unmute" : "Sound on — click to mute");
    muteBtn.title = tip;
    muteBtn.setAttribute("aria-label", tip);
    setMuted(muted);
  },
});
const hint = h("p", { className: "hint" });
const robotSlot = h("div", { className: "r3d-slot", hidden: true });
let robotPanel: Robot3DPanel | null = null;
let robotLoading: Promise<Robot3DPanel> | null = null;
let robotSelfEditing = false;

const mode2dBtn = h("button", {
  type: "button",
  className: "stage-mode-btn",
  title: "2D Circuit Bench only",
  "aria-label": "2D Bench",
  "aria-pressed": "true",
  onclick: () => closeRobot3d(),
}, "2D") as HTMLButtonElement;

const modeSplitBtn = h("button", {
  type: "button",
  className: "stage-mode-btn",
  title: "Split 2D Circuit + 3D Robot Simulation",
  "aria-label": "Split 2D and 3D",
  "aria-pressed": "false",
  onclick: () => void openRobot3d("split", false),
}, "Split") as HTMLButtonElement;

const mode3dBtn = h("button", {
  type: "button",
  className: "stage-mode-btn",
  title: "Full 3D Robot Simulation (pauses 2D SVG repaint for higher FPS)",
  "aria-label": "3D Robot Full",
  "aria-pressed": "false",
  onclick: () => void openRobot3d("full", false),
}, "3D") as HTMLButtonElement;

const studioQuickBtn = h("button", {
  type: "button",
  className: "r3d-toggle",
  title: "Open scene.tsx in the file navigator + 3D physics view",
  "aria-label": "3D Scene TSX",
  onclick: () => {
    void openRobot3d(stage.dataset.robot === "full" ? "full" : "split", false);
    sketch.openSceneTsx();
  },
}, "scene.tsx") as HTMLButtonElement;

function syncStageModeButtons(mode: "2d" | "split" | "full"): void {
  mode2dBtn.setAttribute("aria-pressed", String(mode === "2d"));
  modeSplitBtn.setAttribute("aria-pressed", String(mode === "split"));
  mode3dBtn.setAttribute("aria-pressed", String(mode === "full"));
}

async function ensureRobotPanel(): Promise<Robot3DPanel> {
  if (robotPanel) return robotPanel;
  if (!robotLoading) {
    robotLoading = import("./robot3d.ts").then(({ Robot3DPanel }) => {
      const panel = new Robot3DPanel({
        getScene: () => store.project.robot ?? defaultRobotScene("obstacle"),
        setScene: (scene: RobotScene) => {
          robotSelfEditing = true;
          try {
            store.setRobot(scene);
          } finally {
            robotSelfEditing = false;
          }
          sketch.refreshSceneView();
        },
        onOpenSceneFile: () => sketch.openSceneTsx(),
        getParts: () => store.project.parts,
        getBoard: () => activeInst().board,
        getSketchExcerpt: () => sketch.files()[0]?.text ?? "",
        onSpawnBenchPart: (type: string) => {
          const def = store.def(type);
          if (!def) return null;
          if (cluster.anyRunning) {
            cluster.pauseAll();
            silence();
            refreshButtons();
          }
          const at = view.freeSpot(def);
          const id = store.addPart(def, at.x, at.y);
          view.reveal();
          return id;
        },
        isRunning: () => cluster.anyRunning,
        onSensor: (partId, key, value) => {
          view.controls.set(`${partId}.${key}`, value);
          cluster.setControl(partId, key, value);
          inspector.tick(view.selection);
        },
        onCameraFrame: (partId, jpeg, rgb) => {
          const payload = { camFrame: { jpeg, fmt: 0, source: "sim3d", rgb } };
          for (const inst of boardsOf(store.project)) {
            const b = cluster.get(inst.id);
            if (!b) continue;
            b.sendData(partId, payload);
            for (const fc of BOARDS[inst.board]?.fixed ?? []) {
              if ((fc.part.type === "ov2640-cam" || fc.part.type === "ov2640-module") && fc.part.id !== partId) {
                b.sendData(fc.part.id, payload);
              }
            }
            for (const p of store.project.parts) {
              if ((p.type === "ov2640-module" || p.type === "ov2640-cam") && p.id !== partId) {
                b.sendData(p.id, payload);
              }
            }
          }
        },
        onLayoutChange: (mode) => {
          stage.dataset.robot = mode;
          syncStageModeButtons(mode);
          requestAnimationFrame(() => view.fit());
        },
        onClose: () => closeRobot3d(),
      });
      robotSlot.replaceChildren(panel.el);
      robotPanel = panel;
      return panel;
    });
  }
  return robotLoading;
}

async function openRobot3d(layout: "split" | "full" = "split", resetPose = false): Promise<Robot3DPanel> {
  robotSlot.hidden = false;
  stage.dataset.robot = layout;
  syncStageModeButtons(layout);
  const panel = await ensureRobotPanel();
  panel.setVisible(true);
  panel.setLayout(layout);
  panel.syncFromProject(resetPose);
  requestAnimationFrame(() => view.fit());
  return panel;
}

function closeRobot3d(): void {
  robotSlot.hidden = true;
  delete stage.dataset.robot;
  syncStageModeButtons("2d");
  robotPanel?.setVisible(false);
  requestAnimationFrame(() => view.fit());
}

stage.append(
  h("div", { className: "stage-tools" },
    h("div", { className: "set" }, h("button", { className: "icon", onclick: () => view.zoom(0.8), title: "Zoom out", "aria-label": "Zoom out", "data-icon": "zoomOut" }), h("button", { className: "icon", onclick: () => view.zoom(1.25), title: "Zoom in", "aria-label": "Zoom in", "data-icon": "zoomIn" }), h("button", { onclick: () => view.fit() }, "Fit")),
    h("div", { className: "set" }, toggle("Color wires by voltage", "bolt", (on) => { view.showLevels = on; view.paintLevels(); }), muteBtn, h("button", { className: "icon", "data-icon": "keys", title: "Keys", "aria-label": "Keys", onclick: () => keys.showModal() })),
    h("div", { className: "set stage-modes", role: "group", "aria-label": "Stage view mode" }, mode2dBtn, modeSplitBtn, mode3dBtn),
    h("div", { className: "set" }, studioQuickBtn)),
  stageStatus, partsFab, shareCard, hint, note, side, robotSlot);

/** What to do next, while there is little on the bench. */
let wiring: string | null = null;
function showHint(): void {
  const { parts, wires } = store.project;
  hint.textContent = wiring ? t("{0}: choose the pin to connect it to. Esc lets go.", wiring.replace(/^board\./, ""))
    : !parts.length ? t("Press Run to blink the LED of the board. Add parts from the list, then click a pin and another to connect them.")
    : !wires.length ? t("Click a pin, then another, to connect them.") : "";
  hint.hidden = !hint.textContent;
}
view.onWiring = (from) => {
  wiring = from;
  showHint();
};

// ---- the panels below the bench, and the code beside it ----

const sketch = new SketchPanel(store, ASSETS);
offline.onCacheBoardCompiler = (b) => sketch.cacheBoardCompiler(b);
sketch.onGetExportContext = () => {
  const inst = activeInst();
  return {
    projectName: activeShare?.title || defaultProjectTitle(),
    boardName: BOARDS[inst.board]?.name,
    circuitJson: buildProjectPayload(),
  };
};
sketch.onSelectBoard = (id) => selectActiveBoard(id);
sketch.onApplyDiagramJson = (raw) => {
  try {
    const parsed = parseProject(raw);
    store.replace(parsed);
    view.fit();
    return true;
  } catch {
    return false;
  }
};
sketch.onGetSceneTsx = () => (robotPanel?.getScene() ?? store.project.robot ?? defaultRobotScene("obstacle")).code;
sketch.onApplySceneTsx = (code) => {
  const cur = robotPanel?.getScene() ?? store.project.robot ?? defaultRobotScene("obstacle");
  if (robotPanel) {
    return robotPanel.setCode(code, cur.title, false);
  }
  const check = compileTsxScene(code);
  if (!check.ok) return { ok: false, error: check.error };
  store.setRobot({ ...cur, code });
  return { ok: true, error: "" };
};
offline.init();
codeSide.append(sketch.el);
let pendingLoad: Promise<void> = Promise.resolve();
let batchCompiling = false;
sketch.onBuilt = (boardId, name, image, edits, runAfter) => {
  pendingLoad = load(name, image, runAfter, edits, boardId);
};
sketch.onCompileRequest = () => void compileAllAndRun(true);
const micropythonCache = new Map<string, Uint8Array>();
const micropythonReady = new Map<string, {
  uart: number;
  ready: boolean;
  interrupted: boolean;
  rawExecPending: boolean;
  streamSeq: number;
  uploader: RawPasteUploader | null;
  tail: string;
  waiters: (() => void)[];
}>();
const micropythonDecoder = new TextDecoder();

function getOrCreateMpyState(boardId: string, uart: number) {
  let state = micropythonReady.get(boardId);
  if (!state) {
    state = { uart, ready: true, interrupted: false, rawExecPending: false, streamSeq: 0, uploader: null, tail: "", waiters: [] };
    micropythonReady.set(boardId, state);
  }
  return state;
}

async function ensureMicroPython(boardId: string, boardType: string): Promise<{ b: Board; uart: number } | null> {
  const b = cluster.get(boardId);
  if (!b) return null;
  const rt = MICROPYTHON_RUNTIMES[boardType];
  const loadedFw = firmwares.get(boardId);
  const alreadyMicroPython = loadedBoards.has(boardId) && !!loadedFw && (
    (rt && loadedFw.name === rt.file) || /micropython|circuitpython/i.test(loadedFw.name)
  );
  if (!alreadyMicroPython) {
    if (!rt) {
      if (loadedBoards.has(boardId)) return { b, uart: BOARDS[boardType]?.serial ?? 0 };
      say(t("Load a MicroPython or CircuitPython firmware (.uf2/.bin) first, then run your .py file."), true);
      return null;
    }
    let bytes = micropythonCache.get(rt.file);
    if (!bytes) {
      say(t("Loading MicroPython…"));
      const res = await fetch(`${ASSETS}runtimes/${rt.file}`);
      if (!res.ok) {
        say(t("cannot load {0}", rt.file), true);
        return null;
      }
      bytes = new Uint8Array(await res.arrayBuffer());
      micropythonCache.set(rt.file, bytes);
    }
    const prev = micropythonReady.get(boardId);
    prev?.uploader?.cancel();
    const state = { uart: rt.uart, ready: false, interrupted: false, rawExecPending: false, streamSeq: (prev?.streamSeq ?? 0) + 1, uploader: null as RawPasteUploader | null, tail: "", waiters: [] as (() => void)[] };
    micropythonReady.set(boardId, state);
    say(t("Starting MicroPython…"));
    // Pass edits = -1 so the board stays marked stale until the user's .py sketch is actually executed.
    await load(rt.file, bytes, true, -1, boardId);
    if (!state.ready) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 4000);
        state.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }
  return { b, uart: rt?.uart ?? BOARDS[boardType]?.serial ?? 0 };
}

/** Stop & power off the simulation: pause MCU, reset clocks/pins/LEDs to 0.000 s, unlock circuit edits. */
function stopBoards(): void {
  if (sketch.busy || batchCompiling) {
    batchStop = true;
    sketch.stop();
    refreshButtons();
    return;
  }
  cluster.pauseAll();
  silence();
  pcmOut.stopAll();
  for (const m of micropythonReady.values()) {
    m.streamSeq++;
    m.uploader?.cancel();
    m.uploader = null;
    m.ready = false;
    m.interrupted = false;
    m.rawExecPending = false;
    m.tail = "";
  }
  simStopped = true;
  timeOriginMs = activeBoard()?.timeMs ?? 0;
  if (loadedBoards.size) cluster.resetAll(loadedBoards);
  pendingBench.clear();
  view.clearLive();
  clock.textContent = "0.000 s";
  say("");
  refreshButtons();
}

/** Reset boards to 0.000 s and immediately run fresh (recompiling first if code changed). */
async function restartBoards(): Promise<void> {
  if (sketch.busy || batchCompiling) return;
  if (anyStale() && sketch.able) {
    simStopped = false;
    timeOriginMs = 0;
    await compileAllAndRun(true);
    return;
  }
  simStopped = false;
  timeOriginMs = activeBoard()?.timeMs ?? 0;
  clock.textContent = "0.000 s";
  await resetBoards();
  if (loadedBoards.size && !cluster.anyRunning) {
    cluster.runAll(loadedBoards);
    cluster.resyncGpio();
  }
  say("");
  refreshButtons();
}

async function resetBoards(): Promise<void> {
  for (const m of micropythonReady.values()) {
    m.streamSeq++;
    m.uploader?.cancel();
    m.uploader = null;
    m.ready = false;
    m.interrupted = false;
    m.rawExecPending = false;
    m.tail = "";
  }
  cluster.resetAll(loadedBoards);
  robotPanel?.resetPose();
  serial.clear();
  traffic.clear();
  const inst = activeInst();
  const mpy = micropythonReady.get(inst.id);
  if (mpy && sketch.isPython) {
    const seq = mpy.streamSeq;
    const b = cluster.get(inst.id);
    if (b && !b.running) b.run();
    if (!mpy.ready) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 4000);
        mpy.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    if (mpy.streamSeq !== seq) return;
    const activePy = sketch.activeFile();
    if (activePy?.name.endsWith(".py")) await runPythonOnBoard(inst.id, activePy.text, sketch.files(), activePy.name);
  }
}

/** Boot MicroPython straight to the interactive `>>>` REPL prompt in Serial Monitor. */
async function bootMicroPythonRepl(boardId: string, boardType: string): Promise<void> {
  const rt = MICROPYTHON_RUNTIMES[boardType];
  if (!rt) return;
  showTab("Serial");
  showDock(true);
  serial.setReplMode(true, rt.uart);
  await starting;
  const target = await ensureMicroPython(boardId, boardType);
  if (!target) return;
  if (!target.b.running) {
    simStopped = false;
    target.b.run();
  }
  if (boardId === activeInst().id) {
    sketch.other(null);
    serial.setReplMode(true, target.uart);
    boardPick.value = `mpy:${boardType}`;
  }
  say(t("MicroPython REPL ready."));
}

async function runPythonOnBoard(
  boardId: string,
  code: string,
  files: { name: string; text: string }[] = sketch.files(),
  entryName = sketch.activeFile()?.name ?? "main.py",
): Promise<void> {
  const inst = boardsOf(store.project).find((x) => x.id === boardId) ?? activeInst();
  const target = await ensureMicroPython(boardId, inst.board);
  if (!target) return;
  const { b, uart } = target;
  if (!b.running) {
    simStopped = false;
    b.run();
  }

  const fullCode = bundlePythonModules(files, entryName, code, [...MICROPYTHON_CATALOG, ...sketch.pythonLibraries()]);
  const mpy = getOrCreateMpyState(boardId, uart);
  const seq = ++mpy.streamSeq;
  mpy.uploader?.cancel();
  mpy.rawExecPending = true;
  mpy.tail = "";

  // Prefer MicroPython's hardware flow-controlled Raw-Paste mode (`\x05A\x01`).
  const uploader = new RawPasteUploader({ write: (d) => b.uartWrite(uart, d) }, fullCode);
  mpy.uploader = uploader;
  b.uartWrite(uart, new Uint8Array([CTRL_C, CTRL_C]));
  await new Promise((r) => setTimeout(r, 40));
  if (mpy.streamSeq !== seq) return;
  b.uartWrite(uart, new Uint8Array([CTRL_A]));

  const retryTimer = setTimeout(() => {
    if (mpy.streamSeq === seq && mpy.uploader === uploader && !uploader.active) {
      b.uartWrite(uart, new Uint8Array([CTRL_C, CTRL_C]));
      setTimeout(() => {
        if (mpy.streamSeq === seq && mpy.uploader === uploader && !uploader.active) {
          b.uartWrite(uart, new Uint8Array([CTRL_A]));
        }
      }, 40);
    }
  }, 280);

  // Only time out if the Raw-Paste handshake never starts (e.g. non-MicroPython firmware);
  // once flow-controlled streaming is active, allow arbitrarily large scripts at any sim speed.
  const mode = await new Promise<"raw-paste" | "fallback" | "cancelled" | "timeout">((resolve) => {
    let settled = false;
    const finish = (v: "raw-paste" | "fallback" | "cancelled" | "timeout") => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      resolve(v);
    };
    const startedAt = Date.now();
    const watchdog = setInterval(() => {
      if (mpy.streamSeq !== seq) finish("cancelled");
      else if (!uploader.active && Date.now() - startedAt > 1500) finish("timeout");
    }, 200);
    void uploader.done.then(finish);
  });
  clearTimeout(retryTimer);
  if (mpy.streamSeq !== seq) return;
  if (mpy.uploader === uploader) mpy.uploader = null;

  if (mode === "fallback" || mode === "timeout") {
    uploader.cancel();
    // Safe fallback for firmwares without Raw-Paste (e.g. CircuitPython): 64B paced Raw-REPL.
    const chunks = encodeRawReplExec(fullCode, 64);
    for (let i = 0; i < chunks.length; i++) {
      if (mpy.streamSeq !== seq) return;
      b.uartWrite(uart, chunks[i]);
      await new Promise((r) => setTimeout(r, i < 2 ? 40 : 18));
    }
  }
  if (mpy.streamSeq !== seq) return;

  const fw = firmwares.get(boardId);
  if (fw) {
    fw.ran = sketch.editsFor(boardId);
    fw.made = true;
  }
  if (boardId === activeInst().id) {
    sketch.other(null);
    serial.setReplMode(true, uart);
  }
  refreshButtons();
  say(t("Sent via MicroPython Raw-REPL."));
}

sketch.onRunPython = (boardId, code, files, entryName) => runPythonOnBoard(boardId, code, files, entryName);
sketch.onModeChange = (boardId, mode) => {
  const inst = boardsOf(store.project).find((x) => x.id === boardId) ?? activeInst();
  const rt = MICROPYTHON_RUNTIMES[inst.board];
  if (mode === "py" && rt) {
    if (boardId === activeInst().id) boardPick.value = `mpy:${inst.board}`;
    void bootMicroPythonRepl(boardId, inst.board);
  } else {
    if (boardId === activeInst().id) {
      boardPick.value = inst.board;
      serial.setReplMode(false);
    }
  }
};
sketch.onState = () => refreshButtons();
sketch.onBreakpointsChange = (boardId) => applySourceBreakpoints(boardId);

function applySourceBreakpoints(boardId: string): void {
  const b = cluster.get(boardId);
  if (!b) return;
  const lines = firmwares.get(boardId)?.lines ?? [];
  const entries = sketch.getLineBreakpoints(boardId);
  const addrs: number[] = [];
  for (const { file, line } of entries) {
    const a = addressForLine(lines, file, line);
    if (a !== null) addrs.push(a);
  }
  b.setBreakpoints([...new Set(addrs)]);
  if (boardId === activeInst().id) cpu.refreshBreakpoints();
}

function updateActiveDebugLine(b: Board | null, boardId: string): void {
  if (!b || b.running || !b.regs.length) {
    sketch.setActiveDebugLine(null, null);
    return;
  }
  const lines = firmwares.get(boardId)?.lines ?? [];
  if (!lines.length) {
    sketch.setActiveDebugLine(null, null);
    return;
  }
  const pc = Number(b.regs[b.chip.pc]);
  const loc = lineForAddress(lines, pc);
  sketch.setActiveDebugLine(loc?.file ?? null, loc?.line ?? null);
}
const TABS: [string, HTMLElement][] = [["Serial", serial.el], ["Traffic", traffic.el], ["Display", display.el], ["Logic", logic.el], ["CPU", cpu.el], ["Network", net.el], ["Bluetooth", bt.el], ["Log", log.el]];
const tabBar = h("div", { className: "tabs", role: "tablist", "aria-label": "Output" });
const foldBtn = h("button", { className: "icon quiet fold", "data-icon": "down", onclick: () => showDock(app.dataset.dock === "off") });
const tabButtons = TABS.map(([name, el]) => {
  const b = h("button", { role: "tab", onclick: () => { showTab(name); showDock(true); } }, name === "Logic" ? "Signals" : name);
  tabBar.append(b);
  return { name, el, b };
});
dock.append(h("div", { className: "tab-row" }, tabBar, foldBtn), ...TABS.map(([, el]) => el));
function showTab(name: string): void {
  for (const x of tabButtons) {
    x.el.hidden = x.name !== name;
    x.b.setAttribute("aria-selected", String(x.name === name));
  }
  serial.flush();
  traffic.flush();
  logic.draw();
  cpu.update();
}
showTab("Serial");

const keep = (key: string, v: string) => {
  try {
    localStorage.setItem(key, v);
  } catch {
    // For this visit only, then.
  }
};
function showDock(on: boolean): void {
  app.dataset.dock = on ? "on" : "off";
  const label = t(on ? "Hide the panel" : "Show the panel");
  foldBtn.title = label;
  foldBtn.setAttribute("aria-label", label);
  foldBtn.setAttribute("aria-expanded", String(on));
  setIcon(foldBtn, on ? "down" : "up");
  keep("lioslab.dock.open", on ? "1" : "0");
  logic.draw();
}
function showCode(on: boolean): void {
  app.dataset.code = on ? "on" : "off";
  codeBtn.setAttribute("aria-pressed", String(on));
  keep("lioslab.code.open", on ? "1" : "0");
}

/** An edge that is dragged, or moved with the arrow keys. */
function grip(of: HTMLElement, name: string, key: string, variable: string, along: "x" | "y", first: number, most: () => number): void {
  let size = Number(localStorage.getItem(key)) || first;
  const el = h("div", { className: `grip ${along}`, role: "separator", tabIndex: 0, title: "Drag to resize", "aria-label": name, "aria-orientation": along === "x" ? "vertical" : "horizontal" });
  const set = (px: number, kept = true) => {
    size = Math.max(along === "x" ? 280 : 120, Math.min(px, most()));
    app.style.setProperty(variable, `${size}px`);
    el.setAttribute("aria-valuenow", String(Math.round(size)));
    if (kept) keep(key, String(Math.round(size)));
  };
  el.addEventListener("pointerdown", (ev) => {
    el.setPointerCapture(ev.pointerId);
    const from = size + (along === "x" ? ev.clientX : ev.clientY);
    el.onpointermove = (e) => set(from - (along === "x" ? e.clientX : e.clientY));
    el.onpointerup = el.onpointercancel = () => (el.onpointermove = null);
  });
  el.addEventListener("dblclick", () => set(size > first + 20 ? first : most() * 0.7));
  el.addEventListener("keydown", (ev) => {
    const d = { ArrowUp: 24, ArrowLeft: 24, ArrowDown: -24, ArrowRight: -24 }[ev.key];
    if (!d) return;
    ev.preventDefault();
    set(size + d);
  });
  of.prepend(el);
  set(size, false);
}
grip(dock, "Height of the panel", "lioslab.dock", "--dock", "y", 200, () => window.innerHeight - 240);
grip(codeSide, "Width of the code", "lioslab.code", "--code", "x", Math.round(Math.max(320, Math.min(480, window.innerWidth * 0.3))), () => window.innerWidth - 560);
function showParts(on: boolean, focusSearch = false): void {
  app.dataset.parts = on ? "on" : "off";
  partsFab.hidden = !FLOATING_PARTS && on;
  partsFab.setAttribute("aria-expanded", String(on));
  partsFab.classList.toggle("open", FLOATING_PARTS && on);
  if (!FLOATING_PARTS) keep("lioslab.parts.open", on ? "1" : "0");
  if (on && focusSearch) requestAnimationFrame(() => search.focus());
  requestAnimationFrame(() => logic.draw());
}
showDock(localStorage.getItem("lioslab.dock.open") !== "0");
showCode(localStorage.getItem("lioslab.code.open") !== "0");

// ---- palette ----

const search = h("input", {
  type: "search",
  placeholder: "Search parts",
  "aria-label": "Search parts",
  oninput: () => renderPalette(),
  onkeydown: (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      if (search.value) {
        search.value = "";
        renderPalette();
      } else {
        search.blur();
        showParts(false);
      }
    }
  },
});
const paletteCloseBtn = h("button", {
  type: "button",
  className: "icon quiet palette-close",
  "data-icon": LAB ? "x" : "left",
  title: LAB ? "Close parts (Esc)" : "Hide parts panel (A)",
  "aria-label": LAB ? "Close parts (Esc)" : "Hide parts panel (A)",
  onclick: () => showParts(false),
});
const partFile = h("input", { type: "file", hidden: true, accept: ".json", onchange: async () => {
  const f = partFile.files?.[0];
  partFile.value = "";
  if (f) await editor.importFile(f).catch((err) => say(String(err.message ?? err), true));
} });
const paletteList = h("div", { className: "list" });
palette.append(
  h("div", { className: "palette-head" },
    h("div", { className: "palette-search-row" }, search, paletteCloseBtn),
    h("button", { "data-icon": "cpu", onclick: () => { if (FLOATING_PARTS) showParts(false); designer.openNew(); }, title: "Make a chip of logic blocks and parts, without code" }, "IC Designer"),
    ...(LEARN ? [] : [
      h("button", { onclick: () => { if (FLOATING_PARTS) showParts(false); editor.openNew(); }, title: "New part" }, "New"),
      h("button", { onclick: () => partFile.click(), title: "Import part" }, "Import"),
      partFile,
    ])),
  paletteList,
);
const savedParts = localStorage.getItem("lioslab.parts.open");
showParts(FLOATING_PARTS ? false : (savedParts !== null ? savedParts !== "0" : true));
if (FLOATING_PARTS) {
  document.addEventListener("pointerdown", (e) => {
    if (window.innerWidth <= 900 || app.dataset.parts !== "on") return;
    const target = e.target as Element | null;
    if (!target) return;
    if (palette.contains(target) || partsFab.contains(target) || target.closest("dialog, .lio-select-pop, .lab-ai-drawer")) return;
    showParts(false);
  });
}

const thumbCache = new Map<string, SVGSVGElement>();
function thumb(def: PartDef): SVGSVGElement {
  if (!def.custom && !def.package) {
    const cached = thumbCache.get(def.type);
    if (cached) return cached.cloneNode(true) as SVGSVGElement;
  }
  const el = svg("svg", { viewBox: `-4 -4 ${def.width + 8} ${def.height + 8}`, "aria-hidden": "true" });
  try {
    el.append(drawWhole(def, Object.fromEntries((def.props ?? []).map((p) => [p.key, p.default])), `t-${def.type}`, (t) => store.def(t)));
  } catch {
    el.append(svg("rect", { width: def.width, height: def.height, class: "broken" }));
  }
  if (!def.custom && !def.package) thumbCache.set(def.type, el.cloneNode(true) as SVGSVGElement);
  return el;
}

/** The groups that are open; the others are one click away. */
const shut = new Set<string>(JSON.parse(localStorage.getItem("lioslab.shut") ?? "[]") as string[]);

/** Where a part of the list goes when it is dragged onto the bench. */
let carried: PartDef | null = null;
function place(def: PartDef, at: { x: number; y: number }): void {
  if (cluster.anyRunning) {
    say("Pause the simulation to edit the circuit.");
    return;
  }
  // Dropped over a breadboard, its legs go into the holes.
  const s = seat({ id: "", type: def.type, x: at.x, y: at.y }, def, store.project.parts, (t) => store.def(t));
  const id = store.addPart(def, at.x + (s?.dx ?? 0), at.y + (s?.dy ?? 0));
  view.select({ kind: "part", id });
  view.reveal();
  if (app.dataset.view !== "bench") go("bench");
}

async function deleteCustomPart(def: PartDef): Promise<void> {
  const onBench = store.project.parts.filter((p) => p.type === def.type);
  const msg = onBench.length
    ? t('Delete "{0}" from your parts? {1} instance(s) on the bench will also be removed.', def.name, onBench.length)
    : t('Delete "{0}" from your parts?', def.name);
  if (!await confirmDialog({ title: t("Delete part"), message: msg, confirmLabel: t("Delete"), danger: true })) return;
  if (onBench.length && cluster.anyRunning) {
    cluster.pauseAll();
    silence();
  }
  store.deleteUserPart(def.type);
  if (onBench.length) {
    store.removeParts(new Set(onBench.map((p) => p.id)));
  }
  renderPalette(true);
}

let lastPaletteSig = "";
function renderPalette(force = false): void {
  const q = search.value.trim().toLowerCase();
  const custom = [...store.userParts, ...store.project.customParts.filter((p) => !store.userParts.some((u) => u.type === p.type))];
  const sig = `${q}|${custom.map((d) => `${d.type}:${d.name}:${d.svg.length}`).join(",")}`;
  if (!force && sig === lastPaletteSig) return;
  lastPaletteSig = sig;
  perf.paletteRenders++;
  const groups = new Map<string, PartDef[]>();
  for (const def of [...custom, ...PALETTE]) {
    if (q && !`${def.name} ${t(def.name)} ${def.type} ${def.category} ${t(def.category)}`.toLowerCase().includes(q)) continue;
    const key = def.package ? "My ICs" : def.custom ? "Your parts" : def.category;
    groups.set(key, [...(groups.get(key) ?? []), def]);
  }
  paletteList.replaceChildren(...[...groups].map(([name, defs]) => {
    const isCustomGroup = name === "Your parts" || name === "My ICs";
    const group = h("details", { open: !!q || !shut.has(name), ontoggle: () => {
      if (q) return;
      if (group.open) shut.delete(name);
      else shut.add(name);
      keep("lioslab.shut", JSON.stringify([...shut]));
    } }, h("summary", {}, name, h("span", { className: "muted mono" }, String(defs.length))),
    h("div", { className: "cards" }, ...defs.map((def) => {
      const card = h("button", {
        className: "card", title: def.description ?? def.name, draggable: true,
        ondragstart: (e: DragEvent) => {
          if (cluster.anyRunning) {
            e.preventDefault();
            say("Pause the simulation to edit the circuit.");
            return;
          }
          carried = def;
          e.dataTransfer?.setData("text/plain", def.name);
        },
        ondragend: () => (carried = null),
        onclick: () => place(def, view.freeSpot(def)),
      }, thumb(def), h("span", {}, def.name));
      if (!isCustomGroup || LEARN) return card;
      return h("div", { className: "card-row" },
        card,
        h("div", { className: "card-acts" },
          h("button", {
            type: "button",
            className: "icon quiet card-act",
            "data-icon": "edit",
            title: def.package ? "Open in IC Designer" : "Edit part",
            "aria-label": def.package ? "Open in IC Designer" : "Edit part",
            onclick: (e: Event) => {
              e.stopPropagation();
              if (def.package) designer.open(def);
              else editor.open(def);
            },
          }),
          h("button", {
            type: "button",
            className: "icon quiet danger card-act",
            "data-icon": "trash",
            title: "Delete from library",
            "aria-label": "Delete from library",
            onclick: (e: Event) => {
              e.stopPropagation();
              deleteCustomPart(def);
            },
          }),
        ),
      );
    })));
    return group;
  }));
  if (!groups.size) paletteList.append(h("p", { className: "muted" }, t("No part matches \"{0}\".", search.value)));
}
stage.addEventListener("drop", (ev) => {
  if (!carried) return;
  ev.preventDefault();
  ev.stopPropagation();
  place(carried, view.under(ev, carried));
  carried = null;
});

// ---- running ----

let hushed: ReturnType<typeof setTimeout> | undefined;
/** What went wrong stays until it is closed. */
function say(raw: string, bad = false): void {
  const text = tl(raw);
  clearTimeout(hushed);
  status.textContent = text;
  note.hidden = !text;
  note.classList.toggle("bad", bad);
  if (bad) log.add(text);
  else if (text) hushed = setTimeout(() => (note.hidden = true), 5000);
}

/** Whether a board instance uses an Arduino sketch. */
const isSketchable = (inst: BoardInstance) => inst.board !== NO_BOARD.id && chipOf(BOARDS[inst.board]).family !== "bcm";
/** Whether a specific board needs compiling before running. */
const isBoardStale = (inst: BoardInstance) => {
  const fw = firmwares.get(inst.id);
  return !loadedBoards.has(inst.id) || !fw || (fw.made && sketch.editsFor(inst.id) !== fw.ran);
};
/** Whether the active board needs compiling before running. */
const stale = () => isBoardStale(activeInst());
const anyStale = () => boardsOf(store.project).some((inst) => isSketchable(inst) && isBoardStale(inst));
const noBoard = () => activeInst().board === NO_BOARD.id;
const sketches = () => isSketchable(activeInst());

let lastStripSig = "";
function renderBoardStrip(): void {
  const labels = boardLabels();
  const multi = labels.length > 1;
  app.dataset.multi = multi ? "on" : "off";
  boardStrip.hidden = !multi;
  addBoardMenu.hidden = labels.length >= MAX_BOARDS;
  if (!multi) {
    if (lastStripSig) {
      lastStripSig = "";
      boardStrip.replaceChildren();
    }
    return;
  }
  const curId = activeInst().id;
  const compilingId = sketch.compilingBoardId ?? "";
  const sig = labels.map((b) => `${b.id}:${b.label}:${b.ip ?? ""}:${b.id === curId ? 1 : 0}:${cluster.get(b.id)?.running ? 1 : 0}:${loadedBoards.has(b.id) ? 1 : 0}:${b.id === compilingId ? 1 : 0}`).join("|");
  if (sig === lastStripSig) return;
  lastStripSig = sig;
  boardStrip.replaceChildren(
    ...labels.map((b) => {
      const running = !!cluster.get(b.id)?.running;
      const loaded = loadedBoards.has(b.id);
      const compiling = b.id === compilingId;
      const cls = `board-chip${b.id === curId ? " active" : ""}${compiling ? " compiling" : running ? " running" : !loaded ? " uncompiled" : ""}`;
      return h("span", { className: cls },
        h("button", { type: "button", className: "chip-pick", onclick: () => selectActiveBoard(b.id) },
          h("span", { className: "chip-dot", style: `background:${b.color}` }),
          b.label,
          b.ip ? h("span", { className: "chip-ip mono" }, `.${b.ip.split(".").pop()}`) : null),
        h("button", { type: "button", className: "chip-del", title: `Remove ${b.label}`, "aria-label": `Remove ${b.label}`, onclick: () => { sketch.invalidateBoard(b.id); store.removeBoard(b.id); } }, "×"),
      );
    }),
    h("span", { className: "board-count muted mono small" }, `${labels.length}/${MAX_BOARDS}`),
  );
}

function addAnotherBoard(boardType: string): void {
  const added = store.addBoard(boardType);
  if (!added) return say(t("At most {0} boards per project.", MAX_BOARDS), true);
  activeBoardId = added.id;
}

function selectActiveBoard(id: string): void {
  const list = boardsOf(store.project);
  if (!list.some((b) => b.id === id)) return;
  if (id === activeBoardId) return;
  activeBoardId = id;
  view.setActiveBoard(id);
  syncActiveUi();
}

function refreshBridges(): void {
  const labels = new Map(boardLabels().map((l) => [l.id, l.label]));
  traffic.setSummary(cluster.summary(), labels);
}

let lastDemoBoard = "";
function syncActiveUi(): void {
  const inst = activeInst();
  activeBoardId = inst.id;
  view.setActiveBoard(inst.id);
  const def = BOARDS[inst.board];
  const labels = boardLabels();
  const multi = labels.length > 1;
  const curLabel = labels.find((x) => x.id === inst.id);
  boardPick.value = def.id;
  if (lastDemoBoard !== def.id) {
    lastDemoBoard = def.id;
    const mpyGroup = MICROPYTHON_RUNTIMES[def.id]
      ? [h("optgroup", { label: "MicroPython" },
          h("option", { value: "micropython:" }, def.id === "esp32cyd" ? "CYD 2.8\" Touch Demo" : "MicroPython (Blink)"),
          ...(def.id === "esp32cyd" ? [
            h("option", { value: "micropython:cyd-lvgl" }, "CYD LVGL 9 Dashboard (Touch)"),
            h("option", { value: "micropython:cyd-ui" }, "CYD Interactive Buttons + Speaker"),
          ] : []),
          ...(def.id === "esp32" || def.id === "esp32c3" || def.id === "esp32s3" ? [
            h("option", { value: "micropython:st7789-lvgl" }, "LVGL 9 + ST7789 TFT"),
            h("option", { value: "micropython:oled-lvgl" }, "LVGL 9 + OLED SSD1306"),
          ] : []),
          ...(def.id === "esp32" || def.id === "pico" ? [
            h("option", { value: "micropython:oled-bme280" }, "OLED + BME280 Weather"),
            h("option", { value: "micropython:max30102" }, "MAX30102 Pulse Oximeter"),
            h("option", { value: "micropython:vl53l0x" }, "VL53L0X Laser Distance"),
          ] : []),
        )]
      : [];
    const robotGroup = h("optgroup", { label: t("3D Robotics") },
      ...ROBOT_PRESETS.map((p) => h("option", { value: `robot:${p.id}` }, p.name)));
    const presetGroup = h("optgroup", { label: t("Multi-board") },
      ...MULTI_BOARD_PRESETS.map((p) => h("option", { value: `preset:${p.id}` }, p.name)));
    demoPick.replaceChildren(
      h("option", { value: "" }, "Examples"),
      ...def.demos.map((d) => h("option", { value: d.file }, d.name)),
      ...mpyGroup,
      robotGroup,
      presetGroup,
    );
  }
  serial.setBoard(def.id, inst.id, labels.map((l) => ({ id: l.id, label: l.label })));
  refreshBridges();

  const pi = chipOf(def).family === "bcm";
  app.toggleAttribute("data-codeless", pi || noBoard());
  demoPick.hidden = noBoard();
  for (const x of tabButtons) {
    if (x.name === "Traffic") x.b.hidden = !multi;
    if (x.name === "Display") x.b.hidden = !pi;
    if (x.name === "Network" || x.name === "Bluetooth") x.b.hidden = !def.network;
    if (x.b.hidden && x.b.getAttribute("aria-selected") === "true") showTab("Serial");
  }
  cardBtn.hidden = !pi;
  const listAll = boardsOf(store.project);
  const labelById = new Map(labels.map((l) => [l.id, l]));
  sketch.setWorkspaceBoards(listAll.map((x) => {
    const meta = labelById.get(x.id);
    return {
      boardId: x.id,
      board: x.board,
      storageKey: store.fileKey(x.id, x.board),
      label: meta?.label ?? BOARDS[x.board]?.name ?? x.board,
      color: meta?.color ?? BOARD_COLORS[0],
    };
  }));
  const key = store.fileKey(inst.id, def.id);
  sketch.setBoard(def.id, key, multi && curLabel ? curLabel.label : "", inst.id);
  const mpyRt = MICROPYTHON_RUNTIMES[def.id];
  const isMpy = !!mpyRt && sketch.isPython;
  boardPick.value = isMpy ? `mpy:${def.id}` : def.id;
  serial.setReplMode(isMpy, mpyRt?.uart);
  const fw = firmwares.get(inst.id);
  sketch.other(fw && !fw.made ? fw.name : null);
  const list = boardsOf(store.project);
  const labelMap = new Map(labels.map((l) => [l.id, l.label]));
  logic.retainBoards(new Set(list.map((x) => x.id)));
  for (const x of list) {
    const bx = cluster.get(x.id);
    if (bx) logic.registerBoard(x.id, x.board, bx, labelMap.get(x.id) ?? x.board);
  }
  const b = activeBoard();
  if (b) {
    view.setVcc(chipOf(def).vcc);
    logic.setBoard(def.id, b, inst.id, labelMap.get(inst.id) ?? def.id);
    cpu.setBoard(b);
    cpu.setSymbols(fw?.symbols ?? [], fw?.lines ?? []);
    net.setBoard(b);
    bt.setBoard(b);
    updateActiveDebugLine(b, inst.id);
  }
  renderBoardStrip();
  refreshButtons();
}

function refreshButtons(): void {
  const b = activeBoard();
  const on = cluster.anyRunning;
  const multi = boardsOf(store.project).length > 1;
  const curId = activeInst().id;
  const curLoaded = loadedBoards.has(curId);
  const busy = sketch.busy || batchCompiling;
  const effectiveOn = on && !simStopped;
  const pausedMidRun = !effectiveOn && !busy && !simStopped && loadedBoards.size > 0;
  const label = busy ? "Cancel" : effectiveOn ? "Pause" : pausedMidRun ? "Resume" : multi ? "Run All" : "Run";
  if (runBtn.textContent !== t(label)) runBtn.textContent = t(label);
  runBtn.classList.toggle("on", effectiveOn || busy);
  runBtn.classList.toggle("live", effectiveOn && !busy);
  runBtn.classList.toggle("paused", pausedMidRun);
  livePill.hidden = !effectiveOn || busy;
  const wantIcon = busy ? "stop" : effectiveOn ? "pause" : "play";
  if (runBtn.dataset.curIcon !== wantIcon) {
    runBtn.dataset.curIcon = wantIcon;
    setIcon(runBtn, wantIcon);
  }
  runBtn.disabled = isStarting || !b || (!loadedBoards.size && !(anyStale() && sketch.able) && !busy);
  freshBtn.hidden = !effectiveOn || !anyStale() || busy || !sketches();
  stepBtn.disabled = !b || !curLoaded || effectiveOn;
  resetBtn.disabled = !b || !loadedBoards.size || busy;
  stopBtn.disabled = !effectiveOn && !busy && !pausedMidRun;
  backBtn.disabled = !b?.past;
  const wasLocked = view.locked;
  view.setLocked(effectiveOn);
  palette.classList.toggle("locked", effectiveOn);
  const addBoardTrigger = addBoardMenu.querySelector<HTMLButtonElement>("button");
  if (addBoardTrigger) addBoardTrigger.disabled = effectiveOn;
  undoBtn.disabled = effectiveOn || !store.canUndo;
  redoBtn.disabled = effectiveOn || !store.canRedo;
  deployBtn.hidden = noBoard() || !deployMethod(chipOf(BOARDS[activeInst().board]));
  deployBtn.disabled = !firmwares.has(curId);
  if (wasLocked !== effectiveOn) inspector.render(view.selection);
  if (multi) renderBoardStrip();
}

let batchStop = false;
async function compileAllAndRun(forceActive = false): Promise<boolean> {
  if (batchCompiling) return false;
  await starting;
  const list = boardsOf(store.project);
  const curId = activeInst().id;
  const todo = list.filter((inst) => isSketchable(inst) && (isBoardStale(inst) || (forceActive && inst.id === curId)));
  if (!todo.length) {
    if (!cluster.anyRunning) toggleRun();
    return loadedBoards.size > 0;
  }
  if (todo.length === 1 && todo[0].id === curId) {
    const ok = await sketch.compile(true);
    if (ok) await pendingLoad;
    return ok;
  }
  batchCompiling = true;
  batchStop = false;
  refreshButtons();
  try {
    const labels = new Map(boardLabels().map((l) => [l.id, l.label]));
    for (const inst of todo) {
      if (batchStop) return false;
      const lbl = labels.get(inst.id) ?? inst.id;
      say(t("Compiling {0}…", lbl));
      const ok = await sketch.compileBoard({
        boardId: inst.id,
        board: inst.board,
        storageKey: store.fileKey(inst.id, inst.board),
        label: lbl,
      }, false);
      if (!ok) {
        if (!batchStop) selectActiveBoard(inst.id);
        return false;
      }
      await pendingLoad;
    }
    if (batchStop) return false;
    simStopped = false;
    timeOriginMs = activeBoard()?.timeMs ?? 0;
    cluster.runAll(loadedBoards);
    cluster.resyncGpio();
    say("");
    return true;
  } finally {
    batchCompiling = false;
    batchStop = false;
    refreshButtons();
  }
}

function act(): void {
  if (store.project.parts.some((p) => p.type === "sdcard" && cards.waiting(p.id))) void cards.allowAll();
  if (sketch.busy || batchCompiling) {
    batchStop = true;
    sketch.stop();
    return;
  }
  const b = activeBoard();
  if (!b) return;
  if (!cluster.anyRunning && anyStale() && sketch.able) void compileAllAndRun();
  else toggleRun();
}

function toggleRun(): void {
  if (!loadedBoards.size) return;
  if (cluster.anyRunning) {
    cluster.pauseAll();
    silence();
  } else {
    if (simStopped) {
      timeOriginMs = activeBoard()?.timeMs ?? 0;
      simStopped = false;
    }
    cluster.runAll(loadedBoards);
    say("");
  }
  refreshButtons();
}

let lastClockPaint = 0;

const crashWatcher = new CrashWatcher({
  enabled: HOSTED,
  getContext: (boardId) => {
    const list = boardsOf(store.project);
    const inst = list.find((b) => b.id === boardId) ?? list[0];
    const files = store.files(store.fileKey(inst.id, inst.board)) ?? [];
    const manifest = findManifestFile(files);
    const libraries = manifest ? parseLibrariesTxt(manifest.text).map((s) => (s.version ? `${s.name}@${s.version}` : s.name)) : [];
    const isPy = files.some((f) => f.name.endsWith(".py")) && !files.some((f) => f.name.endsWith(".ino"));
    return {
      board: inst.board,
      multiBoard: list.length > 1,
      framework: isPy ? "micropython" : "arduino",
      parts: [...new Set(store.project.parts.map((p) => p.type))],
      libraries,
    };
  },
  onReported: (report, id) => {
    const detail = report.pc ? `${report.reason} @ ${report.pc}` : report.reason;
    const msg = t("Crash auto-reported (#{0}): {1}", id, detail);
    log.add(`[CrashReport] ${msg}${report.memoryDump ? ` · ${report.memoryDump}` : ""}`);
    say(msg, true);
  },
});

cluster.on("uart", (e) => {
  const mpy = micropythonReady.get(e.boardId);
  const swallowed = mpy && e.index === mpy.uart && mpy.uploader ? mpy.uploader.feed(e.data) : false;
  if (!swallowed) {
    serial.receive(e.index, e.data, e.boardId);
    crashWatcher.feedUart(e.boardId, e.data);
  }
  if (mpy && e.index === mpy.uart && !swallowed) {
    mpy.tail = (mpy.tail + micropythonDecoder.decode(e.data, { stream: true })).slice(-512);
    if (!mpy.ready) {
      if (!mpy.interrupted && mpy.tail.includes("corrupted")) {
        mpy.interrupted = true;
        cluster.get(e.boardId)?.uartWrite(mpy.uart, new Uint8Array([CTRL_C, CTRL_C]));
      }
      if (mpy.tail.includes(">>>")) {
        mpy.ready = true;
        for (const fn of mpy.waiters.splice(0)) fn();
      }
    } else if (mpy.rawExecPending && mpy.tail.includes("\x04\x04>")) {
      // Script finished cleanly in Raw-REPL — return straight to friendly `>>>` prompt.
      mpy.rawExecPending = false;
      cluster.get(e.boardId)?.uartWrite(mpy.uart, new Uint8Array([CTRL_B]));
    }
  }
});
cluster.on("traffic", (ev) => traffic.add(ev, new Map(boardLabels().map((l) => [l.id, l.label]))));
cluster.on("pin", (e) => { logic.edge(e.pin, e.level, e.cycle, e.boardId); });
cluster.on("back", (e) => {
  logic.back(e.boardId);
  if (e.boardId !== activeInst().id) return;
  const b = cluster.get(e.boardId);
  if (b) say(t("Back at {0} ms", b.timeMs.toFixed(1)));
});
cluster.on("screen", (e) => {
  if (e.boardId === activeInst().id && display.show(e.screen)) {
    showTab("Display");
    showDock(true);
  }
});
const perf = {
  frames: 0,
  rafPaints: 0,
  renderMs: 0,
  benchUpdates: 0,
  benchCoalesced: 0,
  benchMs: 0,
  logicDraws: 0,
  logicMs: 0,
  paletteRenders: 0,
  layoutSyncs: 0,
  fullRebuilds: 0,
  currentFrameMs: 16,
  emaRafGapMs: 16.67,
  snapshot() {
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    return {
      frames: this.frames,
      rafPaints: this.rafPaints,
      measuredFps: this.emaRafGapMs > 0 ? Number((1000 / this.emaRafGapMs).toFixed(1)) : 0,
      targetFrameMs: this.currentFrameMs,
      avgRenderMs: this.rafPaints ? Number((this.renderMs / this.rafPaints).toFixed(3)) : 0,
      benchUpdates: this.benchUpdates,
      benchCoalesced: this.benchCoalesced,
      avgBenchMs: this.benchUpdates ? Number((this.benchMs / this.benchUpdates).toFixed(3)) : 0,
      logicDraws: this.logicDraws,
      avgLogicMs: this.logicDraws ? Number((this.logicMs / this.logicDraws).toFixed(3)) : 0,
      paletteRenders: this.paletteRenders,
      layoutSyncs: this.layoutSyncs,
      fullRebuilds: this.fullRebuilds,
      boards: cluster.boards.size,
      cores: navigator.hardwareConcurrency || 0,
      heapMB: mem ? Number((mem.usedJSHeapSize / 1e6).toFixed(1)) : null,
      heapLimitMB: mem ? Number((mem.jsHeapSizeLimit / 1e6).toFixed(1)) : null,
    };
  },
};
(window as unknown as { __lioslabPerf?: typeof perf }).__lioslabPerf = perf;

const FRAME_STEPS = [16, 24, 33] as const;
let stepIdx = 0;
let slowStreak = 0;
let fastStreak = 0;
let lastRafAt = 0;

function baseStepIdx(): number {
  const count = boardsOf(store.project).length;
  const cores = navigator.hardwareConcurrency || 4;
  return count >= 3 && cores <= 2 ? 1 : 0;
}

function applyFrameCadence(): void {
  const ms = document.hidden ? 66 : FRAME_STEPS[stepIdx];
  if (ms !== perf.currentFrameMs) {
    perf.currentFrameMs = ms;
    cluster.setFrameMs(ms);
  }
}

document.addEventListener("visibilitychange", () => {
  slowStreak = fastStreak = 0;
  lastRafAt = 0;
  applyFrameCadence();
});

function mergeBench(a: BenchUpdate, b: BenchUpdate): BenchUpdate {
  for (const [id, state] of Object.entries(b.shown)) a.shown[id] = a.shown[id] ? { ...a.shown[id], ...state } : { ...state };
  if (b.pixels.length) {
    const byKey = new Map(a.pixels.map((p) => [`${p.part}.${p.id}`, p]));
    for (const p of b.pixels) byKey.set(`${p.part}.${p.id}`, p);
    a.pixels = [...byKey.values()];
  }
  for (const [id, w] of Object.entries(b.warnings)) a.warnings[id] = w;
  for (const [id, c] of Object.entries(b.controls)) a.controls[id] = a.controls[id] ? { ...a.controls[id], ...c } : { ...c };
  for (const [tKey, v] of Object.entries(b.volts)) a.volts[tKey] = v;
  if (b.amps) a.amps = { ...a.amps, ...b.amps };
  return a;
}

const pendingBench = new Map<string, BenchUpdate>();
let pendingUiForce = false;
let renderRaf = 0;
let lastBtnPaint = 0;

function flushRender(now: number): void {
  renderRaf = 0;
  const t0 = performance.now();
  const running = cluster.anyRunning;

  if (running && lastRafAt > 0) {
    const gap = now - lastRafAt;
    if (gap > 4 && gap < 250) perf.emaRafGapMs = perf.emaRafGapMs * 0.85 + gap * 0.15;
  }
  lastRafAt = running ? now : 0;

  if (pendingBench.size) {
    const bt0 = performance.now();
    const hideBench = stage.dataset.robot === "full";
    for (const u of pendingBench.values()) {
      if (!hideBench) view.apply(u);
      robotPanel?.applyBench(u);
      if (inside.open) inside.apply(u);
    }
    pendingBench.clear();
    inspector.tick(view.selection);
    perf.benchUpdates++;
    perf.benchMs += performance.now() - bt0;
  }

  const inst = activeInst();
  const b = cluster.get(inst.id);
  if (b) {
    robotPanel?.syncSimTime(b.timeMs);
    if (!logic.el.hidden) {
      const lt0 = performance.now();
      logic.draw();
      perf.logicDraws++;
      perf.logicMs += performance.now() - lt0;
    }
    if (pendingUiForce || !b.running || now - lastClockPaint >= 50) {
      lastClockPaint = now;
      if (b.timeMs < timeOriginMs) timeOriginMs = 0;
      const shownMs = simStopped ? 0 : Math.max(0, b.timeMs - timeOriginMs);
      clock.textContent = `${(shownMs / 1000).toFixed(3)} s${!simStopped && b.running && b.rate ? ` · ${b.rate >= 0.995 ? t("real time") : `${Math.round(b.rate * 100)}%`}` : ""}`;
      cpu.update();
      updateActiveDebugLine(b, inst.id);
    }
    if (pendingUiForce || !b.running || now - lastBtnPaint >= 120) {
      lastBtnPaint = now;
      refreshButtons();
    }
  } else if (pendingUiForce) {
    refreshButtons();
  }
  pendingUiForce = false;

  const dt = performance.now() - t0;
  perf.rafPaints++;
  perf.renderMs += dt;

  // Adaptive FPS governor: keep 60 FPS unless this device genuinely drops frames.
  if (running && !document.hidden) {
    const stressed = dt > 11 || perf.emaRafGapMs > 24;
    if (stressed) {
      slowStreak++;
      fastStreak = 0;
      if (slowStreak >= 20 && stepIdx < FRAME_STEPS.length - 1) {
        stepIdx++;
        slowStreak = 0;
        applyFrameCadence();
      }
    } else if (dt < 5 && perf.emaRafGapMs < 20) {
      fastStreak++;
      slowStreak = 0;
      const floor = baseStepIdx();
      if (fastStreak >= 60 && stepIdx > floor) {
        stepIdx--;
        fastStreak = 0;
        applyFrameCadence();
      }
    }
  }
}

function scheduleRender(forceUi = false): void {
  if (forceUi) pendingUiForce = true;
  if (document.hidden && !forceUi) return;
  if (!renderRaf) renderRaf = requestAnimationFrame(flushRender);
}

cluster.on("bench", ({ boardId, update: u }) => {
  const b = cluster.get(boardId);
  for (const d of u.data) {
    const val = d.value as { files?: CardFile[]; pcmOut?: PcmChunk } | null;
    const files = val?.files;
    if (files && b && cards.name(d.part)) void cards.save(d.part, files);
    if (val?.pcmOut && b?.running) pcmOut.play(d.part, val.pcmOut);
  }
  for (const [id, x] of Object.entries(u.tones)) tone(id, b?.running ? x.hz : 0, x.volume);
  for (const l of u.logs) log.add(`${l.part}: ${tl(l.text)}`);
  const prev = pendingBench.get(boardId);
  if (prev) {
    mergeBench(prev, u);
    perf.benchCoalesced++;
  } else {
    pendingBench.set(boardId, {
      shown: { ...u.shown },
      pixels: [...u.pixels],
      warnings: { ...u.warnings },
      controls: { ...u.controls },
      volts: { ...u.volts },
      amps: u.amps ? { ...u.amps } : {},
      tones: {},
      logs: [],
      data: [],
    });
  }
  scheduleRender();
});
cluster.on("stop", ({ boardId, code: s }) => {
  const lbl = boardLabels().find((l) => l.id === boardId)?.label;
  const msg = s === Stop.Breakpoint ? "Stopped at a breakpoint" : s === Stop.Lockup ? "The CPU locked up" : "Stopped by the firmware";
  say(boardsOf(store.project).length > 1 && lbl ? `${lbl}: ${msg}` : msg);
});
cluster.on("error", ({ boardId, message }) => {
  say(message, true);
  crashWatcher.reportEngineError(boardId || activeInst().id, message);
});
cluster.on("hang", ({ boardId }) => {
  const b = cluster.get(boardId);
  const on = store.project.customParts.filter((d) => codeOf(d).some((c) => !hung.has(c)));
  for (const d of on) for (const c of codeOf(d)) hung.add(c);
  void restart(!!b?.running && on.length > 0, on.length
    ? t("The simulator hung, probably in an endless loop. The code of {0} is switched off until it is edited.", on.map((d) => `"${d.name}"`).join(", "))
    : t("The simulator hung and was restarted."));
});
let lastAnyRunning = false;
cluster.on("frame", ({ boardId }) => {
  perf.frames++;
  const anyOn = cluster.anyRunning;
  const runChanged = anyOn !== lastAnyRunning;
  lastAnyRunning = anyOn;
  if (boardId !== activeInst().id) {
    if (runChanged) scheduleRender(true);
    return;
  }
  scheduleRender(runChanged);
});

async function startBoard(): Promise<void> {
  const gen = ++generation;
  isStarting = true;
  const run = (async () => {
    const list = boardsOf(store.project);
    if (!list.some((b) => b.id === activeBoardId)) activeBoardId = list[0].id;
    for (const id of [...loadedBoards]) if (!list.some((b) => b.id === id)) loadedBoards.delete(id);
    for (const id of [...firmwares.keys()]) if (!list.some((b) => b.id === id)) firmwares.delete(id);

    silence();
    view.clearLive();
    view.controls.clear();
    display.show(null);
    syncActiveUi();
    say(t("Starting…"));
    try {
      const compact = window.matchMedia("(max-width: 900px)").matches;
      const history = !(list.length > 1 && compact);
      cluster.setSpeed(Number(speedPick.value));
      await cluster.sync(store.project, {
        assets: ASSETS,
        history,
        transformProject: (p) => ({ ...p, customParts: p.customParts.map((d) => withoutCode(d, hung)) }),
      });
      if (gen !== generation) return;
      for (const inst of list) {
        const b = cluster.get(inst.id);
        if (!b) continue;
        b.setWifi(net.currentWifi());
        for (const p of store.project.parts) if (p.type === "sdcard") void fillCard(b, p.id);
        if (inst.board === NO_BOARD.id) {
          await idle(b, inst.id);
        } else {
          const fw = firmwares.get(inst.id);
          if (fw) await load(fw.name, fw.bytes, false, fw.made ? fw.ran : undefined, inst.id);
        }
      }
      syncActiveUi();
      const pi = chipOf(BOARDS[activeInst().board]).family === "bcm";
      say(pi ? "Load firmware or pick an example" : "");
    } catch (err) {
      say(err instanceof Error ? err.message : String(err), true);
    } finally {
      if (gen === generation) {
        isStarting = false;
        refreshButtons();
      }
    }
  })();
  starting = run;
  return run;
}

/** Code that may have hung the simulator. */
const hung = new Set<string>();
function sendProject(): void {
  cluster.applyProject(store.project, (p) => ({ ...p, customParts: p.customParts.map((d) => withoutCode(d, hung)) }));
  refreshBridges();
  for (const b of cluster.boards.values()) {
    for (const p of store.project.parts) if (p.type === "sdcard") void fillCard(b, p.id);
  }
  camInput.resendAll();
}

/** Sets sliders and switches of the parts that are still there back to where they were. Buttons let go. */
function restoreControls(kept: Map<string, number>): void {
  for (const [key, v] of kept) {
    const dot = key.indexOf(".");
    const [id, name] = [key.slice(0, dot), key.slice(dot + 1)];
    const inst = store.project.parts.find((p) => p.id === id);
    const c = inst && store.def(inst.type)?.controls?.find((x) => x.key === name);
    if (!c || c.type === "button" || v === c.default) continue;
    view.controls.set(key, v);
    cluster.setControl(id, name, v);
  }
}

/** Puts the files of a linked folder on a card, after the circuit was (re)built. */
async function fillCard(b: Board, id: string): Promise<void> {
  const files = await cards.files(id);
  if (files && store.project.parts.some((p) => p.id === id)) b.sendData(id, { files });
}

async function restart(run: boolean, why: string): Promise<void> {
  cluster.dispose();
  loadedBoards.clear();
  await startBoard();
  if (run && loadedBoards.size) {
    simStopped = false;
    timeOriginMs = 0;
    cluster.runAll(loadedBoards);
  }
  say(why, true);
}

/** Without a board, an idle CPU only keeps the time for the circuit. */
async function idle(b: Board, boardId: string): Promise<void> {
  await b.load(new TextEncoder().encode(IDLE_HEX));
  firmwares.delete(boardId);
  loadedBoards.add(boardId);
  say("");
  refreshButtons();
}

/** `edits`: those of the sketch it was made from; a file, when not given. */
async function load(name: string, bytes: Uint8Array, run = true, edits?: number, targetId = activeInst().id): Promise<void> {
  const b = cluster.get(targetId);
  if (!b) return;
  try {
    if (!/^micropython-/i.test(name)) micropythonReady.delete(targetId);
    const r = await b.load(bytes);
    const wasMade = edits !== undefined;
    firmwares.set(targetId, { name, bytes, made: wasMade, ran: edits ?? sketch.editsFor(targetId), symbols: r.symbols, lines: r.lines ?? [] });
    loadedBoards.add(targetId);
    logic.back(targetId);
    cluster.resyncGpio(targetId);
    applySourceBreakpoints(targetId);
    if (targetId === activeInst().id) {
      sketch.other(wasMade ? null : name);
      if (wasMade && app.dataset.view === "code") go("bench");
      cpu.setSymbols(r.symbols, r.lines ?? []);
      updateActiveDebugLine(b, targetId);
    }
    if (boardsOf(store.project).length <= 1) serial.clear();
    say(`${name}: ${(r.bytes / 1024).toFixed(1)} KB ${r.format.toUpperCase()}`);
    if (r.note) say(r.note, true);
    else if (wasMade) say("");
    if (run) {
      simStopped = false;
      timeOriginMs = 0;
      cluster.runAll(loadedBoards);
    }
    refreshButtons();
  } catch (err) {
    say(err instanceof Error ? err.message : String(err), true);
  }
}

async function loadFile(f: File): Promise<void> {
  fileInput.value = "";
  await load(f.name, new Uint8Array(await f.arrayBuffer()));
}

function insertCard(f: File): void {
  cardInput.value = "";
  const b = activeBoard();
  if (!b) return;
  serial.clear();
  b.insertCard(f);
  loadedBoards.add(activeInst().id);
  say(t("{0}: booting from the SD card", f.name));
  simStopped = false;
  timeOriginMs = 0;
  b.run();
  refreshButtons();
}

async function loadMultiPreset(id: string): Promise<void> {
  const preset = MULTI_BOARD_PRESETS.find((p) => p.id === id);
  if (!preset) return;
  const had = store.project.parts.length || boardsOf(store.project).length > 1;
  if (had && !await confirmDialog({ title: t("Replace circuit"), message: t("Replace what is on the bench with this example's circuit? Undo brings it back."), confirmLabel: t("Replace") })) return;
  silence();
  cluster.dispose();
  firmwares.clear();
  loadedBoards.clear();
  serial.clear();
  traffic.clear();
  logic.clearTraces();
  view.select(null);
  sketch.resetSessions();
  const list = boardsOf(preset.project);
  activeBoardId = list[0].id;
  for (const inst of list) {
    const files = preset.filesByBoard[inst.id];
    if (files) {
      store.saveFiles(store.fileKey(inst.id, inst.board), files);
      sketch.bumpEdits(inst.id);
    }
  }
  activeShare = null;
  renderShareCard();
  store.replace(structuredClone(preset.project));
  view.fit();
  showTab("Traffic");
  showDock(true);
  await starting;
  say(t("Loaded {0}. Press Run All to compile & start.", preset.name));
}

async function loadRobotPreset(id: string): Promise<void> {
  const preset = ROBOT_PRESETS.find((p) => p.id === id);
  if (!preset) return;
  const had = store.project.parts.length || boardsOf(store.project).length > 1;
  if (had && !await confirmDialog({ title: t("Replace circuit"), message: t("Replace what is on the bench with this example's circuit? Undo brings it back."), confirmLabel: t("Replace") })) return;
  silence();
  cluster.dispose();
  firmwares.clear();
  loadedBoards.clear();
  serial.clear();
  traffic.clear();
  logic.clearTraces();
  view.select(null);
  sketch.resetSessions();
  activeBoardId = "board";
  store.saveFiles(store.fileKey("board", preset.project.board), preset.files);
  sketch.bumpEdits("board");
  activeShare = null;
  renderShareCard();
  store.replace(structuredClone(preset.project));
  await openRobot3d("split", true);
  view.fit();
  await starting;
  say(t("Loaded {0}. Press Run to compile & drive.", preset.name));
}

async function loadDemo(file: string): Promise<void> {
  demoPick.value = "";
  if (!file) return;
  showMore(false);
  go("bench");
  if (file.startsWith("robot:")) return loadRobotPreset(file.slice("robot:".length));
  if (file.startsWith("preset:")) return loadMultiPreset(file.slice("preset:".length));
  if (file.startsWith("micropython:")) {
    await starting;
    const kind = file.slice("micropython:".length);
    const target = activeInst();
    const isPico = target.board === "pico";
    const sdaPin = isPico ? "GP4" : "IO21";
    const sclPin = isPico ? "GP5" : "IO22";
    const i2cInit = isPico ? "I2C(0, scl=Pin(5), sda=Pin(4))" : "I2C(0, scl=Pin(22), sda=Pin(21))";
    let source = PYTHON_TEMPLATES[target.board] ?? PYTHON_TEMPLATES.esp32;

    const loadCircuit = (parts: Project["parts"], wires: Project["wires"]) => {
      silence();
      cluster.dispose();
      firmwares.clear();
      loadedBoards.clear();
      serial.clear();
      traffic.clear();
      logic.clearTraces();
      view.select(null);
      store.replace({ version: 1, board: target.board, boardPos: { x: 40, y: 40 }, parts, wires, customParts: [] });
      view.fit();
    };

    if (kind === "cyd-lvgl") {
      source = `import lvgl as lv
import lvgl_display
from machine import Pin, PWM
import time

disp, indev = lvgl_display.cyd()
led_r = Pin(4, Pin.OUT, value=1)   # active-LOW
led_g = Pin(16, Pin.OUT, value=1)
led_b = Pin(17, Pin.OUT, value=0)  # blue ON
spk = PWM(Pin(26), freq=880, duty_u16=0)

scr = lv.screen_active()
scr.set_style_bg_color(lv.color_hex(0x0f172a), 0)

title = lv.label(scr)
title.set_text("LiosLab CYD - LVGL 9.4")
title.set_style_text_color(lv.color_hex(0xfacc15), 0)
title.align(lv.ALIGN.TOP_MID, 0, 12)

clicks = [0]
btn = lv.button(scr)
btn.set_size(150, 50)
btn.align(lv.ALIGN.CENTER, -70, -10)
btn_lbl = lv.label(btn)
btn_lbl.set_text("Tap: 0")
btn_lbl.center()

def on_btn(e):
    clicks[0] += 1
    btn_lbl.set_text("Tap: {}".format(clicks[0]))
    spk.freq(880); spk.duty_u16(32768); time.sleep_ms(40); spk.duty_u16(0)
    print("LVGL Button clicked:", clicks[0])

btn.add_event_cb(on_btn, lv.EVENT.CLICKED, None)

sw = lv.switch(scr)
sw.align(lv.ALIGN.CENTER, 80, -10)
def on_sw(e):
    on = sw.has_state(lv.STATE.CHECKED)
    led_g.value(0 if on else 1)
    led_b.value(1 if on else 0)
    print("RGB Green:", on)
sw.add_event_cb(on_sw, lv.EVENT.VALUE_CHANGED, None)

slider = lv.slider(scr)
slider.set_width(240)
slider.set_value(50, False)
slider.align(lv.ALIGN.BOTTOM_MID, 0, -28)
val_lbl = lv.label(scr)
val_lbl.set_text("Slider: 50%")
val_lbl.set_style_text_color(lv.color_hex(0xe2e8f0), 0)
val_lbl.align(lv.ALIGN.BOTTOM_MID, 0, -52)
slider.add_event_cb(lambda e: val_lbl.set_text("Slider: {}%".format(slider.get_value())), lv.EVENT.VALUE_CHANGED, None)

print("CYD LVGL 9.4 ready — tap button, switch, or slider!")
lvgl_display.loop()
`;
    } else if (kind === "st7789-lvgl") {
      const pins = target.board === "esp32c3"
        ? { sck: "IO4", mosi: "IO6", dc: "IO2", rst: "IO3", cs: "IO7", spiCode: "SPI(1, baudrate=20000000, sck=Pin(4), mosi=Pin(6), miso=Pin(5))", dcNum: 2, rstNum: 3, csNum: 7 }
        : target.board === "esp32s3"
          ? { sck: "IO12", mosi: "IO11", dc: "IO4", rst: "IO5", cs: "IO10", spiCode: "SPI(1, baudrate=20000000, sck=Pin(12), mosi=Pin(11), miso=Pin(13))", dcNum: 4, rstNum: 5, csNum: 10 }
          : isPico
            ? { sck: "GP18", mosi: "GP19", dc: "GP16", rst: "GP20", cs: "GP17", spiCode: "SPI(0, baudrate=20000000, sck=Pin(18), mosi=Pin(19), miso=Pin(16))", dcNum: 21, rstNum: 20, csNum: 17 }
            : { sck: "IO18", mosi: "IO23", dc: "IO2", rst: "IO4", cs: "IO5", spiCode: "SPI(1, baudrate=20000000, sck=Pin(18), mosi=Pin(23), miso=Pin(19))", dcNum: 2, rstNum: 4, csNum: 5 };
      const dcPinName = isPico ? "GP21" : pins.dc;
      loadCircuit(
        [{ id: "tft1", type: "st7789", x: 240, y: 40 }],
        [
          { from: "board.3V3", to: "tft1.VCC", color: "#e5484d" },
          { from: "board.GND", to: "tft1.GND", color: "#555" },
          { from: `board.${pins.sck}`, to: "tft1.SCK", color: "#eab308" },
          { from: `board.${pins.mosi}`, to: "tft1.SDA", color: "#22c55e" },
          { from: `board.${dcPinName}`, to: "tft1.DC", color: "#3b82f6" },
          { from: `board.${pins.rst}`, to: "tft1.RST", color: "#a855f7" },
          { from: `board.${pins.cs}`, to: "tft1.CS", color: "#f97316" },
          { from: "board.3V3", to: "tft1.BL", color: "#e5484d" },
        ],
      );
      source = `import lvgl as lv
import lvgl_display
from machine import Pin, SPI

spi = ${pins.spiCode}
disp = lvgl_display.st7789(spi, dc=Pin(${pins.dcNum}), cs=Pin(${pins.csNum}), rst=Pin(${pins.rstNum}))

scr = lv.screen_active()
scr.set_style_bg_color(lv.color_hex(0x0b1120), 0)
arc = lv.arc(scr)
arc.set_size(140, 140)
arc.set_value(72)
arc.center()
lbl = lv.label(scr)
lbl.set_text("72%")
lbl.set_style_text_color(lv.color_hex(0x38bdf8), 0)
lbl.center()
title = lv.label(scr)
title.set_text("ST7789 LVGL 9")
title.set_style_text_color(lv.color_hex(0xf8fafc), 0)
title.align(lv.ALIGN.TOP_MID, 0, 10)
lvgl_display.step(30)
print("ST7789 LVGL 9 rendered!")
lvgl_display.loop()
`;
    } else if (kind === "oled-lvgl") {
      const sda = target.board === "esp32c3" ? "IO8" : target.board === "esp32s3" ? "IO8" : sdaPin;
      const scl = target.board === "esp32c3" ? "IO9" : target.board === "esp32s3" ? "IO9" : sclPin;
      const i2cLine = target.board === "esp32c3" || target.board === "esp32s3"
        ? "I2C(0, scl=Pin(9), sda=Pin(8))"
        : i2cInit;
      loadCircuit(
        [{ id: "oled1", type: "ssd1306", x: 240, y: 60 }],
        [
          { from: "board.3V3", to: "oled1.VCC", color: "#e5484d" },
          { from: "board.GND", to: "oled1.GND", color: "#555" },
          { from: `board.${sda}`, to: "oled1.SDA", color: "#22c55e" },
          { from: `board.${scl}`, to: "oled1.SCL", color: "#3b82f6" },
        ],
      );
      source = `import lvgl as lv
import lvgl_display
from machine import Pin, I2C
import time

i2c = ${i2cLine}
disp = lvgl_display.ssd1306(i2c)

scr = lv.screen_active()
scr.set_style_bg_color(lv.color_hex(0x000000), 0)
lbl = lv.label(scr)
lbl.set_text("LVGL OLED")
lbl.set_style_text_color(lv.color_hex(0xffffff), 0)
lbl.align(lv.ALIGN.TOP_MID, 0, 6)
bar = lv.bar(scr)
bar.set_size(104, 14)
bar.align(lv.ALIGN.BOTTOM_MID, 0, -12)
bar.set_value(0, False)

v = 0
while True:
    v = (v + 10) % 110
    bar.set_value(v, False)
    lvgl_display.step(30)
    time.sleep_ms(300)
`;
    } else if (kind === "cyd-ui") {
      source = `from machine import Pin, SPI, SoftSPI, PWM
import time
from ili9341 import Display, color565
from xpt2046 import Touch

r, g, b = Pin(4, Pin.OUT, value=1), Pin(16, Pin.OUT, value=1), Pin(17, Pin.OUT, value=1)
spk = PWM(Pin(26), freq=1000, duty_u16=0)
spi = SPI(1, baudrate=20000000, sck=Pin(14), mosi=Pin(13), miso=Pin(12))
tft = Display(spi, dc=Pin(2), cs=Pin(15), bl=Pin(21))
tspi = SoftSPI(baudrate=1000000, sck=Pin(25), mosi=Pin(32), miso=Pin(39))
touch = Touch(tspi, cs=Pin(33), int_pin=Pin(36))

def beep(hz):
    spk.freq(hz); spk.duty_u16(32768); time.sleep_ms(60); spk.duty_u16(0)

tft.fill(color565(12, 18, 30))
tft.text("CYD TOUCH PAD", 44, 14, color565(255, 220, 60), scale=2)
btns = [
    ("RED", 16, 70, 90, 80, color565(220, 50, 50), (0, 1, 1), 523),
    ("GRN", 115, 70, 90, 80, color565(40, 185, 85), (1, 0, 1), 659),
    ("BLU", 214, 70, 90, 80, color565(50, 120, 235), (1, 1, 0), 784),
]
for name, x, y, w, h, col, _, _ in btns:
    tft.fill_rect(x, y, w, h, col)
    tft.text(name, x + 22, y + 32, 0xFFFF, scale=2)
print("Tap RED / GRN / BLU on screen!")

while True:
    pt = touch.get_touch()
    if pt:
        x, y = pt
        for name, bx, by, bw, bh, _, rgb, hz in btns:
            if bx <= x <= bx + bw and by <= y <= by + bh:
                r.value(rgb[0]); g.value(rgb[1]); b.value(rgb[2])
                beep(hz)
                print("Button:", name, pt)
        time.sleep_ms(180)
    time.sleep_ms(30)
`;
    } else if (kind === "oled-bme280") {
      loadCircuit(
        [
          { id: "oled1", type: "ssd1306", x: 240, y: 40 },
          { id: "bme1", type: "bme280", x: 240, y: 200 },
        ],
        [
          { from: "board.3V3", to: "oled1.VCC", color: "#e5484d" },
          { from: "board.GND", to: "oled1.GND", color: "#555" },
          { from: `board.${sdaPin}`, to: "oled1.SDA", color: "#22c55e" },
          { from: `board.${sclPin}`, to: "oled1.SCL", color: "#3b82f6" },
          { from: "board.3V3", to: "bme1.VCC", color: "#e5484d" },
          { from: "board.GND", to: "bme1.GND", color: "#555" },
          { from: `board.${sdaPin}`, to: "bme1.SDA", color: "#22c55e" },
          { from: `board.${sclPin}`, to: "bme1.SCL", color: "#3b82f6" },
        ],
      );
      source = `from machine import Pin, I2C
import time
from ssd1306 import SSD1306_I2C
from bme280 import BME280

i2c = ${i2cInit}
oled = SSD1306_I2C(128, 64, i2c)
bme = BME280(i2c)

while True:
    t, p, h = bme.values
    oled.fill(0)
    oled.text("BME280 Weather", 6, 4)
    oled.text("Temp: " + t, 4, 22)
    oled.text("Hum : " + h, 4, 36)
    oled.text("Pres: " + p, 4, 50)
    oled.show()
    print("BME280:", t, h, p)
    time.sleep_ms(500)
`;
    } else if (kind === "max30102") {
      loadCircuit(
        [{ id: "ox1", type: "max30102", x: 240, y: 80 }],
        [
          { from: "board.3V3", to: "ox1.VIN", color: "#e5484d" },
          { from: "board.GND", to: "ox1.GND", color: "#555" },
          { from: `board.${sdaPin}`, to: "ox1.SDA", color: "#22c55e" },
          { from: `board.${sclPin}`, to: "ox1.SCL", color: "#3b82f6" },
        ],
      );
      source = `from machine import Pin, I2C
import time
from max30102 import MAX30102

i2c = ${i2cInit}
ox = MAX30102(i2c)
print("MAX30102 Part ID:", hex(ox.part_id()))

while True:
    red, ir = ox.read_fifo()
    print("RED:", red, "IR:", ir, "Temp:", ox.temperature())
    time.sleep_ms(200)
`;
    } else if (kind === "vl53l0x") {
      loadCircuit(
        [{ id: "tof1", type: "vl53l0x", x: 240, y: 80 }],
        [
          { from: "board.3V3", to: "tof1.VIN", color: "#e5484d" },
          { from: "board.GND", to: "tof1.GND", color: "#555" },
          { from: `board.${sdaPin}`, to: "tof1.SDA", color: "#22c55e" },
          { from: `board.${sclPin}`, to: "tof1.SCL", color: "#3b82f6" },
        ],
      );
      source = `from machine import Pin, I2C
import time
from vl53l0x import VL53L0X

i2c = ${i2cInit}
tof = VL53L0X(i2c)
print("VL53L0X Model ID:", hex(tof.model_id()))

while True:
    print("Distance:", tof.read(), "mm")
    time.sleep_ms(250)
`;
    }

    sketch.replaceFiles(target.id, target.board, store.fileKey(target.id, target.board), [{ name: "main.py", text: source }]);
    showTab("Serial");
    showDock(true);
    await runPythonOnBoard(target.id, source);
    return;
  }
  const cur = activeInst();
  if (file.startsWith("parts-")) {
    const p = partsTour(cur.board);
    if (p) {
      const had = store.project.parts.length || boardsOf(store.project).length > 1;
      if (had && !await confirmDialog({ title: t("Replace circuit"), message: t("Replace what is on the bench with this example's circuit? Undo brings it back."), confirmLabel: t("Replace") })) return;
      silence();
      cluster.dispose();
      firmwares.clear();
      loadedBoards.clear();
      serial.clear();
      traffic.clear();
      logic.clearTraces();
      view.select(null);
      sketch.resetSessions();
      activeBoardId = "board";
      activeShare = null;
      renderShareCard();
      store.replace(p);
      view.fit();
    }
  }
  await starting;
  const target = activeInst();
  const source = demoSourceFor(file);
  const edits = source !== null
    ? sketch.replaceFiles(target.id, target.board, store.fileKey(target.id, target.board), [{ name: MAIN, text: source }])
    : undefined;
  const res = await fetch(`${ASSETS}demos/${file}`);
  if (!res.ok) return say(t("cannot load {0}", file), true);
  await load(file, new Uint8Array(await res.arrayBuffer()), true, edits, target.id);
}

// ---- project ----

async function changeBoard(id: string): Promise<void> {
  const cur = activeInst();
  const wantMpy = id.startsWith("mpy:");
  const realBoard = wantMpy ? id.slice(4) : id;
  if (realBoard === cur.board) {
    if (wantMpy) {
      sketch.switchMode("py", false);
      await bootMicroPythonRepl(cur.id, realBoard);
    } else if (sketch.isPython) {
      sketch.switchMode("cpp", true);
    }
    return;
  }
  const hasWires = store.project.wires.some((w) => w.from.startsWith(`${cur.id}.`) || w.to.startsWith(`${cur.id}.`));
  if (hasWires && !await confirmDialog({ title: t("Change board"), message: t("Changing the board removes the wires that go to it. Undo brings them back."), confirmLabel: t("Change") })) {
    const mpyActive = sketch.isPython && Object.hasOwn(MICROPYTHON_RUNTIMES, cur.board);
    boardPick.value = mpyActive ? `mpy:${cur.board}` : cur.board;
    return;
  }
  firmwares.delete(cur.id);
  loadedBoards.delete(cur.id);
  micropythonReady.delete(cur.id);
  logic.back(cur.id);
  sketch.invalidateBoard(cur.id);
  store.setBoardType(cur.id, realBoard);
  if (wantMpy) {
    await starting;
    sketch.switchMode("py", false);
    await bootMicroPythonRepl(cur.id, realBoard);
  }
}

async function newProject(): Promise<void> {
  if ((store.project.parts.length || boardsOf(store.project).length > 1) && !await confirmDialog({ title: t("New project"), message: t("Clear the bench? Undo brings it back."), confirmLabel: t("Clear"), danger: true })) return;
  const boardType = activeInst().board;
  silence();
  cluster.dispose();
  firmwares.clear();
  loadedBoards.clear();
  serial.clear();
  traffic.clear();
  logic.clearTraces();
  view.select(null);
  sketch.resetSessions();
  activeBoardId = "board";
  activeShare = null;
  renderShareCard();
  store.saveFiles(store.fileKey("board", boardType), [{ name: MAIN, text: BLINK }]);
  sketch.bumpEdits("board");
  store.replace(emptyProject(boardType));
}

function buildProjectPayload(meta?: { title?: string; description?: string }): Record<string, unknown> {
  const list = boardsOf(store.project);
  const filesByBoard: Record<string, ReturnType<typeof store.files>> = {};
  for (const inst of list) {
    const f = store.files(store.fileKey(inst.id, inst.board));
    if (f) filesByBoard[inst.id] = f;
  }
  return {
    ...(meta?.title ? { title: meta.title } : {}),
    ...(meta?.description ? { description: meta.description } : {}),
    ...store.project,
    files: store.files(store.fileKey(list[0].id, list[0].board)) ?? undefined,
    ...(list.length > 1 ? { filesByBoard } : {}),
  };
}

function defaultProjectTitle(): string {
  const list = boardsOf(store.project);
  const names = list.map((b) => BOARDS[b.board]?.name.replace(/^Arduino /, "") ?? b.board);
  return names.length > 1 ? `${names.join(" + ")} project` : `${names[0] ?? "lioslab"} project`;
}

function openShareDialog(tab: "link" | "json" | "stats" = "link"): void {
  showMore(false);
  shareDialog.open(
    {
      title: activeShare?.title || defaultProjectTitle(),
      description: activeShare?.description || "",
      payload: buildProjectPayload(),
    },
    activeShare,
    tab,
  );
}

function saveProject(title?: string, description?: string): void {
  const payload = buildProjectPayload({
    title: title ?? activeShare?.title,
    description: description ?? activeShare?.description,
  });
  const slug = (title || activeShare?.title || store.project.board).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || store.project.board;
  const a = h("a", { href: URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" })), download: `${slug}.lioslab.json` });
  a.click();
  URL.revokeObjectURL(a.href);
}

async function applyProjectPayload(
  raw: Record<string, unknown>,
  opts: { confirmReplaceSketch?: boolean; meta?: ActiveShareMeta | null } = {},
): Promise<boolean> {
  const p = parseProject(raw);
  const list = boardsOf(p);
  const files = raw.files === undefined ? null : parseFiles(raw.files);
  const had = store.files(store.fileKey(list[0].id, list[0].board));
  if (p.customParts.some((d) => codeOf(d).length) && !await confirmDialog({ title: t("Custom part code"), message: t("This project contains custom parts with code that will run in this page's simulator. Open it only if you trust where it came from."), confirmLabel: t("Open") })) return false;
  if (opts.confirmReplaceSketch !== false && files && had && JSON.stringify(files) !== JSON.stringify(had) && !await confirmDialog({ title: t("Replace sketch"), message: t("This project brings a sketch that replaces the one you have for {0}. Undo does not bring that back.", BOARDS[p.board].name), confirmLabel: t("Replace") })) return false;
  silence();
  cluster.dispose();
  firmwares.clear();
  loadedBoards.clear();
  serial.clear();
  traffic.clear();
  logic.clearTraces();
  view.select(null);
  sketch.resetSessions();
  activeBoardId = list[0].id;
  if (files) {
    store.saveFiles(store.fileKey(list[0].id, list[0].board), files);
    sketch.bumpEdits(list[0].id);
  }
  if (raw.filesByBoard && typeof raw.filesByBoard === "object") {
    const map = raw.filesByBoard as Record<string, unknown>;
    for (const inst of list) {
      const bf = map[inst.id];
      if (bf !== undefined) {
        const parsed = parseFiles(bf);
        if (parsed) {
          store.saveFiles(store.fileKey(inst.id, inst.board), parsed);
          sketch.bumpEdits(inst.id);
        }
      }
    }
  }
  activeShare = opts.meta ?? null;
  renderShareCard();
  store.replace(p);
  if (p.robot) void openRobot3d("split", true);
  view.fit();
  await starting;
  return true;
}

async function openProject(f: File): Promise<void> {
  projectInput.value = "";
  try {
    const raw = JSON.parse(await f.text()) as Record<string, unknown>;
    const title = typeof raw.title === "string" ? raw.title : "";
    const description = typeof raw.description === "string" ? raw.description : "";
    const payload = (raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload))
      ? raw.payload as Record<string, unknown>
      : raw;
    await applyProjectPayload(payload, {
      confirmReplaceSketch: true,
      meta: title || description ? { title, description } : null,
    });
  } catch (err) {
    say(err instanceof Error ? err.message : String(err), true);
  }
}

async function loadSharedId(id: string, updateUrl = false): Promise<boolean> {
  say(t("Loading shared project…"));
  try {
    const res = await fetch(`/api/share/${encodeURIComponent(id)}`);
    if (!res.ok) {
      say(t("Could not load shared project."), true);
      return false;
    }
    const data = await res.json() as {
      id: string;
      url: string;
      stats: { title: string; description: string; views: number; createdAt: number };
      payload: Record<string, unknown>;
    };
    const meta: ActiveShareMeta = {
      id: data.id,
      url: data.url,
      title: data.stats.title,
      description: data.stats.description,
      views: data.stats.views,
      createdAt: data.stats.createdAt,
    };
    const loaded = await applyProjectPayload(data.payload, { confirmReplaceSketch: false, meta });
    if (!loaded) {
      say("");
      return false;
    }
    if (updateUrl) history.replaceState(null, "", `/s/${encodeURIComponent(data.id)}`);
    document.title = `${meta.title} — ${LEARN ? "lioslab learn" : LAB ? "lioslab lab" : "lioslab"}`;
    say("");
    return true;
  } catch (err) {
    say(err instanceof Error ? err.message : t("Could not load shared project."), true);
    return false;
  }
}

async function loadSharedFromUrl(): Promise<void> {
  const pathMatch = /^\/s\/([a-z0-9]{6,24})\/?$/i.exec(location.pathname);
  const queryId = new URLSearchParams(location.search).get("s");
  const shareId = pathMatch?.[1] || (queryId && /^[a-z0-9]{6,24}$/i.test(queryId) ? queryId : null);
  if (shareId) {
    const ok = await loadSharedId(shareId.toLowerCase(), false);
    if (!ok) void startBoard();
    return;
  }
  if (location.hash.startsWith("#p=")) {
    try {
      const decoded = await decodeShareHash(location.hash.slice(3)) as Record<string, unknown>;
      const title = typeof decoded?.title === "string" ? decoded.title : "";
      const description = typeof decoded?.description === "string" ? decoded.description : "";
      const payload = (decoded?.payload && typeof decoded.payload === "object" && !Array.isArray(decoded.payload))
        ? decoded.payload as Record<string, unknown>
        : decoded;
      const meta: ActiveShareMeta | null = title || description
        ? { title: title || t("Shared project"), description, url: location.href }
        : null;
      const ok = await applyProjectPayload(payload, { confirmReplaceSketch: false, meta });
      if (!ok) void startBoard();
      return;
    } catch (err) {
      say(err instanceof Error ? err.message : t("Could not load shared project."), true);
    }
  }
  const qs = new URLSearchParams(location.search);
  const reqDemo = qs.get("demo")?.trim() || "";
  const reqBoard = qs.get("board")?.trim() || "";
  if (reqDemo || reqBoard) {
    const wantMpy = reqBoard.startsWith("mpy:");
    const realBoard = wantMpy ? reqBoard.slice(4) : reqBoard;
    if (realBoard && Object.hasOwn(BOARDS, realBoard) && realBoard !== "none") {
      activeBoardId = "board";
      activeShare = null;
      renderShareCard();
      store.replace(emptyProject(realBoard));
      boardPick.value = wantMpy ? `mpy:${realBoard}` : realBoard;
    }
    history.replaceState(null, "", location.pathname);
    await startBoard();
    if (reqDemo) {
      await loadDemo(reqDemo);
    } else if (wantMpy && Object.hasOwn(MICROPYTHON_RUNTIMES, realBoard)) {
      sketch.switchMode("py", false);
      await bootMicroPythonRepl("board", realBoard);
    }
    return;
  }
  void startBoard();
}

shareDialog.onLoadJson = async (raw, meta) => {
  await applyProjectPayload(raw, { confirmReplaceSketch: true, meta: meta ?? null });
};
shareDialog.onOpenShareId = async (id) => {
  await loadSharedId(id, true);
};
shareDialog.onImportFile = () => projectInput.click();
shareDialog.onDownloadJson = (title, description) => saveProject(title, description);
shareDialog.onShared = (meta) => {
  activeShare = meta;
  renderShareCard();
  if (meta.id) history.replaceState(null, "", `/s/${encodeURIComponent(meta.id)}`);
};

view.onSelect = (s) => {
  if (s?.kind === "board" && s.id && s.id !== activeBoardId) selectActiveBoard(s.id);
  inspector.render(s);
};
// Anchored floating tooltip never claims a permanent right-hand column on the stage.
view.covered = () => 0;
view.topInset = () => {
  const hintH = !hint.hidden ? hint.getBoundingClientRect().height + 16 : 0;
  const shareH = !shareCard.hidden ? shareCard.getBoundingClientRect().height + 16 : 0;
  return Math.max(hintH, shareH);
};
view.bottomInset = () => (window.innerWidth <= 900 ? 64 : 52);
view.onControl = (part, key, value) => cluster.setControl(part, key, value);
inspector.onEditPart = (def) => editor.open(def);
inspector.onOpenChip = (id, def, what) => (what === "inside" ? inside.show(id, def, { volts: view.volts, warnings: view.warnings }) : designer.open(def, "data"));
inspector.onMakeChip = (ids) => makeChip.open(ids);
makeChip.onMade = (def, id, open) => {
  renderPalette();
  if (id) view.select({ kind: "part", id });
  if (open) designer.open(def);
  else say(t("{0} is in My ICs.", def.name));
};
designer.onSaved = (def) => {
  renderPalette();
  say(t("{0} is in My ICs.", def.name));
};
editor.onSaved = (def) => {
  renderPalette();
  if (!store.project.parts.some((p) => p.type === def.type)) {
    const at = view.freeSpot(def);
    view.select({ kind: "part", id: store.addPart(def, at.x, at.y) });
  }
};

store.onChange((what) => {
  sketch.refreshDiagramView();
  sketch.refreshSceneView();
  const partIds = new Set(store.project.parts.map((p) => p.id));
  mic.retain(partIds);
  pcmMic.retain(partIds);
  pcmOut.retain(partIds);
  const camIds = new Set(partIds);
  for (const inst of boardsOf(store.project)) {
    for (const f of BOARDS[inst.board]?.fixed ?? []) {
      camIds.add(inst.id === "board" ? f.part.id : `${inst.id}/${f.part.id}`);
    }
  }
  camInput.retain(camIds);
  if (view.selection?.kind === "part") {
    const id = view.selection.id;
    if (!store.project.parts.some((p) => p.id === id)) view.selection = null;
  }
  for (const id of view.group) if (!store.project.parts.some((p) => p.id === id)) view.group.delete(id);
  if (view.selection?.kind === "group" && !view.group.size) view.selection = null;
  if (view.selection?.kind === "wire" && !store.project.wires[view.selection.index]) view.selection = null;
  if (what === "board") {
    const keepIds = new Set(boardsOf(store.project).map((b) => b.id));
    sketch.retainBoards(keepIds);
    perf.fullRebuilds++;
    view.rebuild();
    view.fit();
    robotPanel?.clearLive();
    if (!robotSelfEditing) robotPanel?.syncFromProject(false);
    void startBoard();
  } else if (what === "circuit") {
    // The circuit is built again; sliders and switches keep where they were set.
    const kept = new Map(view.controls);
    view.clearLive();
    view.controls.clear();
    robotPanel?.clearLive();
    if (!robotSelfEditing) robotPanel?.syncFromProject(false);
    silence();
    perf.fullRebuilds++;
    view.rebuild();
    if (!cluster.boards.size || cluster.needsResync(store.project)) {
      void startBoard();
    } else {
      sendProject();
      restoreControls(kept);
    }
  } else {
    perf.layoutSyncs++;
    view.syncLayout();
    if (!robotSelfEditing) robotPanel?.syncFromProject(false);
  }
  inspector.render(view.selection);
  renderPalette();
  showHint();
  refreshButtons();
});

/** Keys held down for a part, and what to let go of. */
const held = new Map<string, [string, string][]>();
function pressKey(ev: KeyboardEvent): boolean {
  const key = ev.key.toLowerCase();
  if (held.has(key)) return true;
  const hits: [string, string][] = [];
  for (const inst of store.project.parts) {
    const def = store.def(inst.type);
    for (const c of def?.controls ?? []) {
      if (!def || !c.hotkey || c.type === "slider") continue;
      const props = propsOf(def, inst);
      const want = c.hotkey.replace(/\{\{(\w+)\}\}/g, (_, k) => String(props[k] ?? "")).trim().toLowerCase();
      if (!want || (want === "space" ? " " : want) !== key) continue;
      if (c.type === "toggle") view.control(inst.id, c.key, (view.controls.get(`${inst.id}.${c.key}`) ?? c.default) ? 0 : 1);
      else {
        view.control(inst.id, c.key, 1);
        hits.push([inst.id, c.key]);
      }
      held.set(key, hits);
    }
  }
  return held.has(key);
}
function releaseKey(key: string): void {
  for (const [id, control] of held.get(key) ?? []) view.control(id, control, 0);
  held.delete(key);
}
window.addEventListener("keyup", (ev) => releaseKey(ev.key.toLowerCase()));
window.addEventListener("blur", () => [...held.keys()].forEach(releaseKey));

window.addEventListener("keydown", (ev) => {
  const on = ev.target as HTMLElement;
  if (on.closest("input, textarea, select, lio-select, .lio-select-pop, .cm-editor, dialog[open]")) return;
  const mod = ev.ctrlKey || ev.metaKey;
  if (mod && ev.key.toLowerCase() === "z") {
    ev.preventDefault();
    if (cluster.anyRunning) {
      say("Pause the simulation to edit the circuit.");
      return;
    }
    if (ev.shiftKey) store.redo();
    else store.undo();
  } else if (mod && ev.key.toLowerCase() === "a") {
    ev.preventDefault();
    view.selectGroup(store.project.parts.map((p) => p.id));
  } else if (mod && ev.key.toLowerCase() === "c") {
    if (view.copySelection()) ev.preventDefault();
  } else if (mod && ev.key.toLowerCase() === "v") {
    if (view.pasteSelection()) ev.preventDefault();
  } else if (mod && ev.key.toLowerCase() === "d") {
    ev.preventDefault();
    view.duplicateSelection();
  } else if (mod) return;
  else if (pressKey(ev)) ev.preventDefault();
  else if (ev.key === "Delete" || ev.key === "Backspace") {
    ev.preventDefault();
    if (view.isWiring()) view.popWireWaypoint();
    else view.deleteSelection();
  } else if (ev.key === "r" || ev.key === "R") {
    if (view.isWiring()) view.flipWireCorner();
    else view.rotateSelection();
  }
  else if (ev.key === "a" || ev.key === "A") {
    ev.preventDefault();
    showParts(app.dataset.parts === "off", true);
  } else if (ev.key === "f" || ev.key === "F") view.fit();
  else if (ev.key === "Escape") {
    view.cancelWire();
    view.select(null);
    if (FLOATING_PARTS && app.dataset.parts === "on") showParts(false);
  } else if (ev.key === " " && !on.closest("button, summary")) {
    ev.preventDefault();
    act();
  }
});

window.addEventListener("dragover", (ev) => ev.preventDefault());
window.addEventListener("drop", (ev) => {
  ev.preventDefault();
  const f = ev.dataTransfer?.files[0];
  if (!f) return;
  if (f.name.endsWith(".part.json")) LEARN || void editor.importFile(f).catch((err) => say(String(err.message ?? err), true));
  else if (f.name.endsWith(".json")) void openProject(f);
  else void loadFile(f);
});

inspector.render(null);
renderPalette();
showHint();
go("bench");
requestAnimationFrame(() => view.fit());
void loadSharedFromUrl();

// Workbench bridge for console debugging and standalone lab extensions (e.g. AI Copilot, Cloud Projects, PDF/BOM).
(window as unknown as { lioslab: unknown }).lioslab = {
  store,
  view,
  sketch,
  cluster,
  serial,
  log,
  get board() { return activeBoard(); },
  activeInst: () => activeInst(),
  diagnostics: () => ({
    running: cluster.anyRunning,
    timeMs: Math.round(activeBoard()?.timeMs ?? 0),
    serialTail: serial.snapshot(2500),
    logTail: log.snapshot(1200),
    trafficTail: traffic.snapshot(1200),
    lanNodes: assignLanNodes(boardsOf(store.project)),
    boardFiles: Object.fromEntries(
      boardsOf(store.project).map((bi) => {
        const key = store.fileKey(bi.id, bi.board);
        const files = bi.id === activeInst().id ? sketch.files() : (store.files(key) ?? []);
        return [bi.id, files.map((f) => f.name)];
      }),
    ),
    partWarnings: Object.fromEntries(view.warnings),
  }),
  buildProjectPayload: (meta?: { title?: string; description?: string }) => buildProjectPayload(meta),
  applyProjectPayload: (raw: Record<string, unknown>, opts?: { confirmReplaceSketch?: boolean }) => applyProjectPayload(raw, opts),
  projectMenu: project.querySelector<HTMLElement>(".menu"),
  noteEl: note,
  statusEl: status,
  canvasSvg: () => stage.querySelector<SVGSVGElement>("svg"),
  pause: () => {
    if (cluster.anyRunning) {
      cluster.pauseAll();
      silence();
      refreshButtons();
    }
  },
  robot3d: {
    open: (layout: "split" | "full" = "split") => openRobot3d(layout, false),
    openTsx: async () => {
      await openRobot3d("split", false);
      sketch.openSceneTsx();
    },
    close: () => closeRobot3d(),
    reset: () => robotPanel?.resetPose(),
    stats: () => robotPanel?.stats() ?? null,
    autoBuild: async () => {
      const panel = await openRobot3d("split", false);
      panel.autoBuildFromBench();
    },
    getScene: () => robotPanel?.getScene() ?? store.project.robot ?? defaultRobotScene("obstacle"),
    setCode: async (code: string, title?: string) => {
      const panel = await openRobot3d("split", false);
      return panel.setCode(code, title, true);
    },
    setScene: async (raw: unknown) => {
      const panel = await openRobot3d("split", false);
      return panel.setCustomScene(raw, true);
    },
  },
  stop: () => stopBoards(),
  restart: () => restartBoards(),
  applyCircuit: async (action: {
    board?: string;
    boards?: { id: string; board: string; label?: string; x?: number; y?: number; rotate?: number; net?: { hostname?: string; ip?: string } }[];
    replace?: boolean;
    parts: { id: string; type: string; x: number; y: number; rotate?: number; props?: Record<string, unknown>; feed?: Feed }[];
    wires: { from: string; to: string; color?: string }[];
    links?: VirtualLink[];
  }): Promise<boolean> => {
    // Pause live simulation so circuit edits apply safely without running stale firmware on new wiring.
    if (cluster.anyRunning) {
      cluster.pauseAll();
      silence();
      refreshButtons();
    }
    const validBoards: BoardInstance[] = [];
    const seenBoardIds = new Set<string>();
    for (const raw of action.boards ?? []) {
      if (!raw || !Object.hasOwn(BOARDS, raw.board)) continue;
      const id = (raw.id || "").trim() || (validBoards.length === 0 ? "board" : `board${validBoards.length + 1}`);
      if (seenBoardIds.has(id)) continue;
      seenBoardIds.add(id);
      const bx = Math.round(((typeof raw.x === "number" ? raw.x : 40 + validBoards.length * 380)) / 10) * 10;
      const by = Math.round(((typeof raw.y === "number" ? raw.y : 80)) / 10) * 10;
      validBoards.push({
        id,
        board: raw.board,
        ...(raw.label ? { label: raw.label } : {}),
        x: bx,
        y: by,
        ...(raw.rotate ? { rotate: raw.rotate } : {}),
        ...(raw.net && (raw.net.hostname || raw.net.ip) ? { net: raw.net } : {}),
      });
      if (validBoards.length >= MAX_BOARDS) break;
    }

    const collapseToSingle = !validBoards.length && Boolean(action.replace) && boardsOf(store.project).length > 1;
    if (validBoards.length || collapseToSingle) {
      const nextBoards: BoardInstance[] = validBoards.length
        ? validBoards
        : [{ id: "board", board: (action.board && Object.hasOwn(BOARDS, action.board) ? action.board : activeInst().board), x: 40, y: 80 }];
      silence();
      cluster.dispose();
      firmwares.clear();
      loadedBoards.clear();
      micropythonReady.clear();
      serial.clear();
      traffic.clear();
      logic.clearTraces();
      view.select(null);
      sketch.resetSessions();
      activeBoardId = nextBoards[0].id;
      store.edit("circuit", (p) => {
        p.board = nextBoards[0].board;
        p.boardPos = { x: nextBoards[0].x, y: nextBoards[0].y };
        p.boards = nextBoards;
        if (action.replace || validBoards.length) {
          p.parts = [];
          p.wires = [];
          p.links = [];
        }
        if (action.links?.length) p.links = action.links;
        const byId = new Map(p.parts.map((x) => [x.id, x]));
        for (const part of action.parts) {
          if (!store.def(part.type)) continue;
          const nx = Math.round((part.x ?? 220) / 10) * 10;
          const ny = Math.round((part.y ?? 40) / 10) * 10;
          const inst = {
            id: part.id,
            type: part.type,
            x: nx,
            y: ny,
            ...(part.rotate ? { rotate: part.rotate } : {}),
            props: (part.props as Record<string, string | number | boolean>) ?? {},
            ...(part.feed ? { feed: part.feed } : {}),
          };
          p.parts.push(inst);
          byId.set(part.id, inst);
        }
        for (const w of action.wires) {
          const exists = p.wires.some((e) => (e.from === w.from && e.to === w.to) || (e.from === w.to && e.to === w.from));
          if (!exists) p.wires.push({ from: w.from, to: w.to, color: w.color ?? "#3b82f6" });
        }
      });
      await starting;
      for (const part of action.parts) {
        if (part.feed) cluster.setFeed(part.id, part.feed);
      }
      if (nextBoards.length > 1) {
        showTab("Traffic");
        showDock(true);
      }
      if (app.dataset.view !== "bench") go("bench");
      requestAnimationFrame(() => view.fit());
      refreshButtons();
      return true;
    }

    // Single-board path: switch active board if requested.
    if (action.board && Object.hasOwn(BOARDS, action.board) && action.board !== activeInst().board) {
      const cur = activeInst();
      firmwares.delete(cur.id);
      loadedBoards.delete(cur.id);
      micropythonReady.delete(cur.id);
      logic.back(cur.id);
      sketch.invalidateBoard(cur.id);
      store.setBoardType(cur.id, action.board);
      await starting;
    }
    store.edit("circuit", (p) => {
      if (action.replace) {
        p.parts = [];
        p.wires = [];
        p.links = [];
      }
      if (action.links?.length) p.links = action.links;
      const byId = new Map(p.parts.map((x) => [x.id, x]));
      for (const part of action.parts) {
        if (!store.def(part.type)) continue;
        const nx = Math.round((part.x ?? 220) / 10) * 10;
        const ny = Math.round((part.y ?? 40) / 10) * 10;
        const prev = byId.get(part.id);
        if (prev) {
          if (prev.type === part.type) {
            if (part.props) prev.props = { ...prev.props, ...(part.props as Record<string, string | number | boolean>) };
            if (part.rotate !== undefined) prev.rotate = part.rotate;
            if (part.feed) prev.feed = part.feed;
          }
          continue;
        }
        const inst = {
          id: part.id,
          type: part.type,
          x: nx,
          y: ny,
          ...(part.rotate ? { rotate: part.rotate } : {}),
          props: (part.props as Record<string, string | number | boolean>) ?? {},
          ...(part.feed ? { feed: part.feed } : {}),
        };
        p.parts.push(inst);
        byId.set(part.id, inst);
      }
      for (const w of action.wires) {
        const exists = p.wires.some((e) => (e.from === w.from && e.to === w.to) || (e.from === w.to && e.to === w.from));
        if (!exists) p.wires.push({ from: w.from, to: w.to, color: w.color ?? "#3b82f6" });
      }
    });
    for (const part of action.parts) {
      if (part.feed) cluster.setFeed(part.id, part.feed);
    }
    if (app.dataset.view !== "bench") go("bench");
    requestAnimationFrame(() => view.fit());
    refreshButtons();
    return true;
  },
  applyBench: async (action: {
    sim?: "run" | "pause" | "restart" | "stop";
    tab?: string;
    controls?: { partId: string; key: string; value: number }[];
    serial?: { boardId?: string; text: string };
  }): Promise<boolean> => {
    await starting;
    if (action.controls?.length) {
      for (const c of action.controls) {
        view.control(c.partId, c.key, c.value);
      }
      inspector.tick(view.selection);
    }
    if (action.tab) {
      showTab(action.tab);
      showDock(true);
    }
    if (action.sim === "stop") {
      stopBoards();
    } else if (action.sim === "pause") {
      if (cluster.anyRunning) {
        cluster.pauseAll();
        silence();
        refreshButtons();
      }
    } else if (action.sim === "restart") {
      await restartBoards();
    } else if (action.sim === "run") {
      if (!cluster.anyRunning || simStopped) act();
    }
    if (action.serial?.text) {
      const target = (action.serial.boardId ? boardsOf(store.project).find((x) => x.id === action.serial!.boardId) : null) ?? activeInst();
      const uart = BOARDS[target.board]?.serial ?? 0;
      cluster.uartWrite(target.id, uart, action.serial.text);
    }
    return true;
  },
  applyCode: async (file: string, code: string, run = false, boardId?: string): Promise<boolean> => {
    if (cluster.anyRunning) {
      cluster.pauseAll();
      silence();
      refreshButtons();
    }
    await starting;
    const allBoards = boardsOf(store.project);
    const target = (boardId ? allBoards.find((x) => x.id === boardId) : null) ?? activeInst();
    const isPy = /\.py$/i.test(file);
    const hasMpy = Object.hasOwn(MICROPYTHON_RUNTIMES, target.board);
    if (isPy && !hasMpy) {
      say(t("MicroPython is not supported on {0}. Switch to Raspberry Pi Pico or ESP32.", BOARDS[target.board]?.name ?? target.board), true);
      return false;
    }
    const key = store.fileKey(target.id, target.board);
    const isActive = target.id === activeInst().id;
    const existing = isActive ? sketch.files() : (store.files(key) ?? []);
    const sameLangFiles = existing.filter((f) => (isPy ? f.name.endsWith(".py") : !f.name.endsWith(".py")));
    const nextFiles = sameLangFiles.some((f) => f.name === file)
      ? sameLangFiles.map((f) => (f.name === file ? { name: file, text: code } : f))
      : [{ name: file, text: code }, ...sameLangFiles.filter((f) => f.name !== file && f.name !== (isPy ? "main.py" : MAIN))];
    sketch.replaceFiles(target.id, target.board, key, nextFiles);
    if (isPy) {
      if (isActive) {
        boardPick.value = `mpy:${target.board}`;
        serial.setReplMode(true, MICROPYTHON_RUNTIMES[target.board].uart);
      }
    } else {
      micropythonReady.delete(target.id);
      if (isActive) {
        boardPick.value = target.board;
        serial.setReplMode(false);
      }
    }
    showCode(true);
    if (!run && window.innerWidth <= 900) go("code");
    refreshButtons();
    if (!run) return true;
    await starting;
    if (isPy) {
      await bootMicroPythonRepl(target.id, target.board);
    }
    const ok = await compileAllAndRun(true);
    if (ok && window.innerWidth <= 900) go("bench");
    refreshButtons();
    return ok;
  },
  installCustomPart: (def: PartDef, placeOnBench = true) => {
    if (cluster.anyRunning) {
      cluster.pauseAll();
      silence();
      refreshButtons();
    }
    const saved: PartDef = { ...def, custom: true };
    store.saveUserPart(saved);
    renderPalette(true);
    if (placeOnBench) {
      const at = view.freeSpot(saved);
      const id = store.addPart(saved, at.x, at.y);
      view.select({ kind: "part", id });
      if (app.dataset.view !== "bench") go("bench");
      requestAnimationFrame(() => view.fit());
    }
  },
};
