// The Sketch tab: files, editor, compiling, problems and libraries.

import { MICROPYTHON_CATALOG, MICROPYTHON_RUNTIMES, PYTHON_TEMPLATES } from "@lioslab/sdk";
import { HOSTED } from "./host.ts";
import { setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { AvrClient } from "./avr/client.ts";
import { parseProblems, TARGETS, type LibraryInfo, type Problem } from "./avr/build.ts";
import { readLibrary } from "./avr/pack.ts";
import { shelf } from "./avr/shelf.ts";
import { editorState, makeEditor, reindent, setEditorActiveLine, setEditorBreakpoints, type EditorState, type EditorView } from "./code-editor.ts";
import { BLINK, buildFileTree, DIAGRAM_FILE, folderProblem, isFileVisibleForMode, MAIN, nameProblem, normalizePath, README_FILE, SCENE_FILE, starterSketch, type FileTreeNode, type SourceFile } from "./files.ts";
import { exportTargetsForBoard, frameworksForBoard, type ExportTarget } from "./frameworks.ts";
import { exportProjectZip } from "./project-zip.ts";
import { resolveCircuitPins } from "./lsp/circuit.ts";
import type { LspHeaderSource } from "./lsp/types.ts";
import { confirmDialog, noticeDialog, promptDialog } from "./prompt-dialog.ts";
import type { Store } from "./store.ts";
import { LibraryClient, wanted } from "./libraries/client.ts";
import {
  DEFAULT_MANIFEST_HEADER,
  LIBRARIES_FILE,
  filterCodeFiles,
  findManifestFile,
  formatLibrarySpec,
  isLibrariesFile,
  missingArduinoSpecs,
  missingPythonSpecs,
  noteLocalLibraryInManifest,
  parseLibrariesTxt,
  upsertLibraryInManifest,
  usedPythonPackages,
} from "./libraries/manifest.ts";
import { customPythonLib, MicroPythonLibraryClient, pyShelf, type FoundPythonLib, type InstalledPythonLib } from "./libraries/mpy.ts";
import type { Found } from "./libraries/index.ts";
import { PIO_BOARDS, PioClient } from "./pio/client.ts";
import { t, tl } from "./lang.ts";
import { h } from "./svg.ts";

interface Tab extends SourceFile {
  state: EditorState;
  problems: Problem[];
}

interface Built {
  image?: Uint8Array;
  name: string;
  log: string;
  problems: Problem[];
  summary: string;
}

interface BoardSketchSession {
  key: string;
  board: string;
  storageKey: string;
  boardId: string;
  tabs: Tab[];
  current: number;
  mode: "cpp" | "py";
  emptyFolders: Set<string>;
  built: Built | null;
}

interface CompileJob {
  boardId: string;
  board: string;
  storageKey: string;
  label: string;
  abort: AbortController;
  status: string;
  progressEl: HTMLProgressElement | null;
  logPre: HTMLPreElement | null;
}

export interface CompileTarget {
  boardId: string;
  board: string;
  storageKey: string;
  label?: string;
}

export interface WorkspaceBoard {
  boardId: string;
  board: string;
  storageKey: string;
  label: string;
  color: string;
}

function base64(d: Uint8Array): string {
  let s = "";
  for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode(...d.subarray(i, i + 0x8000));
  return btoa(s);
}

/** What the installer is at, with the names it says. */
const saying = (what: string) => {
  const m = /^(Downloading|Unpacking|Compiling) (.+?)(?:, (\S+ \S+) of (\S+ \S+))?$/.exec(what);
  return m ? (m[3] ? t("Downloading {0}, {1} of {2}", m[2], m[3], m[4]) : t(`${m[1]} {0}`, m[2])) : tl(what);
};

const NOT_HERE = "This browser cannot compile for this board. Chrome or Edge on a computer can.";

export class SketchPanel {
  readonly el = h("div", { className: "panel sketch" });
  onBuilt: (boardId: string, name: string, image: Uint8Array, edits: number, runAfter: boolean) => void = () => {};
  onCompileRequest: (() => void) | null = null;
  onRunPython: ((boardId: string, code: string, files?: SourceFile[], entryName?: string) => void | Promise<void>) | null = null;
  onModeChange: ((boardId: string, mode: "cpp" | "py") => void) | null = null;
  onBreakpointsChange: (boardId: string, entries: { file: string; line: number }[]) => void = () => {};
  onGetExportContext: (() => { projectName?: string; boardName?: string; circuitJson?: Record<string, unknown> | null }) | null = null;
  onApplyDiagramJson: ((raw: Record<string, unknown>) => boolean) | null = null;
  onGetSceneTsx: (() => string) | null = null;
  onApplySceneTsx: ((code: string) => { ok: boolean; error: string } | void) | null = null;
  onSelectBoard: ((boardId: string) => void) | null = null;
  private workspaceBoards: WorkspaceBoard[] = [];
  private readonly store: Store;
  private readonly bpByBoard = new Map<string, Map<string, Set<number>>>();
  private activeDebug: { file: string; line: number } | null = null;
  private readonly avr: AvrClient;
  private readonly pio: PioClient;
  private board = "";
  private storageKey = "";
  private boardId = "board";
  private boardLabel = "";
  private readonly sessions = new Map<string, BoardSketchSession>();
  private tabs: Tab[] = [];
  private current = 0;
  private readonly view: EditorView;
  private explorerOpen = typeof window === "undefined" ? true : (localStorage.getItem("lioslab.explorer") ?? (window.innerWidth >= 1024 ? "on" : "off")) !== "off";
  private readonly collapsedFolders = new Set<string>();
  private emptyFolders = new Set<string>();
  private selectedFolder = "";
  private filesSectionOpen = true;
  private libsSectionOpen = true;
  private readonly explorerBtn = h("button", {
    type: "button",
    className: "icon quiet",
    "data-icon": "folder",
    title: "Toggle file explorer",
    "aria-label": "Toggle file explorer",
    "aria-pressed": "true",
    onclick: () => this.toggleExplorer(),
  }) as HTMLButtonElement;
  private readonly activeBoardDot = h("span", { className: "exp-board-dot", hidden: true });
  private readonly fwPick = h("select", {
    className: "fw-pick",
    "aria-label": "Framework",
    title: "Board framework",
    onchange: () => this.switchMode(this.fwPick.value === "micropython" ? "py" : "cpp"),
  }) as HTMLSelectElement;
  private readonly libsBtn = h("button", { className: "quiet icon", "data-icon": "book", title: "Libraries", "aria-label": "Libraries", onclick: () => void this.showLibraries() }) as HTMLButtonElement;
  private readonly exportBtn = h("button", { className: "quiet icon", "data-icon": "down2", title: "Export project as ZIP (PlatformIO, Arduino, MicroPython, ESP-IDF)", "aria-label": "Export ZIP", onclick: () => this.openExportZip() }) as HTMLButtonElement;
  private readonly activeFileLabel = h("span", { className: "active-file-path mono" });
  private viewingDiagram = false;
  private diagramTimer: ReturnType<typeof setTimeout> | undefined;
  private diagramApplying = false;
  private viewingScene = false;
  private sceneTimer: ReturnType<typeof setTimeout> | undefined;
  private sceneApplying = false;
  private readonly explorerTree = h("div", { className: "exp-tree", role: "tree", "aria-label": "Project files" });
  private readonly explorerLibs = h("div", { className: "exp-libs" });
  private readonly explorerEl = h("aside", { className: "explorer", "aria-label": "Explorer" });
  private readonly sketchBody = h("div", { className: "sketch-body" });
  private readonly exportDialog = h("dialog", { className: "deploy export-zip-dlg" });
  /** Per-board edit counters so switching boards never marks another board stale. */
  private readonly editsByBoard = new Map<string, number>();
  /** Legacy getter for the active board's edit count. */
  get edits(): number {
    return this.editsFor(this.boardId);
  }
  editsFor(boardId: string): number {
    return this.editsByBoard.get(boardId) ?? 0;
  }
  bumpEdits(boardId: string): void {
    this.editsByBoard.set(boardId, this.editsFor(boardId) + 1);
  }
  onState: () => void = () => {};
  private readonly banner = h("p", { className: "banner", hidden: true });
  private readonly how = h("select", { "aria-label": "Compile with" }, h("option", { value: "page" }, "in this page"), h("option", { value: "cli" }, "with arduino-cli"));
  private readonly said = h("span", { className: "muted small", role: "status" });
  private readonly out = h("div", { className: "compile-out", hidden: true });
  private readonly libraries = h("dialog", { className: "deploy libraries" });
  private readonly zip = h("input", { type: "file", accept: ".zip", hidden: true, onchange: () => void this.addLibrary() });
  private readonly pyFile = h("input", { type: "file", accept: ".py", hidden: true, onchange: () => void this.addPythonLibrary() });
  private offered: LibraryInfo[] = [];
  private own: LibraryInfo[] = [];
  private cachedLibRef: LibraryInfo[] | null = null;
  private cachedLibHeaders: LspHeaderSource[] = [];
  private pyOwn: InstalledPythonLib[] = [];
  private readonly index = new LibraryClient();
  private readonly pyIndex = new MicroPythonLibraryClient();
  private query = "";
  private everyBoard = false;
  private asked = 0;
  private installing: { name: string; abort: AbortController } | null = null;
  private readonly progress = h("div", { className: "installing", hidden: true });
  private activeJob: CompileJob | null = null;
  /** Whether this page can compile for the active board. */
  private here = false;
  private readonly pioReady = new Map<string, boolean>();

  constructor(store: Store, assets: string) {
    this.store = store;
    this.avr = new AvrClient(assets);
    this.pio = new PioClient(assets);
    const host = h("div", { className: "code-host", "aria-label": "Sketch" });
    const filesToggle = h("button", {
      type: "button",
      className: "exp-sec-head",
      "aria-expanded": "true",
      onclick: () => {
        this.filesSectionOpen = !this.filesSectionOpen;
        filesToggle.setAttribute("aria-expanded", String(this.filesSectionOpen));
        this.explorerTree.hidden = !this.filesSectionOpen;
      },
    }, h("span", { className: "exp-chev" }, "▾"), h("span", {}, "Files"));
    const libsToggle = h("button", {
      type: "button",
      className: "exp-sec-head",
      "aria-expanded": "true",
      onclick: () => {
        this.libsSectionOpen = !this.libsSectionOpen;
        libsToggle.setAttribute("aria-expanded", String(this.libsSectionOpen));
        this.explorerLibs.hidden = !this.libsSectionOpen;
      },
    }, h("span", { className: "exp-chev" }, "▾"), h("span", {}, "Libraries"));
    this.explorerEl.append(
      h("div", { className: "exp-head" },
        h("span", { className: "exp-title" }, "Explorer"),
        h("div", { className: "exp-acts" },
          h("button", { type: "button", className: "icon quiet", "data-icon": "plus", title: "New file", "aria-label": "New file", onclick: () => this.addFile() }),
          h("button", { type: "button", className: "icon quiet", "data-icon": "folder", title: "New folder", "aria-label": "New folder", onclick: () => this.addFolder() }),
          h("button", { type: "button", className: "icon quiet", "data-icon": "down2", title: "Export project as ZIP", "aria-label": "Export project as ZIP", onclick: () => this.openExportZip() }),
        ),
      ),
      h("div", { className: "exp-sec" }, filesToggle, this.explorerTree),
      h("div", { className: "exp-sec exp-sec-libs" },
        h("div", { className: "exp-sec-row" },
          libsToggle,
          h("button", { type: "button", className: "icon quiet exp-lib-add", "data-icon": "plus", title: "Add library", "aria-label": "Add library", onclick: () => void this.showLibraries() }),
        ),
        this.explorerLibs,
      ),
    );
    const editorCol = h("div", { className: "sketch-editor" }, host, this.out);
    this.sketchBody.append(this.explorerEl, editorCol);
    this.applyExplorerState();
    this.el.append(
      h("div", { className: "bar head" },
        this.explorerBtn, this.fwPick, this.activeBoardDot, this.activeFileLabel,
        h("span", { className: "spacer" }), this.how,
        this.libsBtn,
        this.exportBtn,
        h("button", { className: "quiet icon", "data-icon": "align", title: "Re-indent", "aria-label": "Re-indent", onclick: () => reindent(this.view) })),
      this.banner, this.sketchBody, h("div", { className: "bar foot" }, this.said), this.zip, this.pyFile,
    );
    document.body.append(this.libraries, this.exportDialog);
    this.view = makeEditor(host, this.fresh({ name: MAIN, text: "" }));
    shelf.all().then((l) => { this.own = l; this.drawExplorerLibraries(); }, (err) => console.warn("own libraries:", err));
    pyShelf.all().then((l) => { this.pyOwn = l; this.drawExplorerLibraries(); }, (err) => console.warn("own python libraries:", err));
  }

  /** Installed MicroPython packages (saved in browser IndexedDB). */
  pythonLibraries(): InstalledPythonLib[] {
    return this.pyOwn;
  }

  /** Pre-download a PlatformIO C++ board compiler into the browser service worker cache. */
  async cacheBoardCompiler(board: string): Promise<boolean> {
    return this.pio.prepare(board, true);
  }

  private sessionKey(boardId: string, storageKey: string): string {
    return `${boardId}:${storageKey}`;
  }

  private getOrCreateSession(board: string, storageKey: string, boardId: string): BoardSketchSession {
    const key = this.sessionKey(boardId, storageKey);
    let s = this.sessions.get(key);
    if (!s || s.board !== board) {
      const files = this.store.files(storageKey) ?? [{ name: MAIN, text: starterSketch(board) }];
      s = {
        key,
        board,
        storageKey,
        boardId,
        tabs: files.map((f) => ({ ...f, state: this.fresh(f, boardId, storageKey), problems: [] })),
        current: 0,
        mode: files[0]?.name.endsWith(".py") ? "py" : "cpp",
        emptyFolders: new Set(),
        built: null,
      };
      this.sessions.set(key, s);
    }
    return s;
  }

  private saveActiveViewState(): void {
    if (!this.tabs.length || this.viewingDiagram || this.viewingScene) return;
    const active = this.tabs[this.current];
    if (active) active.state = this.view.state;
    const prev = this.sessions.get(this.sessionKey(this.boardId, this.storageKey));
    if (prev) prev.current = this.current;
  }

  /** Update the list of boards in the current workspace (used to show board parent directories in multi-board mode). */
  setWorkspaceBoards(boards: WorkspaceBoard[]): void {
    this.workspaceBoards = boards;
    if (this.tabs.length) this.drawExplorer();
  }

  /** Switch the Sketch tab view to another board WITHOUT interrupting active compiles or losing logs. */
  setBoard(board: string, storageKey = board, label = "", boardId = "board"): void {
    const same = this.board === board && this.storageKey === storageKey && this.boardId === boardId && this.tabs.length > 0;
    this.boardLabel = label;
    if (same) {
      this.drawTabs();
      this.renderCompilePane();
      return;
    }

    this.saveActiveViewState();
    this.viewingDiagram = false;
    this.viewingScene = false;
    this.selectedFolder = "";
    this.board = board;
    this.storageKey = storageKey;
    this.boardId = boardId;

    const inPageNow = Object.hasOwn(TARGETS, board) || this.pioReady.get(board) === true;
    this.choice(inPageNow);
    if (PIO_BOARDS.includes(board)) {
      if (!this.pioReady.has(board)) {
        void this.pio.available(board).then((info) => {
          this.pioReady.set(board, !!info);
          if (info && this.board === board) this.choice(true);
        });
      }
      if (!this.activeJob) void this.pio.prepare(board).catch(() => {});
    }

    const session = this.getOrCreateSession(board, storageKey, boardId);
    this.tabs = session.tabs;
    this.emptyFolders = session.emptyFolders;
    this.current = Math.min(session.current, Math.max(0, this.tabs.length - 1));
    this.view.setState(this.tabs[this.current].state);
    this.syncEditorDebug();
    this.syncModeToggle();
    this.drawTabs();
    this.mark();
    this.renderCompilePane();
    if (this.avrBoard && !this.offered.length) this.avr.libraries().then((l) => (this.offered = l), () => {});
  }

  /** Replace a board's sketch files (e.g. when loading an example) and immediately sync editor if active. */
  replaceFiles(boardId: string, board: string, storageKey: string, files: SourceFile[], label = this.boardLabel): number {
    if (this.activeJob?.boardId === boardId) this.stop();
    const list = files.length ? files : [{ name: MAIN, text: starterSketch(this.board) }];
    this.store.saveFiles(storageKey, list);
    this.bumpEdits(boardId);
    for (const [k, s] of [...this.sessions]) {
      if (s.boardId === boardId) this.sessions.delete(k);
    }
    const session: BoardSketchSession = {
      key: this.sessionKey(boardId, storageKey),
      board,
      storageKey,
      boardId,
      tabs: list.map((f) => ({ ...f, state: this.fresh(f, boardId, storageKey), problems: [] })),
      current: 0,
      mode: list[0]?.name.endsWith(".py") ? "py" : "cpp",
      emptyFolders: new Set(),
      built: null,
    };
    this.sessions.set(session.key, session);
    if (this.boardId === boardId) {
      this.board = board;
      this.storageKey = storageKey;
      this.boardLabel = label;
      this.tabs = session.tabs;
      this.emptyFolders = session.emptyFolders;
      this.current = 0;
      this.view.setState(this.tabs[0].state);
      this.syncEditorDebug();
      this.syncModeToggle();
      this.drawTabs();
      this.mark();
      this.renderCompilePane();
    }
    this.onState();
    return this.editsFor(boardId);
  }

  /** Prune sessions and active jobs for any board IDs no longer in the project. */
  retainBoards(keepIds: Set<string>): void {
    if (this.activeJob && !keepIds.has(this.activeJob.boardId)) this.stop();
    for (const [k, s] of [...this.sessions]) {
      if (!keepIds.has(s.boardId)) this.sessions.delete(k);
    }
    for (const id of [...this.bpByBoard.keys()]) {
      if (!keepIds.has(id)) this.bpByBoard.delete(id);
    }
  }

  /** Explicitly invalidate cached sketch/log state for a board (e.g. chip changed or board removed). */
  invalidateBoard(boardId: string): void {
    if (this.activeJob?.boardId === boardId) this.stop();
    for (const [k, s] of [...this.sessions]) {
      if (s.boardId === boardId) this.sessions.delete(k);
    }
    this.bpByBoard.delete(boardId);
    if (this.boardId === boardId) {
      this.tabs = [];
      this.current = 0;
    }
  }

  /** Clear all per-board editor & compile sessions (e.g. loading a new project or multi-board preset). */
  resetSessions(): void {
    this.stop();
    this.sessions.clear();
    this.bpByBoard.clear();
    this.tabs = [];
    this.current = 0;
  }

  get currentBoardId(): string {
    return this.boardId;
  }

  get compilingBoardId(): string | null {
    return this.activeJob?.boardId ?? null;
  }

  /** Whether this page can compile for the board. */
  private choice(inPage: boolean): void {
    this.how.hidden = !inPage || HOSTED;
    this.here = inPage;
    this.onState();
    this.renderStatusLine();
  }

  private renderStatusLine(): void {
    const job = this.activeJob;
    const session = this.sessions.get(this.sessionKey(this.boardId, this.storageKey));
    if (job && job.boardId === this.boardId) {
      this.said.textContent = job.status;
    } else if (job) {
      this.said.textContent = job.label ? `${job.label}: ${job.status}` : job.status;
    } else if (session?.built) {
      this.said.textContent = session.built.summary;
    } else {
      this.said.textContent = (this.here || this.isPython) ? "" : HOSTED ? t(NOT_HERE) : t("Uses the arduino-cli installed on this computer.");
    }
  }

  private renderCompilePane(): void {
    const job = this.activeJob;
    const session = this.sessions.get(this.sessionKey(this.boardId, this.storageKey));
    if (job && job.boardId === this.boardId && job.progressEl && job.logPre) {
      this.out.hidden = false;
      this.out.replaceChildren(job.progressEl, job.logPre);
      this.out.scrollTop = this.out.scrollHeight;
      this.renderStatusLine();
      return;
    }
    if (session?.built) {
      this.paintBuiltReport(session.built, false);
      this.renderStatusLine();
      return;
    }
    this.out.hidden = true;
    this.out.replaceChildren();
    this.renderStatusLine();
  }

  private get avrBoard(): boolean {
    return Object.hasOwn(TARGETS, this.board);
  }

  get busy(): boolean {
    return this.activeJob !== null;
  }

  /** Active board's selected framework mode (`"cpp"` or `"py"`). */
  private currentMode(): "cpp" | "py" {
    const s = this.sessions.get(this.sessionKey(this.boardId, this.storageKey));
    if (s) return s.mode;
    const active = this.tabs[this.current]?.name ?? "";
    if (active.endsWith(".py")) return "py";
    return this.tabs.some((f) => f.name.endsWith(".py")) && !this.tabs.some((f) => f.name.endsWith(".ino")) ? "py" : "cpp";
  }

  /** Whether the active board is currently in MicroPython mode. */
  get isPython(): boolean {
    return this.currentMode() === "py";
  }

  /** Whether there is a way to compile for the board. */
  get able(): boolean {
    return this.isPython || this.here || !HOSTED;
  }

  /** What runs, when it is not this. */
  other(name: string | null): void {
    this.banner.hidden = !name;
    this.banner.textContent = name ? t("{0} is on the board, not this sketch.", name) : "";
  }

  files(): SourceFile[] {
    return this.tabs.map(({ name, text }) => ({ name, text }));
  }

  activeFile(): SourceFile | null {
    const f = this.tabs[this.current];
    return f ? { name: f.name, text: f.text } : null;
  }

  private filesFor(board: string, storageKey: string, boardId: string): SourceFile[] {
    const s = this.sessions.get(this.sessionKey(boardId, storageKey));
    if (s) return s.tabs.map(({ name, text }) => ({ name, text }));
    return this.store.files(storageKey) ?? [{ name: MAIN, text: starterSketch(board) }];
  }

  /** Decode installed third-party Arduino library `.h`/`.hpp` files once per library change for LSP indexing. */
  private libraryHeaderSources(): LspHeaderSource[] {
    if (this.cachedLibRef === this.own) return this.cachedLibHeaders;
    this.cachedLibRef = this.own;
    const dec = new TextDecoder("utf-8", { fatal: false });
    const out: LspHeaderSource[] = [];
    for (const lib of this.own) {
      if (!lib.files) continue;
      for (const [path, bytes] of Object.entries(lib.files)) {
        if (!/\.h(pp)?$/i.test(path) || bytes.byteLength > 96_000) continue;
        out.push({ name: `${lib.name}/${path}`, text: dec.decode(bytes) });
      }
    }
    this.cachedLibHeaders = out;
    return out;
  }

  private fresh(f: SourceFile, boardId = this.boardId, storageKey = this.storageKey): EditorState {
    const low = f.name.toLowerCase();
    const isNonCode = isLibrariesFile(low) || low.endsWith(".md") || low.endsWith(".json");
    const language = low.endsWith(".py")
      ? "py"
      : isLibrariesFile(low)
        ? "txt"
        : low.endsWith(".md")
          ? "md"
          : low.endsWith(".json")
            ? "json"
            : "cpp";
    const availableHeaders = () => [...new Set([
      ...this.tabs.map((x) => x.name).filter((n) => /\.h(pp)?$/i.test(n)),
      ...[...this.own, ...(this.avrBoard ? this.offered : [])].flatMap((l) => l.headers),
    ])];
    return editorState(f.text, {
      language, label: `Sketch, ${f.name}`,
      onChange: (text) => {
        const s = this.sessions.get(this.sessionKey(boardId, storageKey));
        const tabs = s?.tabs ?? this.tabs;
        const idx = s ? (boardId === this.boardId ? this.current : s.current) : this.current;
        if (tabs[idx]) tabs[idx].text = text;
        this.save(boardId, storageKey);
      },
      onToggleBreakpoint: isNonCode ? undefined : (line) => this.toggleBreakpoint(this.tabs[this.current]?.name ?? f.name, line),
      keys: [{ key: "Mod-Enter", run: () => (this.onCompileRequest ? this.onCompileRequest() : void this.compile(), true) }],
      headers: availableHeaders,
      lsp: language === "cpp" || language === "py"
        ? {
            getContext: (activeDocText) => {
              const s = this.sessions.get(this.sessionKey(boardId, storageKey));
              const tabs = s?.tabs ?? this.tabs;
              const activeName = tabs[this.current]?.name ?? f.name;
              return {
                language,
                activeFile: activeName,
                files: tabs.map((tab) => ({ name: tab.name, text: tab.name === activeName ? activeDocText : tab.text })),
                board: this.board,
                circuitPins: resolveCircuitPins(this.store.project, boardId, language),
                availableHeaders: availableHeaders(),
                libraryHeaders: language === "cpp" ? this.libraryHeaderSources() : undefined,
              };
            },
            onGotoDefinition: (loc) => {
              const idx = this.tabs.findIndex((tab) => tab.name === loc.file);
              if (idx < 0) return;
              this.show(idx);
              const pos = Math.min(this.view.state.doc.length, Math.max(0, loc.offset));
              this.view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
              this.view.focus();
            },
          }
        : undefined,
    });
  }

  private boardBps(boardId = this.boardId): Map<string, Set<number>> {
    let m = this.bpByBoard.get(boardId);
    if (!m) this.bpByBoard.set(boardId, (m = new Map()));
    return m;
  }

  private toggleBreakpoint(file: string, line: number): void {
    const files = this.boardBps();
    let set = files.get(file);
    if (!set) files.set(file, (set = new Set()));
    if (set.has(line)) set.delete(line);
    else set.add(line);
    this.syncEditorDebug();
    this.onBreakpointsChange(this.boardId, this.getLineBreakpoints(this.boardId));
  }

  getLineBreakpoints(boardId = this.boardId): { file: string; line: number }[] {
    const out: { file: string; line: number }[] = [];
    for (const [file, lines] of this.boardBps(boardId)) {
      for (const line of lines) out.push({ file, line });
    }
    return out;
  }

  /** Highlight the currently paused source line (or clear when null). */
  setActiveDebugLine(file: string | null, line: number | null): void {
    this.activeDebug = file && line ? { file, line } : null;
    this.syncEditorDebug();
  }

  private syncEditorDebug(): void {
    if (this.viewingDiagram || this.viewingScene) return;
    const tab = this.tabs[this.current];
    if (!tab) return;
    const lines = [...(this.boardBps().get(tab.name) ?? [])];
    setEditorBreakpoints(this.view, lines);
    const dbg = this.activeDebug;
    const matches = dbg && (dbg.file === tab.name || dbg.file.endsWith(`/${tab.name}`) || dbg.file === `${tab.name}.cpp` || dbg.file.endsWith(`/${tab.name}.cpp`));
    setEditorActiveLine(this.view, matches ? dbg.line : null);
  }

  private save(boardId = this.boardId, storageKey = this.storageKey): void {
    this.bumpEdits(boardId);
    const s = this.sessions.get(this.sessionKey(boardId, storageKey));
    const list = (s?.tabs ?? this.tabs).map(({ name, text }) => ({ name, text }));
    this.store.saveFiles(storageKey || this.board, list);
    this.drawExplorerLibraries();
    this.onState();
  }

  private toggleExplorer(): void {
    this.explorerOpen = !this.explorerOpen;
    try {
      localStorage.setItem("lioslab.explorer", this.explorerOpen ? "on" : "off");
    } catch {
      // Storage unavailable.
    }
    this.applyExplorerState();
  }

  private applyExplorerState(): void {
    this.explorerEl.hidden = !this.explorerOpen;
    this.sketchBody.classList.toggle("explorer-open", this.explorerOpen);
    this.explorerBtn.setAttribute("aria-pressed", String(this.explorerOpen));
  }

  private show(i: number): void {
    if (!this.viewingDiagram && !this.viewingScene && this.tabs[this.current]) {
      this.tabs[this.current].state = this.view.state;
    }
    this.viewingDiagram = false;
    this.viewingScene = false;
    this.current = i;
    const s = this.sessions.get(this.sessionKey(this.boardId, this.storageKey));
    if (s) {
      s.current = i;
      const tabName = this.tabs[i]?.name ?? "";
      if (tabName.endsWith(".py")) s.mode = "py";
      else if (tabName.endsWith(".ino")) s.mode = "cpp";
    }
    const activeName = this.tabs[i]?.name ?? "";
    this.selectedFolder = activeName.includes("/") ? activeName.slice(0, activeName.lastIndexOf("/")) : "";
    this.view.setState(this.tabs[i].state);
    this.syncEditorDebug();
    this.syncModeToggle();
    this.mark();
    this.drawTabs();
    this.onState();
    this.view.focus();
  }

  /** Open or create `README.md` for this board's project. */
  private openReadmeMd(): void {
    const existing = this.tabs.findIndex((f) => f.name.toLowerCase() === README_FILE.toLowerCase());
    if (existing >= 0) {
      this.show(existing);
      return;
    }
    const ctx = this.onGetExportContext?.() ?? {};
    const title = ctx.projectName || ctx.boardName || this.board || "LiosLab Project";
    const fw = this.isPython ? "MicroPython" : "Arduino";
    const starter = [
      `# ${title}`,
      "",
      `- **Board:** ${ctx.boardName || this.board}`,
      `- **Framework:** ${fw}`,
      "",
      "## Notes",
      "Describe your wiring, pinout, and how to run this project.",
      "",
    ].join("\n");
    this.add(README_FILE, starter);
  }

  /** Open the live `diagram.lioslab.json` circuit file inside the editor. */
  private openDiagramJson(): void {
    if (!this.viewingDiagram && !this.viewingScene && this.tabs[this.current]) {
      this.tabs[this.current].state = this.view.state;
    }
    this.viewingDiagram = true;
    this.viewingScene = false;
    const text = `${JSON.stringify(this.store.project, null, 2)}\n`;
    this.view.setState(editorState(text, {
      language: "json",
      label: `Sketch, ${DIAGRAM_FILE}`,
      onChange: (next) => {
        if (this.diagramApplying) return;
        clearTimeout(this.diagramTimer);
        this.diagramTimer = setTimeout(() => {
          try {
            const parsed = JSON.parse(next) as Record<string, unknown>;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              this.diagramApplying = true;
              try {
                const applied = this.onApplyDiagramJson?.(parsed);
                if (applied) this.said.textContent = t("Circuit updated from diagram.lioslab.json.");
              } finally {
                this.diagramApplying = false;
              }
            }
          } catch {
            this.said.textContent = t("Invalid JSON in diagram.lioslab.json.");
          }
        }, 450);
      },
      keys: [{ key: "Mod-Enter", run: () => (this.onCompileRequest ? this.onCompileRequest() : void this.compile(), true) }],
    }));
    this.drawTabs();
    this.view.focus();
  }

  /** Keep `diagram.lioslab.json` in sync when parts/wires are edited on the canvas. */
  refreshDiagramView(): void {
    if (!this.viewingDiagram || this.diagramApplying) return;
    const next = `${JSON.stringify(this.store.project, null, 2)}\n`;
    if (this.view.state.doc.toString() === next) return;
    this.diagramApplying = true;
    try {
      this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: next } });
    } finally {
      this.diagramApplying = false;
    }
  }

  /** Open the live `scene.tsx` 3D simulation file inside the CodeMirror editor with hot-reload. */
  openSceneTsx(): void {
    if (!this.viewingDiagram && !this.viewingScene && this.tabs[this.current]) {
      this.tabs[this.current].state = this.view.state;
    }
    this.viewingDiagram = false;
    this.viewingScene = true;
    const text = this.onGetSceneTsx?.() ?? "";
    const applyNow = (src: string) => {
      if (this.sceneApplying) return;
      this.sceneApplying = true;
      try {
        const res = this.onApplySceneTsx?.(src);
        if (res && !res.ok) this.said.textContent = `TSX error: ${res.error}`;
        else this.said.textContent = "3D scene hot-reloaded from scene.tsx.";
      } finally {
        this.sceneApplying = false;
      }
    };
    this.view.setState(editorState(text, {
      language: "tsx",
      label: `3D Scene, ${SCENE_FILE}`,
      onChange: (next) => {
        if (this.sceneApplying) return;
        clearTimeout(this.sceneTimer);
        this.sceneTimer = setTimeout(() => applyNow(next), 320);
      },
      keys: [
        {
          key: "Mod-Enter",
          run: (v) => {
            clearTimeout(this.sceneTimer);
            applyNow(v.state.doc.toString());
            return true;
          },
        },
        {
          key: "Mod-s",
          run: (v) => {
            clearTimeout(this.sceneTimer);
            applyNow(v.state.doc.toString());
            return true;
          },
        },
      ],
    }));
    this.drawTabs();
    this.view.focus();
  }

  /** Keep `scene.tsx` in sync when a 3D template or Auto-Build updates the scene externally. */
  refreshSceneView(): void {
    if (!this.viewingScene || this.sceneApplying) return;
    const next = this.onGetSceneTsx?.() ?? "";
    if (this.view.state.doc.toString() === next) return;
    this.sceneApplying = true;
    try {
      this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: next } });
    } finally {
      this.sceneApplying = false;
    }
  }

  private syncModeToggle(): void {
    const fws = frameworksForBoard(this.board);
    const py = this.isPython;
    this.fwPick.hidden = fws.length === 0;
    const wantKeys = fws.map((f) => f.id).join(",");
    if (this.fwPick.dataset.opts !== wantKeys) {
      this.fwPick.dataset.opts = wantKeys;
      this.fwPick.replaceChildren(...fws.map((f) => h("option", { value: f.id }, f.label)));
    }
    this.fwPick.disabled = fws.length <= 1;
    const wantVal = py && fws.some((f) => f.id === "micropython") ? "micropython" : "arduino";
    if (this.fwPick.value !== wantVal) this.fwPick.value = wantVal;
    this.libsBtn.hidden = false;
    if (py) this.how.hidden = true;
    else this.how.hidden = HOSTED || !this.here;
    this.drawExplorerLibraries();
    this.renderStatusLine();
  }

  /** Switch the active board's editor between C++ (.ino) and MicroPython (.py) without losing files. */
  switchMode(mode: "cpp" | "py", notify = true): void {
    const s = this.sessions.get(this.sessionKey(this.boardId, this.storageKey));
    if (s) s.mode = mode;
    if (mode === "py") {
      const idx = this.tabs.findIndex((f) => f.name.endsWith(".py"));
      if (idx >= 0) this.show(idx);
      else this.add("main.py", PYTHON_TEMPLATES[this.board] ?? PYTHON_TEMPLATES.esp32);
    } else {
      const idx = this.tabs.findIndex((f) => f.name.endsWith(".ino"));
      if (idx >= 0) this.show(idx);
      else this.add(MAIN, starterSketch(this.board));
    }
    this.syncModeToggle();
    this.bumpEdits(this.boardId);
    this.onState();
    if (notify) this.onModeChange?.(this.boardId, mode);
  }

  private fileBadge(name: string): { label: string; cls: string } {
    const low = name.toLowerCase();
    if (isLibrariesFile(low)) return { label: "LIB", cls: "lib" };
    if (low.endsWith(".ino")) return { label: "INO", cls: "ino" };
    if (low.endsWith(".py")) return { label: "PY", cls: "py" };
    if (low.endsWith(".h") || low.endsWith(".hpp")) return { label: "H", cls: "hdr" };
    if (low.endsWith(".cpp") || low.endsWith(".c") || low.endsWith(".s")) return { label: "C++", cls: "cpp" };
    if (low.endsWith(".md")) return { label: "MD", cls: "md" };
    if (low.endsWith(".tsx")) return { label: "TSX", cls: "tsx" };
    if (low.endsWith(".json")) return { label: "JSON", cls: "json" };
    return { label: "TXT", cls: "txt" };
  }

  private drawTabs(): void {
    const activeName = this.viewingDiagram ? DIAGRAM_FILE : this.viewingScene ? SCENE_FILE : (this.tabs[this.current]?.name ?? "");
    const activeBoard = this.workspaceBoards.length > 1 && !this.viewingDiagram && !this.viewingScene
      ? this.workspaceBoards.find((b) => b.boardId === this.boardId)
      : undefined;
    this.activeBoardDot.hidden = !activeBoard;
    if (activeBoard) {
      this.activeBoardDot.style.background = activeBoard.color;
      this.activeBoardDot.title = activeBoard.label;
    }
    this.activeFileLabel.textContent = activeName;
    this.activeFileLabel.title = activeBoard ? `${activeBoard.label} / ${activeName}` : activeName;
    this.drawExplorer();
    this.drawExplorerLibraries();
  }

  private renderBoardTree(
    wb: WorkspaceBoard | null,
    tabs: Tab[],
    emptyFolders: Set<string>,
    mode: "cpp" | "py",
    isActiveBoard: boolean,
    baseDepth: number,
  ): HTMLElement[] {
    const visibleEntries: { name: string; index: number }[] = [];
    let hasLibraries = false;
    let hasReadme = false;
    for (const [index, tab] of tabs.entries()) {
      if (!isFileVisibleForMode(tab.name, mode)) continue;
      if (isLibrariesFile(tab.name)) hasLibraries = true;
      if (tab.name.toLowerCase() === README_FILE.toLowerCase()) hasReadme = true;
      visibleEntries.push({ name: tab.name, index });
    }
    if (!hasLibraries) visibleEntries.push({ name: LIBRARIES_FILE, index: -1 });
    if (!hasReadme) visibleEntries.push({ name: README_FILE, index: -2 });
    if (!wb) {
      visibleEntries.push({ name: SCENE_FILE, index: -4 });
      visibleEntries.push({ name: DIAGRAM_FILE, index: -3 });
    }

    const pyCount = tabs.filter((tab) => tab.name.endsWith(".py")).length;
    const tree = buildFileTree(visibleEntries, [...emptyFolders]);
    const folderKey = (path: string) => (wb ? `${wb.boardId}:${path}` : path);

    const ensureBoardActive = () => {
      if (wb && wb.boardId !== this.boardId) this.onSelectBoard?.(wb.boardId);
    };

    const renderNodes = (nodes: FileTreeNode[], depth: number): HTMLElement[] => {
      const out: HTMLElement[] = [];
      for (const node of nodes) {
        if (node.kind === "folder") {
          const key = folderKey(node.path);
          const open = !this.collapsedFolders.has(key);
          const selected = isActiveBoard && this.selectedFolder === node.path;
          const folderBtn = h("button", {
            type: "button",
            className: `exp-row exp-folder${selected ? " selected" : ""}`,
            style: `padding-left:${8 + depth * 12}px`,
            "aria-expanded": String(open),
            title: node.path,
            onclick: () => {
              ensureBoardActive();
              this.selectedFolder = node.path;
              if (this.collapsedFolders.has(key)) this.collapsedFolders.delete(key);
              else this.collapsedFolders.add(key);
              this.drawExplorer();
            },
          },
            h("span", { className: "exp-chev" }, open ? "▾" : "▸"),
            h("span", { className: "exp-name" }, node.name),
          );
          const addInFolder = h("button", {
            type: "button",
            className: "icon quiet exp-act",
            "data-icon": "plus",
            title: t("New file in {0}", node.path),
            "aria-label": t("New file in {0}", node.path),
            onclick: (e: MouseEvent) => {
              e.stopPropagation();
              ensureBoardActive();
              this.addFile(node.path);
            },
          });
          out.push(h("div", { className: "exp-item" }, folderBtn, h("div", { className: "exp-row-acts" }, addInFolder)));
          if (open) out.push(...renderNodes(node.children, depth + 1));
        } else {
          const isVirtual = node.index < 0;
          const tab = isVirtual ? null : tabs[node.index];
          const active = node.index === -3
            ? this.viewingDiagram
            : node.index === -4
            ? this.viewingScene
            : (isActiveBoard && !this.viewingDiagram && !this.viewingScene && !isVirtual && node.index === this.current);
          const hasErr = tab?.problems.some((p) => p.severity === "error");
          const badge = this.fileBadge(node.name);
          const isEntry =
            node.index === 0 ||
            (mode === "py" && node.name.toLowerCase() === "main.py" && pyCount <= 1);
          const onClickFile = () => {
            if (node.index === -3) {
              this.openDiagramJson();
              return;
            }
            if (node.index === -4) {
              this.openSceneTsx();
              return;
            }
            ensureBoardActive();
            if (node.index === -1) this.openLibrariesTxt();
            else if (node.index === -2) this.openReadmeMd();
            else this.show(node.index);
          };
          const fileBtn = h("button", {
            type: "button",
            className: `exp-row exp-file${active ? " active" : ""}${isVirtual && node.index !== -3 && node.index !== -4 ? " virtual" : ""}`,
            style: `padding-left:${10 + depth * 12}px`,
            title: node.path,
            onclick: onClickFile,
            ondblclick: () => {
              if (!isVirtual && !isEntry) {
                ensureBoardActive();
                this.rename(node.index);
              }
            },
          },
            h("span", { className: `exp-badge ${badge.cls}` }, badge.label),
            h("span", { className: "exp-name" }, node.name),
            hasErr ? h("span", { className: "bad" }, "●") : null,
          );
          const acts: HTMLElement[] = [];
          if (!isVirtual && !isEntry) {
            acts.push(
              h("button", {
                type: "button",
                className: "icon quiet exp-act",
                "data-icon": "edit",
                title: "Rename",
                "aria-label": "Rename",
                onclick: (e: MouseEvent) => { e.stopPropagation(); ensureBoardActive(); this.rename(node.index); },
              }),
              h("button", {
                type: "button",
                className: "icon quiet exp-act",
                "data-icon": "x",
                title: "Delete",
                "aria-label": "Delete",
                onclick: (e: MouseEvent) => { e.stopPropagation(); ensureBoardActive(); this.remove(node.index); },
              }),
            );
          }
          out.push(h("div", { className: "exp-item" }, fileBtn, acts.length ? h("div", { className: "exp-row-acts" }, ...acts) : null));
        }
      }
      return out;
    };
    return renderNodes(tree, baseDepth);
  }

  private drawExplorer(): void {
    const multi = this.workspaceBoards.length > 1;
    if (!multi) {
      this.explorerTree.replaceChildren(
        ...this.renderBoardTree(null, this.tabs, this.emptyFolders, this.currentMode(), true, 0),
      );
      return;
    }

    const out: HTMLElement[] = [];
    for (const wb of this.workspaceBoards) {
      const isActive = wb.boardId === this.boardId;
      const session = isActive ? null : this.getOrCreateSession(wb.board, wb.storageKey, wb.boardId);
      const tabs = isActive ? this.tabs : session!.tabs;
      const empty = isActive ? this.emptyFolders : session!.emptyFolders;
      const mode = isActive ? this.currentMode() : session!.mode;
      const dirKey = `board:${wb.boardId}`;
      const open = !this.collapsedFolders.has(dirKey);

      const boardBtn = h("button", {
        type: "button",
        className: `exp-row exp-folder exp-board-dir${isActive ? " selected" : ""}`,
        style: "padding-left:8px",
        "aria-expanded": String(open),
        title: wb.label,
        onclick: () => {
          if (wb.boardId !== this.boardId) {
            this.collapsedFolders.delete(dirKey);
            this.onSelectBoard?.(wb.boardId);
            return;
          }
          if (this.collapsedFolders.has(dirKey)) this.collapsedFolders.delete(dirKey);
          else this.collapsedFolders.add(dirKey);
          this.drawExplorer();
        },
      },
        h("span", { className: "exp-chev" }, open ? "▾" : "▸"),
        h("span", { className: "exp-board-dot", style: `background:${wb.color}` }),
        h("span", { className: "exp-name" }, wb.label),
      );
      const addInBoard = h("button", {
        type: "button",
        className: "icon quiet exp-act",
        "data-icon": "plus",
        title: t("New file in {0}", wb.label),
        "aria-label": t("New file in {0}", wb.label),
        onclick: (e: MouseEvent) => {
          e.stopPropagation();
          if (wb.boardId !== this.boardId) this.onSelectBoard?.(wb.boardId);
          this.addFile("");
        },
      });
      out.push(h("div", { className: "exp-item" }, boardBtn, h("div", { className: "exp-row-acts" }, addInBoard)));
      if (open) {
        out.push(...this.renderBoardTree(wb, tabs, empty, mode, isActive, 1));
      }
    }

    // Shared 3D scene & circuit diagram at workspace root below all board folders.
    const sceneBtn = h("button", {
      type: "button",
      className: `exp-row exp-file${this.viewingScene ? " active" : ""}`,
      style: "padding-left:10px",
      title: SCENE_FILE,
      onclick: () => this.openSceneTsx(),
    },
      h("span", { className: "exp-badge tsx" }, "TSX"),
      h("span", { className: "exp-name" }, SCENE_FILE),
    );
    out.push(h("div", { className: "exp-item exp-root-shared" }, sceneBtn));

    const diagBtn = h("button", {
      type: "button",
      className: `exp-row exp-file${this.viewingDiagram ? " active" : ""}`,
      style: "padding-left:10px",
      title: DIAGRAM_FILE,
      onclick: () => this.openDiagramJson(),
    },
      h("span", { className: "exp-badge json" }, "JSON"),
      h("span", { className: "exp-name" }, DIAGRAM_FILE),
    );
    out.push(h("div", { className: "exp-item" }, diagBtn));

    this.explorerTree.replaceChildren(...out);
  }

  private drawExplorerLibraries(): void {
    const manifest = findManifestFile(this.tabs);
    const specs = manifest ? parseLibrariesTxt(manifest.text) : [];
    const rows: HTMLElement[] = [];
    const seen = new Set<string>();

    for (const s of specs) {
      const key = s.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(
        h("button", {
          type: "button",
          className: "exp-lib-row",
          title: t("Open libraries.txt"),
          onclick: () => this.openLibrariesTxt(),
        },
          h("span", { className: "exp-name" }, s.name),
          s.version ? h("span", { className: "exp-ver mono" }, s.version) : null,
        ),
      );
    }

    if (this.isPython) {
      for (const p of usedPythonPackages(this.tabs, this.pyOwn)) {
        if (seen.has(p.name.toLowerCase())) continue;
        seen.add(p.name.toLowerCase());
        rows.push(
          h("button", {
            type: "button",
            className: "exp-lib-row",
            title: p.about,
            onclick: () => void this.showLibraries(),
          },
            h("span", { className: "exp-name" }, p.name),
            p.version ? h("span", { className: "exp-ver mono" }, p.version) : null,
          ),
        );
      }
    } else {
      for (const l of this.needed(this.tabs)) {
        if (seen.has(l.name.toLowerCase())) continue;
        seen.add(l.name.toLowerCase());
        rows.push(
          h("button", {
            type: "button",
            className: "exp-lib-row",
            title: l.about || l.name,
            onclick: () => void this.showLibraries(),
          },
            h("span", { className: "exp-name" }, l.name),
            l.version ? h("span", { className: "exp-ver mono" }, l.version) : null,
          ),
        );
      }
    }

    if (!rows.length) {
      rows.push(
        h("button", {
          type: "button",
          className: "exp-lib-empty",
          onclick: () => void this.showLibraries(),
        }, "No libraries yet — add one"),
      );
    }
    this.explorerLibs.replaceChildren(...rows);
  }

  private async askName(was: string, others: string[], mode: "create" | "rename"): Promise<string | null> {
    const raw = await promptDialog({
      title: mode === "create" ? t("New file") : t("Rename file"),
      label: t("File name"),
      value: was,
      placeholder: this.isPython ? "modules/sensor.py" : "include/config.h",
      hint: t("Use a path like include/config.h to place inside a folder."),
      confirmLabel: mode === "create" ? t("Create") : t("Rename"),
      validate: (got) => {
        const clean = normalizePath(got);
        if (!clean) return t("Enter a file name.");
        if (clean === was && others.every((o) => o !== clean)) return null;
        const problem = nameProblem(clean, others);
        if (!problem) return null;
        return problem.startsWith("There") ? t("There already is a file called {0}.", clean) : t(problem);
      },
    });
    if (!raw) return null;
    const clean = normalizePath(raw);
    if (clean === was && mode === "rename") return null;
    return clean;
  }

  private async addFolder(): Promise<void> {
    const prefix = this.selectedFolder ? `${this.selectedFolder}/` : "";
    let suggest = `${prefix}${this.isPython ? "modules" : "include"}`;
    let n = 1;
    while (this.emptyFolders.has(suggest) || this.tabs.some((f) => f.name.startsWith(`${suggest}/`))) {
      suggest = `${prefix}folder${n++}`;
    }
    const raw = await promptDialog({
      title: t("New folder"),
      label: t("Folder name"),
      value: suggest,
      placeholder: this.isPython ? "drivers" : "include",
      hint: t("Supports nested paths like src/drivers."),
      confirmLabel: t("Create"),
      validate: (got) => {
        const clean = normalizePath(got);
        const problem = folderProblem(clean);
        return problem ? t(problem) : null;
      },
    });
    if (!raw) return;
    const clean = normalizePath(raw);
    this.emptyFolders.add(clean);
    this.collapsedFolders.delete(clean);
    this.selectedFolder = clean;
    this.drawExplorer();
  }

  private async addFile(folder = this.selectedFolder): Promise<void> {
    const ext = this.isPython ? ".py" : ".h";
    const prefix = folder ? `${folder}/` : "";
    let n = 1;
    while (this.tabs.some((x) => x.name === `${prefix}file${n}${ext}`)) n++;
    const name = await this.askName(`${prefix}file${n}${ext}`, this.tabs.map((x) => x.name), "create");
    if (name) {
      if (name.includes("/")) this.emptyFolders.delete(name.slice(0, name.lastIndexOf("/")));
      this.add(name, /\.h(pp)?$/.test(name) ? "#pragma once\n\n" : isLibrariesFile(name) ? DEFAULT_MANIFEST_HEADER : "");
    }
  }

  add(name: string, text: string): void {
    this.tabs.push({ name, text, state: this.fresh({ name, text }), problems: [] });
    this.show(this.tabs.length - 1);
    this.save();
  }

  private async rename(i: number): Promise<void> {
    const name = await this.askName(this.tabs[i].name, this.tabs.filter((_, k) => k !== i).map((x) => x.name), "rename");
    if (!name) return;
    this.tabs[i].name = name;
    this.tabs[i].state = this.fresh({ name, text: this.tabs[i].text });
    if (i === this.current) this.view.setState(this.tabs[i].state);
    this.drawTabs();
    this.save();
  }

  private async remove(i: number): Promise<void> {
    const target = this.tabs[i];
    if (!target) return;
    if (target.text.trim()) {
      const ok = await confirmDialog({
        title: t("Delete file"),
        message: t("Delete {0}? This cannot be undone.", target.name),
        confirmLabel: t("Delete"),
        danger: true,
      });
      if (!ok) return;
    }
    const mode = this.currentMode();
    this.tabs.splice(i, 1);
    const fallback = mode === "py"
      ? Math.max(0, this.tabs.findIndex((f) => f.name.endsWith(".py")))
      : Math.max(0, this.tabs.findIndex((f) => f.name.endsWith(".ino")));
    this.current = Math.min(fallback, Math.max(0, this.tabs.length - 1));
    this.show(this.current);
    this.save();
  }

  /** Open the Export Project ZIP dialog (PlatformIO, Arduino IDE, MicroPython, ESP-IDF). */
  openExportZip(): void {
    const targets = exportTargetsForBoard(this.board, this.isPython);
    let selected: ExportTarget = targets[0]?.id ?? "platformio";
    const ctx = this.onGetExportContext?.() ?? {};
    const preview = h("pre", { className: "mono export-preview" });
    const desc = h("p", { className: "muted small" });
    const select = h("select", {
      "aria-label": "Export target",
      onchange: () => {
        selected = select.value as ExportTarget;
        renderPreview();
      },
    }, ...targets.map((opt) => h("option", { value: opt.id, selected: opt.id === selected }, opt.label))) as HTMLSelectElement;

    const buildNow = () => {
      const curFiles = this.files();
      return exportProjectZip({
        target: selected,
        board: this.board || "uno",
        boardName: ctx.boardName,
        projectName: ctx.projectName,
        files: curFiles,
        pythonLibs: usedPythonPackages(curFiles, this.pyOwn),
        circuitJson: ctx.circuitJson ?? null,
      });
    };

    const renderPreview = () => {
      const opt = targets.find((x) => x.id === selected);
      desc.textContent = opt ? t(opt.summary) : "";
      const { entries } = buildNow();
      preview.textContent = entries.map((e) => e.path).join("\n");
    };
    renderPreview();

    const download = () => {
      const { fileName, bytes } = buildNow();
      const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const a = h("a", { href: url, download: fileName });
      a.click();
      URL.revokeObjectURL(url);
      this.exportDialog.close();
    };

    this.exportDialog.replaceChildren(
      h("header", { className: "share-head" },
        h("h2", {}, "Export Project ZIP"),
        h("button", { className: "icon quiet", "data-icon": "x", title: "Close", "aria-label": "Close", onclick: () => this.exportDialog.close() }),
      ),
      h("p", { className: "muted small" }, "Package your code, folders, libraries.txt, and circuit diagram ready to build locally."),
      h("label", { className: "share-field" },
        h("span", { className: "small muted" }, "Target toolchain"),
        select,
      ),
      desc,
      preview,
      h("div", { className: "buttons" },
        h("button", { className: "primary", "data-icon": "down2", onclick: download }, "Download ZIP"),
        h("button", { onclick: () => this.exportDialog.close() }, "Close"),
      ),
    );
    if (!this.exportDialog.open) this.exportDialog.showModal();
  }

  // ---- compiling

  stop(): void {
    if (!this.activeJob) return;
    const job = this.activeJob;
    this.activeJob = null;
    job.abort.abort();
    this.avr.stop();
    this.pio.stop();
    this.onState();
  }

  private setJobStatus(job: CompileJob, text: string): void {
    job.status = text;
    if (this.activeJob === job) this.renderStatusLine();
  }

  private async inLinux(job: CompileJob, files: SourceFile[], libs: LibraryInfo[]): Promise<Built> {
    const start = performance.now();
    const passed = () => Math.round((performance.now() - start) / 1000);
    let what = "Starting";
    let loaded = 0;
    const show = () => this.setJobStatus(job, `${saying(what)}… ${passed()} s${loaded ? t(", {0} MB read", (loaded / 1e6).toFixed(0)) : ""}`);
    const said = setInterval(show, 1000);
    const bar = h("progress", { "aria-label": "Compiling" });
    const log = h("pre", { className: "live", tabIndex: 0, "aria-label": "Compiler output" });
    job.progressEl = bar;
    job.logPre = log;
    if (this.boardId === job.boardId) {
      this.out.hidden = false;
      this.out.replaceChildren(bar, log);
    }
    const lines: string[] = [];
    let due = 0;
    const line = (text: string) => {
      lines.push(text);
      if (lines.length > 2000) lines.shift();
      due ||= window.setTimeout(() => {
        due = 0;
        const viewing = this.boardId === job.boardId && this.out.contains(log);
        const follow = viewing && this.out.scrollHeight - this.out.scrollTop - this.out.clientHeight < 40;
        log.textContent = lines.join("\n");
        if (follow) this.out.scrollTop = this.out.scrollHeight;
      }, 150);
    };
    try {
      const r = await this.pio.build(job.board, files, libs, job.abort.signal, {
        step: (w) => {
          if (w === what) return;
          what = w;
          line(`[${passed()} s] ${w}`);
          show();
        },
        line, loaded: (b) => (loaded = b),
      });
      const elapsed = ((performance.now() - start) / 1000).toFixed(1);
      const cacheTag = r.cache === "artifact" ? t("cached") : r.cache === "recipe-incremental" ? t("incremental") : r.cache === "recipe" ? t("fast") : "";
      const summary = r.image
        ? (cacheTag ? t("{0} bytes, {1} s ({2})", r.image.length, elapsed, cacheTag) : t("{0} bytes, {1} s", r.image.length, elapsed))
        : t("It could not be compiled.");
      return { image: r.image, name: "sketch.bin", log: r.log || lines.join("\n"), problems: r.problems, summary };
    } finally {
      clearInterval(said);
      clearTimeout(due);
      log.textContent = lines.join("\n");
    }
  }

  /** The person's libraries that a set of sketch files uses (via `#include` or `libraries.txt`). */
  private needed(files: SourceFile[] = this.files()): LibraryInfo[] {
    const codeFiles = filterCodeFiles(files);
    const byInclude = wanted(codeFiles.map((f) => f.text), this.own);
    const manifest = findManifestFile(files);
    if (!manifest) return byInclude;
    const specs = parseLibrariesTxt(manifest.text);
    const used = new Set(byInclude);
    for (const spec of specs) {
      if (spec.kind === "py") continue;
      const hit = this.own.find((l) => l.name.toLowerCase() === spec.name.toLowerCase());
      if (hit) used.add(hit);
    }
    return [...used];
  }

  /** Record a library into the active board's `libraries.txt` tab without stealing focus. */
  private recordLibraryInManifest(
    name: string,
    version: string | undefined,
    kind: "auto" | "py" = "auto",
    localOnly = false,
  ): void {
    const idx = this.tabs.findIndex((f) => isLibrariesFile(f.name));
    if (localOnly && idx < 0) return;
    const prev = idx >= 0 ? this.tabs[idx].text : "";
    const next = localOnly
      ? noteLocalLibraryInManifest(prev, name)
      : upsertLibraryInManifest(prev, { name, version, kind });
    if (next === prev && idx >= 0) return;
    if (idx >= 0) {
      this.tabs[idx].text = next;
      if (this.current === idx) {
        this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: next } });
      } else {
        this.tabs[idx].state = this.fresh({ name: this.tabs[idx].name, text: next });
      }
      this.save();
    } else {
      this.tabs.push({
        name: LIBRARIES_FILE,
        text: next,
        state: this.fresh({ name: LIBRARIES_FILE, text: next }),
        problems: [],
      });
      this.drawTabs();
      this.save();
    }
  }

  /** Open or create `libraries.txt` pre-populated with libraries currently used by this project. */
  private openLibrariesTxt(): void {
    const existing = this.tabs.findIndex((f) => isLibrariesFile(f.name));
    if (existing >= 0) {
      this.libraries.close();
      this.show(existing);
      return;
    }
    let text = DEFAULT_MANIFEST_HEADER;
    if (this.isPython) {
      const pkgs = usedPythonPackages(this.files(), this.pyOwn).filter((p) => p.source !== "custom");
      const hasIno = this.tabs.some((f) => f.name.endsWith(".ino"));
      for (const p of pkgs) {
        text = upsertLibraryInManifest(text, { name: p.name, version: p.version, kind: hasIno ? "py" : "auto" });
      }
      if (!pkgs.length) text += "# Example:\n# ssd1306\n# umqtt.simple\n";
    } else {
      const used = this.needed(this.files());
      for (const l of used) {
        text = l.origin === "index"
          ? upsertLibraryInManifest(text, { name: l.name, version: l.version, kind: "auto" })
          : noteLocalLibraryInManifest(text, l.name);
      }
      if (!used.length) text += "# Example:\n# ArduinoJson@7.2.0\n# PubSubClient@2.8\n";
    }
    this.libraries.close();
    this.add(LIBRARIES_FILE, text);
  }

  /** Auto-install any missing Arduino C++ libraries declared in `libraries.txt` before compile. */
  private async ensureManifestLibraries(job: CompileJob, files: SourceFile[], isAvr: boolean): Promise<void> {
    const manifest = findManifestFile(files);
    if (!manifest) return;
    const specs = parseLibrariesTxt(manifest.text);
    if (!specs.length) return;
    if (isAvr && !this.offered.length) {
      this.offered = await this.avr.libraries().catch(() => []);
    }
    const missing = missingArduinoSpecs(specs, this.own, isAvr ? this.offered : []);
    if (!missing.length) return;
    for (const spec of missing) {
      job.abort.signal.throwIfAborted();
      const label = formatLibrarySpec(spec);
      this.setJobStatus(job, t("Installing {0}…", label));
      const have = this.own
        .filter((l) => l.name.toLowerCase() !== spec.name.toLowerCase())
        .map((l) => l.name);
      const { libraries } = await this.index.fetch(spec.name, spec.version, have, job.abort.signal, (p) => {
        this.setJobStatus(job, `${saying(p.what)}…`);
      });
      job.abort.signal.throwIfAborted();
      for (const l of libraries) await shelf.put(l);
      this.own = await shelf.all();
    }
  }

  /** Auto-install any missing MicroPython packages declared in `libraries.txt` before running `.py`. */
  private async ensureManifestPythonPackages(files: SourceFile[]): Promise<void> {
    const manifest = findManifestFile(files);
    if (!manifest) return;
    const specs = parseLibrariesTxt(manifest.text);
    if (!specs.length) return;
    const missing = missingPythonSpecs(specs, this.pyOwn, MICROPYTHON_CATALOG);
    if (!missing.length) return;
    for (const spec of missing) {
      const label = formatLibrarySpec(spec);
      this.said.textContent = t("Installing {0}…", label);
      const pkgs = await this.pyIndex.fetchByName(spec.name, spec.version);
      for (const p of pkgs) await pyShelf.put(p);
      this.pyOwn = await pyShelf.all();
    }
  }

  async compile(runAfter = true): Promise<boolean> {
    return this.compileBoard({
      boardId: this.boardId,
      board: this.board,
      storageKey: this.storageKey || this.board,
      label: this.boardLabel,
    }, runAfter);
  }

  /** Compile a specific board without switching away from or disturbing the currently viewed board. */
  async compileBoard(target: CompileTarget, runAfter = true): Promise<boolean> {
    if (this.activeJob) return false;
    const files = this.filesFor(target.board, target.storageKey, target.boardId);
    const session = this.sessions.get(this.sessionKey(target.boardId, target.storageKey));
    const viewedTab = target.boardId === this.boardId
      ? this.tabs[this.current]
      : (session ? session.tabs[session.current] : files[0]);
    const wantPy = session
      ? session.mode === "py"
      : (viewedTab ? viewedTab.name.endsWith(".py") : files[0]?.name.endsWith(".py"));
    const runTab = wantPy
      ? (viewedTab && viewedTab.name.endsWith(".py") ? viewedTab : files.find((f) => f.name.endsWith(".py")) ?? files[0])
      : (viewedTab && !/\.(?:txt|md|json)$/i.test(viewedTab.name) ? viewedTab : files.find((f) => f.name.endsWith(".ino")) ?? files[0]);
    if (runTab && runTab.name.endsWith(".py") && this.onRunPython) {
      try {
        await this.ensureManifestPythonPackages(files);
      } catch (err) {
        const text = tl(err instanceof Error ? err.message : String(err));
        this.applyReport(target, { name: runTab.name, log: text, problems: [], summary: t("Could not install libraries from libraries.txt.") });
        return false;
      }
      await this.onRunPython(target.boardId, runTab.text, filterCodeFiles(files), runTab.name);
      const session = this.getOrCreateSession(target.board, target.storageKey, target.boardId);
      session.built = { name: runTab.name, log: "", problems: [], summary: t("Sent via MicroPython Raw-REPL.") };
      if (this.boardId === target.boardId) this.renderCompilePane();
      return true;
    }

    const abort = new AbortController();
    const job: CompileJob = {
      boardId: target.boardId,
      board: target.board,
      storageKey: target.storageKey,
      label: target.label ?? "",
      abort,
      status: t("Compiling…"),
      progressEl: null,
      logPre: null,
    };
    this.activeJob = job;
    const edits = this.editsFor(target.boardId);
    const isAvr = Object.hasOwn(TARGETS, target.board);
    this.onState();
    this.renderStatusLine();
    try {
      let canInPage = isAvr || this.pioReady.get(target.board) === true;
      if (!canInPage && PIO_BOARDS.includes(target.board)) {
        const info = await this.pio.available(target.board);
        canInPage = !!info;
        this.pioReady.set(target.board, canInPage);
        if (canInPage && this.board === target.board) {
          this.here = true;
          this.how.hidden = HOSTED;
        }
      }
      const inPage = HOSTED ? canInPage : canInPage && (this.how.hidden || this.how.value === "page");
      if (HOSTED && !inPage) throw new Error(NOT_HERE);
      await this.ensureManifestLibraries(job, files, isAvr);
      const codeFiles = filterCodeFiles(files);
      const libs = this.needed(files);
      const r = inPage
        ? await (isAvr ? this.inPage(job, codeFiles) : this.inLinux(job, codeFiles, libs))
        : await this.onServer(job, codeFiles, libs);
      if (abort.signal.aborted) return false;
      this.applyReport(target, r);
      if (r.image) {
        this.onBuilt(target.boardId, r.name, r.image, edits, runAfter);
        return true;
      }
      return false;
    } catch (err) {
      const text = abort.signal.aborted ? t("Stopped.") : tl(err instanceof Error ? err.message : String(err));
      this.applyReport(target, { name: "", log: abort.signal.aborted ? "" : text, problems: [], summary: abort.signal.aborted ? text : t("It could not be compiled.") });
      return false;
    } finally {
      if (this.activeJob === job) this.activeJob = null;
      this.renderCompilePane();
      this.onState();
    }
  }

  private async inPage(job: CompileJob, files: SourceFile[]): Promise<Built> {
    const start = performance.now();
    const r = await this.avr.build(job.board, files, this.own, (what) => this.setJobStatus(job, `${saying(what)}…`));
    const share = (n: number, of: number) => t("{0} bytes ({1}%)", n, Math.round((n / of) * 100));
    const log = r.log;
    return {
      image: r.ok ? (r.elf ?? new TextEncoder().encode(r.hex)) : undefined, name: r.elf ? "sketch.elf" : "sketch.hex", log, problems: r.problems,
      summary: r.ok ? t("Flash {0}, memory {1}, {2} s", share(r.flash, r.flashMax), share(r.ram, r.ramMax), ((performance.now() - start) / 1000).toFixed(1)) + (r.libraries.length ? t(". Libraries: {0}", r.libraries.join(", ")) : "") : t("It could not be compiled."),
    };
  }

  private async onServer(job: CompileJob, files: SourceFile[], libs: LibraryInfo[]): Promise<Built> {
    const res = await fetch("/api/compile", { method: "POST", signal: job.abort.signal, headers: { "x-lioslab": "1" }, body: JSON.stringify({ board: job.board, files, libraries: libs.map((l) => ({ name: l.name, version: l.version, files: Object.fromEntries([...l.files!].map(([n, d]) => [n, base64(d)])) })) }) });
    if (!(res.headers.get("content-type") ?? "").includes("json")) throw new Error(t("Compiling for this board needs the development server (npm run dev) and arduino-cli."));
    const r = (await res.json()) as { error?: string; image?: string; name?: string; log?: string };
    const log = (r.error ?? r.log ?? "").trim();
    const bytes = r.image ? Uint8Array.from(atob(r.image), (c) => c.charCodeAt(0)) : undefined;
    return { image: r.error ? undefined : bytes, name: r.name ?? "sketch", log, problems: parseProblems(log), summary: r.error || !bytes ? t("It could not be compiled.") : t("Done.") };
  }

  private applyReport(target: CompileTarget, r: Built): void {
    const session = this.getOrCreateSession(target.board, target.storageKey, target.boardId);
    session.built = r;
    const findTab = (p: Problem) => session.tabs.findIndex((x) => x.name === p.file);
    for (const [i, x] of session.tabs.entries()) x.problems = r.problems.filter((p) => findTab(p) === i);
    if (this.boardId === target.boardId) {
      this.drawTabs();
      this.mark();
      this.paintBuiltReport(r, true);
      this.said.textContent = r.summary;
    }
  }

  private paintBuiltReport(r: Built, jumpToFirstError: boolean): void {
    const here = (p: Problem) => this.tabs.findIndex((x) => x.name === p.file);
    const links = r.problems.filter((p) => p.severity !== "note" && here(p) >= 0);
    this.out.hidden = !r.log.trim();
    const missing = /fatal error: ([\w./+-]+): No such file/.exec(r.log)?.[1];
    this.out.replaceChildren(
      ...(missing ? [h("button", { className: "problem error", onclick: () => void this.showLibraries(missing.replace(/\.h(pp)?$/, "")) }, t("Find a library with {0}", missing))] : []),
      ...links.slice(0, 50).map((p) => h("button", { className: `problem ${p.severity}`, onclick: () => this.goTo(here(p), p) }, `${p.file}:${p.line} ${p.message}`)),
      links.length ? h("details", {}, h("summary", {}, "All output"), h("pre", {}, r.log)) : h("pre", {}, r.log),
    );
    if (jumpToFirstError) {
      const first = links.find((p) => p.severity === "error");
      if (first) this.goTo(here(first), first);
    }
  }

  private at(line: number, column: number): number {
    const doc = this.view.state.doc;
    const l = doc.line(Math.max(1, Math.min(line, doc.lines)));
    return Math.min(l.to, l.from + Math.max(0, column - 1));
  }

  private goTo(i: number, p: Problem): void {
    if (i !== this.current) this.show(i);
    const at = this.at(p.line, p.column);
    this.view.dispatch({ selection: { anchor: at }, scrollIntoView: true });
    this.view.focus();
  }

  /** Underline the problems of the file that is shown. */
  private mark(): void {
    if (this.viewingDiagram || this.viewingScene || !this.tabs[this.current]) return;
    const list = this.tabs[this.current].problems.map((p): Diagnostic => {
      const from = this.at(p.line, p.column);
      const word = this.view.state.wordAt(from);
      return { from: word?.from ?? from, to: word?.to ?? this.view.state.doc.lineAt(from).to, severity: p.severity === "note" ? "info" : p.severity, message: p.message };
    });
    this.view.dispatch(setDiagnostics(this.view.state, list));
  }

  // ---- libraries

  private async showLibraries(query = this.query): Promise<void> {
    if (this.isPython) return this.showPythonLibraries(query);
    this.query = query;
    const inPage = !this.how.hidden;
    const status = h("p", { className: "muted small", role: "status" });
    const results = h("div", { className: "shelf" });
    const mine = h("div", { className: "shelf" });
    const note = h("p", { className: "muted small" });
    const find = h("input", {
      type: "search", value: query, placeholder: "Search 10 000 Arduino libraries: dht, oled, servo…", "aria-label": "Search libraries", autocomplete: "off", spellcheck: false,
      oninput: () => {
        this.query = find.value;
        clearTimeout(wait);
        wait = setTimeout(() => void this.search(results, status), 250);
      },
      onkeydown: (e: KeyboardEvent) => e.key === "Enter" && (e.preventDefault(), clearTimeout(wait), void this.search(results, status)),
    });
    let wait: ReturnType<typeof setTimeout> | undefined;
    const every = h("input", { type: "checkbox", checked: this.everyBoard, onchange: () => { this.everyBoard = every.checked; void this.search(results, status); } });
    this.libraries.replaceChildren(
      h("h2", {}, "Libraries"),
      h("div", { className: "bar" }, find, h("label", { className: "small" }, every, " for other boards too")),
      this.progress, status, results,
      h("h3", {}, "Installed"), note, mine,
      h("div", { className: "buttons" },
        h("button", { onclick: () => this.openLibrariesTxt(), title: "Open or create libraries.txt for reproducible builds" }, "libraries.txt"),
        h("button", { onclick: () => this.zip.click() }, "Add ZIP"),
        h("button", { onclick: () => this.libraries.close() }, "Close")),
    );
    if (inPage && this.avrBoard && !this.offered.length) this.offered = await this.avr.libraries().catch(() => []);
    this.libraries.onclose = () => this.installing?.abort.abort();
    if (!this.libraries.open) this.libraries.showModal();
    find.focus();
    void this.search(results, status);
    const row = (l: LibraryInfo, own: boolean) => h("div", { className: "library" },
      h("div", {}, h("strong", {}, l.name), ` ${l.version}`, h("div", { className: "muted small about" }, l.about)),
      h("button", { onclick: () => this.include(l) }, "Include"),
      own ? h("button", { className: "danger", onclick: async () => { await shelf.remove(l.name); this.own = await shelf.all(); void this.showLibraries(); } }, "Remove") : null);
    try {
      const info = inPage && !this.avrBoard ? await this.pio.available(this.board) : null;
      note.textContent = info ? t("{0} also brings {1}.", info.platform, info.libraries.join(", ")) : inPage ? "" : t("arduino-cli also uses the libraries installed on this computer. Yours come first.");
      if (inPage && this.avrBoard) this.offered = await this.avr.libraries();
      mine.replaceChildren(...this.own.map((l) => row(l, true)), ...(inPage && this.avrBoard ? this.offered.filter((o) => !this.own.some((l) => l.name === o.name)) : []).map((l) => row(l, false)));
    } catch (err) {
      note.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  private async search(results: HTMLElement, status: HTMLElement): Promise<void> {
    const n = ++this.asked;
    const query = this.query.trim();
    if (!query) {
      status.textContent = t("From the Arduino library index, the one arduino-cli searches. It is loaded when you search (6 MB).");
      return results.replaceChildren();
    }
    status.classList.remove("bad");
    status.textContent = t("Searching…");
    try {
      const { total, list } = await this.index.search(query, this.board, this.everyBoard);
      if (n !== this.asked) return;
      status.textContent = !total ? t(this.everyBoard ? "No library matches." : "No library matches for this board.")
        : t(total === 1 ? "{0} library" : "{0} libraries", total) + (total > list.length ? t(", the best {0} shown", list.length) : "") + ".";
      results.replaceChildren(...list.map((f) => this.foundRow(f, status)));
      results.scrollTop = 0;
    } catch (err) {
      if (n === this.asked) status.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  private foundRow(f: Found, status: HTMLElement): HTMLElement {
    const have = [...this.own, ...(this.avrBoard && !this.how.hidden ? this.offered : [])].find((l) => l.name === f.name);
    const version = h("select", { "aria-label": t("Version of {0}", f.name) }, ...f.versions.slice(0, 60).map((v) => h("option", { value: v, selected: v === (have?.version ?? f.versions[0]) }, v)));
    const busy = this.installing?.name === f.name;
    const label = () => t(busy ? "Installing…" : !have ? "Install" : version.value === have.version ? "Installed" : "Change");
    const go = h("button", { className: "primary", disabled: !!this.installing || (!!have && version.value === have.version), onclick: () => void this.install(f, version.value, go, status) }, label());
    go.setAttribute("aria-busy", String(busy));
    go.dataset.idle = label();
    version.onchange = () => {
      go.textContent = go.dataset.idle = label();
      go.disabled = !!this.installing || (!!have && version.value === have.version);
    };
    return h("div", { className: "library" },
      h("div", {},
        h("strong", {}, f.name), h("span", { className: "muted small" }, t(" by {0}", f.author) + (f.fits ? "" : t(" · for {0}", f.architectures.join(", ")))),
        h("div", { className: "small about" }, f.about),
        h("div", { className: "muted small" }, `${f.category} · ${f.size < 1e6 ? `${Math.ceil(f.size / 1e3)} kB` : `${(f.size / 1e6).toFixed(1)} MB`}${f.needed ? t(" · used by {0} others", f.needed) : ""}`, f.website ? " · " : "", f.website ? h("a", { href: f.website, target: "_blank", rel: "noreferrer noopener" }, "website") : "")),
      version, go);
  }

  private async install(f: Found, version: string, go: HTMLButtonElement, status: HTMLElement): Promise<void> {
    if (this.installing) return;
    const abort = new AbortController();
    this.installing = { name: f.name, abort };
    const what = h("span", { className: "small" });
    const bar = h("progress", { max: 1, "aria-label": t("Installing {0}", f.name) });
    const cancel = h("button", { onclick: () => abort.abort() }, "Cancel");
    this.progress.replaceChildren(h("div", {}, what, bar), cancel);
    this.progress.hidden = false;
    this.libraries.querySelector(".installed")?.remove();
    for (const b of this.libraries.querySelectorAll<HTMLButtonElement>(".library .primary")) b.disabled = true;
    go.textContent = t("Installing…");
    go.setAttribute("aria-busy", "true");
    let done: HTMLElement | null = null;
    let failed = "";
    try {
      // Not what comes with the compiler in the page: the other boards need it too.
      const have = this.own.map((l) => l.name);
      const { libraries, missing } = await this.index.fetch(f.name, version, have, abort.signal, (p) => {
        what.textContent = `${saying(p.what)}…`;
        if (p.share === undefined) bar.removeAttribute("value");
        else bar.value = p.share;
      });
      abort.signal.throwIfAborted();
      what.textContent = t("Saving…");
      cancel.disabled = true;
      for (const l of libraries) await shelf.put(l);
      this.own = await shelf.all();
      const installedRoot = libraries.at(-1);
      if (installedRoot) this.recordLibraryInManifest(installedRoot.name, installedRoot.version, "auto");
      const said = t("Installed {0}.", libraries.map((l) => `${l.name} ${l.version}`).join(", ")) + (missing.length ? t(" Not in the index: {0}.", missing.join(", ")) : "");
      done = h("p", { className: "installed", role: "status" }, `✓ ${said} `, h("button", { onclick: () => this.include(libraries.at(-1)!) }, "Include in the sketch"));
    } catch (err) {
      failed = abort.signal.aborted ? t("Cancelled; nothing was installed.") : tl(err instanceof Error ? err.message : String(err));
    } finally {
      this.installing = null;
      this.progress.hidden = true;
    }
    if (!this.libraries.open) return;
    if (done) {
      await this.showLibraries();
      this.libraries.querySelector(".bar")?.after(done);
      return;
    }
    const now = this.libraries.querySelector<HTMLElement>(".shelf");
    if (now) await this.search(now, status);
    status.textContent = failed;
    status.classList.toggle("bad", !abort.signal.aborted);
  }

  private include(l: LibraryInfo): void {
    if (this.viewingDiagram || this.viewingScene || !/\.(?:ino|c|cpp|h|hpp)$/i.test(this.tabs[this.current]?.name ?? "")) {
      const targetIdx = this.tabs.findIndex((f) => f.name.endsWith(".ino"));
      if (targetIdx >= 0) this.show(targetIdx);
    }
    const text = this.view.state.doc.toString();
    // Of several headers, the one that is called like the library.
    const bare = (x: string) => x.toLowerCase().replace(/\.h(pp)?$/, "").replace(/[^a-z0-9]/g, "");
    const main = l.headers.find((x) => bare(x) === bare(l.name)) ?? [...l.headers].sort((a, b) => Number(bare(l.name).startsWith(bare(b))) - Number(bare(l.name).startsWith(bare(a))))[0];
    const lines = (main ? [main] : []).map((x) => `#include <${x}>\n`).filter((x) => !text.includes(x.trim()));
    if (lines.length) this.view.dispatch({ changes: { from: 0, insert: lines.join("") } });
    if (l.origin === "index") this.recordLibraryInManifest(l.name, l.version, "auto");
    else if (l.origin === "zip") this.recordLibraryInManifest(l.name, undefined, "auto", true);
    this.libraries.close();
    this.view.focus();
  }

  private async showPythonLibraries(query = this.query): Promise<void> {
    this.query = query;
    const status = h("p", { className: "muted small", role: "status" });
    const results = h("div", { className: "shelf" });
    const mine = h("div", { className: "shelf" });
    const find = h("input", {
      type: "search", value: query, placeholder: "Search MicroPython packages: ssd1306, ili9341, bme280, umqtt…", "aria-label": "Search MicroPython packages", autocomplete: "off", spellcheck: false,
      oninput: () => {
        this.query = find.value;
        clearTimeout(wait);
        wait = setTimeout(() => void this.searchPython(results, status), 200);
      },
      onkeydown: (e: KeyboardEvent) => e.key === "Enter" && (e.preventDefault(), clearTimeout(wait), void this.searchPython(results, status)),
    });
    let wait: ReturnType<typeof setTimeout> | undefined;
    this.libraries.replaceChildren(
      h("h2", {}, "MicroPython Packages"),
      h("div", { className: "bar" }, find),
      this.progress, status, results,
      h("h3", {}, "Installed"), mine,
      h("div", { className: "buttons" },
        h("button", { onclick: () => this.openLibrariesTxt(), title: "Open or create libraries.txt for reproducible builds" }, "libraries.txt"),
        h("button", { onclick: () => this.pyFile.click() }, "Add .py"),
        h("button", { onclick: () => this.libraries.close() }, "Close")),
    );
    this.libraries.onclose = () => this.installing?.abort.abort();
    if (!this.libraries.open) this.libraries.showModal();
    find.focus();
    const row = (l: InstalledPythonLib) => h("div", { className: "library" },
      h("div", {}, h("strong", {}, l.name), ` ${l.version}`, h("div", { className: "muted small about" }, l.about)),
      h("button", { onclick: () => this.importPython(l.importLine, l) }, "Import"),
      h("button", { className: "danger", onclick: async () => { await pyShelf.remove(l.name); this.pyOwn = await pyShelf.all(); void this.showPythonLibraries(); } }, "Remove"));
    mine.replaceChildren(...this.pyOwn.map(row));
    void this.searchPython(results, status);
  }

  private async searchPython(results: HTMLElement, status: HTMLElement): Promise<void> {
    const n = ++this.asked;
    status.classList.remove("bad");
    status.textContent = t("Searching…");
    try {
      const { total, list, mipLoaded } = await this.pyIndex.search(this.query, true);
      if (n !== this.asked) return;
      status.textContent = !total
        ? t("No MicroPython package matches.")
        : `${t(total === 1 ? "{0} package" : "{0} packages", total)}${mipLoaded ? " · LiosLab + micropython-lib" : " · LiosLab"}`;
      results.replaceChildren(...list.map((f) => this.foundPythonRow(f, status)));
      results.scrollTop = 0;
    } catch (err) {
      if (n === this.asked) status.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  private foundPythonRow(f: FoundPythonLib, status: HTMLElement): HTMLElement {
    const have = this.pyOwn.find((l) => l.name === f.name);
    const busy = this.installing?.name === f.name;
    const label = t(busy ? "Installing…" : have ? "Installed" : "Install");
    const go = h("button", { className: "primary", disabled: !!this.installing || !!have, onclick: () => void this.installPython(f, go, status) }, label);
    return h("div", { className: "library" },
      h("div", {},
        h("strong", {}, f.name), h("span", { className: "muted small" }, ` ${f.version} · ${f.author}`),
        h("div", { className: "small about" }, f.about),
        h("div", { className: "muted small" }, `${f.category} · ${f.importLine}`)),
      have ? h("button", { onclick: () => this.importPython(have.importLine, have) }, "Import") : null,
      go);
  }

  private async installPython(f: FoundPythonLib, go: HTMLButtonElement, status: HTMLElement): Promise<void> {
    if (this.installing) return;
    const abort = new AbortController();
    this.installing = { name: f.name, abort };
    go.disabled = true;
    go.textContent = t("Installing…");
    try {
      const pkgs = await this.pyIndex.fetch(f, abort.signal);
      abort.signal.throwIfAborted();
      for (const p of pkgs) await pyShelf.put(p);
      this.pyOwn = await pyShelf.all();
      const installed = pkgs.at(-1)!;
      const pyKind = this.tabs.some((tab) => tab.name.endsWith(".ino")) ? "py" : "auto";
      this.recordLibraryInManifest(installed.name, installed.version, pyKind);
      const done = h("p", { className: "installed", role: "status" }, `✓ ${t("Installed {0}.", pkgs.map((p) => p.name).join(", "))} `,
        h("button", { onclick: () => this.importPython(installed.importLine, installed) }, "Import"));
      if (this.libraries.open) {
        await this.showPythonLibraries();
        this.libraries.querySelector(".bar")?.after(done);
      }
    } catch (err) {
      status.classList.add("bad");
      status.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      this.installing = null;
    }
  }

  private importPython(line: string, pkg?: InstalledPythonLib): void {
    if (this.viewingDiagram || this.viewingScene || !(this.tabs[this.current]?.name ?? "").endsWith(".py")) {
      const targetIdx = this.tabs.findIndex((f) => f.name.endsWith(".py"));
      if (targetIdx >= 0) this.show(targetIdx);
    }
    const text = this.view.state.doc.toString();
    const clean = line.trim();
    if (clean && !text.includes(clean)) {
      this.view.dispatch({ changes: { from: 0, insert: `${clean}\n` } });
    }
    if (pkg) {
      const pyKind = this.tabs.some((tab) => tab.name.endsWith(".ino")) ? "py" : "auto";
      this.recordLibraryInManifest(pkg.name, pkg.version, pyKind, pkg.source === "custom");
    }
    this.libraries.close();
    this.view.focus();
  }

  private async addPythonLibrary(): Promise<void> {
    const f = this.pyFile.files?.[0];
    this.pyFile.value = "";
    if (!f) return;
    try {
      const lib = customPythonLib(f.name, await f.text());
      await pyShelf.put(lib);
      this.pyOwn = await pyShelf.all();
      this.recordLibraryInManifest(lib.name, undefined, "py", true);
      await this.showPythonLibraries();
    } catch (err) {
      void noticeDialog(f.name, err instanceof Error ? err.message : String(err));
    }
  }

  private async addLibrary(): Promise<void> {
    const f = this.zip.files?.[0];
    this.zip.value = "";
    if (!f) return;
    try {
      const l = await readLibrary(new Uint8Array(await f.arrayBuffer()));
      await shelf.put(l);
      this.own = await shelf.all();
      this.recordLibraryInManifest(l.name, undefined, "auto", true);
      await this.showLibraries();
    } catch (err) {
      void noticeDialog(f.name, err instanceof Error ? err.message : String(err));
    }
  }
}
