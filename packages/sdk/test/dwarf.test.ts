import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AvrCompiler, type ToolName } from "../../../apps/web/src/avr/build.ts";
import { CHIPS, Engine, Stop, addressForLine, formatWatchValue, lineForAddress, parseDwarfLines, parseFirmware, resolveWatchAddress, watchWidth, type StopCode } from "../src/index.ts";

test("parseDwarfLines handles empty or non-ELF buffers gracefully", () => {
  assert.deepEqual(parseDwarfLines(new Uint8Array(0)), []);
  assert.deepEqual(parseDwarfLines(new TextEncoder().encode("not an elf")), []);
});

test("AVR browser compiler emits DWARF .debug_line and hits source-line breakpoint in Engine", async () => {
  const at = new URL("../../../apps/web/public/avr/", import.meta.url);
  const tool = async (n: ToolName) => (await import(`../../../apps/web/src/avr/tools/${n}.mjs`)).default;
  const compiler = new AvrCompiler({
    asset: async (p) => new Uint8Array(readFileSync(new URL(p, at))),
    tools: { cc1plus: await tool("cc1plus"), as: await tool("as"), ld: await tool("ld"), objcopy: await tool("objcopy") },
  });

  const sketch = [
    "volatile int counter = 0;",         // line 1
    "void setup() {",                    // line 2
    "  pinMode(13, OUTPUT);",            // line 3
    "}",                                 // line 4
    "void loop() {",                     // line 5
    "  counter = counter + 1;",          // line 6  <-- breakpoint target
    "  digitalWrite(13, counter & 1);",  // line 7
    "}",                                 // line 8
  ].join("\n");

  const built = await compiler.build("uno", [{ name: "sketch.ino", text: sketch }]);
  assert.ok(built.ok, built.log);
  assert.ok(built.elf && built.elf.length > 0, "expected linked ELF output");

  const fw = parseFirmware(built.elf, CHIPS.atmega328p);
  assert.equal(fw.format, "elf");
  assert.ok(fw.lines && fw.lines.length > 0, "expected parsed DWARF source lines");

  const bpAddr = addressForLine(fw.lines, "sketch.ino", 6);
  assert.ok(bpAddr !== null && bpAddr > 0, `expected valid address for sketch.ino:6, got ${bpAddr}`);

  const wasm = readFileSync(new URL("../../../apps/web/public/engines/avr.wasm", import.meta.url));
  const engine = await Engine.instantiate(wasm, CHIPS.atmega328p);
  const loaded = engine.loadFirmware(built.elf);
  assert.ok(loaded.lines && loaded.lines.length > 0);

  assert.equal(engine.addBreakpoint(bpAddr), true);
  let stopped: StopCode = Stop.Budget;
  for (let i = 0; i < 20; i++) {
    stopped = engine.run(200_000);
    if (stopped === Stop.Breakpoint) break;
  }
  assert.equal(stopped, Stop.Breakpoint, "engine should stop at source-line breakpoint");

  const pc = Number(engine.regs()[CHIPS.atmega328p.pc]);
  assert.equal(pc, bpAddr);
  const loc = lineForAddress(loaded.lines, pc);
  assert.ok(loc, "expected source line at paused PC");
  assert.ok(loc.file.endsWith("sketch.ino") || loc.file.endsWith("sketch.ino.cpp"), `unexpected file ${loc.file}`);
  assert.ok(loc.line >= 6 && loc.line <= 7, `expected line near 6, got ${loc.line}`);
});

test("watch variable helpers decode little-endian values and AVR ELF SRAM offsets", () => {
  assert.equal(resolveWatchAddress(0x800100, "avr"), 0x100);
  assert.equal(resolveWatchAddress(0x2000_0040, "rp2040"), 0x2000_0040);
  assert.equal(watchWidth("u8"), 1);
  assert.equal(watchWidth("i16"), 2);
  assert.equal(watchWidth("u32"), 4);
  assert.equal(watchWidth("hex", 2), 2);
  assert.equal(formatWatchValue(new Uint8Array([0xfe, 0xff]), "i16"), "-2");
  assert.equal(formatWatchValue(new Uint8Array([0xfe, 0xff]), "u16"), "65534");
  assert.equal(formatWatchValue(new Uint8Array([0x2a, 0x00]), "hex"), "0x002a");
});
