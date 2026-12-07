import assert from "node:assert/strict";
import { test } from "node:test";
import { LIBRARY } from "../src/library/index.ts";
import { PartTrial } from "../src/trial.ts";

test("Microphone (MAX4466) outputs AO voltage, DO threshold trigger, and VU bar LEDs", () => {
  const def = LIBRARY.microphone;
  assert.ok(def, "microphone part should be registered in LIBRARY");
  const t = new PartTrial(def);

  // Quiet: level 10% -> AO ~500 mV, DO HIGH (~5000 mV), trigger LED off
  t.control("level", 10);
  t.run(20_000);
  const u1 = t.update();
  assert.ok(Math.abs((t.pin("AO") ?? 0) - 500) < 100, `expected ~500mV, got ${t.pin("AO")}`);
  assert.ok((t.pin("DO") ?? 0) > 4000, `DO should be HIGH below threshold, got ${t.pin("DO")}`);
  assert.equal(u1.shown.part["led.fill"], "#311");

  // Loud: level 80% -> AO ~4000 mV, DO LOW (<500 mV), VU bars lit & trigger LED green
  t.control("level", 80);
  t.run(20_000);
  const u2 = t.update();
  assert.ok(Math.abs((t.pin("AO") ?? 0) - 4000) < 150, `expected ~4000mV, got ${t.pin("AO")}`);
  assert.ok((t.pin("DO") ?? 5000) < 500, `DO should be LOW above threshold, got ${t.pin("DO")}`);
  assert.equal(u2.shown.part["led.fill"], "#3f3");
  assert.equal(u2.shown.part["vu1.fill"], "#22c55e");
  assert.equal(u2.shown.part["vu4.fill"], "#f97316");
});

test("Microphone Audio bias mode oscillates AO around VCC/2 proportional to loudness", () => {
  const base = LIBRARY.microphone;
  const audioBiasDef = {
    ...base,
    props: (base.props ?? []).map((p) => (p.key === "mode" ? { ...p, default: "Audio bias" } : p)),
  };
  const t = new PartTrial(audioBiasDef, { vcc: 3300 });
  t.control("level", 0);
  t.run(16_667);
  assert.ok(Math.abs((t.pin("AO") ?? 0) - 1650) < 60, `quiet audio bias should sit at VCC/2 (~1650mV), got ${t.pin("AO")}`);

  t.control("level", 100);
  const samples: number[] = [];
  for (let i = 0; i < 6; i++) {
    t.run(1000);
    samples.push(t.pin("AO") ?? 0);
  }
  const spread = Math.max(...samples) - Math.min(...samples);
  assert.ok(spread > 800, `loud audio bias should swing around VCC/2, got spread ${spread}mV`);
});
