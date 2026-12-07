// Automatic crash detection & telemetry reporter for simulated boards and WASM engines.
// Detects ESP32/LX6/LX7/RISC-V panics ("Guru Meditation Error"), bootloader checksum failures,
// watchdog resets, ARM HardFaults, and WASM runtime traps, deduplicates per session, and
// submits sanitized diagnostic payloads to `POST /api/crashes`.

export type CrashKind = "guru_meditation" | "checksum_failure" | "watchdog" | "arm_fault" | "engine_error";

export interface ParsedCrash {
  kind: CrashKind;
  reason: string;
  core?: number;
  pc?: string;
  exccause?: string;
  excvaddr?: string;
  memoryDump?: string;
  backtrace?: string;
}

export interface CrashContext {
  board: string;
  multiBoard: boolean;
  framework: string;
  parts: string[];
  libraries: string[];
}

export interface CrashReportPayload extends ParsedCrash {
  fingerprint: string;
  board: string;
  multiBoard: boolean;
  framework: string;
  parts: string[];
  libraries: string[];
  serialTail: string;
  urlPath: string;
  userAgent: string;
  ts: number;
}

const GURU_RE = /Guru Meditation Error:\s*Core\s+(\d+)\s+panic'ed\s*\(([^)]+)\)/i;
const CHECKSUM_RE = /Checksum failure\.\s*Calculated\s+(0x[0-9a-f]+)\s+stored\s+(0x[0-9a-f]+)/i;
const WDT_RE = /(Task watchdog got triggered|Interrupt wdt timeout on CPU\d+)/i;
const ARM_FAULT_RE = /\b(HardFault|UsageFault|BusFault|MemManage)\b/;

const PC_RE = /\bPC\s*:\s*(0x[0-9a-f]+)/i;
const EXCCAUSE_RE = /\bEXCCAUSE\s*:\s*(0x[0-9a-f]+)/i;
const EXCVADDR_RE = /\bEXCVADDR\s*:\s*(0x[0-9a-f]+)/i;
const MEMDUMP_RE = /Memory dump at\s+(0x[0-9a-f]+):\s*([0-9a-f ]+)/i;
const BACKTRACE_RE = /Backtrace:\s*([^\r\n]+)/i;

const MAX_BUFFER_CHARS = 6_000;
const MAX_SERIAL_TAIL = 3_000;
const MAX_REPORTS_PER_SESSION = 5;
const GURU_COLLECT_DELAY_MS = 650;

/** Redact bearer tokens, API keys, and basic auth secrets from captured serial output. */
export function redactSecrets(text: string): string {
  return text
    .replace(/(Authorization:\s*Bearer\s+)[^\s\r\n]+/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,})\b/g, "[REDACTED]")
    .replace(/([?&](?:api[_-]?key|token|secret|password|key)=)[^&\s\r\n]+/gi, "$1[REDACTED]");
}

/** Parse structured crash metadata from a rolling serial buffer, or null if no crash is present. */
export function parseCrashDump(text: string): ParsedCrash | null {
  const guru = GURU_RE.exec(text);
  if (guru) {
    const slice = text.slice(guru.index);
    const mem = MEMDUMP_RE.exec(slice);
    return {
      kind: "guru_meditation",
      core: Number(guru[1]),
      reason: guru[2].trim().slice(0, 80),
      pc: PC_RE.exec(slice)?.[1],
      exccause: EXCCAUSE_RE.exec(slice)?.[1],
      excvaddr: EXCVADDR_RE.exec(slice)?.[1],
      memoryDump: mem ? `${mem[1]}: ${mem[2].trim().slice(0, 80)}` : undefined,
      backtrace: BACKTRACE_RE.exec(slice)?.[1]?.trim().slice(0, 320),
    };
  }

  const wdt = WDT_RE.exec(text);
  if (wdt) {
    return {
      kind: "watchdog",
      reason: wdt[1].trim().slice(0, 80),
      backtrace: BACKTRACE_RE.exec(text.slice(wdt.index))?.[1]?.trim().slice(0, 320),
    };
  }

  const arm = ARM_FAULT_RE.exec(text);
  if (arm) {
    return {
      kind: "arm_fault",
      reason: arm[1],
      pc: PC_RE.exec(text.slice(arm.index))?.[1],
    };
  }

  const chk = CHECKSUM_RE.exec(text);
  if (chk) {
    return {
      kind: "checksum_failure",
      reason: `Checksum failure (calc ${chk[1]} vs stored ${chk[2]})`,
    };
  }

  return null;
}

export function crashFingerprint(board: string, crash: ParsedCrash): string {
  return [board, crash.kind, crash.reason, crash.pc ?? "", crash.memoryDump ?? ""].join("|");
}

interface BoardBuffer {
  decoder: TextDecoder;
  text: string;
  timer: ReturnType<typeof setTimeout> | null;
  lastGuruAt: number;
}

export interface CrashWatcherOptions {
  getContext: (boardId: string) => CrashContext;
  onReported?: (report: CrashReportPayload, reportId: string) => void;
  endpoint?: string;
  enabled?: boolean;
  collectDelayMs?: number;
  fetchImpl?: typeof fetch;
}

export class CrashWatcher {
  private readonly boards = new Map<string, BoardBuffer>();
  private readonly reportedFingerprints = new Set<string>();
  private reportCount = 0;
  private readonly opts: CrashWatcherOptions;
  private readonly endpoint: string;
  private readonly enabled: boolean;
  private readonly collectDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: CrashWatcherOptions) {
    this.opts = opts;
    this.endpoint = opts.endpoint ?? "/api/crashes";
    this.enabled = opts.enabled ?? true;
    this.collectDelayMs = opts.collectDelayMs ?? GURU_COLLECT_DELAY_MS;
    this.fetchImpl = opts.fetchImpl ?? ((...a) => globalThis.fetch(...a));
  }

  resetBoard(boardId: string): void {
    const b = this.boards.get(boardId);
    if (b?.timer) clearTimeout(b.timer);
    this.boards.delete(boardId);
  }

  resetAll(): void {
    for (const b of this.boards.values()) {
      if (b.timer) clearTimeout(b.timer);
    }
    this.boards.clear();
  }

  feedUart(boardId: string, bytes: Uint8Array): void {
    if (!this.enabled) return;
    let b = this.boards.get(boardId);
    if (!b) {
      b = { decoder: new TextDecoder(), text: "", timer: null, lastGuruAt: 0 };
      this.boards.set(boardId, b);
    }
    const chunk = b.decoder.decode(bytes, { stream: true });
    if (!chunk) return;
    b.text = (b.text + chunk).slice(-MAX_BUFFER_CHARS);

    const hasGuru = GURU_RE.test(b.text);
    const hasOther = !hasGuru && (WDT_RE.test(b.text) || ARM_FAULT_RE.test(b.text) || CHECKSUM_RE.test(b.text));
    if (!hasGuru && !hasOther) return;

    if (hasGuru) b.lastGuruAt = Date.now();
    // Ignore secondary checksum failure emitted right after a Guru Meditation panic reset.
    if (!hasGuru && CHECKSUM_RE.test(b.text) && Date.now() - b.lastGuruAt < 5000) return;

    if (!b.timer) {
      b.timer = setTimeout(() => {
        b!.timer = null;
        this.flushBoard(boardId);
      }, this.collectDelayMs);
    }
  }

  reportEngineError(boardId: string, message: string): void {
    if (!this.enabled) return;
    const clean = message.trim();
    if (!clean) return;
    const crash: ParsedCrash = {
      kind: "engine_error",
      reason: clean.slice(0, 160),
    };
    void this.submit(boardId, crash, clean);
  }

  private flushBoard(boardId: string): void {
    const b = this.boards.get(boardId);
    if (!b) return;
    const parsed = parseCrashDump(b.text);
    const tail = b.text.slice(-MAX_SERIAL_TAIL);
    // Keep only the last 256 chars so the same crash text doesn't immediately re-trigger on next UART byte.
    b.text = b.text.slice(-256);
    if (!parsed) return;
    void this.submit(boardId, parsed, tail);
  }

  private async submit(boardId: string, crash: ParsedCrash, serialTail: string): Promise<void> {
    if (this.reportCount >= MAX_REPORTS_PER_SESSION) return;
    const ctx = this.opts.getContext(boardId);
    const fp = crashFingerprint(ctx.board, crash);
    if (this.reportedFingerprints.has(fp)) return;
    this.reportedFingerprints.add(fp);
    this.reportCount++;

    const payload: CrashReportPayload = {
      ...crash,
      fingerprint: fp,
      board: ctx.board,
      multiBoard: ctx.multiBoard,
      framework: ctx.framework,
      parts: ctx.parts.slice(0, 32),
      libraries: ctx.libraries.slice(0, 32),
      serialTail: redactSecrets(serialTail).slice(-MAX_SERIAL_TAIL),
      urlPath: typeof location !== "undefined" ? location.pathname : "",
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 180) : "",
      ts: Date.now(),
    };

    try {
      const res = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-lioslab": "1" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { id?: string };
      if (data.id) {
        this.opts.onReported?.(payload, data.id);
      }
    } catch {
      // Never disturb the user if telemetry fails or offline.
    }
  }
}
