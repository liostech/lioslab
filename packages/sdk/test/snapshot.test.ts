// Going back in time and living it again has to end up at the same state.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { partsTour } from "../src/demos.ts";
import { Net } from "../src/net.ts";
import type { PartDef, Project } from "../src/parts.ts";
import { History } from "../src/snapshot.ts";
import { LIBRARY } from "../src/library/index.ts";
import { Rig, file } from "./rig.ts";

const DEMO: Record<string, string> = { uno: "parts-uno.hex", mega: "parts-mega.hex", pico: "parts-pico.uf2", bluepill: "parts-bluepill.bin", esp32: "parts-esp32.bin", esp32c3: "parts-esp32c3.bin", esp32s3: "parts-esp32s3.bin" };

/** Everything there is to see, in one string. */
function look(rig: Rig): string {
  const u = rig.bench.takeUpdate();
  return JSON.stringify([
    rig.engine.cycles, createHash("sha1").update(rig.engine.memory()).digest("hex"),
    [...rig.engine.regs()].map(String), u.shown, u.volts,
    u.pixels.map((p) => createHash("sha1").update(p.rgba).digest("hex")),
  ]);
}

for (const [board, demo] of Object.entries(DEMO)) {
  test(`${board}: back, and again`, async () => {
    const rig = await Rig.make(board, file(`demos/${demo}`), partsTour(board)!);
    const h = new History(rig.engine, rig.bench);
    assert.ok(h.possible);
    rig.run(700);
    const s = h.take();
    rig.bench.keptRestore(s.kept); // so that both runs report everything
    const runs: string[] = [];
    for (let i = 0; i < 2; i++) {
      rig.text = "";
      rig.run(300);
      rig.bench.setControl("button1", "press", 1);
      rig.run(400);
      runs.push(look(rig) + rig.text);
      h.restore(h.at(Infinity)!);
      assert.equal(rig.engine.cycles, s.cycles);
    }
    assert.equal(runs[0], runs[1]);

    // Single steps, and back.
    const seen: number[] = [];
    for (let i = 0; i < 60; i++) {
      seen.push(rig.engine.cycles);
      rig.engine.step();
    }
    for (let i = 0; i < 20; i++) {
      assert.ok(h.stepBack());
      assert.equal(rig.engine.cycles, seen.pop(), `step ${i}`);
    }
  });
}

test("pages that did not change are kept once", async () => {
  const rig = await Rig.make("pico", file("demos/parts-pico.uf2"));
  const h = new History(rig.engine, rig.bench);
  rig.run(300);
  const a = h.take();
  rig.run(10);
  const b = h.take();
  const shared = a.pages.filter((p, i) => b.pages[i] === p).length;
  assert.ok(shared > a.pages.length * 0.9, `${shared} of ${a.pages.length}`);
  assert.equal(h.at(a.us), a);
  assert.equal(h.at(b.us + 1), b);
  assert.equal(h.at(a.us - 1), null);
  h.restore(a);
  assert.equal(h.at(Infinity), a, "what came later is gone");
});

test("every part's own variables come back", async () => {
  // A part that does nothing but change, and all the others next to it.
  const custom: PartDef = {
    type: "counter", name: "Counter", category: "Custom", width: 10, height: 10, pins: [], svg: "<g/>", custom: true,
    logic: "let n = 0; const list = []; part.keep(() => [n, list], (v) => ([n] = v)); part.every(1000, () => { n++; list.push(n); part.show('x', 'text', n + '/' + list.length); });",
  };
  const parts: Project["parts"] = Object.values(LIBRARY).filter((d) => d.category).map((d, i) => ({ id: `p${i}`, type: d.type, x: 0, y: 0 }));
  parts.push({ id: "c", type: "counter", x: 0, y: 0 });
  const rig = await Rig.make("uno", file("demos/blink-uno.hex"), { parts, customParts: [custom] });
  const h = new History(rig.engine, rig.bench);
  rig.run(50);
  const shown = () => {
    rig.bench.keptRestore(rig.bench.keptValues());
    return rig.bench.takeUpdate().shown.c["x.text"];
  };
  const at = shown();
  h.take();
  rig.run(50);
  assert.notEqual(shown(), at);
  h.restore(h.at(Infinity)!);
  assert.equal(shown(), at);
  rig.run(50);
  assert.equal(shown(), "100/100");
});

test("a board on the network goes back", async () => {
  const rig = await Rig.make("esp32c3", new Uint8Array(readFileSync(new URL("../../../apps/web/public/demos/wifi-esp32c3.bin", import.meta.url))));
  const net = new Net();
  rig.engine.net = net;
  const h = new History(rig.engine, rig.bench, [net]);
  for (let i = 0; i < 100 && !rig.text.includes("ready"); i++) rig.run(100);
  h.take();
  const ask = async () => {
    let page = "";
    net.http({ path: "/" }).then((r) => (page = String(r.status)), (e) => (page = String(e)));
    for (let i = 0; i < 100 && !page; i++) {
      rig.run(20);
      await new Promise((r) => setImmediate(r));
    }
    return page;
  };
  assert.equal(await ask(), "200");
  net.cut();
  h.restore(h.at(Infinity)!);
  assert.equal(await ask(), "200");
});
