// Multi-board Project v2, per-board projection, UART bridging, and VirtualLan routing tests.

import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
  assignLanNodes, boardsOf, checkedBoards, Cluster, detectGpioRoutes, detectSpiRoutes, detectUartRoutes, Level, MAX_BOARDS,
  projectForBoard, rewriteBenchUpdate, VirtualLan,
  type Board, type Project, type TrafficEvent,
} from "../src/index.ts";
import { file } from "./rig.ts";

let copies = 0;
let workerLoadChain = Promise.resolve();
const clusters: Cluster[] = [];
after(() => clusters.forEach((c) => c.dispose()));

globalThis.fetch = (async (url: string) => {
  try {
    return new Response(file(String(url).slice("asset:".length)));
  } catch {
    return new Response("", { status: 404 });
  }
}) as typeof fetch;

function makeInThreadWorker(): Worker {
  const page: { onmessage: ((e: { data: unknown }) => void) | null; onerror: unknown } & Record<string, unknown> = {
    onmessage: null, onerror: null,
    postMessage: (data: unknown) => {
      const copy = structuredClone(data);
      const deliver = () => {
        if (scope.onmessage) (scope.onmessage as (e: unknown) => void)({ data: copy });
        else setImmediate(deliver);
      };
      setImmediate(deliver);
    },
    terminate: () => (scope.onmessage as ((e: unknown) => void) | undefined)?.({ data: { t: "pause" } }),
  };
  const scope: Record<string, unknown> = {
    fetch, WebSocket: class {}, navigator: {},
    postMessage: (data: unknown, transfer: Transferable[]) => {
      const copy = structuredClone(data, { transfer });
      setImmediate(() => page.onmessage?.({ data: copy }));
    },
  };
  const copyId = copies++;
  workerLoadChain = workerLoadChain.then(async () => {
    (globalThis as Record<string, unknown>).self = scope;
    await import(`../src/worker.ts?cluster=${copyId}`);
  });
  return page as unknown as Worker;
}

function makeInThreadIslandWorker(): Worker {
  const page: { onmessage: ((e: { data: unknown }) => void) | null; onerror: unknown } & Record<string, unknown> = {
    onmessage: null, onerror: null,
    postMessage: (data: unknown) => {
      const copy = structuredClone(data);
      const deliver = () => {
        if (scope.onmessage) (scope.onmessage as (e: unknown) => void)({ data: copy });
        else setImmediate(deliver);
      };
      setImmediate(deliver);
    },
    terminate: () => {},
  };
  const scope: Record<string, unknown> = {
    fetch, WebSocket: class {}, navigator: {},
    postMessage: (data: unknown, transfer?: Transferable[]) => {
      const copy = structuredClone(data, transfer ? { transfer } : undefined);
      setImmediate(() => page.onmessage?.({ data: copy }));
    },
  };
  const copyId = copies++;
  workerLoadChain = workerLoadChain.then(async () => {
    (globalThis as Record<string, unknown>).self = scope;
    await import(`../src/island-worker.ts?island=${copyId}`);
  });
  return page as unknown as Worker;
}

/** Tiny AVR assembler helper to emit Intel HEX for 2-board hardware SPI tests. */
function avrHex(words: number[]): Uint8Array {
  const bytes: number[] = [];
  for (const w of words) bytes.push(w & 0xff, (w >> 8) & 0xff);
  const lines: string[] = [];
  for (let addr = 0; addr < bytes.length; addr += 16) {
    const chunk = bytes.slice(addr, addr + 16);
    const rec = [chunk.length, (addr >> 8) & 0xff, addr & 0xff, 0x00, ...chunk];
    const sum = (-rec.reduce((a, b) => a + b, 0)) & 0xff;
    lines.push(":" + [...rec, sum].map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(""));
  }
  lines.push(":00000001FF");
  return new TextEncoder().encode(lines.join("\n") + "\n");
}
const LDI = (d: number, k: number) => 0xe000 | ((k & 0xf0) << 4) | ((d - 16) << 4) | (k & 0x0f);
const OUT = (a: number, r: number) => 0xb800 | ((a & 0x30) << 5) | (r << 4) | (a & 0x0f);
const IN = (d: number, a: number) => 0xb000 | ((a & 0x30) << 5) | (d << 4) | (a & 0x0f);
const SBRS = (r: number, b: number) => 0xfe00 | (r << 4) | b;
const INC = (d: number) => 0x9403 | (d << 4);
const DEC = (d: number) => 0x940a | (d << 4);
const BRNE = (k: number) => 0xf401 | ((k & 0x7f) << 3);
const RJMP = (k: number) => 0xc000 | (k & 0x0fff);
const CBI = (a: number, b: number) => 0x9800 | (a << 3) | b;

const until = async (what: string, ok: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("Project v2: boardsOf, checkedBoards cap, and projectForBoard partitioning", () => {
  const v1: Project = { version: 1, board: "uno", parts: [], wires: [], customParts: [], boardPos: { x: 100, y: 40 } };
  assert.deepEqual(boardsOf(v1), [{ id: "board", board: "uno", x: 100, y: 40 }]);

  const capped = checkedBoards(
    Array.from({ length: 8 }, (_, i) => ({ id: i ? `board${i + 1}` : "board", board: "esp32", x: i * 100, y: 0 })),
    () => true,
  );
  assert.equal(capped.length, MAX_BOARDS);

  const v2: Project = {
    version: 2,
    board: "uno",
    boards: [
      { id: "board", board: "uno", x: 0, y: 0 },
      { id: "board2", board: "esp32", x: 300, y: 0 },
    ],
    parts: [
      { id: "led1", type: "led", x: 50, y: 50 },
      { id: "led2", type: "led", x: 350, y: 50 },
      { id: "loose", type: "resistor", x: 0, y: 200 },
    ],
    wires: [
      { from: "board.D13", to: "led1.A" },
      { from: "led1.K", to: "board.GND" },
      { from: "board2.2", to: "led2.A" },
      { from: "led2.K", to: "board2.GND" },
      // Cross-board UART wire
      { from: "board.D1", to: "board2.3" },
    ],
    customParts: [],
  };

  const p1 = projectForBoard(v2, "board");
  assert.equal(p1.project.board, "uno");
  assert.deepEqual([...p1.partIds].sort(), ["led1", "loose"]);
  assert.equal(p1.project.wires.length, 2);

  const p2 = projectForBoard(v2, "board2");
  assert.equal(p2.project.board, "esp32");
  assert.deepEqual([...p2.partIds], ["led2"]);
  assert.deepEqual(p2.project.wires.map((w) => [w.from, w.to]), [["board.2", "led2.A"], ["led2.K", "board.GND"]]);

  // Shared-GND return path: LED driven by board2.D9 but grounded via board.GND (with board.GND <-> board2.GND)
  // must belong ONLY to board2 (signal owner) and keep its GND return wire rewritten to board.GND.
  const sharedGndProj: Project = {
    version: 2,
    board: "uno",
    boards: [
      { id: "board", board: "uno", x: 0, y: 0 },
      { id: "board2", board: "uno", x: 320, y: 0 },
    ],
    parts: [
      { id: "led1", type: "led", x: 500, y: 100 },
      { id: "r1", type: "resistor", x: 500, y: 180 },
    ],
    wires: [
      { from: "board.GND", to: "board2.GND" },
      { from: "led1.A", to: "board2.D9" },
      { from: "led1.K", to: "r1.1" },
      { from: "r1.2", to: "board.GND" },
    ],
    customParts: [],
  };
  const sg1 = projectForBoard(sharedGndProj, "board");
  const sg2 = projectForBoard(sharedGndProj, "board2");
  assert.deepEqual([...sg1.partIds], []);
  assert.deepEqual([...sg2.partIds].sort(), ["led1", "r1"]);
  assert.ok(sg2.project.wires.some((w) => w.from === "r1.2" && w.to === "board.GND"));

  const rewritten = rewriteBenchUpdate("board2", {
    shown: { "board-led": { on: 1 }, led2: { on: 1 } },
    pixels: [],
    warnings: { board: "overcurrent" },
    controls: {},
    tones: {},
    logs: [],
    volts: { "board.2": 3300, "led2.A": 3300 },
    amps: {},
    data: [],
  });
  assert.deepEqual(Object.keys(rewritten.shown).sort(), ["board2/board-led", "led2"]);
  assert.equal(rewritten.warnings.board2, "overcurrent");
  assert.equal(rewritten.volts["board2.2"], 3300);
});

test("UART route detection from physical wires and explicit VirtualLinks", () => {
  const proj: Project = {
    version: 2,
    board: "uno",
    boards: [
      { id: "board", board: "uno", x: 0, y: 0 },
      { id: "board2", board: "uno", x: 300, y: 0 },
    ],
    parts: [],
    wires: [
      { from: "board.D1", to: "board2.D0" },
    ],
    links: [{ kind: "uart", from: { board: "board2", uart: 0 }, to: { board: "board", uart: 0 } }],
    customParts: [],
  };
  const routes = detectUartRoutes(proj);
  assert.ok(routes.some((r) => r.fromBoard === "board" && r.fromUart === 0 && r.toBoard === "board2" && r.toUart === 0));
  assert.ok(routes.some((r) => r.fromBoard === "board2" && r.fromUart === 0 && r.toBoard === "board" && r.toUart === 0));
});

test("VirtualLan: assigns unique IPs and pipes TCP/HTTP traffic between two boards", () => {
  const nodes = assignLanNodes([
    { id: "board", board: "esp32", x: 0, y: 0 },
    { id: "board2", board: "esp32c3", x: 300, y: 0 },
    { id: "board3", board: "uno", x: 600, y: 0 },
  ]);
  assert.deepEqual(nodes, [
    { boardId: "board", ip: "192.168.77.50", hostname: "board.local" },
    { boardId: "board2", ip: "192.168.77.51", hostname: "board2.local" },
  ]);

  // Mock two Board handles to test VirtualLan TCP/HTTP relay synchronously.
  const sentToB: Uint8Array[] = [];
  const receivedByA: Uint8Array[] = [];
  const identities: Record<string, { ip?: string; peers?: Record<string, string> }> = {};
  const makeMock = (id: string) => {
    const m = {
      timeMs: 1200,
      outside: null as Board["outside"],
      inbound: null as Board["inbound"],
      openedConns: [] as number[],
      closedConns: [] as [number, boolean][],
      setNetIdentity(ip?: string, peers?: Record<string, string>) { identities[id] = { ip, peers }; },
      netOpened(conn: number) { m.openedConns.push(conn); },
      netData(_conn: number, data: Uint8Array) { receivedByA.push(data); },
      netClosed(conn: number, failed = false) { m.closedConns.push([conn, failed]); },
      netInboundOpen(conn: number, _port: number) { m.inbound?.opened(conn); },
      netInboundData(conn: number, data: Uint8Array) {
        sentToB.push(data);
        m.inbound?.data(conn, new TextEncoder().encode("HTTP/1.1 200 OK\r\n\r\nOK"));
        m.inbound?.closed(conn, false);
      },
      netInboundClose() {},
      udp: async () => {},
    };
    return m;
  };
  const a = makeMock("board");
  const b = makeMock("board2");
  const lan = new VirtualLan();
  const events: TrafficEvent[] = [];
  lan.onTraffic = (e) => events.push(e);
  lan.configure(new Map([["board", a as unknown as Board], ["board2", b as unknown as Board]]), nodes);

  assert.equal(identities.board.ip, "192.168.77.50");
  assert.equal(identities.board2.ip, "192.168.77.51");
  assert.equal(identities.board2.peers?.["board.local"], "192.168.77.50");

  // Board 2 opens TCP/HTTP to "board.local":80
  b.outside!.connect(7, "board.local", 80, false);
  assert.deepEqual(b.openedConns, [7]);
  b.outside!.data(7, new TextEncoder().encode("POST /temp HTTP/1.1\r\n\r\n28.4"));
  assert.equal(sentToB.length, 1);
  assert.match(new TextDecoder().decode(receivedByA[0]), /200 OK/);
  assert.ok(events.some((e) => e.kind === "http" && e.from === "board2" && e.to === "board"));
  assert.ok(events.some((e) => e.kind === "http" && e.from === "board" && e.to === "board2"));
});

test("Cluster: runs two parallel Uno workers and bridges wired UART TX -> RX", async () => {
  const cluster = new Cluster();
  clusters.push(cluster);
  const project: Project = {
    version: 2,
    board: "uno",
    boards: [
      { id: "board", board: "uno", x: 0, y: 0 },
      { id: "board2", board: "uno", x: 300, y: 0 },
    ],
    parts: [],
    wires: [{ from: "board.D1", to: "board2.D0" }],
    customParts: [],
  };
  const traffic: TrafficEvent[] = [];
  const uarts = new Map<string, string>();
  cluster.on("traffic", (e) => traffic.push(e));
  cluster.on("uart", (e) => uarts.set(e.boardId, (uarts.get(e.boardId) ?? "") + new TextDecoder().decode(e.data)));

  await cluster.sync(project, { assets: "asset:", history: false, createWorker: makeInThreadWorker });
  const blink = file("demos/blink-uno.hex");
  await Promise.all([
    cluster.get("board")!.load(blink),
    cluster.get("board2")!.load(blink),
  ]);
  cluster.setSpeed(10);
  cluster.runAll();

  await until("both boards emit uart and bridge triggers", () =>
    (uarts.get("board")?.length ?? 0) > 0 &&
    (uarts.get("board2")?.length ?? 0) > 0 &&
    traffic.some((e) => e.kind === "uart" && e.from === "board" && e.to === "board2"),
  );
  cluster.pauseAll();
  assert.ok(traffic.some((e) => e.kind === "uart" && e.from === "board" && e.to === "board2"));
  cluster.dispose();
});

test("GPIO route detection excludes UART/rails and Cluster bridges live pin levels between two Uno workers", async () => {
  const project: Project = {
    version: 2,
    board: "uno",
    boards: [
      { id: "board", board: "uno", x: 0, y: 0 },
      { id: "board2", board: "uno", x: 320, y: 0 },
    ],
    parts: [],
    wires: [
      { from: "board.D1", to: "board2.D0" },   // UART TX -> RX (excluded from GPIO)
      { from: "board.GND", to: "board2.GND" }, // Power rail (excluded from GPIO)
      { from: "board.D13", to: "board2.D2" },  // Digital GPIO wire (D13 pad 5 -> D2 pad 18)
    ],
    customParts: [],
  };

  const uart = detectUartRoutes(project);
  const gpio = detectGpioRoutes(project, uart);
  assert.equal(gpio.length, 1);
  assert.deepEqual(
    gpio[0].endpoints.map((e) => [e.boardId, e.pin, e.pad]),
    [["board", "D13", 5], ["board2", "D2", 18]],
  );

  // Live 2-worker test: Board #1 blinks D13 (pad 5), Board #2 sees HIGH on D2 (pad 18).
  const cluster = new Cluster();
  clusters.push(cluster);
  const traffic: TrafficEvent[] = [];
  cluster.on("traffic", (e) => traffic.push(e));
  await cluster.sync(project, { assets: "asset:", history: false, createWorker: makeInThreadWorker });
  assert.equal(cluster.summary().gpioNets.length, 1);
  assert.equal(cluster.summary().uartRoutes.length, 1);

  const blink = file("demos/blink-uno.hex");
  await Promise.all([
    cluster.get("board")!.load(blink),
    cluster.get("board2")!.load(blink),
  ]);
  cluster.setSpeed(10);
  cluster.runAll();

  await until("board2 D2 (pad 18) receives HIGH from board1 D13", () =>
    cluster.get("board2")?.pins[18]?.level === Level.High &&
    traffic.some((e) => e.kind === "gpio" && e.from === "board" && e.to === "board2" && e.summary.includes("HIGH")),
  );
  cluster.pauseAll();
  cluster.dispose();
});

test("SPI route detection and live 2-Uno hardware SPI Master <-> Slave exchange in Lockstep Island", async () => {
  const project: Project = {
    version: 2,
    board: "uno",
    boards: [
      { id: "board", board: "uno", x: 0, y: 0 },
      { id: "board2", board: "uno", x: 320, y: 0 },
    ],
    parts: [],
    wires: [
      { from: "board.D13", to: "board2.D13" }, // SCK
      { from: "board.D11", to: "board2.D11" }, // MOSI
      { from: "board.D12", to: "board2.D12" }, // MISO
      { from: "board.D10", to: "board2.D10" }, // SS
      { from: "board.GND", to: "board2.GND" },
    ],
    customParts: [],
  };

  const spi = detectSpiRoutes(project);
  assert.equal(spi.length, 2);
  assert.ok(spi.some((r) => r.masterBoard === "board" && r.slaveBoard === "board2" && r.ssPad === 2));
  const gpio = detectGpioRoutes(project, [], spi);
  // SCK/MOSI/MISO are excluded from GPIO nets, while SS (D10, pad 2) stays bridged!
  assert.equal(gpio.length, 1);
  assert.deepEqual(gpio[0].endpoints.map((e) => e.pin), ["D10", "D10"]);

  // Slave (board2): SPCR=0x40 (SPE, slave), SPDR=0xA5, then on every SPIF read SPDR, INC, write back to SPDR.
  const slaveHex = avrHex([
    LDI(16, 0x40), OUT(0x2c, 16), // SPCR = SPE (slave)
    LDI(16, 0xa5), OUT(0x2e, 16), // SPDR = 0xA5 (initial MISO)
    IN(17, 0x2d),                 // poll SPSR
    SBRS(17, 7),                  // skip RJMP when SPIF=1
    RJMP(-3),                     // loop back to IN
    IN(18, 0x2e),                 // read MOSI byte
    INC(18),                      // compute reply = MOSI + 1
    OUT(0x2e, 18),                // load reply into SPDR
    RJMP(-7),                     // wait for next byte
  ]);

  // Master (board): initial brief delay so slave boots SPCR/SPDR, then SS=LOW, transfer 0x41 (-> r20=0xA5),
  // wait ~400 cycles for slave loop, transfer 0x00 (-> r21=0x42), then halt loop.
  const masterHex = avrHex([
    LDI(16, 0x2c), OUT(0x04, 16), // DDRB = SS|MOSI|SCK output
    LDI(16, 0x50), OUT(0x2c, 16), // SPCR = SPE|MSTR (master)
    LDI(19, 250),                 // startup delay (~50 us) so slave initializes SPCR/SPDR
    DEC(19), BRNE(-2),
    CBI(0x05, 2),                 // SS = LOW
    LDI(16, 0x41), OUT(0x2e, 16), // transfer 0x41
    IN(17, 0x2d), SBRS(17, 7), RJMP(-3),
    IN(20, 0x2e),                 // r20 = first MISO (expect 0xA5)
    LDI(19, 250),                 // wait ~50 us for slave to queue 0x41+1 = 0x42
    DEC(19), BRNE(-2),
    LDI(16, 0x00), OUT(0x2e, 16), // transfer 0x00 to clock back slave's reply
    IN(17, 0x2d), SBRS(17, 7), RJMP(-3),
    IN(21, 0x2e),                 // r21 = second MISO (expect 0x42)
    RJMP(-1),                     // done
  ]);

  const cluster = new Cluster();
  clusters.push(cluster);
  const traffic: TrafficEvent[] = [];
  cluster.on("traffic", (e) => traffic.push(e));
  await cluster.sync(project, {
    assets: "asset:",
    history: false,
    createWorker: makeInThreadWorker,
    createIslandWorker: makeInThreadIslandWorker,
  });
  assert.equal(cluster.summary().lockstep, true);

  await Promise.all([
    cluster.get("board")!.load(masterHex),
    cluster.get("board2")!.load(slaveHex),
  ]);
  cluster.setSpeed(1);
  cluster.runAll();

  await until("master receives r20=0xA5 and r21=0x42 from slave over hardware SPI", () => {
    const regs = cluster.get("board")?.regs;
    return regs !== undefined && regs[20] === 0xa5n && regs[21] === 0x42n;
  });
  cluster.pauseAll();
  assert.equal(cluster.get("board")!.regs[20], 0xa5n);
  assert.equal(cluster.get("board")!.regs[21], 0x42n);
  assert.ok(traffic.some((e) => e.kind === "spi" && e.from === "board" && e.to === "board2"));
  cluster.dispose();
});
