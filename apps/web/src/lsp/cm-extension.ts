// CodeMirror 6 adapter for LiosLab's in-browser LspProvider.
// Wires Autocompletion, Hover Docs, Signature Help, Go-to-Definition (F12 & Cmd/Ctrl+Click),
// and Live Syntax Diagnostics into any CodeMirror EditorState.

import {
  snippetCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { linter, type Diagnostic } from "@codemirror/lint";
import { StateField, type Extension } from "@codemirror/state";
import { EditorView, hoverTooltip, keymap, showTooltip, type Tooltip } from "@codemirror/view";
import { defaultLspEngine } from "./engine.ts";
import type { LspCompletionItem, LspDocumentContext, LspLocation, LspProvider } from "./types.ts";

export interface LspCodeMirrorOptions {
  /** Returns the current document + project + circuit context. */
  getContext: (activeDocText: string) => LspDocumentContext;
  /** Jump handler for Go-to-Definition (same file or cross-tab). */
  onGotoDefinition?: (loc: LspLocation) => void;
  /** Optional custom LspProvider (defaults to BrowserLanguageEngine). */
  provider?: LspProvider;
}

function cmCompletionType(kind: LspCompletionItem["kind"]): string {
  switch (kind) {
    case "function": return "function";
    case "method": return "method";
    case "class": return "class";
    case "variable": return "variable";
    case "constant": return "constant";
    case "property": return "property";
    case "keyword": return "keyword";
    case "type": return "type";
    case "module": return "namespace";
    case "pin": return "constant";
    default: return "text";
  }
}

function toCmCompletion(item: LspCompletionItem): Completion {
  const base: Completion = {
    label: item.label,
    type: cmCompletionType(item.kind),
    detail: item.detail,
    info: item.documentation,
    boost: item.boost,
  };
  if (item.snippet && item.insertText) {
    return snippetCompletion(item.insertText, base);
  }
  if (item.insertText) {
    return { ...base, apply: item.insertText };
  }
  return base;
}

/** Build a CodeMirror CompletionSource backed by LspProvider. */
export function createLspCompletionSource(opts: LspCodeMirrorOptions): CompletionSource {
  const provider = opts.provider ?? defaultLspEngine;
  return (c: CompletionContext): CompletionResult | null => {
    const ctx = opts.getContext(c.state.doc.toString());
    const res = provider.complete(ctx, c.pos, c.explicit);
    if (!res || !res.items.length) return null;
    return {
      from: res.from,
      options: res.items.map(toCmCompletion),
      validFor: res.validFor,
    };
  };
}

function buildHoverDom(title: string, kind: string, signature?: string, doc?: string, circuitNote?: string): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "cm-lsp-card";

  const head = document.createElement("div");
  head.className = "cm-lsp-head";
  const badge = document.createElement("span");
  badge.className = "cm-lsp-kind";
  badge.textContent = kind;
  const sig = document.createElement("code");
  sig.className = "cm-lsp-sig mono";
  sig.textContent = signature || title;
  head.append(badge, sig);
  wrap.append(head);

  if (circuitNote) {
    const wire = document.createElement("div");
    wire.className = "cm-lsp-circuit";
    wire.textContent = circuitNote;
    wrap.append(wire);
  }

  if (doc) {
    const body = document.createElement("p");
    body.className = "cm-lsp-doc";
    body.textContent = doc;
    wrap.append(body);
  }
  return wrap;
}

function buildSigTooltip(
  label: string,
  params: readonly string[],
  activeParameter: number,
  doc: string | undefined,
  pos: number,
): Tooltip {
  return {
    pos,
    above: true,
    strictSide: false,
    arrow: false,
    create: () => {
      const dom = document.createElement("div");
      dom.className = "cm-lsp-sighelp";

      const sigLine = document.createElement("div");
      sigLine.className = "cm-lsp-sigline mono";
      const openIdx = label.indexOf("(");
      const closeIdx = label.lastIndexOf(")");
      if (openIdx >= 0 && closeIdx > openIdx && params.length > 0) {
        sigLine.append(document.createTextNode(label.slice(0, openIdx + 1)));
        params.forEach((p, idx) => {
          if (idx > 0) sigLine.append(document.createTextNode(", "));
          const span = document.createElement("span");
          span.textContent = p;
          if (idx === activeParameter) span.className = "cm-lsp-param-active";
          sigLine.append(span);
        });
        sigLine.append(document.createTextNode(label.slice(closeIdx)));
      } else {
        sigLine.textContent = label;
      }
      dom.append(sigLine);

      if (doc) {
        const d = document.createElement("div");
        d.className = "cm-lsp-sigdoc";
        d.textContent = doc;
        dom.append(d);
      }
      return { dom };
    },
  };
}

/** Build Hover, Signature Help, Go-to-Definition (F12 + Cmd/Ctrl+Click), and Live Syntax Diagnostics extensions. */
export function createLspExtensions(opts: LspCodeMirrorOptions): Extension[] {
  const provider = opts.provider ?? defaultLspEngine;

  const hoverExt = hoverTooltip((view, pos) => {
    const ctx = opts.getContext(view.state.doc.toString());
    const info = provider.hover(ctx, pos);
    if (!info) return null;
    return {
      pos: info.from,
      end: info.to,
      above: true,
      create: () => ({
        dom: buildHoverDom(info.title, info.kind, info.signature, info.documentation, info.circuitNote),
      }),
    };
  }, { hoverTime: 260 });

  const computeSig = (state: EditorView["state"]): Tooltip | null => {
    const sel = state.selection.main;
    if (!sel.empty) return null;
    const ctx = opts.getContext(state.doc.toString());
    const help = provider.signatureHelp(ctx, sel.head);
    if (!help) return null;
    return buildSigTooltip(help.label, help.parameters, help.activeParameter, help.documentation, help.pos);
  };

  const sigField = StateField.define<Tooltip | null>({
    create: () => null,
    update(value, tr) {
      if (!tr.docChanged && !tr.selection) return value;
      return computeSig(tr.state);
    },
    provide: (f) => showTooltip.from(f),
  });

  const jumpToDef = (view: EditorView, pos = view.state.selection.main.head): boolean => {
    const ctx = opts.getContext(view.state.doc.toString());
    const loc = provider.definition(ctx, pos);
    if (!loc) return false;
    if (loc.file === ctx.activeFile) {
      const targetPos = Math.min(view.state.doc.length, Math.max(0, loc.offset));
      view.dispatch({
        selection: { anchor: targetPos },
        scrollIntoView: true,
      });
      return true;
    }
    if (opts.onGotoDefinition) {
      opts.onGotoDefinition(loc);
      return true;
    }
    return false;
  };

  const defKeymap = keymap.of([
    { key: "F12", run: (v) => jumpToDef(v), preventDefault: true },
  ]);

  const cmdClickDef = EditorView.domEventHandlers({
    mousedown(ev, view) {
      if (!(ev.metaKey || ev.ctrlKey) || ev.button !== 0) return false;
      const pos = view.posAtCoords({ x: ev.clientX, y: ev.clientY });
      if (pos === null) return false;
      if (jumpToDef(view, pos)) {
        ev.preventDefault();
        return true;
      }
      return false;
    },
  });

  const liveLinter = linter((view): Diagnostic[] => {
    const ctx = opts.getContext(view.state.doc.toString());
    return provider.diagnostics(ctx).map((d) => ({
      from: Math.max(0, Math.min(view.state.doc.length, d.from)),
      to: Math.max(0, Math.min(view.state.doc.length, Math.max(d.to, d.from + 1))),
      severity: d.severity,
      message: d.message,
      source: d.source,
    }));
  }, { delay: 380 });

  return [hoverExt, sigField, defKeymap, cmdClickDef, liveLinter];
}
