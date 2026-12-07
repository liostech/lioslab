// What the ESP32 compiler in the page is given, and what is made of its answer.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PLAIN, briefly, recipeOf, shapeOf, sourcesOf, stageOf } from "../src/pio/recipe.ts";
import { flashImage, projectFiles, tidyLog, writing } from "../src/pio/client.ts";

test("files reach the project as they are", () => {
  const all = projectFiles([{ name: "sketch.ino", text: "void setup() { f(); }\nvoid loop() {}\nvoid f() {}\n" }, { name: "a.h", text: "LIOSLAB_END\n'$(x)'\n" }], [{ name: "x", version: "", about: "", headers: [], files: new Map([["util/b.c", new Uint8Array([0, 255, 10])]]) }]);
  assert.deepEqual([...all.keys()], ["src/sketch.cpp", "src/a.h", "lib/own0/util/b.c"]);
  const cwd = mkdtempSync(join(tmpdir(), "lioslab-pio-"));
  const r = spawnSync("sh", ["-es"], { cwd, input: writing(all) });
  assert.equal(r.status, 0, String(r.stderr));
  for (const [name, data] of all) assert.deepEqual(new Uint8Array(readFileSync(join(cwd, name))), new Uint8Array(data));
});

test("names that lead elsewhere are refused", () => {
  for (const name of ["../x", "a/../../x", "/etc/x", "a'b", "a\nb", "$(x)", "a//b"]) assert.throws(() => writing(new Map([[name, new Uint8Array()]])), /cannot use/, name);
});

test("the flash image", () => {
  assert.deepEqual([...flashImage([{ at: 4, data: new Uint8Array([1]) }, { at: 1, data: new Uint8Array([2]) }])], [255, 2, 255, 255, 1]);
});

test("the log names the person's files", () => {
  assert.equal(tidyLog("Compiling .pio/build/esp32/src/a.cpp.o\nsrc/a.cpp:3:1: error: x\n/opt/project/src/b.h:1:2: note: y\n"), "a.cpp:3:1: error: x\nb.h:1:2: note: y");
});

const LOG = `Scanning dependencies...
xtensa-esp32-elf-g++ -o .pio/build/esp32/src/sketch.cpp.o -c -Os -Isrc src/sketch.cpp
xtensa-esp32-elf-g++ -o .pio/build/esp32/firmware.elf -Wl,--gc-sections .pio/build/esp32/src/sketch.cpp.o -lc
MethodWrapper(["checkprogsize"], [".pio/build/esp32/firmware.elf"])
Flash: [==        ]  19.2% (used 251228 bytes from 1310720 bytes)
"/opt/platformio/packages/tool-esptool/esptool" --chip esp32 elf2image -o .pio/build/esp32/firmware.bin .pio/build/esp32/firmware.elf
Successfully created ESP32 image.
`;

test("the commands of a build", () => {
  const r = recipeOf(LOG, ["src/sketch.cpp"])!;
  assert.match(r.compile["src/sketch.cpp"], /^xtensa\S+ -o .* src\/sketch\.cpp$/);
  assert.equal(r.finish.length, 2);
  assert.match(r.finish[1], /elf2image/);
  assert.equal(r.room, 1310720);
  assert.equal(recipeOf(LOG, ["src/sketch.cpp", "src/a.cpp"]), null);
  assert.equal(recipeOf(LOG.replace(/.*elf2image.*\n/, ""), ["src/sketch.cpp"]), null);
});

test("what needs other commands", () => {
  const of = (text: string, more: { name: string; text: string }[] = []) => shapeOf(projectFiles([{ name: "sketch.ino", text }, ...more], []));
  const plain = of("void setup() {}\nvoid loop() {}\n");
  assert.equal(plain, PLAIN);
  assert.equal(of("int a;\nvoid setup() { a = 2; }\nvoid loop() {}\n"), plain);
  assert.notEqual(of("#include <WiFi.h>\nvoid setup() {}\nvoid loop() {}\n"), plain);
  assert.notEqual(of("  # include \"a.h\"\nvoid setup() {}\nvoid loop() {}\n"), plain);
  assert.notEqual(of("void setup() {}\nvoid loop() {}\n", [{ name: "a.cpp", text: "" }]), plain);
  assert.deepEqual(sourcesOf(projectFiles([{ name: "sketch.ino", text: "" }, { name: "a.cpp", text: "" }, { name: "a.h", text: "" }], [])), ["src/sketch.cpp", "src/a.cpp"]);
});

test("what the output is about", () => {
  assert.deepEqual(LOG.split("\n").map(stageOf).filter(Boolean), ["Checking libraries", "Compiling", "Linking", "Making the firmware"]);
  assert.equal(briefly(LOG.split("\n")[1]), "Compiling src/sketch.cpp.o");
  assert.equal(briefly(LOG.split("\n")[2]), "Linking firmware.elf");
  assert.equal(briefly(LOG.split("\n")[3]), null);
});
