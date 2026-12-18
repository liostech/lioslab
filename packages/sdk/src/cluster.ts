// Multi-board orchestration: per-board project projection, VirtualLan (TCP/HTTP/UDP
// routing between boards), and VirtualUart (wired & logical TX -> RX bridging).

import type { BenchUpdate } from "./bench.ts";
import { Board, type BoardEvents, type BoardOptions } from "./board.ts";
import { BOARDS, chipOf } from "./boards.ts";
import type { BtStatus } from "./bt.ts";
import type { IslandFromWorker, IslandToWorker } from "./island-worker.ts";
import { Level, Mode, type StopCode } from "./layout.ts";
import { parseEspNowPayload, type NetOutside, type NetStatus } from "./net.ts";
import { boardsOf, type BoardInstance, type Feed, type Project, type Wire } from "./parts.ts";

export interface TrafficEvent {
  timeMs: number;
  kind: "http" | "tcp" | "udp" | "uart" | "gpio" | "spi" | "espnow";
  from: string;
  to: string;
  summary: string;
}

export interface UartRoute {
  fromBoard: string;
  fromUart: number;
  toBoard: string;
  toUart: number;
}

export interface SpiRoute {
  masterBoard: string;
  masterBus: number;
  slaveBoard: string;
  slaveBus: number;
  ssPad?: number;
  ssPin?: string;
}

export interface GpioEndpoint {
  boardId: string;
  pin: string;
  pad: number;
}

export interface GpioNet {
  id: string;
  endpoints: GpioEndpoint[];
}

export interface ClusterSummary {
  uartRoutes: UartRoute[];
  spiRoutes: SpiRoute[];
  gpioNets: GpioNet[];
  lanNodes: LanNode[];
  lockstep: boolean;
}

export interface LanNode {
  boardId: string;
  ip: string;
  hostname: string;
}

export interface ProjectedBoard {
  project: Project;
  partIds: Set<string>;
}

const DECODER = new TextDecoder();

function endpointBoard(terminal: string, boardIds: Set<string>): string | null {
  const dot = terminal.indexOf(".");
  if (dot <= 0) return null;
  const id = terminal.slice(0, dot);
  return boardIds.has(id) ? id : null;
}

function endpointPart(terminal: string, boardIds: Set<string>): string | null {
  const dot = terminal.indexOf(".");
  if (dot <= 0) return null;
  const id = terminal.slice(0, dot);
  return boardIds.has(id) ? null : id;
}

/**
 * Project a multi-board Project down to a single-board Project for `boardId`'s worker.
 * Parts reachable from `boardId` (plus any unconnected parts on the primary board) are kept,
 * and `${boardId}.*` wire endpoints are rewritten to `board.*` so `Bench` runs unmodified.
 */
export function projectForBoard(project: Project, boardId: string): ProjectedBoard {
  const boards = boardsOf(project);
  const inst = boards.find((b) => b.id === boardId);
  if (!inst) throw new Error(`unknown board instance ${boardId}`);
  const boardById = new Map(boards.map((b) => [b.id, b]));
  const boardIds = new Set(boards.map((b) => b.id));
  const primaryId = boards[0].id;

  const pinRail = (term: string): number | undefined => {
    const dot = term.indexOf(".");
    if (dot <= 0) return undefined;
    const bi = boardById.get(term.slice(0, dot));
    if (!bi) return undefined;
    const pin = term.slice(dot + 1);
    return BOARDS[bi.board]?.pins.find((p) => p.name === pin)?.rail;
  };
  const myGndPin = BOARDS[inst.board]?.pins.find((p) => p.rail === 0)?.name ?? "GND";

  // Find peer boards connected to `boardId`'s GND (common ground) so return wires through a peer's GND stay valid.
  const gndAdj = new Map<string, Set<string>>();
  for (const b of boards) gndAdj.set(b.id, new Set());
  for (const w of project.wires) {
    const ba = endpointBoard(w.from, boardIds);
    const bb = endpointBoard(w.to, boardIds);
    if (ba && bb && ba !== bb && pinRail(w.from) === 0 && pinRail(w.to) === 0) {
      gndAdj.get(ba)?.add(bb);
      gndAdj.get(bb)?.add(ba);
    }
  }
  const sharedGnd = new Set<string>([boardId]);
  const gq = [boardId];
  while (gq.length) {
    const cur = gq.pop()!;
    for (const nxt of gndAdj.get(cur) ?? []) {
      if (!sharedGnd.has(nxt)) {
        sharedGnd.add(nxt);
        gq.push(nxt);
      }
    }
  }

  // Build part adjacency, distinguishing signal-pin owners from power/ground-rail owners.
  const partAdj = new Map<string, Set<string>>();
  const partSignalBoards = new Map<string, Set<string>>();
  const partRailBoards = new Map<string, Set<string>>();
  for (const p of project.parts) {
    partAdj.set(p.id, new Set());
    partSignalBoards.set(p.id, new Set());
    partRailBoards.set(p.id, new Set());
  }
  for (const w of project.wires) {
    const ba = endpointBoard(w.from, boardIds);
    const bb = endpointBoard(w.to, boardIds);
    const pa = endpointPart(w.from, boardIds);
    const pb = endpointPart(w.to, boardIds);
    if (pa && pb && pa !== pb) {
      partAdj.get(pa)?.add(pb);
      partAdj.get(pb)?.add(pa);
    }
    if (pa && bb) (pinRail(w.to) !== undefined ? partRailBoards : partSignalBoards).get(pa)?.add(bb);
    if (pb && ba) (pinRail(w.from) !== undefined ? partRailBoards : partSignalBoards).get(pb)?.add(ba);
  }

  // Assign each connected part component: prefer signal-pin owners so a part wired to
  // board2.D9 + board.GND belongs only to board2 (not duplicated onto board1).
  const partIds = new Set<string>();
  const visited = new Set<string>();
  for (const p of project.parts) {
    if (visited.has(p.id)) continue;
    const comp: string[] = [];
    const sigOwners = new Set<string>();
    const railOwners = new Set<string>();
    const q = [p.id];
    visited.add(p.id);
    while (q.length) {
      const cur = q.pop()!;
      comp.push(cur);
      for (const b of partSignalBoards.get(cur) ?? []) sigOwners.add(b);
      for (const b of partRailBoards.get(cur) ?? []) railOwners.add(b);
      for (const nxt of partAdj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          q.push(nxt);
        }
      }
    }
    const belongs = sigOwners.size > 0
      ? sigOwners.has(boardId)
      : railOwners.size > 0
        ? railOwners.has(boardId)
        : boardId === primaryId;
    if (belongs) {
      for (const id of comp) partIds.add(id);
    }
  }

  const rewrite = (t: string): string | null => {
    const dot = t.indexOf(".");
    if (dot <= 0) return null;
    const id = t.slice(0, dot);
    if (id === boardId) return `board.${t.slice(dot + 1)}`;
    if (boardIds.has(id)) {
      // Rewrite peer board's GND to local `board.GND` when boards share a common ground wire.
      if (sharedGnd.has(id) && pinRail(t) === 0) return `board.${myGndPin}`;
      return null;
    }
    return partIds.has(id) ? t : null;
  };

  const wires: Wire[] = [];
  for (const w of project.wires) {
    const from = rewrite(w.from);
    const to = rewrite(w.to);
    if (from && to && from !== to) wires.push({ ...w, from, to });
  }
  const parts = project.parts.filter((p) => partIds.has(p.id));
  const usedCustom = new Set(parts.map((p) => p.type));
  const customParts = project.customParts.filter((d) => usedCustom.has(d.type));

  return {
    partIds,
    project: {
      version: 1,
      board: inst.board,
      boardPos: { x: inst.x, y: inst.y },
      parts,
      wires,
      customParts,
    },
  };
}

/** Rewrite a board worker's BenchUpdate so onboard parts & board pin volts map back to `boardId`. */
export function rewriteBenchUpdate(boardId: string, u: BenchUpdate): BenchUpdate {
  if (boardId === "board") return u;
  const remapId = (id: string) => (id === "board" ? boardId : id.startsWith("board-") ? `${boardId}/${id}` : id);
  const shown: BenchUpdate["shown"] = {};
  for (const [k, v] of Object.entries(u.shown)) shown[remapId(k)] = v;
  const warnings: BenchUpdate["warnings"] = {};
  for (const [k, v] of Object.entries(u.warnings)) warnings[remapId(k)] = v;
  const controls: BenchUpdate["controls"] = {};
  for (const [k, v] of Object.entries(u.controls)) controls[remapId(k)] = v;
  const tones: BenchUpdate["tones"] = {};
  for (const [k, v] of Object.entries(u.tones)) tones[remapId(k)] = v;
  const amps: BenchUpdate["amps"] = {};
  for (const [k, v] of Object.entries(u.amps)) amps[remapId(k)] = v;
  const volts: BenchUpdate["volts"] = {};
  for (const [k, v] of Object.entries(u.volts)) {
    volts[k.startsWith("board.") ? `${boardId}.${k.slice(6)}` : k] = v;
  }
  return {
    shown,
    warnings,
    controls,
    tones,
    amps,
    volts,
    pixels: u.pixels.map((p) => ({ ...p, part: remapId(p.part) })),
    logs: u.logs.map((l) => ({ ...l, part: remapId(l.part) })),
    data: u.data.map((d) => ({ ...d, part: remapId(d.part) })),
  };
}

/** Infer UART index & direction ("tx" | "rx") for a board header pin. */
function uartRoleOfPin(boardType: string, pinName: string): { uart: number; role: "tx" | "rx" } | null {
  const def = BOARDS[boardType];
  if (!def) return null;
  const pin = def.pins.find((p) => p.name === pinName);
  const chip = chipOf(def);
  if (pin?.pad !== undefined) {
    for (let f = 0; f < 16; f++) {
      const r = chip.bus(pin.pad, f);
      if (r?.kind === "uart" && (r.role === "tx" || r.role === "rx")) {
        return { uart: r.bus, role: r.role };
      }
    }
  }
  const m = /^(TX|RX)(\d?)$/i.exec(pinName);
  if (m) return { uart: m[2] ? Number(m[2]) : def.serial, role: m[1].toLowerCase() as "tx" | "rx" };
  return null;
}

/**
 * Derive all UART TX -> RX routes from explicit `project.links` and direct/wired
 * cross-board TX <-> RX pin connections in `project.wires`.
 */
export function detectUartRoutes(project: Project): UartRoute[] {
  const boards = boardsOf(project);
  const byId = new Map(boards.map((b) => [b.id, b]));
  const routes: UartRoute[] = [];
  const seen = new Set<string>();
  const add = (r: UartRoute) => {
    if (r.fromBoard === r.toBoard) return;
    const key = `${r.fromBoard}:${r.fromUart}->${r.toBoard}:${r.toUart}`;
    if (!seen.has(key)) {
      seen.add(key);
      routes.push(r);
    }
  };

  for (const link of project.links ?? []) {
    if (link.kind === "uart" && byId.has(link.from.board) && byId.has(link.to.board)) {
      add({ fromBoard: link.from.board, fromUart: link.from.uart, toBoard: link.to.board, toUart: link.to.uart });
    }
  }

  // Group wired endpoints into connected nets so TX -> breadboard -> RX also resolves.
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    let c = k;
    while (parent.has(c) && parent.get(c) !== r) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  for (const w of project.wires) {
    if (!parent.has(w.from)) parent.set(w.from, w.from);
    if (!parent.has(w.to)) parent.set(w.to, w.to);
    parent.set(find(w.from), find(w.to));
  }

  const nets = new Map<string, { boardId: string; uart: number; role: "tx" | "rx" }[]>();
  for (const term of parent.keys()) {
    const dot = term.indexOf(".");
    if (dot <= 0) continue;
    const boardId = term.slice(0, dot);
    const inst = byId.get(boardId);
    if (!inst) continue;
    const role = uartRoleOfPin(inst.board, term.slice(dot + 1));
    if (!role) continue;
    const root = find(term);
    let list = nets.get(root);
    if (!list) nets.set(root, (list = []));
    list.push({ boardId, ...role });
  }
  for (const list of nets.values()) {
    for (const a of list) {
      if (a.role !== "tx") continue;
      for (const b of list) {
        if (b.role === "rx" && b.boardId !== a.boardId) {
          add({ fromBoard: a.boardId, fromUart: a.uart, toBoard: b.boardId, toUart: b.uart });
        }
      }
    }
  }
  return routes;
}

const ESP_SPI_DEFAULTS: Record<string, Record<string, { bus: number; role: "clk" | "mosi" | "miso" | "cs" }>> = {
  esp32: { IO18: { bus: 1, role: "clk" }, IO23: { bus: 1, role: "mosi" }, IO19: { bus: 1, role: "miso" }, IO5: { bus: 1, role: "cs" }, IO14: { bus: 0, role: "clk" }, IO13: { bus: 0, role: "mosi" }, IO12: { bus: 0, role: "miso" }, IO15: { bus: 0, role: "cs" } },
  esp32c3: { IO4: { bus: 0, role: "clk" }, IO6: { bus: 0, role: "mosi" }, IO5: { bus: 0, role: "miso" }, IO7: { bus: 0, role: "cs" } },
  esp32s3: { IO12: { bus: 0, role: "clk" }, IO11: { bus: 0, role: "mosi" }, IO13: { bus: 0, role: "miso" }, IO10: { bus: 0, role: "cs" } },
};

function spiRoleOfPin(boardType: string, pinName: string): { bus: number; role: "clk" | "mosi" | "miso" | "cs"; pad: number } | null {
  const def = BOARDS[boardType];
  if (!def) return null;
  const bp = def.pins.find((p) => p.name === pinName);
  if (!bp || bp.pad === undefined) return null;
  const chip = chipOf(def);
  if (chip.family === "esp") {
    const r = ESP_SPI_DEFAULTS[boardType]?.[pinName];
    return r ? { ...r, pad: bp.pad } : null;
  }
  const func = chip.family === "avr" ? 3 : chip.family === "rp2040" ? 1 : chip.family === "stm32" ? 2 : 4;
  const r = chip.bus(bp.pad, func);
  if (r && r.kind === "spi" && (r.role === "clk" || r.role === "mosi" || r.role === "miso" || r.role === "cs")) {
    return { bus: r.bus, role: r.role, pad: bp.pad };
  }
  return null;
}

/**
 * Detect cross-board SPI buses from physical wires (shared SCK + MOSI/MISO, optional SS/CS).
 * Emits directional routes for each pair so whichever side runs in Master mode automatically
 * drives the peer running in hardware SPI Slave mode.
 */
export function detectSpiRoutes(project: Project): SpiRoute[] {
  const boards = boardsOf(project);
  if (boards.length < 2) return [];
  const byId = new Map(boards.map((b) => [b.id, b]));
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) && parent.get(r) !== r) r = parent.get(r)!;
    let c = k;
    while (parent.get(c) && parent.get(c) !== r) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  for (const w of project.wires) {
    if (!parent.has(w.from)) parent.set(w.from, w.from);
    if (!parent.has(w.to)) parent.set(w.to, w.to);
    parent.set(find(w.from), find(w.to));
  }

  interface SpiPinEntry {
    boardId: string;
    bus: number;
    role: "clk" | "mosi" | "miso" | "cs";
    pad: number;
    pin: string;
    root: string;
  }
  const byBoardBus = new Map<string, { boardId: string; bus: number; clk?: SpiPinEntry; mosi?: SpiPinEntry; miso?: SpiPinEntry; cs?: SpiPinEntry }>();
  const boardNets = new Map<string, Set<string>>();

  for (const term of parent.keys()) {
    const dot = term.indexOf(".");
    if (dot <= 0) continue;
    const boardId = term.slice(0, dot);
    const pinName = term.slice(dot + 1);
    const inst = byId.get(boardId);
    if (!inst) continue;
    const root = find(term);
    let bset = boardNets.get(boardId);
    if (!bset) boardNets.set(boardId, (bset = new Set()));
    bset.add(root);

    const role = spiRoleOfPin(inst.board, pinName);
    if (!role) continue;
    const key = `${boardId}:${role.bus}`;
    let entry = byBoardBus.get(key);
    if (!entry) byBoardBus.set(key, (entry = { boardId, bus: role.bus }));
    entry[role.role] = { boardId, bus: role.bus, role: role.role, pad: role.pad, pin: pinName, root };
  }

  const buses = [...byBoardBus.values()];
  const routes: SpiRoute[] = [];
  const seen = new Set<string>();
  for (const a of buses) {
    if (!a.clk) continue;
    for (const b of buses) {
      if (b.boardId === a.boardId || !b.clk) continue;
      if (a.clk.root !== b.clk.root) continue;
      const mosiMatch = !!(a.mosi && b.mosi && a.mosi.root === b.mosi.root);
      const misoMatch = !!(a.miso && b.miso && a.miso.root === b.miso.root);
      if (!mosiMatch && !misoMatch) continue;
      const key = `${a.boardId}:${a.bus}->${b.boardId}:${b.bus}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Optional chip-select: slave's CS pin wired to any pin on master.
      const csWiredToMaster = b.cs && boardNets.get(a.boardId)?.has(b.cs.root);
      routes.push({
        masterBoard: a.boardId,
        masterBus: a.bus,
        slaveBoard: b.boardId,
        slaveBus: b.bus,
        ...(csWiredToMaster && b.cs ? { ssPad: b.cs.pad, ssPin: b.cs.pin } : {}),
      });
    }
  }
  return routes;
}

/**
 * Detect cross-board digital/GPIO nets from physical wires so `Cluster` can propagate
 * output pin levels (HIGH / LOW / Hi-Z) between workers.
 * Pins already bridged as active UART TX/RX pairs or SPI data/clock lines are excluded
 * (SPI SS/CS pins remain in GPIO nets so master digitalWrite(SS, LOW) reaches the slave).
 */
export function detectGpioRoutes(
  project: Project,
  uartRoutes: UartRoute[] = detectUartRoutes(project),
  spiRoutes: SpiRoute[] = detectSpiRoutes(project),
): GpioNet[] {
  const boards = boardsOf(project);
  if (boards.length < 2) return [];
  const byId = new Map(boards.map((b) => [b.id, b]));
  const uartBusy = new Set<string>();
  for (const r of uartRoutes) {
    uartBusy.add(`${r.fromBoard}:tx:${r.fromUart}`);
    uartBusy.add(`${r.toBoard}:rx:${r.toUart}`);
  }
  const spiBusy = new Set<string>();
  for (const r of spiRoutes) {
    spiBusy.add(`${r.masterBoard}:${r.masterBus}`);
    spiBusy.add(`${r.slaveBoard}:${r.slaveBus}`);
  }

  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) && parent.get(r) !== r) r = parent.get(r)!;
    let c = k;
    while (parent.get(c) && parent.get(c) !== r) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  for (const w of project.wires) {
    if (!parent.has(w.from)) parent.set(w.from, w.from);
    if (!parent.has(w.to)) parent.set(w.to, w.to);
    parent.set(find(w.from), find(w.to));
  }

  const nets = new Map<string, GpioEndpoint[]>();
  for (const term of parent.keys()) {
    const dot = term.indexOf(".");
    if (dot <= 0) continue;
    const boardId = term.slice(0, dot);
    const pinName = term.slice(dot + 1);
    const inst = byId.get(boardId);
    if (!inst) continue;
    const def = BOARDS[inst.board];
    const bp = def?.pins.find((p) => p.name === pinName);
    if (!bp || bp.pad === undefined || bp.rail !== undefined) continue;
    const uRole = uartRoleOfPin(inst.board, pinName);
    if (uRole && uartBusy.has(`${boardId}:${uRole.role}:${uRole.uart}`)) continue;
    const sRole = spiRoleOfPin(inst.board, pinName);
    if (sRole && sRole.role !== "cs" && spiBusy.has(`${boardId}:${sRole.bus}`)) continue;
    const root = find(term);
    let list = nets.get(root);
    if (!list) nets.set(root, (list = []));
    if (!list.some((e) => e.boardId === boardId && e.pad === bp.pad)) {
      list.push({ boardId, pin: pinName, pad: bp.pad });
    }
  }

  const out: GpioNet[] = [];
  let idx = 1;
  for (const endpoints of nets.values()) {
    const distinctBoards = new Set(endpoints.map((e) => e.boardId));
    if (distinctBoards.size >= 2) {
      out.push({ id: `gpio${idx++}`, endpoints });
    }
  }
  return out;
}

/** Assign virtual LAN IP addresses & hostnames for all network-capable boards. */
export function assignLanNodes(boards: BoardInstance[]): LanNode[] {
  const out: LanNode[] = [];
  const usedIps = new Set<string>();
  let nextOctet = 50;
  for (const b of boards) {
    const def = BOARDS[b.board];
    if (!def?.network) continue;
    let ip = b.net?.ip;
    if (!ip || usedIps.has(ip)) {
      while (usedIps.has(`192.168.77.${nextOctet}`)) nextOctet++;
      ip = `192.168.77.${nextOctet++}`;
    }
    usedIps.add(ip);
    const hostname = (b.net?.hostname || `${b.id}.local`).toLowerCase();
    out.push({ boardId: b.id, ip, hostname });
  }
  return out;
}

function summarizePayload(bytes: Uint8Array): string {
  const text = DECODER.decode(bytes.subarray(0, 120)).replace(/\r/g, "");
  const first = text.split("\n")[0]?.trim() ?? "";
  if (/^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|HTTP\/1\.[01])\b/.test(first)) {
    return `${first} [${bytes.length} B]`;
  }
  const clean = first.replace(/[^\x20-\x7e]/g, ".");
  return clean ? `"${clean.slice(0, 64)}" [${bytes.length} B]` : `${bytes.length} B`;
}

/**
 * Virtual LAN router on 192.168.77.0/24 connecting multiple Board instances.
 * Intercepts `outside` connections targeting another board's IP or `.local` hostname
 * and pipes them directly into the target board's inbound TCP/UDP stack.
 */
export class VirtualLan {
  onTraffic: (ev: TrafficEvent) => void = () => {};
  externalOutside: ((boardId: string) => NetOutside | null) | null = null;

  private readonly boards = new Map<string, Board>();
  private readonly byIp = new Map<string, string>();
  private readonly byHost = new Map<string, string>();
  private readonly nodes = new Map<string, LanNode>();
  private nextInbound = 1;
  /** `${fromBoard}:${outConn}` -> `{ targetBoard, inConn, port, udp }` */
  private readonly outMap = new Map<string, { targetId: string; inConn: number; port: number; udp: boolean; host: string }>();
  /** `${targetBoard}:${inConn}` -> `{ fromBoard, outConn, port }` */
  private readonly inMap = new Map<string, { fromId: string; outConn: number; port: number }>();

  configure(boardMap: Map<string, Board>, lanNodes: LanNode[]): void {
    this.boards.clear();
    this.byIp.clear();
    this.byHost.clear();
    this.nodes.clear();
    this.outMap.clear();
    this.inMap.clear();

    const peers: Record<string, string> = {};
    for (const n of lanNodes) {
      this.nodes.set(n.boardId, n);
      this.byIp.set(n.ip, n.boardId);
      this.byHost.set(n.hostname.toLowerCase(), n.boardId);
      peers[n.hostname.toLowerCase()] = n.ip;
    }
    for (const [id, b] of boardMap) {
      this.boards.set(id, b);
      const node = this.nodes.get(id);
      if (node) b.setNetIdentity(node.ip, peers);
      this.attach(id, b);
    }
  }

  nodeOf(boardId: string): LanNode | undefined {
    return this.nodes.get(boardId);
  }

  resolve(host: string): string | null {
    const k = host.trim().toLowerCase();
    return this.byIp.get(k) ?? this.byHost.get(k) ?? null;
  }

  private emit(kind: TrafficEvent["kind"], from: string, to: string, summary: string): void {
    const b = this.boards.get(from) ?? this.boards.get(to);
    this.onTraffic({ timeMs: b?.timeMs ?? 0, kind, from, to, summary });
  }

  private attach(boardId: string, board: Board): void {
    board.outside = {
      connect: (conn, host, port, udp) => {
        const targetId = this.resolve(host);
        if (!targetId || targetId === boardId) {
          const ext = this.externalOutside?.(boardId);
          if (ext) ext.connect(conn, host, port, udp);
          else if (!udp) board.netClosed(conn, true);
          return;
        }
        const target = this.boards.get(targetId);
        if (!target) {
          if (!udp) board.netClosed(conn, true);
          return;
        }
        const key = `${boardId}:${conn}`;
        if (udp) {
          this.outMap.set(key, { targetId, inConn: 0, port, udp: true, host });
          return;
        }
        const inConn = this.nextInbound++;
        this.outMap.set(key, { targetId, inConn, port, udp: false, host });
        this.inMap.set(`${targetId}:${inConn}`, { fromId: boardId, outConn: conn, port });
        this.emit("tcp", boardId, targetId, `CONNECT ${host}:${port}`);
        target.netInboundOpen(inConn, port);
      },
      data: (conn, bytes) => {
        const route = this.outMap.get(`${boardId}:${conn}`);
        if (!route) {
          this.externalOutside?.(boardId)?.data(conn, bytes);
          return;
        }
        const target = this.boards.get(route.targetId);
        if (!target) return;
        if (route.udp) {
          this.emit("udp", boardId, route.targetId, `UDP :${route.port} ${summarizePayload(bytes)}`);
          void target.udp(route.port, bytes).catch(() => {});
        } else {
          const text = DECODER.decode(bytes.subarray(0, 16));
          const kind = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\b/.test(text) ? "http" : "tcp";
          this.emit(kind, boardId, route.targetId, summarizePayload(bytes));
          target.netInboundData(route.inConn, bytes);
        }
      },
      close: (conn, half) => {
        const key = `${boardId}:${conn}`;
        const route = this.outMap.get(key);
        if (!route) {
          this.externalOutside?.(boardId)?.close(conn, half);
          return;
        }
        if (!half) this.outMap.delete(key);
        if (!route.udp) {
          const target = this.boards.get(route.targetId);
          if (!half) this.inMap.delete(`${route.targetId}:${route.inConn}`);
          target?.netInboundClose(route.inConn, half);
        }
      },
    };

    board.inbound = {
      opened: (inConn) => {
        const back = this.inMap.get(`${boardId}:${inConn}`);
        if (!back) return;
        this.boards.get(back.fromId)?.netOpened(back.outConn);
      },
      data: (inConn, bytes) => {
        const back = this.inMap.get(`${boardId}:${inConn}`);
        if (!back) return;
        const text = DECODER.decode(bytes.subarray(0, 16));
        const kind = /^HTTP\/1\.[01]\b/.test(text) ? "http" : "tcp";
        this.emit(kind, boardId, back.fromId, summarizePayload(bytes));
        this.boards.get(back.fromId)?.netData(back.outConn, bytes);
      },
      closed: (inConn, failed) => {
        const key = `${boardId}:${inConn}`;
        const back = this.inMap.get(key);
        if (!back) return;
        this.inMap.delete(key);
        this.outMap.delete(`${back.fromId}:${back.outConn}`);
        this.boards.get(back.fromId)?.netClosed(back.outConn, failed);
      },
    };

    // Relay connectionless ESP-NOW 802.11 Action frames to all peer boards in this cluster.
    board.espnow = (from, to, actionBody) => {
      const payload = parseEspNowPayload(actionBody);
      for (const [peerId, peer] of this.boards) {
        if (peerId === boardId) continue;
        this.emit("espnow", boardId, peerId, `ESP-NOW ${summarizePayload(payload)}`);
        peer.sendEspNow(from, to, actionBody, true);
      }
    };
  }
}

export interface ClusterEvents {
  frame: { boardId: string; board: Board };
  uart: { boardId: string; index: number; data: Uint8Array };
  bench: { boardId: string; update: BenchUpdate };
  traffic: TrafficEvent;
  net: { boardId: string; status: NetStatus };
  bt: { boardId: string; status: BtStatus };
  pin: { boardId: string; pin: number; level: number; cycle: number };
  back: { boardId: string };
  screen: { boardId: string; screen: BoardEvents["screen"] };
  stop: { boardId: string; code: StopCode };
  hang: { boardId: string };
  error: { boardId: string; message: string };
}

type ClusterHandler<T> = (payload: T) => void;

export interface ClusterSyncOptions {
  assets: string;
  history?: boolean;
  createWorker?: () => Worker;
  /** Optional custom factory for the shared lockstep island worker (used in Node tests). */
  createIslandWorker?: () => Worker;
  /** Transform each board's projected project before sending (e.g. stripping hung custom parts). */
  transformProject?: (p: Project) => Project;
}

/**
 * Multiplexes 2..4 `Board` instances onto one lockstep `island-worker.ts` Web Worker
 * while preserving the exact single-worker `Board` interface via lightweight Worker ports.
 */
class IslandHost {
  onTraffic: (ev: TrafficEvent) => void = () => {};
  private readonly worker: Worker;
  private readonly ports = new Map<string, { onmessage: ((e: MessageEvent) => void) | null; onerror: ((e: ErrorEvent) => void) | null }>();

  constructor(create?: () => Worker) {
    this.worker = create
      ? create()
      : new Worker(new URL("./island-worker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (e: MessageEvent<IslandFromWorker>) => {
      const m = e.data;
      if (m.t === "island-traffic") {
        this.onTraffic(m.event);
      } else if (m.t === "board") {
        this.ports.get(m.boardId)?.onmessage?.({ data: m.msg } as MessageEvent);
      }
    };
    this.worker.onerror = (e) => {
      for (const p of this.ports.values()) p.onerror?.(e);
    };
  }

  port(boardId: string): Worker {
    const p: {
      onmessage: ((e: MessageEvent) => void) | null;
      onerror: ((e: ErrorEvent) => void) | null;
      postMessage: (msg: unknown) => void;
      terminate: () => void;
    } = {
      onmessage: null,
      onerror: null,
      postMessage: (msg: unknown, transfer?: Transferable[]) => {
        if (transfer?.length) this.worker.postMessage({ t: "board", boardId, msg } as IslandToWorker, transfer);
        else this.worker.postMessage({ t: "board", boardId, msg } as IslandToWorker);
      },
      terminate: () => {
        this.ports.delete(boardId);
        this.worker.postMessage({ t: "island-remove", boardId } as IslandToWorker);
      },
    };
    this.ports.set(boardId, p);
    return p as unknown as Worker;
  }

  setRoutes(spiRoutes: SpiRoute[], gpioNets: GpioNet[], uartRoutes: UartRoute[]): void {
    this.worker.postMessage({ t: "island-routes", spiRoutes, gpioNets, uartRoutes } as IslandToWorker);
  }

  get size(): number {
    return this.ports.size;
  }

  dispose(): void {
    this.ports.clear();
    this.worker.terminate();
  }
}

/**
 * Coordinates 1..N Board workers from a single Project, wiring VirtualLan (HTTP/TCP/UDP),
 * VirtualUart (TX -> RX links & wires), cross-board GPIO, and synchronous Lockstep SPI Islands.
 */
export class Cluster {
  readonly lan = new VirtualLan();
  readonly boards = new Map<string, Board>();
  private readonly boardTypes = new Map<string, string>();
  private readonly boardModes = new Map<string, "solo" | "island">();
  private readonly partOwners = new Map<string, string[]>();
  private readonly handlers = new Map<string, Set<ClusterHandler<never>>>();
  private island: IslandHost | null = null;
  private uartRoutes: UartRoute[] = [];
  private spiRoutes: SpiRoute[] = [];
  private gpioNets: GpioNet[] = [];
  private lanNodes: LanNode[] = [];
  /** Last external level pushed to `${boardId}.${pad}` so we only message workers on change. */
  private readonly gpioDriven = new Map<string, 0 | 1 | null>();
  private speed = 1;

  constructor() {
    this.lan.onTraffic = (ev) => this.emit("traffic", ev);
  }

  summary(): ClusterSummary {
    return {
      uartRoutes: [...this.uartRoutes],
      spiRoutes: [...this.spiRoutes],
      gpioNets: this.gpioNets.map((n) => ({ id: n.id, endpoints: [...n.endpoints] })),
      lanNodes: [...this.lanNodes],
      lockstep: this.island !== null && this.island.size > 0,
    };
  }

  /** Whether changing wires moved boards into or out of the SPI lockstep island. */
  needsResync(project: Project): boolean {
    const spiBoards = new Set<string>();
    for (const r of detectSpiRoutes(project)) {
      spiBoards.add(r.masterBoard);
      spiBoards.add(r.slaveBoard);
    }
    for (const inst of boardsOf(project)) {
      const want = spiBoards.has(inst.id) ? "island" : "solo";
      const cur = this.boardModes.get(inst.id);
      if (cur && cur !== want) return true;
    }
    return false;
  }

  on<K extends keyof ClusterEvents>(type: K, handler: ClusterHandler<ClusterEvents[K]>): () => void {
    let set = this.handlers.get(type);
    if (!set) this.handlers.set(type, (set = new Set()));
    set.add(handler as ClusterHandler<never>);
    return () => set.delete(handler as ClusterHandler<never>);
  }

  private emit<K extends keyof ClusterEvents>(type: K, payload: ClusterEvents[K]): void {
    this.handlers.get(type)?.forEach((h) => (h as ClusterHandler<ClusterEvents[K]>)(payload));
  }

  get(boardId: string): Board | undefined {
    return this.boards.get(boardId);
  }

  get anyRunning(): boolean {
    for (const b of this.boards.values()) if (b.running) return true;
    return false;
  }

  /** Reconcile workers with `project.boards`: create new ones, replace changed chip types, dispose removed ones. */
  async sync(project: Project, opts: ClusterSyncOptions): Promise<void> {
    const list = boardsOf(project);
    const keep = new Set(list.map((b) => b.id));
    const spiBoards = new Set<string>();
    for (const r of detectSpiRoutes(project)) {
      spiBoards.add(r.masterBoard);
      spiBoards.add(r.slaveBoard);
    }

    for (const [id, b] of [...this.boards]) {
      const next = list.find((x) => x.id === id);
      const wantMode = spiBoards.has(id) ? "island" : "solo";
      if (!keep.has(id) || (next && this.boardTypes.get(id) !== next.board) || this.boardModes.get(id) !== wantMode) {
        b.dispose();
        this.boards.delete(id);
        this.boardTypes.delete(id);
        this.boardModes.delete(id);
      }
    }
    if (this.island && !spiBoards.size) {
      this.island.dispose();
      this.island = null;
    }

    const ensureIsland = () => {
      if (!this.island) {
        this.island = new IslandHost(opts.createIslandWorker);
        this.island.onTraffic = (ev) => this.emit("traffic", ev);
      }
      return this.island;
    };

    const multiCount = Math.max(1, list.length);
    const cores = typeof navigator !== "undefined" ? (navigator.hardwareConcurrency || 4) : 4;
    const lowSpec = cores <= 4;
    const totalHistoryBudget = lowSpec ? (48 << 20) : (96 << 20);
    const perBoardHistoryBytes = Math.max(16 << 20, Math.floor(totalHistoryBudget / multiCount));
    const perBoardHistorySnapshots = multiCount > 1 ? (lowSpec ? 40 : 60) : (lowSpec ? 80 : 150);
    // Start at smooth 60 FPS (16ms); the UI adaptive governor steps down only if a low-spec device drops frames.
    const frameMs = multiCount >= 3 && cores <= 2 ? 24 : 16;
    const created: Promise<void>[] = [];
    for (const inst of list) {
      if (this.boards.has(inst.id)) continue;
      const def = BOARDS[inst.board];
      if (!def) throw new Error(`unknown board ${inst.board}`);
      const inIsland = spiBoards.has(inst.id);
      const createOpts: BoardOptions = {
        chip: def.chip,
        assets: opts.assets,
        history: inIsland ? false : opts.history,
        historyBytes: perBoardHistoryBytes,
        historySnapshots: perBoardHistorySnapshots,
        frameMs,
        createWorker: inIsland ? () => ensureIsland().port(inst.id) : opts.createWorker,
      };
      created.push(
        Board.create(createOpts).then((b) => {
          this.boards.set(inst.id, b);
          this.boardTypes.set(inst.id, inst.board);
          this.boardModes.set(inst.id, inIsland ? "island" : "solo");
          b.setSpeed(this.speed);
          this.bindBoard(inst.id, b);
        }),
      );
    }
    if (created.length) await Promise.all(created);

    this.applyProject(project, opts.transformProject);
  }

  /** Push updated wiring/parts/links/LAN table without recreating workers. */
  applyProject(project: Project, transform?: (p: Project) => Project): void {
    const list = boardsOf(project);
    this.partOwners.clear();
    for (const inst of list) {
      const b = this.boards.get(inst.id);
      if (!b) continue;
      const proj = projectForBoard(project, inst.id);
      for (const pid of proj.partIds) {
        const arr = this.partOwners.get(pid) ?? [];
        arr.push(inst.id);
        this.partOwners.set(pid, arr);
      }
      b.setProject(transform ? transform(proj.project) : proj.project);
    }
    this.uartRoutes = detectUartRoutes(project);
    this.spiRoutes = detectSpiRoutes(project);
    this.gpioNets = detectGpioRoutes(project, this.uartRoutes, this.spiRoutes);
    this.lanNodes = assignLanNodes(list);
    this.lan.configure(this.boards, this.lanNodes);
    if (this.island) {
      const islandGpio = this.gpioNets.filter((n) => n.endpoints.every((e) => this.boardModes.get(e.boardId) === "island"));
      this.island.setRoutes(this.spiRoutes, islandGpio, this.uartRoutes);
    }

    // Release any previously bridged GPIO pads that are no longer wired cross-board.
    const activePads = new Set<string>();
    for (const net of this.gpioNets) {
      for (const ep of net.endpoints) activePads.add(`${ep.boardId}.${ep.pad}`);
    }
    for (const [key, prev] of [...this.gpioDriven]) {
      if (!activePads.has(key)) {
        if (prev !== null) {
          const dot = key.indexOf(".");
          this.boards.get(key.slice(0, dot))?.setInput(Number(key.slice(dot + 1)), null);
        }
        this.gpioDriven.delete(key);
      }
    }
    // Re-apply current cross-board GPIO drives to rebuilt benches.
    for (const key of activePads) this.gpioDriven.delete(key);
    this.propagateGpio();
  }

  private propagateGpio(triggerBoardId?: string): void {
    if (!this.gpioNets.length) return;
    for (const net of this.gpioNets) {
      // Intra-island GPIO nets are propagated synchronously inside the lockstep island worker.
      if (net.endpoints.every((e) => this.boardModes.get(e.boardId) === "island")) continue;
      if (triggerBoardId && !net.endpoints.some((e) => e.boardId === triggerBoardId)) continue;
      // Collect endpoints actively driven by their MCU.
      const drivers: { ep: GpioEndpoint; level: 0 | 1; timeMs: number }[] = [];
      for (const ep of net.endpoints) {
        const b = this.boards.get(ep.boardId);
        const ps = b?.pins[ep.pad];
        if (!b || !ps) continue;
        if (ps.mode === Mode.Output || (ps.mode === Mode.Alt && ps.level !== Level.Z)) {
          drivers.push({ ep, level: ps.level === Level.High ? 1 : 0, timeMs: b.timeMs });
        }
      }
      for (const target of net.endpoints) {
        const others = drivers.filter((d) => d.ep.boardId !== target.boardId || d.ep.pad !== target.pad);
        const desired: 0 | 1 | null = others.length
          ? (others.some((d) => d.level === 0) ? 0 : 1)
          : null;
        const key = `${target.boardId}.${target.pad}`;
        const prev = this.gpioDriven.has(key) ? this.gpioDriven.get(key)! : null;
        if (prev === desired) continue;
        this.gpioDriven.set(key, desired);
        this.boards.get(target.boardId)?.setInput(target.pad, desired);
        if (desired !== null && others.length) {
          const src = others[0];
          this.emit("traffic", {
            timeMs: src.timeMs,
            kind: "gpio",
            from: src.ep.boardId,
            to: target.boardId,
            summary: `${src.ep.pin}→${target.pin} ${desired ? "HIGH" : "LOW"}`,
          });
        }
      }
    }
  }

  private bindBoard(boardId: string, b: Board): void {
    b.on("frame", () => {
      this.propagateGpio(boardId);
      this.emit("frame", { boardId, board: b });
    });
    b.on("uart", (e) => {
      this.emit("uart", { boardId, index: e.index, data: e.data });
      for (const r of this.uartRoutes) {
        if (r.fromBoard === boardId && r.fromUart === e.index) {
          this.boards.get(r.toBoard)?.uartWrite(r.toUart, e.data);
          this.emit("traffic", {
            timeMs: b.timeMs,
            kind: "uart",
            from: boardId,
            to: r.toBoard,
            summary: `UART${e.index}→UART${r.toUart} ${summarizePayload(e.data)}`,
          });
        }
      }
    });
    b.on("bench", (u) => this.emit("bench", { boardId, update: rewriteBenchUpdate(boardId, u) }));
    b.on("net", (status) => this.emit("net", { boardId, status }));
    b.on("bt", (status) => this.emit("bt", { boardId, status }));
    b.on("pin", (e) => this.emit("pin", { boardId, ...e }));
    b.on("back", () => this.emit("back", { boardId }));
    b.on("screen", (screen) => this.emit("screen", { boardId, screen }));
    b.on("stop", (code) => this.emit("stop", { boardId, code }));
    b.on("hang", () => this.emit("hang", { boardId }));
    b.on("error", (message) => this.emit("error", { boardId, message }));
  }

  /** Re-push live cross-board GPIO levels to a board after it loads firmware or resets. */
  resyncGpio(boardId?: string): void {
    for (const key of [...this.gpioDriven.keys()]) {
      if (!boardId || key.startsWith(`${boardId}.`)) this.gpioDriven.delete(key);
    }
    this.propagateGpio();
  }

  runAll(ids?: Iterable<string>): void {
    if (ids) {
      for (const id of ids) this.boards.get(id)?.run();
      return;
    }
    for (const b of this.boards.values()) b.run();
  }

  pauseAll(): void {
    for (const b of this.boards.values()) b.pause();
  }

  resetAll(ids?: Iterable<string>): void {
    if (ids) {
      for (const id of ids) this.boards.get(id)?.reset();
    } else {
      for (const b of this.boards.values()) b.reset();
    }
    this.resyncGpio();
  }

  setSpeed(factor: number): void {
    this.speed = factor;
    for (const b of this.boards.values()) b.setSpeed(factor);
  }

  /** Adjust worker UI frame cadence across all boards (e.g. throttle when tab is hidden). */
  setFrameMs(ms: number): void {
    for (const b of this.boards.values()) b.setFrameMs(ms);
  }

  setControl(part: string, key: string, value: number): void {
    const owners = this.partOwners.get(part);
    if (owners?.length) {
      for (const id of owners) this.boards.get(id)?.setControl(part, key, value);
    } else {
      for (const b of this.boards.values()) b.setControl(part, key, value);
    }
  }

  setFeed(part: string, feed?: Feed): void {
    const owners = this.partOwners.get(part);
    if (owners?.length) {
      for (const id of owners) this.boards.get(id)?.setFeed(part, feed);
    } else {
      for (const b of this.boards.values()) b.setFeed(part, feed);
    }
  }

  uartWrite(boardId: string, uart: number, data: Uint8Array | string): void {
    this.boards.get(boardId)?.uartWrite(uart, data);
  }

  dispose(): void {
    for (const b of this.boards.values()) b.dispose();
    this.boards.clear();
    this.boardTypes.clear();
    this.boardModes.clear();
    this.partOwners.clear();
    this.gpioDriven.clear();
    this.gpioNets = [];
    this.uartRoutes = [];
    this.spiRoutes = [];
    this.lanNodes = [];
    if (this.island) {
      this.island.dispose();
      this.island = null;
    }
  }
}
