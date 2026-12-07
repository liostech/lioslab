// Real-browser E2E tests for:
// 1. Locking circuit/layout editing while simulator is running (while keeping live controls interactive)
// 2. AI Copilot bridge: applyCircuit (auto-pause, board switch, props update), applyCode (C++ compile/run while already running, MicroPython main.py on Pico + rejection on Uno), installCustomPart.

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createServer, type ViteDevServer } from "vite";

import { BOARDS } from "@lioslab/sdk";
import { Page, findChrome } from "./browser.ts";

const chrome = findChrome();
const skip = chrome ? false : "no Chrome; set CHROME";
let vite: ViteDevServer;
let port = 0;
let page: Page;

before(async () => {
  vite = await createServer({ root: new URL("..", import.meta.url).pathname, server: { port: 0 }, logLevel: "error" });
  await vite.listen();
  port = (vite.httpServer!.address() as AddressInfo).port;
  if (!chrome) return;
  page = await Page.open(chrome, `http://localhost:${port}/`);
  await page.until("window.lioslab?.board", 60_000);
});

after(async () => {
  await page?.close();
  await vite.close();
});

const button = (t: string) =>
  `[...document.querySelectorAll('button')].find(b=>(b.querySelector('span')?.textContent??b.textContent).trim()==='${t}'&&b.getClientRects().length)`;
const pin = (t: string) => `document.querySelector('[data-terminal="${t}"]')`;
const pick = (label: string, option: string) =>
  page.eval(`(() => {
    const s = [...document.querySelectorAll('select, lio-select')].find((x) => x.ariaLabel === '${label}' || x.getAttribute('aria-label') === '${label}');
    s.selectedIndex = [...s.options].findIndex((o) => o.value === '${option}' || o.textContent === '${option}');
    if (s.selectedIndex < 0) throw new Error('no option ${option}');
    s.dispatchEvent(new Event('change'));
  })()`);

test("locks circuit editing while running, preserves live controls, and unlocks on pause", { skip }, async () => {
  await page.eval(`lioslab.applyCircuit({
    board: 'uno',
    replace: true,
    parts: [
      { id: 'led1', type: 'led', x: 240, y: 40 },
      { id: 'r1', type: 'resistor', x: 240, y: 120, props: { ohms: 220 } },
      { id: 'bme1', type: 'bme280', x: 340, y: 40 },
    ],
    wires: [
      { from: 'led1.A', to: 'board.D13', color: '#e5484d' },
      { from: 'led1.K', to: 'r1.1', color: '#38bdf8' },
      { from: 'r1.2', to: 'board.GND', color: '#555555' },
    ],
  })`);
  await page.until("lioslab.store.project.parts.length === 3");

  // Start running Uno blink demo
  await pick("Example", "blink-uno.hex");
  await page.until("lioslab.cluster.anyRunning === true");
  await page.until("lioslab.view.locked === true");

  assert.equal(await page.eval("document.querySelector('.bench')?.classList.contains('locked')"), true);
  assert.equal(await page.eval("document.querySelector('.palette')?.classList.contains('locked')"), true);

  // Attempting to add a part from palette while running is blocked and shows notice
  await page.click(button("LED"));
  assert.equal(await page.eval("lioslab.store.project.parts.length"), 3);
  assert.match(String(await page.eval("lioslab.statusEl.textContent")), /Pause the simulation/);

  // Attempting to rotate, delete, or wire while running does not mutate the circuit
  await page.eval("lioslab.view.select({ kind: 'part', id: 'led1' })");
  await page.eval("lioslab.view.rotateSelection()");
  await page.eval("lioslab.view.deleteSelection()");
  await page.click(pin("bme1.VCC"));
  assert.equal(await page.eval("lioslab.store.project.parts.length"), 3);
  assert.equal(await page.eval("lioslab.store.project.parts.find(p => p.id === 'led1').rotate ?? 0"), 0);
  assert.equal(await page.eval("lioslab.view.isWiring()"), false);

  // Selecting BME280 while running still opens Inspector with live slider controls enabled & edit buttons disabled
  await page.eval("lioslab.view.select({ kind: 'part', id: 'bme1' })");
  const inspectorState = await page.eval(`(() => {
    const side = document.querySelector('aside.side');
    const sliders = [...side.querySelectorAll('input[type=range]')];
    const removeBtn = [...side.querySelectorAll('button')].find(b => b.textContent.trim() === 'Remove');
    return { sliders: sliders.length, sliderDisabled: sliders.some(s => s.disabled), removeDisabled: Boolean(removeBtn?.disabled) };
  })()`) as { sliders: number; sliderDisabled: boolean; removeDisabled: boolean };
  assert.ok(inspectorState.sliders >= 1, "live sensor sliders should be visible while running");
  assert.equal(inspectorState.sliderDisabled, false, "live sliders must remain interactive while running");
  assert.equal(inspectorState.removeDisabled, true, "Remove button must be disabled while running");

  // Pausing immediately unlocks editing
  await page.eval("lioslab.pause()");
  await page.until("lioslab.view.locked === false");
  await page.eval("lioslab.view.select({ kind: 'part', id: 'led1' })");
  await page.eval("lioslab.view.rotateSelection()");
  assert.equal(await page.eval("lioslab.store.project.parts.find(p => p.id === 'led1').rotate"), 90);
});

test("AI Copilot applyCode (C++) compiles & runs fresh code even while simulator is already running", { skip }, async () => {
  await page.eval("lioslab.applyCircuit({ board: 'uno', replace: true, parts: [], wires: [] })");
  await page.until("lioslab.board && lioslab.store.project.board === 'uno'");

  // Start old firmware first so cluster.anyRunning === true
  await pick("Example", "blink-uno.hex");
  await page.until("lioslab.cluster.anyRunning === true");

  const cpp = [
    "void setup() {",
    "  Serial.begin(115200);",
    "  Serial.println(\"COPILOT_CPP_OK\");",
    "}",
    "void loop() {",
    "  delay(200);",
    "}",
  ].join("\n");

  const ok = await page.eval(`lioslab.applyCode('sketch.ino', ${JSON.stringify(cpp)}, true)`);
  assert.equal(ok, true, "applyCode(run=true) must compile and run fresh C++ code even if board was already running");
  assert.equal(await page.eval("lioslab.sketch.activeFile()?.name"), "sketch.ino");
  assert.match(String(await page.eval("lioslab.sketch.activeFile()?.text")), /COPILOT_CPP_OK/);
  await page.until("document.querySelector('.serial').textContent.includes('COPILOT_CPP_OK')", 20_000);

  // Diagnostics bridge must read Serial output directly from memory even when switched away from Serial tab
  await page.click(button("Log"));
  const diag = await page.eval("lioslab.diagnostics()") as { running: boolean; timeMs: number; serialTail: string };
  assert.equal(diag.running, true);
  assert.ok(diag.timeMs >= 0);
  assert.match(diag.serialTail, /COPILOT_CPP_OK/, "diagnostics().serialTail must read Serial even when Log tab is active");
  await page.click(button("Serial"));
});

test("AI Copilot applyCircuit switches boards, updates props, installs custom part, and runs MicroPython on Pico", { skip }, async () => {
  // MicroPython on Uno must fail cleanly (not silently succeed)
  const unoPy = await page.eval("lioslab.applyCode('main.py', 'print(123)\\n', true)");
  assert.equal(unoPy, false, "Uno does not support MicroPython");

  // Switch to Pico via applyCircuit + place parts & wires
  await page.eval(`lioslab.applyCircuit({
    board: 'pico',
    replace: true,
    parts: [
      { id: 'r1', type: 'resistor', x: 240, y: 80, props: { ohms: 220 } },
    ],
    wires: [
      { from: 'board.GP2', to: 'r1.1', color: '#22c55e' },
    ],
  })`);
  await page.until(`lioslab.board && lioslab.store.project.board === 'pico' && lioslab.board.chip.id === '${BOARDS.pico.chip}'`, 20_000);
  assert.equal(await page.eval("lioslab.store.project.parts.find(p => p.id === 'r1')?.props?.ohms"), 220);

  // Updating an existing part's props via applyCircuit(replace=false) merges cleanly
  await page.eval(`lioslab.applyCircuit({
    replace: false,
    parts: [{ id: 'r1', type: 'resistor', x: 240, y: 80, props: { ohms: 470 } }],
    wires: [],
  })`);
  assert.equal(await page.eval("lioslab.store.project.parts.find(p => p.id === 'r1')?.props?.ohms"), 470);

  // Install a custom part and confirm it appears in userParts and on the bench
  await page.eval(`lioslab.installCustomPart({
    type: 'custom-test-lamp',
    name: 'Test Lamp',
    category: 'Custom',
    width: 40,
    height: 40,
    pins: [{ name: 'IN', x: 0, y: 20, kind: 'io' }, { name: 'GND', x: 40, y: 20, kind: 'gnd' }],
    svg: '<rect width="40" height="40" rx="4" fill="#1e293b"/>',
    logic: 'part.onFrame(() => {});',
  }, true)`);
  assert.equal(await page.eval("lioslab.store.userParts.some(p => p.type === 'custom-test-lamp')"), true);
  assert.equal(await page.eval("lioslab.store.project.parts.some(p => p.type === 'custom-test-lamp')"), true);

  // Apply & Run MicroPython main.py on Pico
  const mpyOk = await page.eval("lioslab.applyCode('main.py', \"print('COPILOT_MPY_OK')\\n\", true)");
  assert.equal(mpyOk, true, "MicroPython applyCode(run=true) must boot REPL and execute main.py on Pico");
  assert.equal(await page.eval("lioslab.sketch.isPython"), true);
  assert.equal(await page.eval("lioslab.sketch.activeFile()?.name"), "main.py");
  await page.until("document.querySelector('.serial').textContent.includes('COPILOT_MPY_OK')", 30_000);
});
