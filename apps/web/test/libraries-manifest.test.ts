import assert from "node:assert/strict";
import { test } from "node:test";

import { nameProblem, parseFiles } from "../src/files.ts";
import { LibraryIndex } from "../src/libraries/index.ts";
import {
  filterCodeFiles,
  findManifestFile,
  formatLibrarySpec,
  LIBRARIES_FILE,
  missingArduinoSpecs,
  missingPythonSpecs,
  noteLocalLibraryInManifest,
  parseLibrariesTxt,
  pythonImports,
  removeLibraryFromManifest,
  upsertLibraryInManifest,
  usedPythonPackages,
} from "../src/libraries/manifest.ts";
import { projectFiles } from "../src/pio/client.ts";

test("parseLibrariesTxt parses Wokwi-compatible lines, versions, comments, prefixes, and overrides", () => {
  const input = [
    "# Project libraries",
    "",
    "ArduinoJson@7.2.0 # JSON serialization",
    "PubSubClient == v2.8",
    "Adafruit SSD1306",
    "py:umqtt.simple@1.3.4",
    "mip:ssd1306@latest",
    "arduinojson@7.3.0",
  ].join("\r\n");

  const specs = parseLibrariesTxt(input);
  assert.deepEqual(specs, [
    { name: "PubSubClient", version: "2.8", kind: "auto", raw: "PubSubClient == v2.8" },
    { name: "Adafruit SSD1306", kind: "auto", raw: "Adafruit SSD1306" },
    { name: "umqtt.simple", version: "1.3.4", kind: "py", raw: "py:umqtt.simple@1.3.4" },
    { name: "ssd1306", kind: "py", raw: "mip:ssd1306@latest" },
    { name: "arduinojson", version: "7.3.0", kind: "auto", raw: "arduinojson@7.3.0" },
  ]);
});

test("upsertLibraryInManifest, noteLocalLibraryInManifest, and removeLibraryFromManifest preserve formatting", () => {
  const created = upsertLibraryInManifest("", { name: "ArduinoJson", version: "7.2.0" });
  assert.match(created, /^# Libraries used by this project/);
  assert.match(created, /\nArduinoJson@7\.2\.0\n$/);

  const withSecond = upsertLibraryInManifest(created, { name: "PubSubClient", version: "2.8" });
  const annotated = withSecond.replace("ArduinoJson@7.2.0", "ArduinoJson@7.2.0 # pinned");
  const bumped = upsertLibraryInManifest(annotated, { name: "arduinojson", version: "7.3.0" });
  assert.match(bumped, /arduinojson@7\.3\.0 # pinned/);
  assert.match(bumped, /PubSubClient@2\.8/);

  const withLocal = noteLocalLibraryInManifest(bumped, "MyCustomSensor");
  assert.match(withLocal, /# custom \(local\): MyCustomSensor/);
  assert.equal(noteLocalLibraryInManifest(withLocal, "MyCustomSensor"), withLocal);

  const removed = removeLibraryFromManifest(withLocal, "PubSubClient");
  assert.doesNotMatch(removed, /PubSubClient/);
  assert.match(removed, /arduinojson@7\.3\.0/);
  assert.match(removed, /# custom \(local\): MyCustomSensor/);

  assert.equal(formatLibrarySpec({ name: "ssd1306", version: "latest", kind: "py" }), "py:ssd1306");
  assert.equal(formatLibrarySpec({ name: "Wire", version: "local" }), "Wire");
});

test("missingArduinoSpecs and missingPythonSpecs detect missing and version-mismatched packages", () => {
  const specs = parseLibrariesTxt([
    "ArduinoJson@7.2.0",
    "PubSubClient@2.8",
    "Servo",
    "DHT sensor library",
    "py:umqtt.simple",
  ].join("\n"));

  const missingCpp = missingArduinoSpecs(
    specs,
    [
      { name: "ArduinoJson", version: "7.1.0" }, // wrong version -> must reinstall 7.2.0
      { name: "PubSubClient", version: "2.8" },  // exact match -> satisfied
    ],
    [{ name: "Servo", version: "1.2.1" }],       // built-in -> satisfied (unpinned)
  );
  assert.deepEqual(missingCpp.map((s) => `${s.name}${s.version ? `@${s.version}` : ""}`), [
    "ArduinoJson@7.2.0",
    "DHT sensor library",
  ]);

  const pySpecs = parseLibrariesTxt("ssd1306\numqtt.simple\npy:urequests@0.9.2\n");
  const missingPy = missingPythonSpecs(
    pySpecs,
    [{ name: "urequests", version: "0.9.1" }],
    [{ name: "ssd1306", version: "1.0.0" }],
  );
  assert.deepEqual(missingPy.map((s) => `${s.name}${s.version ? `@${s.version}` : ""}`), [
    "umqtt.simple",
    "urequests@0.9.2",
  ]);
});

test("parseFiles accepts libraries.txt as a project tab and compilers exclude it from sources", () => {
  assert.equal(nameProblem(LIBRARIES_FILE, ["sketch.ino"]), null);
  assert.notEqual(nameProblem("notes.txt", ["sketch.ino"]), null);

  const parsed = parseFiles([
    { name: "sketch.ino", text: "void setup() {}\nvoid loop() {}\n" },
    { name: "libraries.txt", text: "ArduinoJson@7.2.0\n" },
  ]);
  assert.equal(parsed.length, 2);
  assert.equal(findManifestFile(parsed)?.text, "ArduinoJson@7.2.0\n");

  const codeOnly = filterCodeFiles(parsed);
  assert.deepEqual(codeOnly.map((f) => f.name), ["sketch.ino"]);

  const pioFiles = projectFiles(parsed, []);
  assert.ok(pioFiles.has("src/sketch.cpp"));
  assert.ok(!pioFiles.has("src/libraries.txt"));

  // libraries.txt alone cannot be the primary file (tab 0 must still be .ino or .py).
  assert.throws(() => parseFiles([{ name: "libraries.txt", text: "ArduinoJson\n" }]));
});

test("LibraryIndex.plan resolves case-insensitive manifest names and version changes", () => {
  const sha = "a".repeat(64);
  const index = new LibraryIndex({
    libraries: [
      {
        name: "ArduinoJson",
        version: "7.2.0",
        url: "https://downloads.arduino.cc/libraries/github.com/bblanchon/ArduinoJson-7.2.0.zip",
        size: 1000,
        checksum: `SHA-256:${sha}`,
      },
      {
        name: "ArduinoJson",
        version: "7.3.0",
        url: "https://downloads.arduino.cc/libraries/github.com/bblanchon/ArduinoJson-7.3.0.zip",
        size: 1000,
        checksum: `SHA-256:${sha}`,
      },
    ],
  });

  const plan = index.plan("arduinojson", "7.2.0", ["ArduinoJson"]);
  assert.deepEqual(plan.missing, []);
  assert.equal(plan.list.length, 1);
  assert.equal(plan.list[0].name, "ArduinoJson");
  assert.equal(plan.list[0].version, "7.2.0");
});

test("usedPythonPackages isolates MicroPython packages per board via imports & libraries.txt", () => {
  const installed = [
    { name: "ssd1306", files: [{ path: "ssd1306.py" }] },
    { name: "umqtt.simple", files: [{ path: "umqtt/simple.py" }] },
    { name: "bme280", files: [{ path: "bme280.py" }] },
  ];

  assert.deepEqual(
    pythonImports("import time, ssd1306 as oled\nfrom umqtt.simple import MQTTClient\n"),
    ["time", "ssd1306", "umqtt"],
  );

  // Board 1 imports ssd1306 and declares bme280 in libraries.txt -> sees ssd1306 + bme280, NOT umqtt.simple.
  const board1Files = [
    { name: "main.py", text: "import ssd1306\n" },
    { name: "libraries.txt", text: "bme280\n" },
  ];
  assert.deepEqual(
    usedPythonPackages(board1Files, installed).map((p) => p.name),
    ["ssd1306", "bme280"],
  );

  // Board 2 only blinks an LED -> sees 0 packages even though Board 1 installed 3 in browser IndexedDB.
  const board2Files = [{ name: "main.py", text: "from machine import Pin\n" }];
  assert.deepEqual(usedPythonPackages(board2Files, installed), []);
});
