/// <reference lib="webworker" />
// Owns one engine and paces virtual time against the wall clock.
//
// This is the snapshot transport: each frame copies the pin table, registers
// and new events to the main thread. The engine's layout already supports
// mapping the same tables over a SharedArrayBuffer instead; that needs a
// shared-memory wasm build and cross-origin isolation, and is not wired yet.

import { Bench } from "./bench.ts";
import { BOARDS } from "./boards.ts";
import { blobCard } from "./card.ts";
import { CHIPS, hydrateChip } from "./chips.ts";
import { Engine } from "./engine.ts";
import { lockDown } from "./lockdown.ts";
import { LIBRARY } from "./library/index.ts";
import { Stop, type StopCode } from "./layout.ts";
import { Bluetooth, type BtDevice } from "./bt.ts";
import { Prop } from "./gatt.ts";
import { Net } from "./net.ts";
import { History } from "./snapshot.ts";
import type { Project } from "./parts.ts";
import type { Frame, FromWorker, RealDevice, ToWorker } from "./protocol.ts";

const FRAME_MS = 16;
let frameMs = FRAME_MS;
const SCREEN_MS = 50;
/** Longest stretch of wall time to make up for after a stall (tab in background, debugger). */
const MAX_CATCH_UP_MS = 50;
/** Longest the loop computes before yielding to incoming messages. */
const SLICE_MS = 14;
/** Consecutive zero-delay yields allowed before a timer yield lets timers/IO breathe. */
const MAX_IMMEDIATE_YIELDS = 4;
/** Maximum positive/negative sub-tick cycle remainder carried between slices. */
const MAX_CARRY_MS = 20;
/** Virtual time between housekeeping on the bench. */
const CHUNK_SECONDS = 0.004;
/** Virtual time between snapshots, the most of the time they may take, and minimum rate to keep taking them. */
const SNAPSHOT_US = 200_000;
const SNAPSHOT_SHARE = 0.05;
const SNAPSHOT_MIN_RATE = 0.95;

let engine: Engine | null = null;
let bench: Bench | null = null;
const net = new Net();
let netChanged = false;
let bt = new Bluetooth();
let btChanged = false;
const btWaiting = new Map<number, { resolve: (v: Uint8Array) => void; reject: (e: Error) => void }>();
let btNext = 1;
let historyEnabled = true;
let historyBytes: number | undefined;
let historySnapshots: number | undefined;
let history: History | null = null;
let snapshotUs = 0;
let snapshotWall = 0;
let wentBack = false;
let project: Project | null = null;
let running = false;
let stop: StopCode | null = null;
let speed = 1;
let lastWall = 0;
let carry = 0;
let lastFrame = 0;
let lastScreen = 0;
let rateWall = 0;
let rateUs = 0;
let rate = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let yieldCh: MessageChannel | null = null;
let yieldPending = false;
let immediateYields = 0;

const scope = self as unknown as DedicatedWorkerGlobalScope;

const send = scope.postMessage.bind(scope);

function post(msg: FromWorker, transfer: Transferable[] = []): void {
  send(msg, transfer);
}

net.changed = () => {
  netChanged = true;
};
// Reaching the real network is up to the page: the worker is locked down.
net.outside = {
  connect: (conn, host, port, udp) => post({ t: "net", what: "connect", conn, host, port, udp }),
  data: (conn, data) => post({ t: "net", what: "data", conn, data }, [data.buffer]),
  close: (conn, half) => post({ t: "net", what: half ? "half" : "close", conn }),
};
net.inbound = {
  opened: (conn) => post({ t: "netin", what: "opened", conn }),
  data: (conn, data) => post({ t: "netin", what: "data", conn, data }, [data.buffer]),
  closed: (conn, failed) => post({ t: "netin", what: failed ? "failed" : "closed", conn }),
};
net.espnow = (from, to, data) => post({ t: "espnow", from, to, data }, [from.buffer, to.buffer, data.buffer]);

/** A device outside the emulation; the page has it. */
function realDevice(d: RealDevice): BtDevice {
  const ask = (service: number, char: number, what: "read" | "write" | "subscribe", data: Uint8Array = new Uint8Array(0), on = false) =>
    new Promise<Uint8Array>((resolve, reject) => {
      const req = btNext++;
      btWaiting.set(req, { resolve, reject });
      post({ t: "btreal", req, device: d.id, service, char, what, data, on });
    });
  return {
    id: d.id, name: d.name,
    services: d.services.map((s, i) => ({
      uuid: s.uuid,
      chars: s.chars.map((c, k) => ({
        uuid: c.uuid, props: c.props,
        read: c.props & Prop.Read ? () => ask(i, k, "read") : undefined,
        write: c.props & (Prop.Write | Prop.WriteCommand) ? (v: Uint8Array) => ask(i, k, "write", v).then(() => {}) : undefined,
        subscribe: (on: boolean) => ask(i, k, "subscribe", undefined, on).then(() => {}),
      })),
    })),
  };
}

async function phone(msg: Extract<ToWorker, { t: "btphone" }>): Promise<void> {
  if (msg.what === "connect") bt.connectPhone();
  else if (msg.what === "disconnect") bt.disconnectPhone();
  else if (msg.what === "passkey") bt.enterPasskey(msg.on ? msg.handle : null);
  else if (msg.what === "serial") {
    if (msg.on) bt.serialPort().connect();
    else bt.serialPort().disconnect();
  } else if (msg.what === "send") bt.serialPort().send(msg.data);
  else if (msg.what === "read") await bt.phoneClient().read(msg.handle);
  else if (msg.what === "write") await bt.phoneClient().write(msg.handle, msg.data);
  else await bt.phoneClient().subscribe(msg.handle, msg.on);
}

/** Rebuild the circuit from the project. Part state starts over. */
function makeBench(): void {
  bench?.dispose();
  bench = null;
  if (!engine || !project) return;
  const board = BOARDS[project.board];
  if (!board || board.chip !== engine.chip.id) throw new Error(`project is for ${project.board}, engine runs ${engine.chip.name}`);
  bench = new Bench(engine, board, project, LIBRARY);
  forget();
}

/** Forget the past: the board is another one now. */
function forget(): void {
  if (!historyEnabled) {
    history = null;
    snapshotUs = snapshotWall = 0;
    return;
  }
  history = new History(engine!, bench, [net, bt], { maxBytes: historyBytes, maxSnapshots: historySnapshots });
  if (!history.possible) history = null;
  snapshotUs = snapshotWall = 0;
}

function remember(always = false): void {
  if (!history) return;
  if (!always && rate > 0 && rate < SNAPSHOT_MIN_RATE) return;
  const us = engine!.timeUs(engine!.cycles);
  const start = performance.now();
  if (!always && (us < snapshotUs || start < snapshotWall)) return;
  history.take();
  const now = performance.now();
  snapshotUs = us + SNAPSHOT_US;
  snapshotWall = now + (now - start) / SNAPSHOT_SHARE;
}

function postFrame(): void {
  if (!engine) return;
  const update = bench?.takeUpdate() ?? null;
  const { bytes, dropped } = engine.drainEventBytes();
  const frame: Frame = {
    t: "frame",
    cycles: engine.cycles,
    timeUs: engine.timeUs(engine.cycles),
    clockHz: engine.clockHz,
    running,
    stop,
    pins: engine.pinBytes(),
    regs: engine.regs(),
    events: bytes,
    droppedEvents: dropped,
    stats: engine.stats(),
    past: history?.from != null ? Math.max(0, engine.timeUs(engine.cycles) - history.from) : 0,
    rate,
    bench: update,
  };
  if (wentBack) frame.back = true;
  wentBack = false;
  if (!running || performance.now() - lastScreen >= SCREEN_MS) {
    frame.screen = engine.screen();
    lastScreen = performance.now();
  }
  lastFrame = performance.now();
  if (netChanged) {
    netChanged = false;
    post({ t: "netstatus", status: net.status() });
  }
  if (btChanged) {
    btChanged = false;
    post({ t: "btstatus", status: bt.status() });
  }
  post(frame, [
    frame.pins.buffer, frame.regs.buffer, frame.events.buffer,
    ...(frame.screen ? [frame.screen.rgba.buffer] : []),
    ...(update?.pixels.map((p) => p.rgba.buffer) ?? []),
  ] as Transferable[]);
}

function cancelSchedule(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
  yieldPending = false;
  immediateYields = 0;
  if (yieldCh) {
    yieldCh.port1.onmessage = null;
    yieldCh.port1.close();
    yieldCh.port2.close();
    yieldCh = null;
  }
}

function scheduleNext(immediate: boolean, delayMs = 4): void {
  if (!running) return;
  if (immediate && yieldCh && immediateYields < MAX_IMMEDIATE_YIELDS) {
    if (!yieldPending) {
      yieldPending = true;
      immediateYields++;
      yieldCh.port2.postMessage(null);
    }
    return;
  }
  immediateYields = 0;
  timer = setTimeout(tick, immediate ? 0 : delayMs);
}

function setRunning(on: boolean): void {
  if (on !== running) remember(true);
  running = on;
  cancelSchedule();
  if (on) {
    stop = null;
    lastWall = performance.now();
    rateWall = lastWall;
    rateUs = engine!.timeUs(engine!.cycles);
    carry = 0;
    if (typeof MessageChannel !== "undefined") {
      yieldCh = new MessageChannel();
      yieldCh.port1.onmessage = () => {
        yieldPending = false;
        tick();
      };
    }
    scheduleNext(true);
  } else {
    rate = 0;
  }
}

function tick(): void {
  timer = null;
  if (!engine || !running) return;
  const now = performance.now();
  const elapsed = Math.min(now - lastWall, MAX_CATCH_UP_MS);
  lastWall = now;
  let budget = (elapsed / 1000) * engine.clockHz * speed + carry;
  const deadline = now + SLICE_MS;
  const chunk = Math.max(1, engine.clockHz * CHUNK_SECONDS);
  let fellBehind = false;

  while (budget >= 1) {
    const before = engine.cycles;
    const code = engine.run(Math.min(budget, chunk));
    budget -= engine.cycles - before;
    bench?.sync();
    if (code !== Stop.Budget && code !== Stop.Reset) {
      stop = code;
      setRunning(false);
      postFrame();
      return;
    }
    if (performance.now() > deadline) {
      fellBehind = true;
      break;
    }
  }

  const maxCarry = (MAX_CARRY_MS / 1000) * engine.clockHz * speed;
  // Keep a bounded signed remainder across slices so brief bursts (like pulseIn or a snapshot)
  // catch up smoothly to 1.0x without spiralling when the host is genuinely overloaded.
  carry = Math.max(-maxCarry, Math.min(budget, maxCarry));

  const after = performance.now();
  if (after - rateWall >= 500) {
    const us = engine.timeUs(engine.cycles);
    rate = (us - rateUs) / 1000 / (after - rateWall);
    rateWall = after;
    rateUs = us;
  }
  remember();
  if (after - lastFrame >= frameMs) postFrame();
  if (fellBehind) {
    scheduleNext(true);
  } else {
    const untilFrame = Math.max(1, Math.min(4, Math.ceil(frameMs - (after - lastFrame))));
    scheduleNext(false, untilFrame);
  }
}

scope.onmessage = async (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  try {
    if (msg.t === "init") {
      const chip = CHIPS[msg.chip] ?? (msg.chipDef ? hydrateChip(msg.chipDef) : undefined);
      if (!chip) throw new Error(`unknown chip ${msg.chip}`);
      historyEnabled = msg.history ?? true;
      historyBytes = msg.historyBytes;
      historySnapshots = msg.historySnapshots;
      if (msg.frameMs !== undefined) frameMs = Math.max(16, Math.min(100, msg.frameMs));
      engine = await Engine.instantiate(msg.wasm, chip, { rom: msg.rom, boot: msg.boot, flashSize: msg.flashSize });
      engine.net = net;
      bt = new Bluetooth(chip.family === "bcm" ? "bcm" : chip.id === "esp32" ? "esp32" : "esp");
      bt.changed = () => {
        btChanged = true;
      };
      engine.bt = bt;
      lockDown(scope);
      post({ t: "ready", pinCount: engine.pinCount, clockHz: engine.clockHz, regions: engine.regions });
      postFrame();
      return;
    }
    if (!engine) throw new Error("engine is not initialised");
    switch (msg.t) {
      case "load": {
        setRunning(false);
        const result = engine.loadFirmware(msg.image);
        stop = null;
        makeBench();
        post({ t: "loaded", id: msg.id, result, regions: engine.regions });
        postFrame();
        break;
      }
      case "flashSize": {
        const bytes = engine.setFlashSize(msg.bytes);
        post({ t: "flashSize", id: msg.id, bytes, regions: engine.regions });
        break;
      }
      case "card":
        engine.insertCard(msg.image ? blobCard(msg.image) : null);
        stop = null;
        bench?.sync();
        postFrame();
        break;
      case "ping":
        post({ t: "pong" });
        break;
      case "run":
        if (!running) setRunning(true);
        postFrame();
        break;
      case "pause":
        setRunning(false);
        postFrame();
        break;
      case "step": {
        setRunning(false);
        remember();
        stop = null;
        for (let i = 0; i < msg.count; i++) {
          const code = engine.step();
          bench?.sync();
          if (code !== Stop.Budget && code !== Stop.Reset) {
            stop = code;
            break;
          }
        }
        postFrame();
        break;
      }
      case "reset":
        engine.reset();
        forget();
        stop = null;
        bench?.sync();
        postFrame();
        break;
      case "back": {
        setRunning(false);
        stop = null;
        if (!history) break;
        net.cut();
        if (msg.us === "instruction") history.stepBack();
        else {
          const s = history.at(Math.max(history.from ?? 0, engine.timeUs(engine.cycles) - msg.us));
          if (s) history.restore(s);
        }
        net.cut();
        wentBack = true;
        netChanged = btChanged = true;
        postFrame();
        break;
      }
      case "project":
        project = msg.project;
        makeBench();
        postFrame();
        break;
      case "control":
        bench?.setControl(msg.part, msg.key, msg.value);
        if (!running) postFrame();
        break;
      case "feed":
        if (project) {
          const inst = project.parts.find((p) => p.id === msg.part);
          if (inst) {
            if (msg.feed) inst.feed = msg.feed;
            else delete inst.feed;
          }
        }
        bench?.setFeed(msg.part, msg.feed);
        forget();
        if (!running) postFrame();
        break;
      case "partdata":
        bench?.sendData(msg.part, msg.value);
        if (!running) postFrame();
        break;
      case "speed":
        speed = Math.max(0.001, Math.min(msg.factor, 100));
        break;
      case "frameMs":
        frameMs = Math.max(16, Math.min(100, msg.ms));
        break;
      case "input":
        if (!bench?.setExternalPin(msg.pin, msg.level)) engine.setInput(msg.pin, msg.level);
        if (!running) postFrame();
        break;
      case "uart":
        engine.uartReceive(msg.index, msg.data);
        break;
      case "breakpoints":
        engine.clearBreakpoints();
        for (const addr of msg.addrs) engine.addBreakpoint(addr);
        break;
      case "http": {
        const id = msg.id;
        net.http(msg).then(
          (reply) => post({ t: "http", id, reply }),
          (e) => post({ t: "error", id, message: e instanceof Error ? e.message : String(e) }),
        );
        break;
      }
      case "wifi":
        net.wifi = msg.settings;
        break;
      case "udp":
        net.udp(msg.port, msg.data);
        post({ t: "done", id: msg.id });
        break;
      case "btphone":
        phone(msg).then(
          () => post({ t: "done", id: msg.id }),
          (e) => post({ t: "error", id: msg.id, message: e instanceof Error ? e.message : String(e) }),
        );
        break;
      case "btdevice":
        if (msg.what === "add") bt.addDevice(realDevice(msg.device));
        else bt.removeDevice(msg.device.id);
        if (!running) postFrame();
        break;
      case "btvalue":
        bt.notify(msg.device, msg.service, msg.char, msg.data);
        break;
      case "btreply": {
        const w = btWaiting.get(msg.req);
        btWaiting.delete(msg.req);
        if (msg.data) w?.resolve(msg.data);
        else w?.reject(new Error(msg.error ?? "failed"));
        break;
      }
      case "net":
        if (msg.what === "opened") net.opened(msg.conn);
        else if (msg.what === "data") net.received(msg.conn, msg.data ?? new Uint8Array(0));
        else net.closed(msg.conn, msg.what === "failed");
        break;
      case "netid":
        net.setIdentity(msg.ip, msg.peers);
        break;
      case "netin":
        if (msg.what === "open") net.openInbound(msg.conn, msg.port ?? 80);
        else if (msg.what === "data") net.sendInbound(msg.conn, msg.data ?? new Uint8Array(0));
        else net.closeInbound(msg.conn, msg.what === "half");
        break;
      case "espnow":
        net.sendEspNow(msg.from, msg.to, msg.data, Boolean(msg.raw));
        break;
      case "mem": {
        const bytes = engine.readMemory(msg.addr, Math.min(msg.length, 1 << 20));
        post({ t: "mem", id: msg.id, addr: msg.addr, bytes }, [bytes.buffer]);
        break;
      }
    }
  } catch (err) {
    post({
      t: "error",
      id: "id" in msg ? msg.id : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
