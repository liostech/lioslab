// Main-thread handle to an emulated board running in a worker.

import type { BenchUpdate } from "./bench.ts";
import { CHIPS, serializeChip, type ChipDef } from "./chips.ts";
import type { EngineStats, LoadResult, RegionInfo, Screen } from "./engine.ts";
import {
  EventKind, decodeEvents, decodePinsInto,
  type LioEvent, type PinState, type StopCode,
} from "./layout.ts";
import type { BtStatus } from "./bt.ts";
import type { RealDevice } from "./protocol.ts";
import type { HttpReply, NetInbound, NetOutside, NetStatus, WifiSettings } from "./net.ts";
import type { Feed, Project } from "./parts.ts";
import type { Frame, FromWorker, ToWorker } from "./protocol.ts";

export interface BoardOptions {
  /** Chip id, see `CHIPS`. */
  chip: string;
  /** Directory URL that holds `engines/`, `roms/` and `boot/`, ending in a slash. */
  assets: string;
  /** Record periodic snapshots for time-travel (`back`). Defaults to true. */
  history?: boolean;
  /** Maximum WASM page bytes retained by time-travel history for this board. */
  historyBytes?: number;
  /** Maximum number of time-travel snapshots retained for this board. */
  historySnapshots?: number;
  /** Target interval (ms) between frame posts to the main thread (16..100). */
  frameMs?: number;
  /** Override how the worker is created (for bundlers that need a different form). */
  createWorker?: () => Worker;
  /** Custom WASM engine bytes or loader for custom CPUs. */
  engineSource?: ArrayBuffer | (() => Promise<ArrayBuffer>);
  /** Optional custom flash size in bytes (ESP32 family: 1/2/4/8/16 MB). */
  flashSize?: number;
}

export interface BoardEvents {
  /** Fired after every state update from the worker, at most about 60 times a second. */
  frame: Board;
  /** Bytes the firmware transmitted, grouped per UART per frame. */
  uart: { index: number; data: Uint8Array };
  /** A pad changed level. Every edge is reported, in order, with its virtual time. */
  pin: { pin: number; level: number; cycle: number };
  fault: { pin: number; fault: number; cycle: number };
  /** The engine stopped by itself (breakpoint, BKPT, lockup). */
  stop: StopCode;
  /** The board went back in time: what was seen after that moment is void. */
  back: void;
  /** Something on the bench changed. */
  bench: BenchUpdate;
  /** A new picture on the chip's display output, or null when it is off. */
  screen: Screen | null;
  /** Something happened on the chip's network. */
  net: NetStatus;
  /** Something happened on Bluetooth. */
  bt: BtStatus;
  /** The worker stopped answering, usually for an endless loop in a custom part. Dispose of the board. */
  hang: void;
  error: string;
}

/** An answer that takes longer is not coming. */
const HANG_MS = 3500;

type Handler<T> = (payload: T) => void;

async function bytes(url: string): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`cannot load ${url}: ${res.status}`);
  return res.arrayBuffer();
}

export class Board {
  readonly chip: ChipDef;
  readonly pinCount: number;
  clockHz: number;
  readonly regions: RegionInfo[];

  pins: PinState[] = [];
  regs: BigUint64Array = new BigUint64Array(0);
  cycles = 0;
  private timeUs = 0;
  running = false;
  stop: StopCode | null = null;
  stats: EngineStats = { sleeping: false, lockedUp: false, faultPc: 0, unmodelledCount: 0, unmodelledLast: 0 };
  /** Virtual seconds per wall second; 1 means real time. */
  rate = 0;
  droppedEvents = 0;
  /** How far `back` can go, in microseconds. */
  past = 0;
  bt: BtStatus = { on: false, scanning: false, advertising: null, phone: "off", encrypted: false, passkey: null, serial: null, services: [], devices: [], log: [] };
  /** Devices outside the emulation: does what the chip asks of one. */
  realDevice: ((what: "read" | "write" | "subscribe", device: string, service: number, char: number, data: Uint8Array, on: boolean) => Promise<Uint8Array | void>) | null = null;
  net: NetStatus = { station: false, accessPoint: false, address: "", log: [] };
  /** Where the chip's own connections go. Without it they are refused. */
  outside: NetOutside | null = null;
  /** Raw TCP replies from inbound virtual LAN connections opened into this board. */
  inbound: NetInbound | null = null;
  /** Outbound connectionless ESP-NOW frames transmitted by this board. */
  espnow: ((from: Uint8Array, to: Uint8Array, actionBody: Uint8Array) => void) | null = null;

  private readonly worker: Worker;
  private readonly handlers = new Map<string, Set<Handler<never>>>();
  private readonly pending = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private breakpointSet = new Set<number>();

  /** When the worker was asked for a sign of life it has not given yet. */
  private asked = 0;
  private watchdog: ReturnType<typeof setInterval>;

  private constructor(worker: Worker, chip: ChipDef, ready: Extract<FromWorker, { t: "ready" }>) {
    this.chip = chip;
    this.worker = worker;
    this.pinCount = ready.pinCount;
    this.clockHz = ready.clockHz;
    this.regions = ready.regions;
    worker.onmessage = (ev: MessageEvent<FromWorker>) => this.receive(ev.data);
    let last = performance.now();
    this.watchdog = setInterval(() => {
      const now = performance.now();
      // The page itself slept; what the worker sent may still be on its way.
      const slept = now - last > 2500;
      last = now;
      if (this.asked && slept) this.asked = now;
      else if (!this.asked) {
        this.asked = now;
        this.send({ t: "ping" });
      } else if (now - this.asked > HANG_MS) {
        clearInterval(this.watchdog);
        this.emit("hang", undefined);
      }
    }, 1000);
  }

  static async create(options: BoardOptions): Promise<Board> {
    const chip = CHIPS[options.chip];
    if (!chip) throw new Error(`unknown chip ${options.chip}`);
    const engineFile = chip.engineFile ?? `${chip.family}.wasm`;
    const loadWasm = options.engineSource
      ? typeof options.engineSource === "function"
        ? options.engineSource()
        : Promise.resolve(options.engineSource.slice(0))
      : bytes(`${options.assets}engines/${engineFile}`);
    const [wasm, rom, boot] = await Promise.all([
      loadWasm,
      chip.romFile ? bytes(`${options.assets}roms/${chip.romFile}`) : undefined,
      chip.bootFile ? bytes(`${options.assets}boot/${chip.bootFile}`) : undefined,
    ]);
    const worker = options.createWorker
      ? options.createWorker()
      : new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const ready = await new Promise<Extract<FromWorker, { t: "ready" }>>((resolve, reject) => {
      worker.onmessage = (ev: MessageEvent<FromWorker>) => {
        if (ev.data.t === "ready") resolve(ev.data);
        else if (ev.data.t === "error") reject(new Error(ev.data.message));
      };
      worker.onerror = (ev) => reject(new Error(ev.message || "engine worker failed to start"));
      const init: ToWorker = {
        t: "init", wasm, chip: chip.id, ...(chip.custom ? { chipDef: serializeChip(chip) } : {}),
        rom: rom && new Uint8Array(rom), boot: boot && new Uint8Array(boot), flashSize: options.flashSize,
        history: options.history, historyBytes: options.historyBytes, historySnapshots: options.historySnapshots,
        frameMs: options.frameMs,
      };
      worker.postMessage(init, [wasm]);
    });
    return new Board(worker, chip, ready);
  }

  on<K extends keyof BoardEvents>(type: K, handler: Handler<BoardEvents[K]>): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(handler as Handler<never>);
    return () => set.delete(handler as Handler<never>);
  }

  private emit<K extends keyof BoardEvents>(type: K, payload: BoardEvents[K]): void {
    this.handlers.get(type)?.forEach((h) => (h as Handler<BoardEvents[K]>)(payload));
  }

  private send(msg: ToWorker, transfer: Transferable[] = []): void {
    this.worker.postMessage(msg, transfer);
  }

  private request<T>(build: (id: number) => ToWorker): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: never) => void, reject });
      this.send(build(id));
    });
  }

  private settle(id: number, value: unknown, error?: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (error !== undefined) entry.reject(new Error(error));
    else entry.resolve(value as never);
  }

  private receive(msg: FromWorker): void {
    this.asked = 0;
    switch (msg.t) {
      case "frame":
        this.applyFrame(msg);
        break;
      case "loaded":
        if (msg.regions) this.regions.splice(0, this.regions.length, ...msg.regions);
        this.settle(msg.id, msg.result);
        break;
      case "flashSize":
        this.regions.splice(0, this.regions.length, ...msg.regions);
        this.settle(msg.id, msg.bytes);
        break;
      case "mem":
        this.settle(msg.id, msg.bytes);
        break;
      case "http":
        this.settle(msg.id, msg.reply);
        break;
      case "btstatus":
        this.bt = msg.status;
        this.emit("bt", msg.status);
        break;
      case "done":
        this.settle(msg.id, undefined);
        break;
      case "btreal": {
        const { req } = msg;
        (this.realDevice?.(msg.what, msg.device, msg.service, msg.char, msg.data, msg.on) ?? Promise.reject(new Error("gone"))).then(
          (data) => this.send({ t: "btreply", req, data: data ?? new Uint8Array(0) }),
          (e) => this.send({ t: "btreply", req, error: String(e) }),
        );
        break;
      }
      case "netstatus":
        this.net = msg.status;
        this.emit("net", msg.status);
        break;
      case "net":
        if (!this.outside) {
          if (msg.what === "connect") this.netClosed(msg.conn, true);
        } else if (msg.what === "connect") this.outside.connect(msg.conn, msg.host, msg.port, msg.udp);
        else if (msg.what === "data") this.outside.data(msg.conn, msg.data);
        else this.outside.close(msg.conn, msg.what === "half");
        break;
      case "netin":
        if (msg.what === "opened") this.inbound?.opened(msg.conn);
        else if (msg.what === "data") this.inbound?.data(msg.conn, msg.data ?? new Uint8Array(0));
        else this.inbound?.closed(msg.conn, msg.what === "failed");
        break;
      case "espnow":
        this.espnow?.(msg.from, msg.to, msg.data);
        break;
      case "error":
        if (msg.id !== undefined) this.settle(msg.id, undefined, msg.message);
        else this.emit("error", msg.message);
        break;
    }
  }

  private applyFrame(frame: Frame): void {
    const wasRunning = this.running;
    decodePinsInto(frame.pins, this.pins);
    this.regs = frame.regs;
    this.cycles = frame.cycles;
    this.timeUs = frame.timeUs;
    this.clockHz = frame.clockHz;
    this.running = frame.running;
    this.stop = frame.stop;
    this.stats = frame.stats;
    this.rate = frame.rate;
    this.past = frame.past;
    if (frame.back) this.emit("back", undefined);
    this.droppedEvents += frame.droppedEvents;

    if (frame.events.byteLength > 0) {
      const uart = new Map<number, number[]>();
      for (const e of decodeEvents(frame.events) as LioEvent[]) {
        if (e.kind === EventKind.UartTx) {
          let bytes = uart.get(e.a);
          if (!bytes) uart.set(e.a, (bytes = []));
          bytes.push(e.data & 0xff);
        } else if (e.kind === EventKind.Pin) {
          this.emit("pin", { pin: e.a, level: e.b, cycle: e.cycle });
        } else if (e.kind === EventKind.Fault) {
          this.emit("fault", { pin: e.a, fault: e.b, cycle: e.cycle });
        }
      }
      for (const [index, bytes] of uart) this.emit("uart", { index, data: Uint8Array.from(bytes) });
    }

    if (frame.screen !== undefined) this.emit("screen", frame.screen);
    if (frame.bench) this.emit("bench", frame.bench);
    this.emit("frame", this);
    if (wasRunning && !frame.running && frame.stop !== null) this.emit("stop", frame.stop);
  }

  /** Virtual time in milliseconds since power-on. */
  get timeMs(): number {
    return this.timeUs / 1000;
  }

  /** Virtual time of a recent cycle, in seconds. */
  secondsAt(cycle: number): number {
    return this.timeUs / 1e6 + (cycle - this.cycles) / this.clockHz;
  }

  /** Load a firmware image and reset. The board stays paused. */
  load(image: Uint8Array): Promise<LoadResult> {
    return this.request<LoadResult>((id) => ({ t: "load", id, image }));
  }

  /** Set emulated SPI flash size in bytes (ESP32 family: 1/2/4/8/16 MB). */
  setFlashSize(bytes: number): Promise<number> {
    return this.request<number>((id) => ({ t: "flashSize", id, bytes }));
  }

  /** Replace what is attached to the board. Parts start over. */
  setProject(project: Project): void {
    // Built-in parts carry functions; only plain data crosses to the worker.
    this.send({ t: "project", project: JSON.parse(JSON.stringify(project)) });
  }

  /** Operate a part: press a button, move a slider. */
  setControl(part: string, key: string, value: number): void {
    this.send({ t: "control", part, key, value });
  }

  /** Change a part's live value feed without rebuilding the bench. */
  setFeed(part: string, feed?: Feed): void {
    this.send({ t: "feed", part, feed: feed ? JSON.parse(JSON.stringify(feed)) : undefined });
  }

  /** Data for a part, such as the files of a card; it answers through `bench` updates. */
  sendData(part: string, value: unknown): void {
    this.send({ t: "partdata", part, value });
  }

  run(): void {
    this.send({ t: "run" });
  }

  pause(): void {
    this.send({ t: "pause" });
  }

  /** Execute `count` instructions (or exception entries) and pause. */
  step(count = 1): void {
    this.send({ t: "step", count });
  }

  /** Go back by some microseconds (as near as was remembered), or one instruction, and pause. */
  back(us: number | "instruction"): void {
    this.send({ t: "back", us });
  }

  reset(): void {
    this.send({ t: "reset" });
  }

  /** 1 is real time. Lower values slow the board down for watching fast signals. */
  setSpeed(factor: number): void {
    this.send({ t: "speed", factor });
  }

  /** Adjust how often the worker posts UI frames (ms, clamped 16..100). */
  setFrameMs(ms: number): void {
    this.send({ t: "frameMs", ms });
  }

  /** Drive a pad from outside, like wiring it to GND (0) or 3V3 (1). `null` disconnects. */
  setInput(pin: number, level: 0 | 1 | null): void {
    this.send({ t: "input", pin, level });
  }

  /** Send bytes to the firmware's UART receiver. */
  uartWrite(index: number, data: Uint8Array | string): void {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    this.send({ t: "uart", index, data: bytes });
  }

  /** Copy guest memory at any address. Peripheral registers are read without side effects. */
  readMemory(addr: number, length: number): Promise<Uint8Array> {
    return this.request<Uint8Array>((id) => ({ t: "mem", id, addr, length }));
  }

  /** Put an SD card in the slot (`null` takes it out) and restart. Writes to it are not kept. */
  insertCard(image: Blob | null): void {
    this.send({ t: "card", image });
  }

  /** Ask a web server running on the board. The board has to be running. */
  http(path: string, options: { method?: string; port?: number; body?: Uint8Array; headers?: [string, string][] } = {}): Promise<HttpReply> {
    const { method = "GET", port = 80, body = new Uint8Array(0), headers = [] } = options;
    return this.request<HttpReply>((id) => ({ t: "http", id, path, method, port, body, headers }));
  }

  /** The protected Wi-Fi network in range, and the password for the board's own. */
  setWifi(settings: WifiSettings): void {
    this.send({ t: "wifi", settings });
  }

  /** Send the board a datagram. Answers turn up in `net.log`. */
  udp(port: number, data: Uint8Array): Promise<void> {
    return this.request<void>((id) => ({ t: "udp", id, port, data }));
  }

  /**
   * The phone next to the board: connect to it, then use what it offers.
   * For "passkey", `handle` is the number entered; `on` false gives up.
   * "serial" opens (`on`) or closes the board's classic Bluetooth serial port, "send" writes to it.
   */
  phone(what: "connect" | "disconnect" | "read" | "write" | "subscribe" | "passkey" | "serial" | "send", handle = 0, data = new Uint8Array(0), on = false): Promise<void> {
    return this.request<void>((id) => ({ t: "btphone", id, what, handle, data, on }));
  }

  /** Let the board find a device that `realDevice` answers for. */
  addBtDevice(device: RealDevice): void {
    this.send({ t: "btdevice", what: "add", device });
  }
  removeBtDevice(id: string): void {
    this.send({ t: "btdevice", what: "remove", device: { id } });
  }
  btValue(device: string, service: number, char: number, data: Uint8Array): void {
    this.send({ t: "btvalue", device, service, char, data });
  }

  /** For `outside`: the connection the chip asked for is open. */
  netOpened(conn: number): void {
    this.send({ t: "net", what: "opened", conn });
  }
  netData(conn: number, data: Uint8Array): void {
    this.send({ t: "net", what: "data", conn, data });
  }
  netClosed(conn: number, failed = false): void {
    this.send({ t: "net", what: failed ? "failed" : "closed", conn });
  }
  /** Set this board's virtual DHCP IP and peer hostnames (e.g. board.local -> 192.168.77.50). */
  setNetIdentity(ip?: string, peers?: Record<string, string>): void {
    this.send({ t: "netid", ip, peers });
  }
  /** Open/feed/close a raw inbound TCP connection into a server on this board. */
  netInboundOpen(conn: number, port: number): void {
    this.send({ t: "netin", what: "open", conn, port });
  }
  netInboundData(conn: number, data: Uint8Array): void {
    this.send({ t: "netin", what: "data", conn, data });
  }
  netInboundClose(conn: number, half = false): void {
    this.send({ t: "netin", what: half ? "half" : "close", conn });
  }
  /** Deliver an ESP-NOW frame into this board's Wi-Fi MAC RX queue. */
  sendEspNow(from: Uint8Array, to: Uint8Array, data: Uint8Array, raw = false): void {
    this.send({ t: "espnow", from, to, data, raw });
  }

  get breakpoints(): number[] {
    return [...this.breakpointSet];
  }

  setBreakpoints(addrs: Iterable<number>): void {
    this.breakpointSet = new Set(addrs);
    this.send({ t: "breakpoints", addrs: [...this.breakpointSet] });
  }

  /** Stop the worker. The board cannot be used afterwards. */
  dispose(): void {
    clearInterval(this.watchdog);
    this.worker.terminate();
    for (const [id] of this.pending) this.settle(id, undefined, "board disposed");
  }
}
