// The page's side (Board) and the worker, talking to each other in one thread.

import assert from "node:assert/strict";
import { after, test } from "node:test";

import { Board } from "../src/board.ts";
import { Stop } from "../src/layout.ts";
import type { Project } from "../src/parts.ts";
import { file } from "./rig.ts";

/** Loads a fresh worker module whose `self` is `scope`. */
let copies = 0;
const boards: Board[] = [];
after(() => boards.forEach((b) => b.dispose()));
async function makeBoard(chip: string): Promise<{ board: Board; scope: Record<string, unknown> }> {
  const page: { onmessage: ((e: { data: unknown }) => void) | null; onerror: unknown } & Record<string, unknown> = {
    onmessage: null, onerror: null,
    postMessage: (data: unknown) => {
      const copy = structuredClone(data);
      setImmediate(() => (scope.onmessage as (e: unknown) => void)({ data: copy }));
    },
    terminate: () => (scope.onmessage as (e: unknown) => void)({ data: { t: "pause" } }),
  };
  const scope: Record<string, unknown> = {
    fetch, WebSocket: class {}, navigator: {},
    postMessage: (data: unknown, transfer: Transferable[]) => {
      const copy = structuredClone(data, { transfer });
      setImmediate(() => page.onmessage?.({ data: copy }));
    },
  };
  (globalThis as Record<string, unknown>).self = scope;
  await import(`../src/worker.ts?copy=${copies++}`);
  const board = await Board.create({ chip, assets: "asset:", createWorker: () => page as unknown as Worker });
  boards.push(board);
  return { board, scope };
}

globalThis.fetch = (async (url: string) => {
  try {
    return new Response(file(String(url).slice("asset:".length)));
  } catch {
    return new Response("", { status: 404 });
  }
}) as typeof fetch;

const until = async (what: string, ok: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

test("Board: load, run, serial, pause, step, breakpoints, memory, reset", async () => {
  const { board, scope } = await makeBoard("atmega328p");
  for (const name of ["fetch", "WebSocket", "navigator", "postMessage"]) assert.equal(scope[name], undefined, name);
  let text = "";
  const edges: number[] = [];
  const errors: string[] = [];
  board.on("uart", (u) => (text += String.fromCharCode(...u.data)));
  board.on("pin", (p) => p.pin === 5 && edges.push(board.secondsAt(p.cycle)));
  board.on("error", (e) => errors.push(e));
  await assert.rejects(board.load(new TextEncoder().encode(":00000000FF")), /checksum/);
  const loaded = await board.load(file("demos/blink-uno.hex"));
  assert.equal(loaded.format, "hex");
  assert.equal(board.running, false);
  board.setSpeed(20);
  board.run();
  await until("four edges", () => edges.length >= 4);
  assert.ok(text.length > 0);
  assert.ok(Math.abs(edges[3] - edges[2] - 0.5) < 0.1, `${edges}`);
  board.pause();
  await until("pause", () => !board.running);
  const before = board.cycles;
  board.step(3);
  await until("step", () => board.cycles > before);
  assert.ok(board.cycles - before < 5000, `${board.cycles - before}`);
  assert.ok(Math.abs(board.timeMs - board.cycles / 16000) < 1);
  // The reset vector.
  const code = await board.readMemory(0, 2);
  assert.equal(code.length, 2);
  let stop = -1;
  board.on("stop", (c) => (stop = c));
  board.setBreakpoints([board.chip.pc >= 0 ? Number(board.regs[board.chip.pc]) : 0]);
  board.run();
  await until("breakpoint", () => stop === Stop.Breakpoint);
  board.setBreakpoints([]);
  board.setInput(2, 0);
  board.reset();
  await until("reset", () => board.cycles !== before && board.pins.length > 0);
  board.setProject({ version: 1, board: "pico", parts: [], wires: [], customParts: [] });
  await until("wrong board", () => errors.length > 0);
  assert.match(errors[0], /pico/);
  board.dispose();
});

test("Board: parts in the worker, controls, a custom part that fails", async () => {
  const { board } = await makeBoard("atmega328p");
  const project: Project = {
    version: 1, board: "uno",
    parts: [
      { id: "l", type: "led", x: 0, y: 0 }, { id: "r", type: "resistor", x: 0, y: 0 },
      { id: "c", type: "mine", x: 0, y: 0 }, { id: "bad", type: "broken", x: 0, y: 0 }, { id: "none", type: "no-such-part", x: 0, y: 0 }, { id: "none2", type: "constructor", x: 0, y: 0 },
    ],
    wires: [{ from: "board.D13", to: "r.1" }, { from: "r.2", to: "l.A" }, { from: "l.K", to: "board.GND" }],
    customParts: [
      { type: "mine", name: "m", category: "c", width: 1, height: 1, svg: "", pins: [{ name: "P", x: 0, y: 0 }], controls: [{ key: "k", label: "k", type: "button", default: 0 }], logic: "part.onControl('k', (v) => part.show('x', 'text', 'v' + v))" },
      { type: "broken", name: "b", category: "c", width: 1, height: 1, svg: "", pins: [{ name: "P", x: 0, y: 0 }], logic: "throw new Error('oh dear')" },
    ] as Project["customParts"],
  };
  const shown: Record<string, Record<string, string | number>> = {};
  const logs: string[] = [];
  board.on("bench", (u) => {
    for (const [id, v] of Object.entries(u.shown)) shown[id] = { ...shown[id], ...v };
    for (const [id, w] of Object.entries(u.warnings)) logs.push(`${id}: ${w}`);
    for (const l of u.logs) logs.push(`${l.part}: ${l.text}`);
  });
  await board.load(file("demos/blink-uno.hex"));
  board.setProject(project);
  board.setSpeed(20);
  board.run();
  await until("the broken part says so", () => logs.some((l) => /^bad: .*oh dear/.test(l)));
  board.setControl("c", "k", 1);
  await until("control", () => shown.c?.["x.text"] !== undefined);
  assert.match(String(shown.c["x.text"]), /^v1$/);
  assert.ok(logs.some((l) => /^none: unknown/.test(l)) && logs.some((l) => /^none2: unknown/.test(l)), logs.join());
  const glows = new Set<string>();
  board.on("bench", (u) => u.shown.l && glows.add(JSON.stringify(u.shown.l)));
  await until("the LED blinks", () => glows.size >= 2);
  board.dispose();
});

test("Board: web server, connections outside, the phone", async () => {
  const { board } = await makeBoard("esp32c3");
  await board.load(file("demos/wifi-esp32c3.bin"));
  await assert.rejects(board.http("/"), /not on the network/);
  board.setSpeed(20);
  board.run();
  await until("joined", () => board.net.address !== "");
  let reply: Awaited<ReturnType<Board["http"]>> | null = null;
  for (let i = 0; i < 50 && !reply; i++) reply = await board.http("/").catch(() => new Promise((r) => setTimeout(() => r(null), 100)));
  assert.equal(reply?.status, 200);
  board.dispose();

  const ble = (await makeBoard("esp32c3")).board;
  await ble.load(file("demos/ble-esp32c3.bin"));
  await assert.rejects(ble.phone("connect"), /not advertising/);
  ble.setSpeed(20);
  ble.run();
  await until("advertising", () => ble.bt.advertising !== null);
  await ble.phone("connect");
  await until("explored", () => ble.bt.services.length > 0);
  const c = ble.bt.services.flatMap((s) => s.chars).find((x) => x.props & 2)!;
  await ble.phone("read", c.handle);
  await until("read", () => ble.bt.services.flatMap((s) => s.chars).some((x) => x.handle === c.handle && x.value !== null));
  await ble.phone("disconnect");
  await until("gone", () => ble.bt.phone === "off");
  await assert.rejects(ble.phone("read", c.handle), /not connected/);
  ble.dispose();
});

test("Board: what is missing is named", async () => {
  await assert.rejects(Board.create({ chip: "z80", assets: "asset:" }), /unknown chip/);
  await assert.rejects(Board.create({ chip: "esp32", assets: "asset:nowhere/" }), /404/);
});
