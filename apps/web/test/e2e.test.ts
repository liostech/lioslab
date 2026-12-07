// The app in a real browser, served by the dev server.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as tcpServer } from "node:net";
import { after, before, test } from "node:test";
import { crc32 } from "node:zlib";
import { createServer, type ViteDevServer } from "vite";

import { BOARDS } from "@lioslab/sdk";
import { BLINK } from "../src/files.ts";
import { Page, findChrome } from "./browser.ts";

const chrome = findChrome();
const skip = chrome ? false : "no Chrome; set CHROME";
let vite: ViteDevServer;
let port = 0;
let page: Page;

before(async () => {
  vite = await createServer({ root: new URL("..", import.meta.url).pathname, server: { port: 5300 }, logLevel: "error" });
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

const button = (t: string) => `[...document.querySelectorAll('button')].find(b=>(b.querySelector('span')?.textContent??b.textContent).trim()==='${t}'&&b.getClientRects().length)`;
/** The one button that compiles what is new and runs it, or else its neighbour while something runs. */
const runCode = "(() => { const again = document.querySelector('.again'); return again.hidden ? document.querySelector('.run') : again; })()";
const open = (label: string) => `[...document.querySelectorAll('.drop > button')].find((b) => (b.ariaLabel ?? b.textContent) === '${label}')`;
const pin = (t: string) => `document.querySelector('[data-terminal="${t}"]')`;
const attr = (part: string, id: string, a: string) => `document.querySelector('[data-part=${part}] [data-id=${id}]').getAttribute('${a}')`;
const serial = "document.querySelector('.serial').textContent";
const pick = (label: string, option: string) => page.eval(`(() => {
  const s = [...document.querySelectorAll('select, lio-select')].find((x) => x.ariaLabel === '${label}' || x.getAttribute('aria-label') === '${label}');
  s.selectedIndex = [...s.options].findIndex((o) => o.value === '${option}' || o.textContent === '${option}');
  if (s.selectedIndex < 0) throw new Error('no option ${option}');
  s.dispatchEvent(new Event('change'));
})()`);
const choose = async (id: string) => {
  await pick("Board", id);
  await page.until(`lioslab.board && lioslab.store.project.board === '${id}' && lioslab.board.chip.id === '${BOARDS[id].chip}'`);
};
/** Start an example and wait until it runs. */
const start = async (option: string) => {
  const errors = page.problems.length;
  await page.eval("lioslab.board.pause()");
  await page.until("!lioslab.board.running");
  await pick("Example", option);
  await page.until("lioslab.board.running");
  await page.eval("window.startedAt = lioslab.board.timeMs");
  assert.equal(page.problems.length, errors);
};

test("wire an LED with the mouse and watch it blink", { skip }, async () => {
  await choose("uno");
  await page.click(button("LED"));
  await page.click(button("Resistor"));
  await page.click(button("Fit"));
  for (const [a, b] of [["led1.A", "board.D13"], ["led1.K", "resistor1.1"], ["resistor1.2", "board.GND"]]) {
    await page.click(pin(a));
    await page.click(pin(b));
  }
  assert.equal(await page.eval("lioslab.store.project.wires.length"), 3);
  await start("blink-uno.hex");
  const now = attr("led1", "lens", "fill-opacity");
  await page.until("lioslab.board.timeMs > 100");
  const first = await page.eval(now);
  await page.until(`${now} !== ${JSON.stringify(first)}`);
});

test("a part of one's own", { skip }, async () => {
  await page.eval("lioslab.pause()");
  await page.until("!lioslab.view.locked");
  await page.click(button("New"));
  await page.until(button("Save part"));
  await page.click(button("Save part"));
  await page.until("lioslab.store.project.parts.some((p) => p.id === 'mypart1')");
  await page.click(button("Fit"));
  for (const [a, b] of [["mypart1.VCC", "board.5V"], ["mypart1.GND", "board.GND"], ["mypart1.OUT", "board.D2"]]) {
    await page.click(pin(a));
    await page.click(pin(b));
  }
  await page.eval("lioslab.cluster.runAll()");
  await page.until("lioslab.board.running");
  const first = await page.eval(attr("mypart1", "led", "fill"));
  await page.until(`${attr("mypart1", "led", "fill")} !== ${JSON.stringify(first)}`);
  assert.equal(await page.eval("JSON.parse(localStorage.getItem('lioslab.parts')).length"), 1);
  await page.eval("lioslab.pause()");
  await page.until("!lioslab.view.locked");
  await page.eval("lioslab.store.undo()");
  assert.equal(await page.eval("lioslab.store.project.wires.length"), 5);
});

for (const b of Object.values(BOARDS).filter((x) => x.id !== "none")) {
  test(`${b.id}: the parts tour runs`, { skip }, async () => {
    await choose(b.id);
    await start(b.demos.find((d) => d.name.startsWith("Parts tour"))!.file);
    await page.until(`lioslab.board.running && lioslab.board.timeMs > startedAt + 1500 && ${serial}.length > 20`, 60_000);
    assert.equal(await page.eval("lioslab.board.stats.lockedUp"), false);
  });
}

test("a picture from the Raspberry Pi", { skip }, async () => {
  await choose("rpi3");
  await start("graphics-rpi3.img");
  await page.until(`(() => {
    const c = document.querySelector('canvas.display');
    return !c.hidden && new Set(c.getContext('2d').getImageData(0, 0, c.width, c.height).data).size > 3;
  })()`);
  // Keys go to the board, not to the page: "f" would move the view.
  const keys = await page.eval(`(() => {
    const c = document.querySelector('canvas.display');
    const sent = [];
    const write = lioslab.board.uartWrite;
    lioslab.board.uartWrite = (n, r) => sent.push([n, ...r]);
    c.focus();
    let reached = false;
    const see = () => (reached = true);
    window.addEventListener('keydown', see);
    c.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', bubbles: true }));
    c.blur();
    window.removeEventListener('keydown', see);
    delete lioslab.board.uartWrite;
    return JSON.stringify([sent, reached]);
  })()`);
  assert.equal(keys, "[[[16,0,0,9,0,0,0,0,0],[16,0,0,0,0,0,0,0,0]],false]");
});

test("a web page from the board", { skip }, async () => {
  await choose("esp32");
  await start("Wi-Fi");
  await page.until("lioslab.board.net.address", 60_000);
  await page.click(button("Network"));
  await new Promise((r) => setTimeout(r, 1000));
  await page.click(button("Go"));
  await page.until("/<h1|<p|<a/i.test(document.querySelector('iframe').srcdoc)", 20_000);
});

test("the phone talks to the board's Bluetooth", { skip }, async () => {
  await choose("esp32c3");
  await start("Bluetooth server");
  await page.until("lioslab.board.bt.advertising", 60_000);
  await page.click(button("Bluetooth"));
  await page.click(button("Connect the phone"));
  await page.until("lioslab.board.bt.services.length && document.querySelectorAll('.chars input').length");
});

test("the phone uses the board's Bluetooth serial port", { skip }, async () => {
  await choose("esp32");
  const image = readFileSync(new URL("../../../packages/sdk/test/fixtures/btserial-esp32.bin", import.meta.url)).toString("base64");
  await page.eval(`(() => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob('${image}'), (c) => c.charCodeAt(0))], 'btserial.bin'));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: data, cancelable: true }));
  })()`);
  await page.until("lioslab.board.bt.serial?.visible", 60_000);
  await page.click(button("Bluetooth"));
  await page.click(button("Connect"));
  await page.until("lioslab.board.bt.serial.state === 'connected'", 30_000);
  await page.eval(`(() => {
    const i = document.querySelector('input[aria-label="Text for the Bluetooth serial port"]');
    i.value = 'hello';
    i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  })()`);
  await page.until("lioslab.board.bt.serial.text === 'HELLO\\n'", 20_000);
});

test("drawings cannot bring scripts, styles or network along", { skip }, async () => {
  const out = await page.eval<string>(`(async () => {
    const { draw, setShown } = await import('/src/svg.ts');
    const g = draw(\`
      <script>window.pwned = 1</script><foreignObject><div/></foreignObject><style>*{fill:url(http://x)}</style>
      <rect id="a" onclick="pwned=1" fill="url(http://x.test/a)" stroke="\\\\75rl(http://x.test)" width="{{w}}"/>
      <image id="i" href="http://x.test/b.png"/><use href="#a"/><a href="javascript:1"><rect/></a>
      <circle fill="url(#g)" style="background:url(http://x)"/>\`, { w: '1"><script>pwned=1</script>' }, 's');
    setShown(g, 'a.onclick', 'pwned=1'); setShown(g, 'a.fill', 'url(http://x.test/c)'); setShown(g, 'i.href', 'http://x.test');
    document.querySelector('svg').append(g);
    const html = g.outerHTML; g.remove();
    return html;
  })()`);
  assert.doesNotMatch(out, /<script|foreignObject|<style|<use|<a |onclick|http|javascript|\\/i);
  assert.match(out, /url\(#s-g\)/);
  assert.equal(await page.eval("window.pwned"), undefined);
});

const type = (text: string) => page.eval(`(() => {
  const t = [...document.querySelectorAll('.editor .code-host')].at(-1).editor;
  t.dispatch({ changes: { from: 0, to: t.state.doc.length, insert: ${JSON.stringify(text)} } });
})()`);
const trial = "document.querySelector('.trial')";

test("the part editor runs the part while it is written", { skip }, async () => {
  await choose("uno");
  await page.click(button("New"));
  await page.until(button("Save part"));
  await type("const o = part.pin('OUT'); let n = 0; part.every(50000, () => { o.drive(++n & 1); part.log('tick ' + n); });");
  await page.until(`/tick 5/.test(${trial}.textContent)`);
  await type("nothing();");
  await page.until(`/ReferenceError/.test(${trial}.textContent)`);
  await type("part.log('here'); for (;;);");
  await page.until(`/endless loop/.test(${trial}.textContent)`, 20_000);
  await type("part.log('alive again');");
  await page.until(`/alive again/.test(${trial}.textContent) && !/endless loop/.test(${trial}.textContent)`);
  await type("part.log(typeof fetch + typeof WebSocket + typeof postMessage + typeof eval + (async () => {}).constructor); try { setTimeout('part'); } catch (e) { part.log(e.message); }");
  await page.until(`/(undefined){5}/.test(${trial}.textContent) && /a function is needed/.test(${trial}.textContent)`);
  for (const way of ["import('https://x.test/a.js')", "import/**/('x')", "import\n<!-- x\n('x')", "import.meta.url"]) {
    await type("part.log('fine')");
    await page.until(`/fine/.test(${trial}.textContent) && ${trial}.querySelector('.warning').hidden`);
    await type(way);
    await page.until(`/import is not available/.test(${trial}.textContent)`);
  }

  // Every template runs.
  for (const name of await page.eval<string[]>("[...document.querySelector('[aria-label=Template]').options].slice(1).map((o) => o.value)")) {
    await pick("Template", name);
    await page.until(`document.querySelector('.trial .muted.mono').textContent > '0.1'`);
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(await page.eval("[...document.querySelectorAll('.editor .warning')].every((w) => w.hidden)"), name);
  }

  // Operating one, by its drawing and over its bus.
  await pick("Template", "Built-in part, changed");
  await new Promise((r) => setTimeout(r, 700));
  await page.click("document.querySelector('.preview [data-control]')");
  await page.until("document.querySelector('.preview [data-id=n]').textContent === '1'");
  await pick("Template", "Display");
  await page.until("document.querySelector('[aria-label=\"i2c data\"]')");
  await page.eval("document.querySelector('[aria-label=\"i2c data\"]').value = '00 e0 1c'");
  await page.click("[...document.querySelectorAll('.trial button')].find((b) => b.textContent === 'Send')");
  await page.until("/written/.test(document.querySelector('[aria-label=Answers]').textContent) && document.querySelector('.preview [data-id=px]').getAttribute('href')");
  await page.click(button("Cancel"));
  assert.equal(await page.eval("document.querySelector('.editor').open"), false);
});

test("a copy of a built-in part does what the original does", { skip }, async () => {
  await choose("uno");
  await page.eval("lioslab.store.project.parts.length = 0, lioslab.store.project.wires.length = 0");
  await page.click(button("Push button"));
  await page.click(button("Copy as custom part"));
  await page.until(button("Save part"));
  await new Promise((r) => setTimeout(r, 700));
  await page.click(button("Save part"));
  await page.until("lioslab.store.project.parts.some((p) => p.type === 'my-button')");
});

test("parts are combined into one and taken apart again", { skip }, async () => {
  await page.eval("lioslab.store.edit('circuit', (p) => { p.parts = []; p.wires = []; })");
  await page.click(button("LED"));
  await page.click(button("Resistor"));
  await page.click(button("Fit"));
  for (const [a, b] of [["led1.K", "resistor1.1"], ["led1.A", "board.D13"], ["resistor1.2", "board.GND"]]) {
    await page.click(pin(a));
    await page.click(pin(b));
  }
  await page.eval("document.activeElement.blur(), document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }))");
  await page.click(button("Combine"));
  await page.until("lioslab.store.project.parts.length === 1");
  const made = await page.eval<{ id: string; wires: number; pins: number }>("(() => { const p = lioslab.store.project; return { id: p.parts[0].id, wires: p.wires.length, pins: p.customParts.at(-1).pins.length }; })()");
  assert.deepEqual([made.wires, made.pins], [2, 2]);
  await start("blink-uno.hex");
  const lens = `document.querySelector('[data-part="${made.id}/led1"] [data-id=lens]').getAttribute('fill-opacity')`;
  await page.until(`Number(${lens}) > 0.5`);
  await page.until(`Number(${lens}) < 0.5`);
  await page.eval("lioslab.pause()");
  await page.until("!lioslab.view.locked");
  await page.click(button("Rotate"));
  const before = await page.eval("JSON.stringify([...document.querySelectorAll('[data-part] [data-id=lens]')].map((e) => { const b = e.getBoundingClientRect(); return [b.x, b.y].map(Math.round); }))");
  await page.click(button("Take apart"));
  assert.equal(await page.eval("JSON.stringify([...document.querySelectorAll('[data-part] [data-id=lens]')].map((e) => { const b = e.getBoundingClientRect(); return [b.x, b.y].map(Math.round); }))"), before);
  await page.until("lioslab.store.project.parts.length === 2 && lioslab.store.project.wires.length === 3");
});

test("a key on the keyboard presses a button on the bench", { skip }, async () => {
  await page.eval("lioslab.store.edit('circuit', (p) => { p.parts = [{ id: 'b1', type: 'button', x: 0, y: 0, props: { key: 'j' } }]; p.wires = []; })");
  await page.eval("document.activeElement.blur(), document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))");
  assert.equal(await page.eval("lioslab.view.controls.get('b1.press')"), 1);
  await page.eval("document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'j', bubbles: true }))");
  assert.equal(await page.eval("lioslab.view.controls.get('b1.press')"), 0);
});

test("code that hangs the simulator is switched off", { skip }, async () => {
  const bench = (logic: string) => page.eval(`lioslab.store.edit('circuit', (p) => {
    p.customParts = [{ type: 'bad', name: 'Bad one', category: 'Custom', width: 10, height: 10, svg: '<g/>', pins: [{ name: 'P', x: 0, y: 0 }], custom: true, logic: ${JSON.stringify(logic)} }];
    p.parts = [{ id: 'bad1', type: 'bad', x: 0, y: 0 }]; p.wires = [];
  })`);
  // While it runs, then as soon as it is put there.
  await start("blink-uno.hex");
  await bench("part.after(300000, () => { for (;;); });");
  await page.until("/Bad one.*switched off/.test(document.querySelector('.status').textContent)", 15_000);
  await page.until("lioslab.board.running && lioslab.board.timeMs > 500");
  await page.eval("lioslab.board.pause()");
  await page.until("!lioslab.board.running");
  await page.eval("document.querySelector('.status').textContent = ''");
  await bench("for (;;);");
  await page.until("/Bad one.*switched off/.test(document.querySelector('.status').textContent)", 15_000);
  await page.until("lioslab.board && !lioslab.board.running");
  await page.eval("lioslab.board.run()");
  await page.until("lioslab.board.timeMs > 300");
  await page.eval("lioslab.store.edit('circuit', (p) => { p.parts = []; p.customParts = []; })");
});

test("the page reported no errors", { skip }, () => {
  assert.deepEqual(page.problems, []);
});

// ---- what the dev server offers

function ask(path: string, headers: Record<string, string>, body = "{}", method = "POST"): Promise<{ status: number; headers: Record<string, unknown>; text: string }> {
  return new Promise((done, fail) => {
    const r = request({ host: "localhost", port, path, method, headers }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => done({ status: res.statusCode!, headers: res.headers, text }));
    });
    r.on("error", fail);
    r.end(method === "GET" ? undefined : body);
  });
}

test("only the page itself may use the compiler and the network", async () => {
  const good = { host: `localhost:${port}`, "x-lioslab": "1" };
  const bad: Record<string, string>[] = [
    { host: good.host },
    { ...good, host: "evil.test" }, { ...good, host: `localhost.evil.test:${port}` },
    { ...good, origin: "http://evil.test" }, { ...good, origin: "null" }, { ...good, origin: "http://localhost:1" }, { ...good, origin: `https://localhost:${port}` },
  ];
  for (const h of bad) {
    assert.equal((await ask("/api/compile", h)).status, 403, JSON.stringify(h));
    assert.equal((await ask("/api/net/open?host=localhost&port=1", h, "", "GET")).status, 403, JSON.stringify(h));
  }
  assert.equal((await ask("/api/compile", good, "", "GET")).status, 403);
  for (const body of [...["constructor", "rpi3"].map((board) => JSON.stringify({ board, files: [{ name: "sketch.ino", text: "" }] })), '{"board":"uno"}', ...["../x.ino", "/x.ino", "x.txt", ".ino", "a/b.ino", "-x.ino"].map((name) => JSON.stringify({ board: "uno", files: [{ name, text: "" }] }))]) assert.equal((await ask("/api/compile", good, body)).status, 400, body);
  for (const body of ["", "null", "nonsense"]) assert.equal((await ask("/api/compile", good, body)).status, 500, body);
  for (const q of ["", "?host=localhost", "?host=localhost&port=0", "?host=localhost&port=99999", "?port=80"]) assert.equal((await ask(`/api/net/open${q}`, good, "", "GET")).status, 400, q);
  assert.equal((await ask("/api/net/send?conn=999", good)).status, 404);
});

test("a connection through the dev server", async () => {
  const echo = tcpServer((s) => s.pipe(s));
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  const to = (echo.address() as AddressInfo).port;
  const headers = { "x-lioslab": "1" };
  const at = `http://localhost:${port}/api/net`;
  const res = await fetch(`${at}/open?host=127.0.0.1&port=${to}`, { headers });
  assert.equal(res.status, 200);
  const conn = res.headers.get("x-conn");
  const got = res.text();
  assert.equal((await fetch(`${at}/send?conn=${conn}`, { method: "POST", headers, body: "hello" })).status, 204);
  assert.equal((await fetch(`${at}/end?conn=${conn}`, { method: "POST", headers })).status, 204);
  assert.equal(await got, "hello");
  echo.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await fetch(`${at}/open?host=127.0.0.1&port=${to}`, { headers })).status, 502);
});

test("a sketch is compiled", { skip: process.env.LIOSLAB_COMPILE ? false : "set LIOSLAB_COMPILE=1 to run the Arduino compiler" }, async () => {
  const r = await ask("/api/compile", { host: `localhost:${port}`, "x-lioslab": "1" }, JSON.stringify({ board: "uno", files: [{ name: "sketch.ino", text: "#include \"a.h\"\nvoid setup(){Serial.begin(9600);Serial.println(A);} void loop(){}" }, { name: "a.h", text: "#define A 1\n" }] }));
  const j = JSON.parse(r.text);
  assert.match(Buffer.from(j.image, "base64").toString(), /^:10/);
  const broken = JSON.parse((await ask("/api/compile", { host: `localhost:${port}`, "x-lioslab": "1" }, JSON.stringify({ board: "uno", files: [{ name: "sketch.ino", text: "void setup(){ nope; }" }] }))).text);
  assert.match(broken.error, /^sketch\.ino:1:\d+: error: .*nope/m);
});

const write = (text: string) => page.eval(`(() => {
  const e = document.querySelector('.sketch .code-host').editor;
  e.dispatch({ changes: { from: 0, to: e.state.doc.length, insert: ${JSON.stringify(text)} } });
})()`);

test("a sketch of several files is compiled in the page and run", { skip }, async () => {
  await choose("uno");
  // Nothing may go to the server's compiler.
  await page.eval("window.realFetch = fetch, window.fetch = (u, o) => { if (String(u).includes('api/compile')) window.asked = true; return realFetch(u, o); }");
  await write("#include <Servo.h>\n#include \"mine.h\"\nServo s;\nvoid setup() { Serial.begin(115200); s.attach(9); hello(); }\nvoid loop() {}\nvoid hello() { Serial.println(twice(21)); }\n");
  await page.click(runCode);
  await page.until("/mine.h/.test(document.querySelector('.problem.error')?.textContent)", 30_000);
  assert.ok(await page.eval("!!document.querySelector('.sketch .cm-lint-marker-error')"));
  await page.eval("window.prompt = (q, v) => window.answer");
  for (const [name, text] of [["mine.h", "#pragma once\nint twice(int);\n"], ["mine.cpp", "#include \"mine.h\"\nint twice(int x) { return 2 * x; }\n"]]) {
    await page.eval(`window.answer = '${name}'`);
    await page.click("document.querySelector('[aria-label=\"New file\"]')");
    await write(text);
  }
  await page.click(runCode);
  await page.until(`/42/.test(${serial})`, 30_000);
  assert.match(await page.eval<string>("document.querySelector('.sketch [role=status]').textContent"), /Flash \d+ bytes.*Servo/);
  assert.equal(await page.eval("window.asked"), undefined);
  assert.deepEqual(await page.eval("lioslab.store.files('uno').map((f) => f.name)"), ["sketch.ino", "mine.h", "mine.cpp"]);
  // Another board has its own; keys typed here do not reach the bench.
  await choose("mega");
  assert.match(await page.eval<string>("document.querySelector('.sketch .code-host').editor.state.doc.toString()"), /LED_BUILTIN/);
  await page.click(runCode);
  await page.until(`/tick/.test(${serial})`, 30_000);
  await page.eval("window.fetch = realFetch");
  await choose("uno");
  assert.match(await page.eval<string>("document.querySelector('.sketch .code-host').editor.state.doc.toString()"), /twice\(21\)/);
});

/** A ZIP file of stored files. */
function zipped(files: Record<string, string>): string {
  const list = Object.entries(files).map(([name, text]) => ({ name: Buffer.from(name), data: Buffer.from(text) }));
  const body: Buffer[] = [];
  const index: Buffer[] = [];
  let at = 0;
  for (const { name, data } of list) {
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt32LE(crc32(data), 14);
    h.writeUInt32LE(data.length, 18);
    h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    h.copy(c, 16, 14, 28);
    c.writeUInt32LE(at, 42);
    body.push(h, name, data);
    index.push(c, name);
    at += 30 + name.length + data.length;
  }
  const size = Buffer.concat(index).length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(list.length, 8);
  end.writeUInt16LE(list.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...body, ...index, end]).toString("base64");
}

test("a library is searched, installed with what it needs, and used", { skip }, async () => {
  await choose("uno");
  await page.eval("lioslab.board.pause()");
  const libs = {
    Deep: zipped({ "Deep-1.0.0/library.properties": "name=Deep\nversion=1.0.0\n", "Deep-1.0.0/src/Deep.h": "inline int deep() { return 3; }\n" }),
    Triple: zipped({ "Triple-2.0.0/library.properties": "name=Triple Thing\nversion=2.0.0\n", "Triple-2.0.0/src/Triple.h": "#include <Deep.h>\ninline int triple(int x) { return deep() * x; }\n" }),
    Bad: zipped({ "Bad/Bad.h": "" }),
  };
  const raw = (name: string, version: string, zip: keyof typeof libs, more = {}) => ({ name, version, sentence: `The ${name}.`, author: "A <a@example.com>", architectures: ["*"], url: `https://downloads.arduino.cc/libraries/${zip}.zip`, size: 1000, checksum: `SHA-256:${createHash("sha256").update(zip === "Bad" ? "other" : Buffer.from(libs[zip], "base64")).digest("hex")}`, ...more });
  const index = JSON.stringify({ libraries: [raw("Triple Thing", "1.0.0", "Triple"), raw("Triple Thing", "2.0.0", "Triple", { dependencies: [{ name: "Deep" }], providesIncludes: ["Triple.h"] }), raw("Deep", "1.0.0", "Deep"), raw("Bad", "1.0.0", "Bad"), raw("Triple for others", "1.0.0", "Bad", { architectures: ["samd"] })] });
  // The index as if it had been loaded today; the archives without a network.
  await page.eval(`(async () => {
    await (await caches.open('lioslab-library-index')).put('https://downloads.arduino.cc/libraries/library_index.json.gz', new Response(${JSON.stringify(index)}, { headers: { 'x-kept': String(Date.now()) } }));
    const libs = ${JSON.stringify(libs)};
    window.realFetch = fetch;
    // Half of it, then the rest when told to.
    const slow = async (d, signal) => new Response(new ReadableStream({ async start(c) {
      signal.addEventListener('abort', () => c.error(signal.reason));
      c.enqueue(d.slice(0, 100));
      while (window.held && !signal.aborted) await new Promise((r) => setTimeout(r, 20));
      if (!signal.aborted) { c.enqueue(d.slice(100)); c.close(); }
    } }));
    window.fetch = (u, o) => { const m = /libraries\\/(\\w+)\\.zip$/.exec(u); return m ? slow(Uint8Array.from(atob(libs[m[1]]), (c) => c.charCodeAt(0)), o.signal) : realFetch(u, o); };
  })()`);
  try {
      await write("#include <Triple.h>\nvoid setup() { Serial.begin(115200); Serial.println(triple(1400)); }\nvoid loop() {}\n");
    await page.click(runCode);
    await page.until(`!!${button("Find a library with Triple.h")}`, 30_000);
    await page.click(button("Find a library with Triple.h"));
    const found = "[...document.querySelector('.libraries .shelf').querySelectorAll('strong')].map((x) => x.textContent)";
    await page.until(`${found}.length === 1`);
    assert.deepEqual(await page.eval(found), ["Triple Thing"]);
    assert.deepEqual(await page.eval("[...document.querySelectorAll('.library option')].map((x) => x.value)"), ["2.0.0", "1.0.0"]);
    const bar = "document.querySelector('.installing:not([hidden]) progress')";
    await page.eval("window.held = true");
    await page.click(button("Install"));
    await page.until(`${bar}?.value > 0`);
    assert.match(await page.eval<string>("document.querySelector('.installing').textContent"), /Downloading Deep 1.0.0 \(1 of 2\), 1 kB of 1 kB/);
    assert.ok(await page.eval("document.querySelector('.library .primary').disabled && document.querySelector('.library .primary').ariaBusy === 'true'"));
    await page.click(button("Cancel"));
    await page.until(`!${bar} && /nothing was installed/.test(document.querySelector('.libraries p[role=status]').textContent)`);
    assert.equal(await page.eval("!!document.querySelector('.library .danger')"), false);
    await page.eval("window.held = false");
    await page.click(button("Install"));
    await page.until("/Deep 1.0.0, Triple Thing 2.0.0/.test(document.querySelector('.installed')?.textContent)");
    // One whose archive is not what the index says.
    await page.eval("(() => { const i = document.querySelector('.libraries input[type=search]'); i.value = 'bad'; i.dispatchEvent(new Event('input')); })()");
    await page.until(`${found}.join() === 'Bad'`);
    await page.click(button("Install"));
    await page.until("/checksum/.test(document.querySelector('.libraries p.muted[role=status]').textContent)");
    await page.click(button("Close"));
    await page.click(runCode);
    await page.until(`/4200/.test(${serial})`, 30_000);
    await page.click(button("Libraries"));
    for (const n of [1, 0]) {
      await page.until(`document.querySelectorAll('.library .danger').length === ${n + 1}`);
      await page.click(button("Remove"));
    }
    await page.until("!document.querySelector('.library .danger')");
    await page.click(button("Close"));
  } finally {
    await page.eval("(async () => { window.fetch = realFetch; await caches.delete('lioslab-library-index'); document.querySelector('.libraries').close(); })()");
  }
});

test("the buzzer sounds", { skip }, async () => {
  await choose("uno");
  await page.eval("OscillatorNode.prototype.realStart = OscillatorNode.prototype.start, window.sounds = [], OscillatorNode.prototype.start = function () { const s = { hz: this.frequency.value, ctx: this.context }; sounds.push(s); this.realStart(); }");
  await page.eval("lioslab.store.edit('circuit', (p) => { p.parts = [{ id: 'bz', type: 'buzzer', x: -100, y: 0 }]; p.wires = [{ from: 'board.D8', to: 'bz.+' }, { from: 'board.GND', to: 'bz.-' }]; })");
  await write("void setup() { tone(8, 440); }\nvoid loop() {}\n");
  await page.click(runCode);
  await page.until("sounds.some((s) => s.ctx.state === 'running' && Math.abs(s.hz - 440) < 5)", 30_000);
  await page.eval("OscillatorNode.prototype.start = OscillatorNode.prototype.realStart, lioslab.board.pause()");
});

const pio = existsSync(new URL("../public/pio/esp32.squashfs", import.meta.url));
test("an ESP32 sketch is compiled by PlatformIO in the page", { skip: skip || !process.env.LIOSLAB_COMPILE || !pio ? "needs Chrome, LIOSLAB_COMPILE=1 and scripts/build-pio.mjs" : false }, async () => {
  const said = "document.querySelector('.sketch [role=status]').textContent";
  const done = "!lioslab.sketch.busy";
  await choose("esp32");
  await page.eval(`(() => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob('${zipped({ "Triple/library.properties": "name=Triple\nversion=1.0.0\n", "Triple/src/Triple.h": "int triple(int);\n", "Triple/src/Triple.cpp": "#include \"Triple.h\"\nint triple(int x) { return 3 * x; }\n" })}'), (c) => c.charCodeAt(0))], 'Triple.zip'));
    const i = document.querySelector('.sketch input[type=file]');
    i.files = data.files;
    i.dispatchEvent(new Event('change'));
  })()`);
  await page.until("[...document.querySelectorAll('.library strong')].some((x) => x.textContent === 'Triple')");
  await page.click(button("Close"));
  // Stopped, and started anew.
  await page.click(runCode);
  await page.until(`/Linux|PlatformIO/.test(${said})`);
  await page.click(button("Stop"));
  await page.until(`${done} && /Stopped/.test(${said})`);
  await write("#include <BluetoothSerial.h>\n#include <Triple.h>\nBluetoothSerial bt;\nvoid setup() { Serial.begin(115200); Serial.println(triple(1400)); hello(); }\nvoid loop() {}\nvoid hello() { bt.begin(\"pio\"); }\n");
  await page.click(runCode);
  await page.until(done, 400_000);
  assert.match(await page.eval<string>(said), /^\d+ bytes/, await page.eval<string>("document.querySelector('.compile-out').innerText"));
  await page.until(`/4200/.test(${serial})`, 60_000);
  await page.until("lioslab.board.bt.serial?.visible", 60_000);
  await write(BLINK);
  await page.click(runCode);
  await page.until(done, 400_000);
  await page.until(`/tick/.test(${serial})`, 60_000);
  await write("void setup() { nope(); }\nvoid loop() {}\n");
  await page.click(runCode);
  await page.until(`/sketch.ino:1 /.test(document.querySelector('.problem.error')?.textContent) && ${done}`, 200_000);
});

test("a project file brings its sketch", { skip }, async () => {
  const drop = (files: unknown) => page.eval(`(() => {
    const data = new DataTransfer();
    data.items.add(new File([${JSON.stringify(JSON.stringify({ version: 1, board: "uno", parts: [], wires: [], customParts: [], files }))}], 'p.json'));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: data, cancelable: true }));
  })()`);
  const text = "document.querySelector('.sketch .code-host').editor.state.doc.toString()";
  await page.eval("window.confirm = () => window.yes");
  const before = await page.eval(text);
  await drop([{ name: "sketch.ino", text: "// declined" }]);
  await drop([{ name: "../x.ino", text: "// bad" }]);
  await page.until("/damaged/.test(document.querySelector('.status').textContent)");
  assert.equal(await page.eval(text), before);
  await page.eval("window.yes = true");
  await drop([{ name: "sketch.ino", text: "// brought along" }, { name: "a.h", text: "" }]);
  await page.until(`${text} === '// brought along' && document.querySelectorAll('.files .file').length === 2`);
  assert.deepEqual(page.problems, []);
});

test("back in time", { skip }, async () => {
  await choose("uno");
  await start("parts-uno.hex");
  await page.until("lioslab.board.timeMs > startedAt + 2500", 60_000);
  await page.click(open("Run options"));
  await pick("How far back", "1 s");
  await page.click(button("Back"));
  await page.until("!lioslab.board.running");
  const then = await page.eval("lioslab.board.timeMs") as number;
  await pick("How far back", "1 instruction");
  const cycles = await page.eval("lioslab.board.cycles") as number;
  await page.click(button("Step"));
  await page.until(`lioslab.board.cycles > ${cycles}`);
  await page.click(button("Back"));
  await page.until(`lioslab.board.cycles === ${cycles}`);
  await page.click(button("Run"));
  await page.until(`lioslab.board.timeMs > ${then} + 300`);
});

test("the Wi-Fi password is kept", { skip }, async () => {
  await choose("esp32");
  await page.click(button("Network"));
  await page.eval(`(() => {
    const i = [...document.querySelectorAll('input')].find((x) => x.ariaLabel === 'Wi-Fi password');
    i.value = 'other secret';
    i.dispatchEvent(new Event('change'));
  })()`);
  assert.equal(await page.eval("JSON.parse(localStorage.getItem('lioslab.wifi')).password"), "other secret");
});

test("a program is written to a board on a serial port", { skip }, async () => {
  await choose("bluepill");
  await start("blink-stm32.bin");
  // A port with ST's boot loader behind it.
  await page.eval(`(() => {
    const mem = window.fakeFlash = new Uint8Array(65536).fill(0x55);
    let state = "sync", addr = -1, got = [], out;
    const answer = () => {
      const g = got;
      if (!g.length) return;
      const use = (n, r) => { got = g.slice(n); out.enqueue(Uint8Array.from(r)); answer(); };
      if (state === "sync") { state = ""; return use(1, [0x79]); }
      if (state === "") {
        if (g.length < 2) return;
        if (g[0] === 2) return use(2, [0x79, 1, 4, 0x10, 0x79]);
        state = g[0]; addr = -1;
        return use(2, [0x79]);
      }
      if (state === 0x43) {
        const n = g[0] + 1;
        if (g.length < n + 2) return;
        for (const p of g.slice(1, n + 1)) mem.fill(255, p * 1024, p * 1024 + 1024);
        state = ""; return use(n + 2, [0x79]);
      }
      if (addr < 0) {
        if (g.length < 5) return;
        addr = (g[0] << 24 | g[1] << 16 | g[2] << 8 | g[3]) - 0x08000000;
        if (state === 0x21) { state = ""; window.fakeStarted = addr; }
        return use(5, [0x79]);
      }
      if (state === 0x31) {
        const n = g[0] + 1;
        if (g.length < n + 2) return;
        mem.set(g.slice(1, n + 1), addr);
        state = ""; return use(n + 2, [0x79]);
      }
      if (g.length < 2) return;
      state = ""; use(2, [0x79, ...mem.slice(addr, addr + g[0] + 1)]);
    };
    const port = {
      readable: null, writable: null, getInfo: () => ({}), setSignals: async () => {},
      async open(o) {
        window.fakeOpen = o;
        this.readable = new ReadableStream({ start(c) { out = c; } });
        this.writable = new WritableStream({ write(d) { got = [...got, ...d]; answer(); } });
      },
      async close() { this.readable = this.writable = null; window.fakeClosed = true; },
    };
    navigator.serial.requestPort = async () => port;
  })()`);
  await page.click(open("Project"));
  await page.click(button("Write to board"));
  await page.click(button("Choose port and write"));
  await page.until("/is on the board/.test(document.querySelector('.deploy').textContent)");
  assert.deepEqual(await page.eval("[fakeOpen.parity, fakeOpen.baudRate, fakeStarted, fakeClosed]"), ["even", 115200, 0, true]);
  assert.ok(await page.eval("fetch('demos/blink-stm32.bin').then((r) => r.arrayBuffer()).then((b) => new Uint8Array(b).every((x, i) => x === fakeFlash[i]))"));
  await page.click(button("Close"));
});

test("every pin says what it is for", { skip }, async () => {
  await choose("pico");
  await page.eval(`${pin("board.GP4")}.dispatchEvent(new PointerEvent('pointerenter', { clientX: 400, clientY: 300 }))`);
  assert.match(await page.eval<string>("document.querySelector('.tip').textContent"), /^GP4.*I²C0 SDA/);
  await page.eval(`${pin("board.GP4")}.dispatchEvent(new PointerEvent('pointerleave'))`);
  const id = await page.eval<string>("(() => { const ids = new Set(lioslab.store.project.parts.map((p) => p.id)); [...document.querySelectorAll('.card')].find((c) => c.textContent.includes('PIR')).click(); return lioslab.store.project.parts.find((p) => !ids.has(p.id)).id; })()");
  const list = await page.eval<string[]>("[...document.querySelectorAll('.side .pins dd')].map((d) => d.textContent)");
  assert.equal(list.length, 3);
  assert.ok(list.some((t) => /motion/.test(t)));
  // Pointing at a name in the list marks the pin.
  await page.eval("document.querySelector('.side .pins dt').dispatchEvent(new MouseEvent('mouseenter'))");
  assert.equal(await page.eval("document.querySelector('.pin.pointed')?.dataset.terminal"), `${id}.GND`);
});
