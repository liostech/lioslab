import assert from "node:assert/strict";
import { test } from "node:test";

import { unzip } from "../src/avr/pack.ts";
import { buildFileTree, DIAGRAM_FILE, folderProblem, isFileVisibleForMode, nameProblem, normalizePath, parseFiles, README_FILE } from "../src/files.ts";
import { exportTargetsForBoard, frameworksForBoard } from "../src/frameworks.ts";
import { projectFiles } from "../src/pio/client.ts";
import { exportProjectZip } from "../src/project-zip.ts";

const dec = new TextDecoder();

test("nested file & folder validation + buildFileTree ordering", () => {
  assert.equal(normalizePath("\\include\\drivers/"), "include/drivers");
  assert.equal(folderProblem("include/drivers"), null);
  assert.notEqual(folderProblem("../bad"), null);
  assert.notEqual(folderProblem(""), null);

  assert.equal(nameProblem("include/config.h", ["sketch.ino"]), null);
  assert.equal(nameProblem("src/drivers/sensor.cpp", ["sketch.ino"]), null);
  assert.equal(nameProblem("libraries.txt", ["sketch.ino"]), null);
  assert.notEqual(nameProblem("include/libraries.txt", ["sketch.ino"]), null);
  assert.notEqual(nameProblem("../evil.h", ["sketch.ino"]), null);
  assert.notEqual(nameProblem("a//b.h", ["sketch.ino"]), null);

  const files = parseFiles([
    { name: "sketch.ino", text: "void setup() {}\nvoid loop() {}\n" },
    { name: "libraries.txt", text: "ArduinoJson@7.2.0\n" },
    { name: "README.md", text: "# Custom README\n" },
    { name: "include/config.h", text: "#pragma once\n#define PIN 2\n" },
    { name: "src/sensor.cpp", text: '#include "config.h"\n' },
  ]);
  assert.equal(files.length, 5);

  // Framework filtering hides non-active framework code files while keeping shared project files visible.
  assert.equal(isFileVisibleForMode("sketch.ino", "cpp"), true);
  assert.equal(isFileVisibleForMode("main.py", "cpp"), false);
  assert.equal(isFileVisibleForMode("main.py", "py"), true);
  assert.equal(isFileVisibleForMode("sketch.ino", "py"), false);
  assert.equal(isFileVisibleForMode("include/config.h", "py"), false);
  for (const shared of ["libraries.txt", README_FILE, DIAGRAM_FILE]) {
    assert.equal(isFileVisibleForMode(shared, "cpp"), true);
    assert.equal(isFileVisibleForMode(shared, "py"), true);
  }

  const tree = buildFileTree([...files, { name: DIAGRAM_FILE }], ["lib"]);
  // Folders first, then entry file, then libraries.txt, README.md, diagram.lioslab.json.
  assert.deepEqual(tree.map((n) => `${n.kind}:${n.name}`), [
    "folder:include",
    "folder:lib",
    "folder:src",
    "file:sketch.ino",
    "file:libraries.txt",
    "file:README.md",
    "file:diagram.lioslab.json",
  ]);
  const incFolder = tree[0];
  assert.equal(incFolder.kind, "folder");
  assert.deepEqual(incFolder.children.map((c) => c.path), ["include/config.h"]);

  // PlatformIO projectFiles maps nested include/, src/, lib/ cleanly without doubling src/src/ and skips docs/manifests.
  const pioMap = projectFiles(files, []);
  assert.ok(pioMap.has("src/sketch.cpp"));
  assert.ok(pioMap.has("include/config.h"));
  assert.ok(pioMap.has("src/sensor.cpp"));
  assert.ok(!pioMap.has("src/src/sensor.cpp"));
  assert.ok(!pioMap.has("src/libraries.txt"));
  assert.ok(!pioMap.has("src/README.md"));
});

test("frameworksForBoard and exportTargetsForBoard match board capabilities", () => {
  assert.deepEqual(frameworksForBoard("uno").map((f) => f.id), ["arduino"]);
  assert.deepEqual(frameworksForBoard("bluepill").map((f) => f.id), ["arduino"]);
  assert.deepEqual(frameworksForBoard("esp32s3").map((f) => f.id), ["arduino", "micropython"]);
  assert.deepEqual(frameworksForBoard("pico").map((f) => f.id), ["arduino", "micropython"]);
  assert.deepEqual(frameworksForBoard("none"), []);

  assert.deepEqual(exportTargetsForBoard("uno", false).map((t) => t.id), ["platformio", "arduino"]);
  assert.deepEqual(exportTargetsForBoard("esp32s3", false).map((t) => t.id), ["platformio", "arduino", "micropython", "espidf"]);
  assert.deepEqual(exportTargetsForBoard("esp32s3", true).map((t) => t.id), ["micropython", "platformio", "arduino", "espidf"]);
  assert.deepEqual(exportTargetsForBoard("pico", true).map((t) => t.id), ["micropython", "platformio", "arduino"]);
});

test("exportProjectZip builds valid PKZIP archives for PlatformIO, Arduino, MicroPython, and ESP-IDF", async () => {
  const cppFiles = [
    { name: "sketch.ino", text: '#include "config.h"\nvoid setup() {}\nvoid loop() {}\n' },
    { name: "include/config.h", text: "#pragma once\n#define LED_PIN 2\n" },
    { name: "src/helper.cpp", text: "int add(int a, int b) { return a + b; }\n" },
    { name: "libraries.txt", text: "# deps\nArduinoJson@7.2.0\nPubSubClient@2.8\npy:umqtt.simple\n" },
    { name: "README.md", text: "# My Custom Project Notes\n" },
  ];

  // 1. PlatformIO ZIP round-trip
  const pioZip = exportProjectZip({
    target: "platformio",
    board: "esp32s3",
    projectName: "Smart Sensor",
    files: cppFiles,
    circuitJson: { version: 1, board: "esp32s3", parts: [], wires: [] },
  });
  assert.equal(pioZip.fileName, "smart-sensor-platformio.zip");
  const pioUnpacked = await unzip(pioZip.bytes);
  const ini = dec.decode(pioUnpacked.get("smart-sensor-platformio/platformio.ini"));
  assert.match(ini, /board = esp32-s3-devkitc-1/);
  assert.match(ini, /framework = arduino/);
  assert.match(ini, /lib_deps =\n  ArduinoJson@7\.2\.0\n  PubSubClient@2\.8/);
  assert.doesNotMatch(ini, /umqtt\.simple/);
  assert.ok(pioUnpacked.has("smart-sensor-platformio/src/main.cpp"));
  assert.ok(pioUnpacked.has("smart-sensor-platformio/include/config.h"));
  assert.ok(pioUnpacked.has("smart-sensor-platformio/src/helper.cpp"));
  assert.ok(pioUnpacked.has("smart-sensor-platformio/diagram.lioslab.json"));
  assert.equal(dec.decode(pioUnpacked.get("smart-sensor-platformio/README.md")), "# My Custom Project Notes\n");

  // 2. Arduino IDE ZIP round-trip
  const ardZip = exportProjectZip({
    target: "arduino",
    board: "uno",
    projectName: "Blink Lab",
    files: cppFiles,
  });
  const ardUnpacked = await unzip(ardZip.bytes);
  assert.ok(ardUnpacked.has("blink-lab-arduino/blink_lab/blink_lab.ino"));
  assert.ok(ardUnpacked.has("blink-lab-arduino/blink_lab/include/config.h"));
  assert.ok(ardUnpacked.has("blink-lab-arduino/libraries.txt"));

  // 3. MicroPython ZIP round-trip
  const pyZip = exportProjectZip({
    target: "micropython",
    board: "pico",
    projectName: "OLED Meter",
    files: [
      { name: "main.py", text: "import drivers.sensor\nprint('ok')\n" },
      { name: "drivers/sensor.py", text: "VALUE = 42\n" },
      { name: "libraries.txt", text: "ssd1306\n" },
    ],
    pythonLibs: [{ name: "ssd1306", files: [{ path: "ssd1306.py", text: "class SSD1306: pass\n" }] }],
  });
  const pyUnpacked = await unzip(pyZip.bytes);
  assert.ok(pyUnpacked.has("oled-meter-micropython/main.py"));
  assert.ok(pyUnpacked.has("oled-meter-micropython/drivers/sensor.py"));
  assert.ok(pyUnpacked.has("oled-meter-micropython/lib/ssd1306.py"));
  assert.ok(pyUnpacked.has("oled-meter-micropython/libraries.txt"));

  // 4. ESP-IDF ZIP round-trip
  const idfZip = exportProjectZip({
    target: "espidf",
    board: "esp32s3",
    projectName: "ESP Node",
    files: cppFiles,
  });
  const idfUnpacked = await unzip(idfZip.bytes);
  assert.match(dec.decode(idfUnpacked.get("esp-node-espidf/CMakeLists.txt")), /project\(esp_node\)/);
  assert.match(dec.decode(idfUnpacked.get("esp-node-espidf/sdkconfig.defaults")), /CONFIG_IDF_TARGET="esp32s3"/);
  assert.match(dec.decode(idfUnpacked.get("esp-node-espidf/main/main.cpp")), /app_main/);
  assert.match(dec.decode(idfUnpacked.get("esp-node-espidf/main/CMakeLists.txt")), /main\.cpp/);
});
