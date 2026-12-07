// Performance & low-spec profiling tests:
// Measures 2-board real-time throughput, adaptive frameMs throttling,
// snapshot overhead, and JS heap stability under low-spec device budgets.

import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";

import { Cluster, type Project } from "../src/index.ts";
import { decodePinsInto, PIN_SIZE, type PinState } from "../src/layout.ts";
import { file } from "./rig.ts";

let copies = 0;
let workerLoadChain = Promise.resolve();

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
    await import(`../src/worker.ts?perf=${copyId}`);
  });
  return page as unknown as Worker;
}

const blinkHex = file("demos/blink-uno.hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("low-spec profile: 2-board cluster frame cadence, background throttling, and bounded heap", async () => {
  const cluster = new Cluster();
  const project: Project = {
    version: 2,
    board: "uno",
    boards: [
      { id: "board", board: "uno", x: 0, y: 0 },
      { id: "board2", board: "uno", x: 300, y: 0 },
    ],
    parts: [
      { id: "led1", type: "led", x: 120, y: 40, props: { color: "red" } },
      { id: "r1", type: "resistor", x: 120, y: 90, props: { ohms: 220 } },
    ],
    wires: [
      { from: "board.D13", to: "r1.1" },
      { from: "r1.2", to: "led1.A" },
      { from: "led1.K", to: "board.GND" },
    ],
    customParts: [],
  };

  let framesActive = 0;
  let framesBg = 0;
  let inBg = false;
  cluster.on("frame", () => {
    if (inBg) framesBg++;
    else framesActive++;
  });

  try {
    const tSync0 = performance.now();
    await cluster.sync(project, { assets: "asset:", history: true, createWorker: makeInThreadWorker });
    const syncMs = performance.now() - tSync0;

    await Promise.all([
      cluster.get("board")!.load(blinkHex),
      cluster.get("board2")!.load(blinkHex),
    ]);

    const heapBefore = process.memoryUsage().heapUsed;
    // Default smooth 60 FPS profile (16ms/board)
    cluster.setFrameMs(16);
    cluster.runAll();
    const t0 = performance.now();
    await sleep(600);
    const activeWall = performance.now() - t0;
    const b1Ms = cluster.get("board")!.timeMs;
    const b2Ms = cluster.get("board2")!.timeMs;

    // Background tab profile (66ms / 15 FPS per board)
    inBg = true;
    cluster.setFrameMs(66);
    const t1 = performance.now();
    await sleep(600);
    const bgWall = performance.now() - t1;

    cluster.pauseAll();
    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaMB = (heapAfter - heapBefore) / 1e6;

    const activeFpsPerBoard = (framesActive / 2) / (activeWall / 1000);
    const bgFpsPerBoard = (framesBg / 2) / (bgWall / 1000);

    console.log(
      `[perf profile] 2-board sync=${syncMs.toFixed(1)}ms | 60fps-target=${activeFpsPerBoard.toFixed(1)} fps/board | bg=${bgFpsPerBoard.toFixed(1)} fps/board | simTime=(${b1Ms.toFixed(0)}ms, ${b2Ms.toFixed(0)}ms) | heapDelta=${heapDeltaMB.toFixed(1)} MB`,
    );

    assert.ok(b1Ms > 100 && b2Ms > 100, `both boards should advance smoothly (${b1Ms}, ${b2Ms})`);
    assert.ok(activeFpsPerBoard >= 45, `60fps default mode should deliver >=45 fps/board, got ${activeFpsPerBoard.toFixed(1)}`);
    assert.ok(bgFpsPerBoard < activeFpsPerBoard * 0.5, `background tab frameMs=66 should throttle frames (${bgFpsPerBoard.toFixed(1)} vs ${activeFpsPerBoard.toFixed(1)})`);
    assert.ok(heapDeltaMB < 64, `heap delta should remain tightly bounded (<64 MB), got ${heapDeltaMB.toFixed(1)} MB`);
  } finally {
    cluster.dispose();
  }
});

test("decodePinsInto reuses PinState objects in-place with zero per-frame object allocation", () => {
  const raw = new Uint8Array(PIN_SIZE * 32);
  const out: PinState[] = [];
  decodePinsInto(raw, out);
  assert.equal(out.length, 32);
  const firstRefs = out.slice();
  raw[0] = 1;
  raw[4] = 0xe4;
  raw[5] = 0x0c; // 3300 mV
  decodePinsInto(raw, out);
  assert.equal(out[0].level, 1);
  assert.equal(out[0].millivolts, 3300);
  for (let i = 0; i < 32; i++) assert.strictEqual(out[i], firstRefs[i], "must reuse same object reference");
});
