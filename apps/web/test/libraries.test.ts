// The library index.

import assert from "node:assert/strict";
import { test } from "node:test";

import { wanted } from "../src/libraries/client.ts";
import { allows, compareVersions, LibraryIndex } from "../src/libraries/index.ts";

const raw = (name: string, version: string, more = {}) => ({ name, version, sentence: "", url: "https://downloads.arduino.cc/x.zip", size: 1, checksum: `SHA-256:${"0".repeat(64)}`, ...more });

test("versions", () => {
  assert.deepEqual(["1.10.0", "1.9", "2.0.0", "2.0.0-beta.2", "2.0.0-beta.10"].sort(compareVersions), ["1.9", "1.10.0", "2.0.0-beta.2", "2.0.0-beta.10", "2.0.0"]);
  const fits = (w: string) => ["1.0.0", "1.2.0", "2.0.0"].filter((v) => allows(w, v)).join(" ");
  assert.equal(fits(">=1.2.0"), "1.2.0 2.0.0");
  assert.equal(fits(">=1.0.1 && <2.0.0"), "1.2.0");
  assert.equal(fits("=1.0.0 || >1.2.0"), "1.0.0 2.0.0");
  assert.equal(fits("^1.0.0"), "1.0.0 1.2.0");
  assert.equal(fits("1.2.0"), "1.2.0");
});

test("search: names before descriptions, other boards and old ones left out", () => {
  const ix = new LibraryIndex({ libraries: [
    raw("Alarm", "1.0.0", { sentence: "Uses a DHT sensor." }), raw("DHT sensor library", "1.0.0", { providesIncludes: ["DHT.h"] }), raw("DHT for Due", "1.0.0", { architectures: ["sam"] }),
    raw("DHT old", "1.0.0", { types: ["Retired"] }), raw("DHT evil", "1.0.0", { url: "https://example.com/x.zip" }), raw("DHT unsigned", "1.0.0", { checksum: "MD5:0" }),
  ] });
  const names = (q: string, all = false) => ix.search(q, ["avr"], all).list.map((f) => f.name);
  assert.deepEqual(names("dht"), ["DHT sensor library", "Alarm"]);
  assert.deepEqual(names("sensor dht"), ["DHT sensor library", "Alarm"]);
  assert.ok(names("dht", true).includes("DHT for Due"));
  assert.deepEqual(names("nothing"), []);
});

test("what a library needs comes first, also in a circle", () => {
  const ix = new LibraryIndex({ libraries: [
    raw("A", "1.0.0", { dependencies: [{ name: "B", version: "<2.0.0" }, { name: "Gone" }] }), raw("B", "1.5.0", { dependencies: [{ name: "A" }, { name: "C" }] }), raw("B", "2.0.0"), raw("C", "1.0.0-rc.1"), raw("C", "0.9.0"),
  ] });
  const plan = ix.plan("A", undefined, []);
  assert.deepEqual(plan.list.map((r) => `${r.name} ${r.version}`), ["C 0.9.0", "B 1.5.0", "A 1.0.0"]);
  assert.deepEqual(plan.missing, ["Gone"]);
  assert.deepEqual(ix.plan("A", "1.0.0", ["A", "B"]).list.map((r) => r.name), ["A"]);
  assert.deepEqual(ix.plan("A", "9.0.0", []).missing, ["A"]);
});

test("only the libraries a sketch uses are compiled", () => {
  const lib = (name: string, text: string) => ({ name, version: "", about: "", headers: [`${name}.h`], files: new Map([[`${name}.h`, new TextEncoder().encode(text)]]) });
  const own = [lib("A", "#include <B.h>\n"), lib("B", "#include <A.h>\n"), lib("C", "")];
  assert.deepEqual(wanted(["#include <A.h>\n"], own).map((l) => l.name), ["A", "B"]);
});
