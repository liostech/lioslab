// Clean, reusable LSP-shaped protocol types for LiosLab's in-browser Language Engine.
// Zero DOM / CodeMirror dependencies so it can be unit-tested in Node and backed
// by either the built-in AST/Header engine or a future clangd-wasm / WebSocket LSP.

export type LspLanguage = "cpp" | "py";

export type LspSymbolKind =
  | "function"
  | "method"
  | "class"
  | "variable"
  | "constant"
  | "property"
  | "keyword"
  | "type"
  | "module"
  | "snippet"
  | "pin";

export interface LspCompletionItem {
  label: string;
  kind: LspSymbolKind;
  /** Optional snippet or replacement text (CodeMirror `${placeholder}` syntax when `snippet: true`). */
  insertText?: string;
  snippet?: boolean;
  /** Concise right-aligned hint (return type, signature, or wired component). */
  detail?: string;
  /** Rich documentation shown in the info panel & hover card. */
  documentation?: string;
  /** Higher boost floats item closer to the top of completions. */
  boost?: number;
}

export interface LspHover {
  title: string;
  kind: LspSymbolKind;
  signature?: string;
  documentation?: string;
  /** Optional wired circuit note (e.g., "Wired to sonar1.TRIG (hc-sr04)"). */
  circuitNote?: string;
  from: number;
  to: number;
}

export interface LspSignatureHelp {
  label: string;
  parameters: string[];
  activeParameter: number;
  documentation?: string;
  pos: number;
}

export interface LspLocation {
  file: string;
  /** 1-based line number. */
  line: number;
  /** 0-based column offset. */
  col: number;
  /** Character offset in the target file. */
  offset: number;
}

export interface LspDiagnostic {
  from: number;
  to: number;
  severity: "error" | "warning" | "info";
  message: string;
  source: string;
}

export interface LspCircuitPin {
  /** Board pin name, e.g. "D11", "A4", "GP15", "IO2". */
  pin: string;
  /** Numeric Arduino/GPIO pin literal if applicable, e.g. "11", "A4", "15". */
  codeLiteral: string;
  /** Connected part ID and pin, e.g. "sonar1.TRIG". */
  target: string;
  /** Connected part type, e.g. "hc-sr04". */
  partType: string;
}

export interface LspHeaderSource {
  name: string;
  text: string;
}

export interface LspDocumentContext {
  language: LspLanguage;
  activeFile: string;
  files: readonly { name: string; text: string }[];
  board: string;
  /** Wired pins on the active board for Circuit-Aware completion & hover. */
  circuitPins?: readonly LspCircuitPin[];
  /** All includable header names (project headers + installed & built-in libraries). */
  availableHeaders?: readonly string[];
  /** Raw `.h`/`.hpp` texts from installed third-party libraries for member/class indexing. */
  libraryHeaders?: readonly LspHeaderSource[];
}

export interface LspCompletionResult {
  from: number;
  items: LspCompletionItem[];
  validFor?: RegExp;
}

export interface LspProvider {
  complete(ctx: LspDocumentContext, pos: number, explicit?: boolean): LspCompletionResult | null;
  hover(ctx: LspDocumentContext, pos: number): LspHover | null;
  signatureHelp(ctx: LspDocumentContext, pos: number): LspSignatureHelp | null;
  definition(ctx: LspDocumentContext, pos: number): LspLocation | null;
  diagnostics(ctx: LspDocumentContext): LspDiagnostic[];
}
