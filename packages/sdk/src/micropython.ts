// MicroPython / CircuitPython Raw-REPL serial protocol driver.
// Streams Python scripts directly into a running MicroPython/CircuitPython
// firmware over UART or USB CDC without needing a C++ compiler.

export const CTRL_A = 0x01; // Enter raw REPL
export const CTRL_B = 0x02; // Exit raw REPL (back to friendly REPL)
export const CTRL_C = 0x03; // Interrupt running program
export const CTRL_D = 0x04; // Soft reset / execute raw REPL buffer
export const CTRL_E = 0x05; // Enter raw-paste mode (from raw REPL)

export interface RawReplTransport {
  /** Send raw bytes to the board's REPL UART/USB port. */
  write(data: Uint8Array): void;
}

export interface RawReplResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

import type { PythonLib } from "./micropython-libs.ts";

export interface MicroPythonRuntime {
  file: string;
  /** UART/USB index where the MicroPython REPL listens. */
  uart: number;
}

/** Bundled MicroPython runtimes under `runtimes/` in the web/lab/learn public assets. */
export const MICROPYTHON_RUNTIMES: Record<string, MicroPythonRuntime> = {
  esp32: { file: "micropython-esp32.bin", uart: 0 },
  esp32cyd: { file: "micropython-esp32.bin", uart: 0 },
  "m5stack-core": { file: "micropython-esp32.bin", uart: 0 },
  esp32cam: { file: "micropython-esp32.bin", uart: 0 },
  esp32c3: { file: "micropython-esp32c3.bin", uart: 0 },
  esp32c3supermini: { file: "micropython-esp32c3.bin", uart: 0 },
  "xiao-esp32c3": { file: "micropython-esp32c3.bin", uart: 0 },
  esp32s3: { file: "micropython-esp32s3.bin", uart: 0 },
  esp32s3cyd: { file: "micropython-esp32s3.bin", uart: 0 },
  "xiao-esp32s3": { file: "micropython-esp32s3.bin", uart: 0 },
  "xiao-esp32s3-sense": { file: "micropython-esp32s3.bin", uart: 0 },
  "nano-esp32": { file: "micropython-esp32s3.bin", uart: 0 },
  "m5stack-cardputer": { file: "micropython-esp32s3.bin", uart: 0 },
  pico: { file: "micropython-pico.uf2", uart: 2 },
  picow: { file: "micropython-pico.uf2", uart: 2 },
  "xiao-rp2040": { file: "micropython-pico.uf2", uart: 2 },
};

export const PYTHON_TEMPLATES: Record<string, string> = {
  pico: `import time
from machine import Pin

led = Pin(25, Pin.OUT)
print("MicroPython on Pico ready")
while True:
    led.toggle()
    print("tick")
    time.sleep(0.5)
`,
  pico2: `import time
from machine import Pin

led = Pin(25, Pin.OUT)
print("MicroPython on Pico 2 (RP2350) ready")
while True:
    led.toggle()
    print("tick")
    time.sleep(0.5)
`,
  esp32: `import time
from machine import Pin

led = Pin(2, Pin.OUT)
print("MicroPython on ESP32 ready")
while True:
    led.value(not led.value())
    print("tick")
    time.sleep(0.5)
`,
  esp32c3: `import time
from machine import Pin

led = Pin(8, Pin.OUT)
print("MicroPython on ESP32-C3 ready")
while True:
    led.value(not led.value())
    print("tick")
    time.sleep(0.5)
`,
  esp32s3: `import time
from machine import Pin

led = Pin(2, Pin.OUT)
print("MicroPython on ESP32-S3 ready")
while True:
    led.value(not led.value())
    print("tick")
    time.sleep(0.5)
`,
  esp32c3supermini: `import time
from machine import Pin

led = Pin(8, Pin.OUT)
print("MicroPython on ESP32-C3 SuperMini ready")
while True:
    led.value(not led.value())
    print("tick")
    time.sleep(0.5)
`,
  "xiao-esp32c3": `import time
from machine import Pin

pin = Pin(2, Pin.OUT)
print("MicroPython on Seeed XIAO ESP32-C3 ready")
while True:
    pin.value(not pin.value())
    print("tick")
    time.sleep(0.5)
`,
  "xiao-esp32s3": `import time
from machine import Pin

led = Pin(21, Pin.OUT)
print("MicroPython on Seeed XIAO ESP32-S3 ready")
while True:
    led.value(not led.value())
    print("tick")
    time.sleep(0.5)
`,
  "xiao-esp32s3-sense": `import time
from machine import Pin, SoftI2C

i2c = SoftI2C(scl=Pin(39), sda=Pin(40))
print("XIAO ESP32-S3 Sense I2C scan:", [hex(a) for a in i2c.scan()])
led = Pin(21, Pin.OUT)
while True:
    led.value(not led.value())
    time.sleep(0.5)
`,
  "xiao-rp2040": `import time
from machine import Pin

pin = Pin(26, Pin.OUT)
print("MicroPython on Seeed XIAO RP2040 ready")
while True:
    pin.toggle()
    print("tick")
    time.sleep(0.5)
`,
  picow: `import time
from machine import Pin

led = Pin(25, Pin.OUT)
print("MicroPython on Raspberry Pi Pico W ready")
while True:
    led.toggle()
    print("tick")
    time.sleep(0.5)
`,
  "nano-esp32": `import time
from machine import Pin

led = Pin(48, Pin.OUT)
print("MicroPython on Arduino Nano ESP32 ready")
while True:
    led.value(not led.value())
    print("tick")
    time.sleep(0.5)
`,
  "m5stack-core": `import time
from machine import Pin

btn_a = Pin(39, Pin.IN, Pin.PULL_UP)
btn_b = Pin(38, Pin.IN, Pin.PULL_UP)
btn_c = Pin(37, Pin.IN, Pin.PULL_UP)
print("MicroPython on M5Stack Core ready")
while True:
    print("Buttons A/B/C:", btn_a.value(), btn_b.value(), btn_c.value())
    time.sleep(0.5)
`,
  "m5stack-cardputer": `import time
from machine import Pin

bl = Pin(38, Pin.OUT, value=1)
print("MicroPython on M5Stack Cardputer ready")
while True:
    print("tick")
    time.sleep(0.5)
`,
  esp32cam: `import time
from machine import Pin, SoftI2C

flash = Pin(4, Pin.OUT, value=0)
i2c = SoftI2C(scl=Pin(27), sda=Pin(26))
print("ESP32-CAM SCCB scan:", [hex(a) for a in i2c.scan()])
while True:
    flash.value(not flash.value())
    time.sleep(0.5)
`,
  esp32cyd: `import time
from machine import Pin, SPI, SoftSPI

# CYD 2.8" (ESP32-2432S028R) real hardware pinout
bl = Pin(21, Pin.OUT, value=1)              # Backlight ON
led_r = Pin(4, Pin.OUT, value=1)            # Active-LOW RGB LED
led_g = Pin(16, Pin.OUT, value=1)
led_b = Pin(17, Pin.OUT, value=0)           # Blue ON

# ILI9341 240x320 TFT on HSPI (SCK=14, MOSI=13, MISO=12, CS=15, DC=2)
spi = SPI(1, baudrate=20_000_000, sck=Pin(14), mosi=Pin(13), miso=Pin(12))
cs = Pin(15, Pin.OUT, value=1)
dc = Pin(2, Pin.OUT, value=0)

def cmd(c, data=b""):
    cs(0); dc(0); spi.write(bytes([c]))
    if data:
        dc(1); spi.write(data)
    cs(1)

def fill_rect(x, y, w, h, rgb565):
    cmd(0x2A, bytes([x >> 8, x & 255, (x + w - 1) >> 8, (x + w - 1) & 255]))
    cmd(0x2B, bytes([y >> 8, y & 255, (y + h - 1) >> 8, (y + h - 1) & 255]))
    cmd(0x2C)
    row = bytes([rgb565 >> 8, rgb565 & 255]) * w
    cs(0); dc(1)
    for _ in range(h):
        spi.write(row)
    cs(1)

cmd(0x01); time.sleep_ms(20)
cmd(0x36, b"\\x28")  # Landscape 320x240
cmd(0x3A, b"\\x55")  # RGB565
cmd(0x29)           # Display ON
fill_rect(0, 0, 320, 240, 0x001F)     # Blue background
fill_rect(40, 40, 240, 60, 0xFFE0)    # Yellow banner
fill_rect(40, 120, 240, 80, 0x07E0)   # Green touch area

# XPT2046 resistive touch (CLK=25, DIN=32, DO=39, CS=33, IRQ=36)
tspi = SoftSPI(baudrate=1_000_000, sck=Pin(25), mosi=Pin(32), miso=Pin(39))
tcs = Pin(33, Pin.OUT, value=1)
tirq = Pin(36, Pin.IN)

def read_touch(ch):
    buf = bytearray(3)
    tcs(0)
    tspi.write_readinto(bytes([ch, 0, 0]), buf)
    tcs(1)
    return ((buf[1] << 8) | buf[2]) >> 3

print("CYD 2.8 ready! Click or drag on the screen.")
while True:
    if tirq.value() == 0:
        rx = read_touch(0xD0)
        ry = read_touch(0x90)
        led_g.value(0); led_b.value(1)
        print("TOUCH", rx, ry)
    else:
        led_g.value(1); led_b.value(0)
    time.sleep_ms(50)
`,
};

/** Generate Python code that saves `content` into `filename` on the MicroPython/CircuitPython FS. */
export function buildSaveFileScript(filename: string, content: string): string {
  const safeName = filename.replace(/['\\\n\r]/g, "");
  const bytes = new TextEncoder().encode(content);
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return `import ubinascii\nwith open('${safeName}', 'wb') as _f:\n    _f.write(ubinascii.unhexlify('${hex}'))\nprint('saved ${safeName}')\n`;
}

/**
 * Encode the complete byte sequence to interrupt a running program, enter Raw REPL,
 * execute `source`, and return to normal REPL. Suitable for fire-and-forget streaming
 * when a board is already at the MicroPython/CircuitPython REPL prompt.
 */
export function encodeRawReplExec(source: string, chunkSize = 64): Uint8Array[] {
  const enc = new TextEncoder();
  const payload = enc.encode(source.replace(/\r\n?/g, "\n"));
  const chunks: Uint8Array[] = [
    new Uint8Array([CTRL_C, CTRL_C]),
    new Uint8Array([CTRL_A]),
  ];
  for (let i = 0; i < payload.length; i += chunkSize) {
    chunks.push(payload.subarray(i, i + chunkSize));
  }
  chunks.push(new Uint8Array([CTRL_D]));
  return chunks;
}

const PY_IMPORT_RE = /^[ \t]*(?:import[ \t]+([A-Za-z_][\w., \t]*)|from[ \t]+([A-Za-z_][\w.]*)[ \t]+import\b)/gm;

function referencedModules(code: string): Set<string> {
  const out = new Set<string>();
  for (const m of code.matchAll(PY_IMPORT_RE)) {
    if (m[1]) {
      for (const part of m[1].split(",")) {
        const name = part.trim().split(/\s+as\s+/i)[0]?.trim();
        if (name && /^[A-Za-z_][\w.]*$/.test(name)) {
          out.add(name);
          out.add(name.split(".")[0]);
        }
      }
    } else if (m[2]) {
      const name = m[2].trim();
      out.add(name);
      out.add(name.split(".")[0]);
    }
  }
  return out;
}

function moduleNameOf(path: string): string | null {
  const clean = path.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!clean.endsWith(".py")) return null;
  const noExt = clean.slice(0, -3);
  const parts = noExt.split("/");
  if (parts.at(-1) === "__init__") parts.pop();
  if (!parts.length || !parts.every((p) => /^[A-Za-z_]\w*$/.test(p))) return null;
  return parts.join(".");
}

/**
 * Prefix `entrySource` with in-RAM `sys.modules` registrations for sibling `.py` tabs
 * AND any installed MicroPython libraries (`libs`) that are actually imported by the code
 * (including nested packages like `umqtt/simple.py` and transitive library dependencies).
 */
export function bundlePythonModules(
  files: { name: string; text: string }[],
  entryName: string,
  entrySource: string,
  libs: Pick<PythonLib, "name" | "files">[] = [],
): string {
  const userExtras = files.filter((f) => f.name.endsWith(".py") && f.name !== entryName);
  const userModNames = new Set(userExtras.map((f) => moduleNameOf(f.name)).filter((x): x is string => !!x));

  // Index installed library files by module name and top-level package name.
  const libByMod = new Map<string, { mod: string; text: string; isPkg: boolean }>();
  const libByRoot = new Map<string, { mod: string; text: string; isPkg: boolean }[]>();
  for (const lib of libs) {
    for (const f of lib.files) {
      const mod = moduleNameOf(f.path);
      if (!mod || userModNames.has(mod)) continue;
      const entry = { mod, text: f.text, isPkg: f.path.endsWith("/__init__.py") || f.path === "__init__.py" };
      libByMod.set(mod, entry);
      const root = mod.split(".")[0];
      const list = libByRoot.get(root) ?? [];
      list.push(entry);
      libByRoot.set(root, list);
    }
  }

  // Tree-shake: collect only libraries transitively referenced from entrySource + user tabs.
  const selected = new Map<string, { mod: string; text: string; isPkg: boolean }>();
  const queue: string[] = [entrySource, ...userExtras.map((f) => f.text)];
  while (queue.length) {
    const src = queue.pop()!;
    for (const ref of referencedModules(src)) {
      const exact = libByMod.get(ref);
      const group = exact ? [exact, ...(libByRoot.get(ref.split(".")[0]) ?? [])] : (libByRoot.get(ref) ?? []);
      for (const item of group) {
        if (!selected.has(item.mod)) {
          selected.set(item.mod, item);
          queue.push(item.text);
        }
      }
    }
  }

  // Combine selected library modules (first) + user tabs (last), parents before children.
  const allMods: { mod: string; text: string; isPkg: boolean }[] = [
    ...[...selected.values()].sort((a, b) => a.mod.split(".").length - b.mod.split(".").length || Number(b.isPkg) - Number(a.isPkg)),
    ...userExtras
      .map((f) => ({ mod: moduleNameOf(f.name), text: f.text, isPkg: f.name.endsWith("/__init__.py") }))
      .filter((x): x is { mod: string; text: string; isPkg: boolean } => !!x.mod),
  ];

  if (!allMods.length) return entrySource;

  const setup: string[] = [
    "import sys as _sys",
    "class _Mod: pass",
    "def _reg(_name, _src):",
    "    _parts = _name.split('.')",
    "    for _i in range(1, len(_parts)):",
    "        _p = '.'.join(_parts[:_i])",
    "        if _p not in _sys.modules:",
    "            _pm = _Mod()",
    "            _pm.__name__ = _p",
    "            _sys.modules[_p] = _pm",
    "            if _i > 1: setattr(_sys.modules['.'.join(_parts[:_i - 1])], _parts[_i - 1], _pm)",
    "    _ns = {'__name__': _name}",
    "    exec(_src, _ns)",
    "    _m = _sys.modules.get(_name) or _Mod()",
    "    for _k, _v in _ns.items(): setattr(_m, _k, _v)",
    "    _sys.modules[_name] = _m",
    "    if len(_parts) > 1: setattr(_sys.modules['.'.join(_parts[:-1])], _parts[-1], _m)",
  ];
  for (const item of allMods) {
    setup.push(`_reg(${JSON.stringify(item.mod)}, ${JSON.stringify(item.text.replace(/\r\n?/g, "\n"))})`);
  }
  setup.push("del _sys, _Mod, _reg");
  return `${setup.join("\n")}\n${entrySource}`;
}

/**
 * Hardware flow-controlled MicroPython Raw-Paste uploader (`\x05A\x01`).
 * Synchronizes every chunk against MicroPython's window-ACK (`0x01`) byte so
 * UART RX FIFOs (e.g. ESP32 128-byte FIFO) never overflow regardless of script
 * size or simulation speed.
 */
export class RawPasteUploader {
  private readonly tx: RawReplTransport;
  private readonly payload: Uint8Array;
  private state: "wait_raw" | "wait_hdr" | "sending" | "done" | "fallback" | "cancelled" = "wait_raw";
  private textBuf = "";
  private hdrBuf: number[] = [];
  private offset = 0;
  private windowSize = 64;
  private remaining = 0;
  private readonly dec = new TextDecoder();
  private resolveDone: ((mode: "raw-paste" | "fallback" | "cancelled") => void) | null = null;
  readonly done: Promise<"raw-paste" | "fallback" | "cancelled">;

  constructor(transport: RawReplTransport, source: string) {
    this.tx = transport;
    this.payload = new TextEncoder().encode(source.replace(/\r\n?/g, "\n"));
    this.done = new Promise((r) => { this.resolveDone = r; });
  }

  /** True while binary Raw-Paste handshake bytes are in flight (caller may hide them from Serial UI). */
  get active(): boolean {
    return this.state === "wait_hdr" || this.state === "sending";
  }

  /** Step 1: interrupt running program and request Raw-REPL. */
  start(): void {
    if (this.state !== "wait_raw") return;
    this.tx.write(new Uint8Array([CTRL_C, CTRL_C]));
    this.tx.write(new Uint8Array([CTRL_A]));
  }

  /** Cancel an in-flight upload (e.g. user clicked Run or Reset again). */
  cancel(): void {
    if (this.state === "done" || this.state === "cancelled") return;
    this.state = "cancelled";
    this.resolveDone?.("cancelled");
  }

  /** Feed incoming UART/USB bytes from the board. Returns true if bytes belonged to binary Raw-Paste control. */
  feed(data: Uint8Array): boolean {
    if (this.state === "done" || this.state === "fallback" || this.state === "cancelled") return false;

    if (this.state === "wait_raw") {
      this.textBuf = (this.textBuf + this.dec.decode(data, { stream: true })).slice(-256);
      if (this.textBuf.includes("raw REPL; CTRL-B to exit\r\n>")) {
        this.state = "wait_hdr";
        this.hdrBuf = [];
        this.tx.write(new Uint8Array([CTRL_E, 0x41, 0x01]));
      }
      return false;
    }

    if (this.state === "wait_hdr") {
      for (let i = 0; i < data.length; i++) {
        this.hdrBuf.push(data[i]);
        // Wait until we see 'R' (0x52) followed by status byte.
        const rIdx = this.hdrBuf.indexOf(0x52);
        if (rIdx < 0) continue;
        if (this.hdrBuf.length < rIdx + 2) continue;
        const status = this.hdrBuf[rIdx + 1];
        if (status !== 0x01) {
          // Board does not support Raw-Paste (e.g. CircuitPython); fall back cleanly.
          this.state = "fallback";
          this.resolveDone?.("fallback");
          return true;
        }
        if (this.hdrBuf.length < rIdx + 4) continue;
        const win = this.hdrBuf[rIdx + 2] | (this.hdrBuf[rIdx + 3] << 8);
        // MicroPython emits 0x01 only after receiving `win` bytes, so remaining must track `win` exactly.
        this.windowSize = Math.max(16, win || 128);
        this.remaining = this.windowSize;
        this.state = "sending";
        this.pump();
        return true;
      }
      return true;
    }

    if (this.state === "sending") {
      for (const b of data) {
        if (b === 0x01) {
          this.remaining += this.windowSize;
          this.pump();
        } else if (b === CTRL_D) {
          this.tx.write(new Uint8Array([CTRL_D]));
          this.state = "done";
          this.resolveDone?.("raw-paste");
          return true;
        }
      }
      return true;
    }

    return false;
  }

  private pump(): void {
    if (this.state !== "sending") return;
    if (this.offset >= this.payload.length) {
      this.tx.write(new Uint8Array([CTRL_D]));
      this.state = "done";
      this.resolveDone?.("raw-paste");
      return;
    }
    if (this.remaining <= 0) return;
    const n = Math.min(64, this.remaining, this.payload.length - this.offset);
    this.tx.write(this.payload.subarray(this.offset, this.offset + n));
    this.offset += n;
    this.remaining -= n;
    if (this.offset >= this.payload.length) {
      this.tx.write(new Uint8Array([CTRL_D]));
      this.state = "done";
      this.resolveDone?.("raw-paste");
    } else if (this.remaining > 0) {
      // Flush the rest of the granted window in 64-byte slices.
      const m = Math.min(this.remaining, this.payload.length - this.offset);
      this.tx.write(this.payload.subarray(this.offset, this.offset + m));
      this.offset += m;
      this.remaining -= m;
      if (this.offset >= this.payload.length) {
        this.tx.write(new Uint8Array([CTRL_D]));
        this.state = "done";
        this.resolveDone?.("raw-paste");
      }
    }
  }
}
export class RawReplSession {
  private readonly tx: RawReplTransport;
  private buf = "";
  private state: "idle" | "entering" | "running" = "idle";
  private pendingCode = "";
  private resolve: ((r: RawReplResult) => void) | null = null;
  private readonly dec = new TextDecoder();

  constructor(transport: RawReplTransport) {
    this.tx = transport;
  }

  /** Feed incoming UART/USB bytes from the board into the protocol parser. */
  feed(data: Uint8Array | string): void {
    const text = typeof data === "string" ? data : this.dec.decode(data, { stream: true });
    if (this.state === "idle") return;
    this.buf += text;

    if (this.state === "entering") {
      const marker = "raw REPL; CTRL-B to exit\r\n>";
      const idx = this.buf.indexOf(marker);
      if (idx >= 0) {
        this.buf = this.buf.slice(idx + marker.length);
        this.state = "running";
        const bytes = new TextEncoder().encode(this.pendingCode.replace(/\r\n?/g, "\n"));
        for (let i = 0; i < bytes.length; i += 256) {
          this.tx.write(bytes.subarray(i, i + 256));
        }
        this.tx.write(new Uint8Array([CTRL_D]));
      }
      return;
    }

    if (this.state === "running") {
      // Response format: "OK" + stdout + "\x04" + stderr + "\x04>"
      const okAt = this.buf.indexOf("OK");
      if (okAt < 0) return;
      const body = this.buf.slice(okAt + 2);
      const firstEot = body.indexOf("\x04");
      if (firstEot < 0) return;
      const rest = body.slice(firstEot + 1);
      const secondEot = rest.indexOf("\x04");
      if (secondEot < 0) return;

      const stdout = body.slice(0, firstEot);
      const stderr = rest.slice(0, secondEot);
      this.state = "idle";
      this.buf = "";
      this.tx.write(new Uint8Array([CTRL_B]));
      const done = this.resolve;
      this.resolve = null;
      done?.({ ok: stderr.length === 0, stdout, stderr });
    }
  }

  /** Interrupt current script, enter Raw REPL, execute `code`, and resolve with stdout/stderr. */
  exec(code: string): Promise<RawReplResult> {
    if (this.state !== "idle") return Promise.reject(new Error("Raw REPL session is already busy"));
    this.buf = "";
    this.pendingCode = code;
    this.state = "entering";
    this.tx.write(new Uint8Array([CTRL_C, CTRL_C, CTRL_A]));
    return new Promise((resolve) => {
      this.resolve = resolve;
    });
  }

  /** Cancel any in-flight command. */
  abort(): void {
    this.state = "idle";
    this.buf = "";
    const done = this.resolve;
    this.resolve = null;
    done?.({ ok: false, stdout: "", stderr: "aborted" });
  }
}
