// The text editor, for sketches and for the code of parts.

import { autocompletion, closeBrackets, closeBracketsKeymap, completeAnyWord, completionKeymap, startCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { copyLineDown, copyLineUp, defaultKeymap, deleteLine, history, historyKeymap, indentLess, indentMore, indentSelection, indentWithTab, moveLineDown, moveLineUp, toggleComment } from "@codemirror/commands";
import { cpp } from "@codemirror/lang-cpp";
import { javascript } from "@codemirror/lang-javascript";
import { xml } from "@codemirror/lang-xml";
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, indentUnit, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { lintGutter, lintKeymap } from "@codemirror/lint";
import { gotoLine, highlightSelectionMatches, openSearchPanel, search, searchKeymap, selectNextOccurrence, selectSelectionMatches } from "@codemirror/search";
import { EditorSelection, EditorState, RangeSet, StateEffect, StateField, type Extension } from "@codemirror/state";
import { crosshairCursor, Decoration, type DecorationSet, drawSelection, dropCursor, EditorView, gutter, GutterMarker, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, rectangularSelection, type KeyBinding } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { createLspCompletionSource, createLspExtensions, type LspCodeMirrorOptions } from "./lsp/cm-extension.ts";

export type Language = "cpp" | "js" | "tsx" | "svg" | "py" | "txt" | "md" | "json";

const manifestLang = StreamLanguage.define({
  languageData: { commentTokens: { line: "#" } },
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match("#")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.sol() && stream.match(/^(?:py|python|mip):/i)) return "keyword";
    if (stream.match(/^(?:@|==)\s*[^\s#]+/)) return "number";
    if (stream.match(/^[^@#=\s]+/)) return "string";
    stream.next();
    return null;
  },
});

const markdownLang = StreamLanguage.define({
  token(stream) {
    if (stream.sol()) {
      if (stream.match(/^#{1,6}\s+.*/)) return "keyword";
      if (stream.match(/^```.*/)) return "comment";
      if (stream.match(/^\s*[-*+]\s+/)) return "operator";
    }
    if (stream.match(/^`[^`]+`/)) return "string";
    if (stream.match(/^\*\*[^*]+\*\*/)) return "typeName";
    stream.next();
    return null;
  },
});

const jsonLang = StreamLanguage.define({
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match(/^"(?:[^"\\]|\\.)*"(?=\s*:)/)) return "keyword";
    if (stream.match(/^"(?:[^"\\]|\\.)*"/)) return "string";
    if (stream.match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/)) return "number";
    if (stream.match(/^(?:true|false|null)\b/)) return "atom";
    stream.next();
    return null;
  },
});

const PY_KEYWORDS = new Set([
  "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else",
  "except", "False", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "None",
  "nonlocal", "not", "or", "pass", "raise", "return", "True", "try", "while", "with", "yield",
]);

const pythonLang = StreamLanguage.define({
  languageData: { commentTokens: { line: "#" } },
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match("#")) {
      stream.skipToEnd();
      return "comment";
    }
    if (stream.match(/^("""|'''|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/)) return "string";
    if (stream.match(/^(0x[0-9a-fA-F_]+|0b[01_]+|\d+(?:\.\d+)?)/)) return "number";
    if (stream.match(/^[A-Za-z_]\w*/)) {
      const w = stream.current();
      if (PY_KEYWORDS.has(w)) return "keyword";
      if (stream.peek() === "(") return "variableName.function";
      return "variableName";
    }
    stream.next();
    return null;
  },
});

const colors = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword], color: "var(--code-keyword)" },
  { tag: [t.processingInstruction, t.macroName, t.meta, t.annotation], color: "var(--code-macro)" },
  { tag: [t.string, t.special(t.string), t.character, t.attributeValue], color: "var(--code-string)" },
  { tag: [t.number, t.bool, t.null, t.literal], color: "var(--code-number)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--muted)", fontStyle: "italic" },
  { tag: [t.typeName, t.className, t.standard(t.typeName), t.tagName], color: "var(--code-type)" },
  { tag: [t.function(t.variableName), t.function(t.definition(t.variableName)), t.attributeName], color: "var(--code-function)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--ink)", backgroundColor: "var(--panel)", fontSize: "12.5px" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.5" },
  ".cm-content": { caretColor: "var(--ink)" },
  ".cm-cursor": { borderLeftColor: "var(--ink)" },
  ".cm-gutters": { backgroundColor: "var(--panel)", color: "var(--muted)", border: "none" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "color-mix(in srgb, var(--ink) 5%, transparent)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: "color-mix(in srgb, var(--accent) 28%, transparent)" },
  ".cm-selectionMatch, .cm-searchMatch": { backgroundColor: "color-mix(in srgb, var(--accent) 18%, transparent)" },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": { backgroundColor: "color-mix(in srgb, var(--accent) 30%, transparent)" },
  ".cm-tooltip, .cm-panels": { backgroundColor: "var(--panel)", color: "var(--ink)", border: "1px solid var(--line)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--line)", borderTop: "none", borderLeft: "none", borderRight: "none" },
  ".cm-search": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", padding: "6px 10px", fontSize: "12px" },
  ".cm-search input.cm-textfield": { backgroundColor: "var(--raised)", color: "var(--ink)", border: "1px solid var(--edge)", borderRadius: "6px", padding: "3px 7px", fontSize: "12px", fontFamily: "var(--mono)" },
  ".cm-search button.cm-button": { backgroundColor: "var(--raised)", backgroundImage: "none", color: "var(--ink)", border: "1px solid var(--edge)", borderRadius: "6px", padding: "3px 8px", fontSize: "12px", cursor: "pointer" },
  ".cm-search button.cm-button:hover": { borderColor: "var(--accent)" },
  ".cm-search label": { display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11.5px", color: "var(--muted)" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--accent)", color: "var(--accent-ink)" },
});

/** VS Code-style Cmd/Ctrl+Alt+Up/Down: add another cursor on the line above or below. */
function addCursorVertical(dir: -1 | 1) {
  return (view: EditorView): boolean => {
    const { state } = view;
    const ranges = [...state.selection.ranges];
    const added: typeof ranges = [];
    for (const r of ranges) {
      const line = state.doc.lineAt(r.head);
      const targetNum = line.number + dir;
      if (targetNum < 1 || targetNum > state.doc.lines) continue;
      const col = r.head - line.from;
      const targetLine = state.doc.line(targetNum);
      const pos = Math.min(targetLine.from + col, targetLine.to);
      added.push(EditorSelection.cursor(pos));
    }
    if (!added.length) return false;
    view.dispatch({
      selection: EditorSelection.create([...ranges, ...added], state.selection.mainIndex),
      scrollIntoView: true,
    });
    return true;
  };
}

/** VS Code-compatible keybindings (multi-cursor, search/replace, line ops, format, autocomplete). */
const vscodeKeymap: KeyBinding[] = [
  { key: "Mod-d", run: selectNextOccurrence, preventDefault: true },
  { key: "Mod-Shift-l", run: selectSelectionMatches, preventDefault: true },
  { key: "Mod-Alt-ArrowUp", run: addCursorVertical(-1), preventDefault: true },
  { key: "Mod-Alt-ArrowDown", run: addCursorVertical(1), preventDefault: true },
  { key: "Alt-ArrowUp", run: moveLineUp, preventDefault: true },
  { key: "Alt-ArrowDown", run: moveLineDown, preventDefault: true },
  { key: "Shift-Alt-ArrowUp", run: copyLineUp, preventDefault: true },
  { key: "Shift-Alt-ArrowDown", run: copyLineDown, preventDefault: true },
  { key: "Mod-Shift-k", run: deleteLine, preventDefault: true },
  { key: "Mod-/", run: toggleComment, preventDefault: true },
  { key: "Mod-f", run: openSearchPanel, preventDefault: true },
  { key: "Mod-h", run: openSearchPanel, preventDefault: true },
  { key: "Mod-g", run: gotoLine, preventDefault: true },
  { key: "Ctrl-Space", run: startCompletion, preventDefault: true },
  { key: "Mod-]", run: indentMore, preventDefault: true },
  { key: "Mod-[", run: indentLess, preventDefault: true },
  { key: "Shift-Alt-f", run: (v) => { reindent(v); return true; }, preventDefault: true },
];

const PART: Completion[] = "pin prop control onControl now after every onFrame resistor switch capacitor inductor diode i2c spi uart use keep powered onPower show pixels tone log warn".split(" ").map((label) => ({ label, type: "method" }));

const part = (c: CompletionContext): CompletionResult | null => {
  const m = c.matchBefore(/\bpart\.\w*/);
  return m ? { from: m.from + 5, options: PART, validFor: /^\w*$/ } : null;
};

const LIOSLAB_3D_COMPLETIONS: Completion[] = [
  { label: "Arena", type: "class", detail: "floor size walls gravity camera" },
  { label: "Group", type: "class", detail: "id pos rot scale" },
  { label: "Box", type: "class", detail: "id pos size color physics mass pickup" },
  { label: "RoundedBox", type: "class", detail: "id pos size radius smoothness color metalness physics" },
  { label: "Cylinder", type: "class", detail: "id pos radius height radiusTop radiusBottom color physics" },
  { label: "Cone", type: "class", detail: "id pos radius height segments color physics" },
  { label: "Sphere", type: "class", detail: "id pos radius segments color physics" },
  { label: "Capsule", type: "class", detail: "id pos radius length color physics" },
  { label: "Torus", type: "class", detail: "id pos radius tube arc color physics" },
  { label: "Plane", type: "class", detail: "pos size color" },
  { label: "Extrude", type: "class", detail: "id pos points depth bevel center color physics" },
  { label: "Mesh", type: "class", detail: "id pos vertices indices flatShading doubleSide color physics" },
  { label: "Model", type: "class", detail: "id src format pos rot scale fit center ground color physics" },
  { label: "Track", type: "class", detail: "preset lineWidth points closed smooth" },
  { label: "Conveyor", type: "class", detail: "id pos size speed dir bind" },
  { label: "Light", type: "class", detail: "kind pos color intensity" },
  { label: "Rover", type: "class", detail: "id pos yaw left right drive" },
  { label: "ArduinoUno", type: "class", detail: "pos rot scale" },
  { label: "L298N", type: "class", detail: "pos rot scale" },
  { label: "BatteryPack", type: "class", detail: "pos rot scale" },
  { label: "Standoff", type: "class", detail: "pos height" },
  { label: "JumperWire", type: "class", detail: "from to color arch" },
  { label: "SG90", type: "class", detail: "bind pos axis min max spring" },
  { label: "MotorJoint", type: "class", detail: "bind pos axis invert" },
  { label: "Gripper", type: "class", detail: "id bind pos radius" },
  { label: "TTWheel", type: "class", detail: "bind pos side radius color" },
  { label: "HCSR04", type: "class", detail: "bind pos rot beam" },
  { label: "VL53L0X", type: "class", detail: "bind pos rot beam" },
  { label: "IRSensor", type: "class", detail: "bind pos rot" },
  { label: "OLED", type: "class", detail: "bind pos rot size" },
  { label: "LCD", type: "class", detail: "bind pos rot size cols rows bg fg" },
  { label: "LED", type: "class", detail: "bind pos color" },
  { label: "RGBLed", type: "class", detail: "bind pos" },
  { label: "Camera", type: "class", detail: "id bind pos rot fov width height fps preview" },
  { label: "Panel", type: "class", detail: "id title pos ('top-right'|'top-left'|'bottom-right'|'bottom-left')" },
  { label: "Stat", type: "class", detail: "label value accent" },
  { label: "Button", type: "class", detail: "label variant onClick" },
  { label: "Select", type: "class", detail: "label value options onChange" },
  { label: "Slider", type: "class", detail: "label value min max step unit onChange" },
  { label: "Toggle", type: "class", detail: "label value onChange" },
  { label: "DrawTool", type: "class", detail: "label active color simplify closed hint onToggle onStroke" },
  { label: "CameraPreview", type: "class", detail: "camera label width height" },
  { label: "useState", type: "function", detail: "(initial) => [value, setValue]" },
  { label: "useHardware", type: "function", detail: "() => { servo, motor, stepper, audio, led, rgb, pixel, signal, text, state, setSensor }" },
  { label: "useFrame", type: "function", detail: "(({ dt, time, getRover, getCameraFrame, getBody, setPos, setVel, setColor, setScale, spawn, raycast, every }) => ...)" },
];

const tsx3d = (c: CompletionContext): CompletionResult | null => {
  const m = c.matchBefore(/[A-Za-z_]\w*/);
  if (!m && !c.explicit) return null;
  return { from: m ? m.from : c.pos, options: LIOSLAB_3D_COMPLETIONS, validFor: /^\w*$/ };
};

const bpMarker = new class extends GutterMarker {
  toDOM(): HTMLElement {
    const dot = document.createElement("span");
    dot.className = "cm-bp-dot";
    dot.textContent = "●";
    return dot;
  }
}();

const setBreakpointsEffect = StateEffect.define<number[]>();
const setActiveLineEffect = StateEffect.define<number | null>();

const breakpointField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setBreakpointsEffect)) {
        const sorted = [...new Set(e.value)].filter((n) => n >= 1 && n <= tr.state.doc.lines).sort((a, b) => a - b);
        next = RangeSet.of(sorted.map((line) => bpMarker.range(tr.state.doc.line(line).from)));
      }
    }
    return next;
  },
});

const debugLineDeco = Decoration.line({ class: "cm-debug-line" });

const activeDebugLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = value.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setActiveLineEffect)) {
        if (e.value !== null && e.value >= 1 && e.value <= tr.state.doc.lines) {
          next = Decoration.set([debugLineDeco.range(tr.state.doc.line(e.value).from)]);
        } else {
          next = Decoration.none;
        }
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export function setEditorBreakpoints(view: EditorView, lines: number[]): void {
  view.dispatch({ effects: setBreakpointsEffect.of(lines) });
}

export function setEditorActiveLine(view: EditorView, line: number | null): void {
  view.dispatch({ effects: setActiveLineEffect.of(line) });
}

export interface EditorOptions {
  language: Language;
  label: string;
  onChange(text: string): void;
  keys?: KeyBinding[];
  /** Headers there are to include. */
  headers?: () => string[];
  /** Optional full LSP context (multi-file, installed library headers, circuit-aware pins, cross-tab Go-to-Definition). */
  lsp?: LspCodeMirrorOptions;
  /** Called when the user clicks the breakpoint gutter on a 1-based line. */
  onToggleBreakpoint?: (line: number) => void;
}

export function editorState(doc: string, o: EditorOptions): EditorState {
  const language: Extension =
    o.language === "cpp" ? cpp()
    : o.language === "js" ? javascript()
    : o.language === "tsx" ? javascript({ typescript: true, jsx: true })
    : o.language === "py" ? pythonLang
    : o.language === "txt" ? manifestLang
    : o.language === "md" ? markdownLang
    : o.language === "json" ? jsonLang
    : xml();

  const lspOpts: LspCodeMirrorOptions | null =
    o.language === "cpp" || o.language === "py"
      ? o.lsp ?? {
          getContext: (text) => ({
            language: o.language as "cpp" | "py",
            activeFile: o.language === "py" ? "main.py" : "sketch.ino",
            files: [{ name: o.language === "py" ? "main.py" : "sketch.ino", text }],
            board: "uno",
            availableHeaders: o.headers?.() ?? [],
          }),
        }
      : null;

  const sources = lspOpts
    ? [createLspCompletionSource(lspOpts), completeAnyWord]
    : o.language === "tsx"
      ? [tsx3d, completeAnyWord]
    : o.language === "js"
      ? [part, completeAnyWord]
      : [completeAnyWord];
  const lspExts: Extension[] = lspOpts ? createLspExtensions(lspOpts) : [];
  const debugExt: Extension[] = o.onToggleBreakpoint
    ? [
        breakpointField,
        activeDebugLineField,
        gutter({
          class: "cm-bp-gutter",
          markers: (v) => v.state.field(breakpointField),
          initialSpacer: () => bpMarker,
          domEventHandlers: {
            mousedown(view, line) {
              const num = view.state.doc.lineAt(line.from).number;
              o.onToggleBreakpoint?.(num);
              return true;
            },
          },
        }),
      ]
    : [];
  return EditorState.create({
    doc,
    extensions: [
      keymap.of(o.keys ?? []),
      ...debugExt,
      lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), foldGutter(),
      EditorState.allowMultipleSelections.of(true), drawSelection(), dropCursor(), rectangularSelection(), crosshairCursor(),
      indentOnInput(), indentUnit.of("  "), bracketMatching(), closeBrackets(),
      search({ top: true }),
      autocompletion({ override: sources, activateOnTyping: true }), highlightActiveLine(), highlightSelectionMatches(), EditorView.lineWrapping, language, syntaxHighlighting(colors), theme, lintGutter(), ...lspExts,
      keymap.of([...vscodeKeymap, ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, ...lintKeymap, indentWithTab]),
      EditorView.contentAttributes.of({ "aria-label": o.label, spellcheck: "false" }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) o.onChange(u.state.doc.toString());
      }),
    ],
  });
}

export function makeEditor(parent: HTMLElement, state: EditorState): EditorView {
  const view = new EditorView({ parent, state });
  // For tests and the console.
  Object.assign(parent, { editor: view });
  return view;
}

export function reindent(view: EditorView): void {
  const { main } = view.state.selection;
  view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
  indentSelection(view);
  const end = view.state.doc.length;
  view.dispatch({ selection: { anchor: Math.min(main.anchor, end) } });
}

export type { EditorState, EditorView };
