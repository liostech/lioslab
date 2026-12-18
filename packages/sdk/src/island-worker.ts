// Lockstep multi-board Web Worker: runs 2..4 electrically coupled boards in one
// worker synchronized by virtual microsecond time so hardware SPI Master <-> Slave
// transfers and tight GPIO handshakes happen synchronously without cross-worker latency.

import { Bench, type BenchUpdate } from "./bench.ts";
import { BOARDS } from "./boards.ts";
import { Bluetooth } from "./bt.ts";
import { blobCard } from "./card.ts";
import { CHIPS, hydrateChip } from "./chips.ts";
import type { GpioNet, SpiRoute, TrafficEvent, UartRoute } from "./cluster.ts";
import { Engine, type LoadResult } from "./engine.ts";
import { Level, Mode, Stop, type StopCode } from "./layout.ts";
import { LIBRARY } from "./library/index.ts";
import { Net } from "./net.ts";
import type { Project } from "./parts.ts";
import type { Frame, FromWorker, ToWorker } from "./protocol.ts";

export type IslandToWorker =
  | { t: "board"; boardId: string; msg: ToWorker }
  | { t: "island-routes"; spiRoutes: SpiRoute[]; gpioNets: GpioNet[]; uartRoutes: UartRoute[] }
  | { t: "island-remove"; boardId: string };

export type IslandFromWorker =
  | { t: "board"; boardId: string; msg: FromWorker }
  | { t: "island-traffic"; event: TrafficEvent };

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<IslandToWorker>) => void) | null;
  postMessage(msg: IslandFromWorker, transfer?: Transferable[]): void;
};

const LOCKSTEP_US = 25;
const FRAME_MS = 16;
let frameMs = FRAME_MS;
const SCREEN_MS = 50;
const MAX_TICK_MS = 12;
const MAX_BUDGET_US = 20_000;
const MAX_IMMEDIATE_YIELDS = 3;

interface IslandNode {
  boardId: string;
  engine: Engine;
  bench: Bench | null;
  project: Project | null;
  net: Net;
  bt: Bluetooth;
  running: boolean;
  stop: StopCode | null;
  speed: number;
  netChanged: boolean;
  btChanged: boolean;
  lastFrame: number;
  lastScreen: number;
  rateWall: number;
  rateUs: number;
  rate: number;
}

const nodes = new Map<string, IslandNode>();
let spiRoutes: SpiRoute[] = [];
let gpioNets: GpioNet[] = [];
const gpioDriven = new Map<string, 0 | 1 | null>();

let timer: ReturnType<typeof setTimeout> | null = null;
let yieldCh: MessageChannel | null = null;
let yieldPending = false;
let immediateYields = 0;
let lastWall = 0;
let islandUs = 0;
let lastSpiLogMs = 0;

function postBoard(boardId: string, msg: FromWorker, transfer?: Transferable[]): void {
  scope.postMessage({ t: "board", boardId, msg }, transfer);
}

function postTraffic(event: TrafficEvent): void {
  scope.postMessage({ t: "island-traffic", event });
}

function anyRunning(): boolean {
  for (const n of nodes.values()) if (n.running) return true;
  return false;
}

function maxSpeed(): number {
  let s = 1;
  for (const n of nodes.values()) if (n.running && n.speed > s) s = n.speed;
  for (const n of nodes.values()) if (n.running && n.speed < 1 && s === 1) s = n.speed;
  return s;
}

/** Propagate digital outputs across wired GPIO nets inside this island synchronously. */
function propagateIslandGpio(emitTraffic = true): void {
  if (!gpioNets.length) return;
  for (const net of gpioNets) {
    const drivers: { boardId: string; pin: string; pad: number; level: 0 | 1; timeMs: number }[] = [];
    for (const ep of net.endpoints) {
      const node = nodes.get(ep.boardId);
      if (!node) continue;
      const ps = node.engine.pins()[ep.pad];
      if (!ps) continue;
      if (ps.mode === Mode.Output || (ps.mode === Mode.Alt && ps.level !== Level.Z)) {
        drivers.push({
          boardId: ep.boardId,
          pin: ep.pin,
          pad: ep.pad,
          level: ps.level === Level.High ? 1 : 0,
          timeMs: node.engine.timeUs(node.engine.cycles) / 1000,
        });
      }
    }
    for (const target of net.endpoints) {
      const targetNode = nodes.get(target.boardId);
      if (!targetNode) continue;
      const others = drivers.filter((d) => d.boardId !== target.boardId || d.pad !== target.pad);
      const desired: 0 | 1 | null = others.length ? (others.some((d) => d.level === 0) ? 0 : 1) : null;
      const key = `${target.boardId}.${target.pad}`;
      const prev = gpioDriven.has(key) ? gpioDriven.get(key)! : null;
      if (prev === desired) continue;
      gpioDriven.set(key, desired);
      if (!targetNode.bench?.setExternalPin(target.pad, desired)) {
        targetNode.engine.setInput(target.pad, desired);
      }
      if (emitTraffic && desired !== null && others.length) {
        const src = others[0];
        postTraffic({
          timeMs: src.timeMs,
          kind: "gpio",
          from: src.boardId,
          to: target.boardId,
          summary: `${src.pin}→${target.pin} ${desired ? "HIGH" : "LOW"}`,
        });
      }
    }
  }
}

function makeSpiPeer(masterBoardId: string): (bus: number, mosi: number, bits: number) => number | undefined {
  return (bus, mosi, bits) => {
    // Sync SS/CS lines first so back-to-back `digitalWrite(SS, LOW); SPI.transfer(...)` sees LOW immediately.
    propagateIslandGpio(true);
    for (const r of spiRoutes) {
      if (r.masterBoard !== masterBoardId || r.masterBus !== bus) continue;
      const slave = nodes.get(r.slaveBoard);
      if (!slave) continue;
      if (r.ssPad !== undefined) {
        const ss = slave.engine.pins()[r.ssPad];
        if (ss && ss.level === Level.High) continue;
      }
      const miso = slave.engine.spiSlaveXfer(r.slaveBus, mosi, bits);
      if (miso === 0xffff_ffff) continue;
      const now = performance.now();
      if (now - lastSpiLogMs >= 40) {
        lastSpiLogMs = now;
        const hex = (v: number) => `0x${(v & ((1 << Math.min(bits, 16)) - 1)).toString(16).toUpperCase().padStart(2, "0")}`;
        postTraffic({
          timeMs: slave.engine.timeUs(slave.engine.cycles) / 1000,
          kind: "spi",
          from: masterBoardId,
          to: r.slaveBoard,
          summary: `SPI${bus} MOSI=${hex(mosi)} MISO=${hex(miso)}`,
        });
      }
      return miso;
    }
    return undefined;
  };
}

function makeBench(node: IslandNode): void {
  node.bench?.dispose();
  node.bench = null;
  if (!node.project) return;
  const def = BOARDS[node.project.board];
  if (!def) return;
  const b = new Bench(node.engine, def, node.project, LIBRARY);
  b.spiPeer = makeSpiPeer(node.boardId);
  node.bench = b;
}

function postFrame(node: IslandNode): void {
  const { bytes: events, dropped } = node.engine.drainEventBytes();
  const update: BenchUpdate | null = node.bench ? node.bench.takeUpdate() : null;
  const frame: Frame = {
    t: "frame",
    cycles: node.engine.cycles,
    timeUs: node.engine.timeUs(node.engine.cycles),
    clockHz: node.engine.clockHz,
    running: node.running,
    stop: node.stop,
    stats: node.engine.stats(),
    rate: node.rate,
    past: 0,
    pins: node.engine.pinBytes(),
    regs: node.engine.regs(),
    events,
    droppedEvents: dropped,
    bench: update,
  };
  const now = performance.now();
  if (!node.running || now - node.lastScreen >= SCREEN_MS) {
    frame.screen = node.engine.screen();
    node.lastScreen = now;
  }
  node.lastFrame = now;
  if (node.netChanged) {
    node.netChanged = false;
    postBoard(node.boardId, { t: "netstatus", status: node.net.status() });
  }
  if (node.btChanged) {
    node.btChanged = false;
    postBoard(node.boardId, { t: "btstatus", status: node.bt.status() });
  }
  postBoard(node.boardId, frame, [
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
  if (!anyRunning()) return;
  if (immediate && yieldCh && immediateYields < MAX_IMMEDIATE_YIELDS) {
    if (!yieldPending) {
      yieldPending = true;
      immediateYields++;
      yieldCh.port2.postMessage(null);
    }
    return;
  }
  immediateYields = 0;
  if (timer === null) {
    timer = setTimeout(() => {
      timer = null;
      tick();
    }, delayMs);
  }
}

function ensureScheduler(): void {
  if (!anyRunning()) {
    cancelSchedule();
    return;
  }
  if (yieldCh === null && typeof MessageChannel !== "undefined") {
    yieldCh = new MessageChannel();
    yieldCh.port1.onmessage = () => {
      yieldPending = false;
      tick();
    };
  }
  if (lastWall === 0) lastWall = performance.now();
  scheduleNext(true);
}

function tick(): void {
  if (!anyRunning()) {
    cancelSchedule();
    return;
  }
  const now = performance.now();
  const dtMs = Math.max(0.5, Math.min(now - lastWall, 50));
  lastWall = now;

  const active = [...nodes.values()].filter((n) => n.running);
  if (!active.length) return;
  let minUs = Infinity;
  for (const n of active) {
    const u = n.engine.timeUs(n.engine.cycles);
    if (u < minUs) minUs = u;
  }
  if (islandUs < minUs || islandUs - minUs > MAX_BUDGET_US * 2) islandUs = minUs;

  const speed = maxSpeed();
  const targetUs = islandUs + Math.min(dtMs * 1000 * speed, MAX_BUDGET_US);
  const workStart = performance.now();
  let hitWallCap = false;

  while (islandUs < targetUs) {
    const sliceEnd = Math.min(targetUs, islandUs + LOCKSTEP_US);
    let progressed = false;
    for (const n of active) {
      if (!n.running) continue;
      const curUs = n.engine.timeUs(n.engine.cycles);
      const needUs = sliceEnd - curUs;
      if (needUs <= 0) continue;
      progressed = true;
      const cycles = Math.max(1, Math.round((needUs / 1e6) * n.engine.clockHz));
      const code = n.engine.run(cycles);
      n.bench?.sync();
      if (code !== Stop.Budget && code !== Stop.Reset) {
        n.stop = code;
        n.running = false;
      }
    }
    propagateIslandGpio(true);
    islandUs = sliceEnd;
    if (!progressed) break;
    if (performance.now() - workStart >= MAX_TICK_MS) {
      hitWallCap = true;
      break;
    }
  }

  const endWall = performance.now();
  for (const n of nodes.values()) {
    const u = n.engine.timeUs(n.engine.cycles);
    if (endWall - n.rateWall >= 250) {
      const du = u - n.rateUs;
      const dw = (endWall - n.rateWall) * 1000;
      n.rate = dw > 0 ? du / dw : 0;
      n.rateUs = u;
      n.rateWall = endWall;
    }
    if (!n.running && n.stop !== null) {
      postFrame(n);
    } else if (n.running && endWall - n.lastFrame >= frameMs) {
      postFrame(n);
    }
  }

  if (!anyRunning()) {
    cancelSchedule();
  } else {
    scheduleNext(hitWallCap, 4);
  }
}

async function handleBoardMsg(boardId: string, msg: ToWorker): Promise<void> {
  if (msg.t === "init") {
    const chip = CHIPS[msg.chip] ?? (msg.chipDef ? hydrateChip(msg.chipDef) : undefined);
    if (!chip) throw new Error(`unknown chip ${msg.chip}`);
    const engine = await Engine.instantiate(msg.wasm, chip, { rom: msg.rom, boot: msg.boot });
    const net = new Net();
    const bt = new Bluetooth(chip.family === "bcm" ? "bcm" : chip.id === "esp32" ? "esp32" : "esp");
    engine.net = net;
    engine.bt = bt;
    const node: IslandNode = {
      boardId,
      engine,
      bench: null,
      project: null,
      net,
      bt,
      running: false,
      stop: null,
      speed: 1,
      netChanged: false,
      btChanged: false,
      lastFrame: 0,
      lastScreen: 0,
      rateWall: performance.now(),
      rateUs: 0,
      rate: 0,
    };
    net.changed = () => {
      node.netChanged = true;
      if (!node.running) {
        node.netChanged = false;
        postBoard(boardId, { t: "netstatus", status: net.status() });
      }
    };
    net.outside = {
      connect: (conn, host, port, udp) => postBoard(boardId, { t: "net", what: "connect", conn, host, port, udp }),
      data: (conn, data) => postBoard(boardId, { t: "net", what: "data", conn, data }, [data.buffer]),
      close: (conn, half) => postBoard(boardId, { t: "net", what: half ? "half" : "close", conn }),
    };
    net.inbound = {
      opened: (conn) => postBoard(boardId, { t: "netin", what: "opened", conn }),
      data: (conn, data) => postBoard(boardId, { t: "netin", what: "data", conn, data }, [data.buffer]),
      closed: (conn, failed) => postBoard(boardId, { t: "netin", what: failed ? "failed" : "closed", conn }),
    };
    net.espnow = (from, to, data) => postBoard(boardId, { t: "espnow", from, to, data }, [from.buffer, to.buffer, data.buffer]);
    bt.changed = () => {
      node.btChanged = true;
      if (!node.running) {
        node.btChanged = false;
        postBoard(boardId, { t: "btstatus", status: bt.status() });
      }
    };
    nodes.set(boardId, node);
    postBoard(boardId, { t: "ready", pinCount: engine.pinCount, clockHz: engine.clockHz, regions: engine.regions });
    postFrame(node);
    return;
  }

  const node = nodes.get(boardId);
  if (!node) throw new Error("engine is not initialised");
  switch (msg.t) {
    case "load": {
      node.running = false;
      const result: LoadResult = node.engine.loadFirmware(msg.image);
      node.stop = null;
      makeBench(node);
      postBoard(boardId, { t: "loaded", id: msg.id, result });
      postFrame(node);
      break;
    }
    case "card":
      node.engine.insertCard(msg.image ? blobCard(msg.image) : null);
      node.stop = null;
      node.bench?.sync();
      postFrame(node);
      break;
    case "ping":
      postBoard(boardId, { t: "pong" });
      break;
    case "run":
      if (!node.running) {
        node.running = true;
        node.stop = null;
        node.rateWall = performance.now();
        node.rateUs = node.engine.timeUs(node.engine.cycles);
        lastWall = performance.now();
        ensureScheduler();
      }
      postFrame(node);
      break;
    case "pause":
      node.running = false;
      if (!anyRunning()) cancelSchedule();
      postFrame(node);
      break;
    case "step": {
      node.running = false;
      node.stop = null;
      for (let i = 0; i < msg.count; i++) {
        const code = node.engine.step();
        node.bench?.sync();
        propagateIslandGpio(true);
        if (code !== Stop.Budget && code !== Stop.Reset) {
          node.stop = code;
          break;
        }
      }
      postFrame(node);
      break;
    }
    case "reset":
      node.engine.reset();
      node.stop = null;
      node.bench?.sync();
      islandUs = 0;
      postFrame(node);
      break;
    case "back":
      node.running = false;
      postFrame(node);
      break;
    case "project":
      node.project = msg.project;
      makeBench(node);
      propagateIslandGpio(false);
      postFrame(node);
      break;
    case "control":
      node.bench?.setControl(msg.part, msg.key, msg.value);
      if (!node.running) postFrame(node);
      break;
    case "feed":
      if (node.project) {
        const inst = node.project.parts.find((p) => p.id === msg.part);
        if (inst) {
          if (msg.feed) inst.feed = msg.feed;
          else delete inst.feed;
        }
      }
      node.bench?.setFeed(msg.part, msg.feed);
      if (!node.running) postFrame(node);
      break;
    case "partdata":
      node.bench?.sendData(msg.part, msg.value);
      if (!node.running) postFrame(node);
      break;
    case "speed":
      node.speed = Math.max(0.001, Math.min(msg.factor, 100));
      break;
    case "frameMs":
      frameMs = Math.max(16, Math.min(100, msg.ms));
      break;
    case "input":
      if (!node.bench?.setExternalPin(msg.pin, msg.level)) node.engine.setInput(msg.pin, msg.level);
      if (!node.running) postFrame(node);
      break;
    case "uart":
      node.engine.uartReceive(msg.index, msg.data);
      break;
    case "breakpoints":
      node.engine.clearBreakpoints();
      for (const addr of msg.addrs) node.engine.addBreakpoint(addr);
      break;
    case "http": {
      const id = msg.id;
      node.net.http(msg).then(
        (reply) => postBoard(boardId, { t: "http", id, reply }),
        (e) => postBoard(boardId, { t: "error", id, message: e instanceof Error ? e.message : String(e) }),
      );
      break;
    }
    case "wifi":
      node.net.wifi = msg.settings;
      break;
    case "udp":
      node.net.udp(msg.port, msg.data);
      postBoard(boardId, { t: "done", id: msg.id });
      break;
    case "net":
      if (msg.what === "opened") node.net.opened(msg.conn);
      else if (msg.what === "data") node.net.received(msg.conn, msg.data ?? new Uint8Array(0));
      else node.net.closed(msg.conn, msg.what === "failed");
      break;
    case "netid":
      node.net.setIdentity(msg.ip, msg.peers);
      break;
    case "netin":
      if (msg.what === "open") node.net.openInbound(msg.conn, msg.port ?? 80);
      else if (msg.what === "data") node.net.sendInbound(msg.conn, msg.data ?? new Uint8Array(0));
      else node.net.closeInbound(msg.conn, msg.what === "half");
      break;
    case "espnow":
      node.net.sendEspNow(msg.from, msg.to, msg.data, Boolean(msg.raw));
      break;
    case "mem": {
      const bytes = node.engine.readMemory(msg.addr, Math.min(msg.length, 1 << 20));
      postBoard(boardId, { t: "mem", id: msg.id, addr: msg.addr, bytes }, [bytes.buffer]);
      break;
    }
    case "btphone":
      postBoard(boardId, { t: "done", id: msg.id });
      break;
    case "btdevice":
    case "btvalue":
    case "btreply":
      break;
  }
}

scope.onmessage = (e) => {
  const m = e.data;
  if (m.t === "island-routes") {
    spiRoutes = m.spiRoutes;
    gpioNets = m.gpioNets;
    gpioDriven.clear();
    propagateIslandGpio(false);
    return;
  }
  if (m.t === "island-remove") {
    const n = nodes.get(m.boardId);
    if (n) {
      n.bench?.dispose();
      nodes.delete(m.boardId);
    }
    if (!anyRunning()) cancelSchedule();
    return;
  }
  void handleBoardMsg(m.boardId, m.msg).catch((err) => {
    postBoard(m.boardId, {
      t: "error",
      id: "id" in m.msg ? m.msg.id : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
  });
};
