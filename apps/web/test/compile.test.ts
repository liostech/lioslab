// Sketches compiled by the compiler in the page, and run.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";

import { AvrCompiler, type ToolName } from "../src/avr/build.ts";
import { readLibrary } from "../src/avr/pack.ts";
import { includes, merge, prototypes } from "../src/avr/sketch.ts";
import { Rig } from "../../../packages/sdk/test/rig.ts";

const at = new URL("../public/avr/", import.meta.url);
const tool = async (n: ToolName) => (await import(`../src/avr/tools/${n}.mjs`)).default;
const compiler = new AvrCompiler({
  asset: async (p) => new Uint8Array(readFileSync(new URL(p, at))),
  tools: { cc1plus: await tool("cc1plus"), as: await tool("as"), ld: await tool("ld"), objcopy: await tool("objcopy") },
});
const ino = (text: string, name = "sketch.ino") => ({ name, text });
const run = async (board: string, hex: string, ms: number) => {
  const rig = await Rig.make(board, new TextEncoder().encode(hex));
  rig.run(ms);
  return rig.text;
};

for (const board of ["uno", "mega"]) {
  test(`${board}: a sketch compiles and runs`, async () => {
    const r = await compiler.build(board, [ino(`
float half(int x = 3);
void setup() { Serial.begin(115200); show(half(), F("flash")); String s = "str"; s += sizeof(int); Serial.println(s); Serial.println(millis() < 1000); }
void loop() { delay(1000); }
float half(int x) { return x / 2.0; }
void show(float f, const __FlashStringHelper *t) { Serial.print(f); Serial.println(t); }
`)]);
    assert.ok(r.ok, r.log);
    assert.equal(await run(board, r.hex, 100), "1.50flash\r\nstr2\r\n1\r\n");
    assert.ok(r.flash > 2000 && r.flash < 9000 && r.ram > 150 && r.ram < 700, `${r.flash} ${r.ram}`);
  });
}

test("what is declared for the person", () => {
  const of = (t: string) => prototypes(t).map((p) => p.text);
  assert.deepEqual(of(`
#define F(x) { x }
// int no() {
const char *s = "int no() {"; char c = '{'; int big = 1'000;
const char *raw = R"(int no() { " )";
/* int no() { */ struct S { int in() { return 1; } };
enum class E { A };
static inline const char *name(int a, const char *b = "x, y", int c = f(1, 2)) { if (a) { } return b; }
template <class T> T twice(T x) { return x; }
ISR(TIMER1_OVF_vect) { }
int S::out() { return 2; }
int table[] = { 1, 2 };
void call(void (*fn)(int), unsigned long (&x)[3])
{ }
extern "C" { void c_one(void) { } }
namespace n { void hidden() { } }
uint8_t &ref(std::vector<int> v) { return x; }
auto lambda = [](int x) { return x; };
int later();
`), ["static inline const char *name(int a, const char *b, int c);", "void call(void (*fn)(int), unsigned long (&x)[3]);", "void c_one(void);", "uint8_t &ref(std::vector<int> v);"]);
  assert.deepEqual(includes('#include <A.h>\n  # include "b/c.hpp" // x\n/* #include <no.h>\n*/\n//#include <no.h>\n'), ["A.h", "b/c.hpp"]);
  assert.equal(merge([]), "");
});

test("problems are at their lines, in every file", async () => {
  const r = await compiler.build("uno", [
    ino("#include \"h.h\"\nvoid setup() {\n  helper();\n  nope();\n}\nvoid loop() {}\n"),
    ino("void helper() {\n  int unused;\n}\n", "more.ino"),
    { name: "h.h", text: "#pragma once\nint bad(;\n" },
  ]);
  assert.equal(r.ok, false);
  const has = (file: string, line: number, severity: string) => r.problems.some((p) => p.file === file && p.line === line && p.severity === severity);
  assert.ok(has("sketch.ino", 4, "error") && has("h.h", 2, "error") && has("more.ino", 2, "warning"), r.log);
  assert.match((await compiler.build("uno", [ino("void setup() {}")])).log, /undefined reference to `loop'/);
  assert.match((await compiler.build("uno", [ino("#include <Nothing.h>\n")])).problems[0].message, /Nothing\.h: No such file/);
  const big = await compiler.build("uno", [ino("volatile char a[3000];\nvoid setup() { a[1] = 1; }\nvoid loop() {}")]);
  assert.ok(!big.ok && /Global variables need 30\d\d bytes/.test(big.log), big.log);
  await assert.rejects(compiler.build("constructor", []), /no compiler/);
});

test("C, assembly and headers of one's own", async () => {
  const r = await compiler.build("uno", [
    ino(`#include "c.h"\nextern "C" uint8_t answer();\nvoid setup() { Serial.begin(115200); Serial.println(add(20, 2)); Serial.println(answer()); Serial.println(flag() ? "yes" : "no"); }\nvoid loop() {}`),
    { name: "c.h", text: "#pragma once\n#ifdef __cplusplus\nextern \"C\" {\n#endif\n#include <stdbool.h>\nint add(int a, int b);\nbool flag(void);\n#ifdef __cplusplus\n}\n#endif\n" },
    { name: "c.c", text: "#include \"c.h\"\n#include <Arduino.h>\n#include <stdlib.h>\nint add(int a, int b) { int *p = malloc(sizeof *p); *p = a + b; int n = *p; free(p); return n; }\nbool flag(void) { return true; }\n" },
    { name: "a.S", text: "#include <avr/io.h>\n#define N 42\n.global answer\nanswer:\n  ldi r24, N\n  clr r25\n  ret\n" },
  ]);
  assert.ok(r.ok, r.log);
  assert.equal(await run("uno", r.hex, 100), "22\r\n42\r\nyes\r\n");
});

/** A ZIP file of one's own making, deflated. */
function zip(files: Record<string, string>): Uint8Array {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(Buffer.from(text));
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(8, 8);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(at, 42);
    local.push(head, Buffer.from(name), data);
    central.push(entry, Buffer.from(name));
    at += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...local, ...central, end]));
}

test("a library of one's own, from a ZIP file", async () => {
  const lib = await readLibrary(zip({
    "Answer-main/library.properties": "name=Answer\nversion=1.2\nsentence=Says it.\n", "Answer-main/src/Answer.h": "int answer();\n", "Answer-main/src/Answer.cpp": "#include \"Answer.h\"\n#include \"in/n.h\"\nint answer() { return N; }\n",
    "Answer-main/src/in/n.h": "#define N 42\n", "Answer-main/examples/a/a.ino": "broken", "Answer-main/src/../../evil.h": "x", "Answer-main/README.md": "x",
  }));
  assert.deepEqual([lib.name, lib.version, lib.headers, [...lib.files.keys()].sort()], ["Answer", "1.2", ["Answer.h"], ["Answer.cpp", "Answer.h", "in/n.h"]]);
  const sketch = [ino("#include <Answer.h>\nvoid setup() { Serial.begin(115200); Serial.println(answer()); }\nvoid loop() {}")];
  const r = await compiler.build("uno", sketch, [lib]);
  assert.ok(r.ok, r.log);
  assert.equal(await run("uno", r.hex, 100), "42\r\n");
  // Changed: not the object from before.
  const changed = { ...lib, files: new Map(lib.files).set("in/n.h", new TextEncoder().encode("#define N 43\n")) };
  assert.equal(await run("uno", (await compiler.build("uno", sketch, [changed])).hex, 100), "43\r\n");
  const old = await readLibrary(zip({ "Old-1.0/Old.h": "", "Old-1.0/Old.cpp": "", "Old-1.0/extra/x.cpp": "" }));
  assert.deepEqual([old.name, [...old.files.keys()]], ["Old", ["Old.h", "Old.cpp"]]);
  await assert.rejects(readLibrary(new Uint8Array(100)), /not a ZIP/);
  await assert.rejects(readLibrary(zip({ "a.txt": "" })), /no Arduino library/);
  await assert.rejects(readLibrary(zip({ "a.h": "0".repeat(65 << 20) })), /too large/);
});

test("every library on offer compiles", async () => {
  for (const l of await compiler.libraries()) {
    const r = await compiler.build("uno", [ino(`${l.headers.slice(0, 1).map((h) => `#include <${h}>\n`).join("")}void setup() {}\nvoid loop() {}`)]);
    assert.ok(r.ok, `${l.name}: ${r.log}`);
  }
});

test("a buzzer: passive, switched at its other end, active", async () => {
  const r = await compiler.build("uno", [ino("void setup() { tone(8, 440); pinMode(9, OUTPUT); digitalWrite(9, HIGH); }\nvoid loop() {}")]);
  assert.ok(r.ok, r.log);
  const bz = (id: string, plus: string, minus: string, kind = "passive") => ({ part: { id, type: "buzzer", x: 0, y: 0, props: { kind } }, wires: [{ from: `board.${plus}`, to: `${id}.+` }, { from: `board.${minus}`, to: `${id}.-` }] });
  const all = [bz("a", "D8", "GND"), bz("b", "5V", "D8"), bz("c", "D9", "GND", "active"), bz("d", "D9", "GND")];
  const rig = await Rig.make("uno", new TextEncoder().encode(r.hex), { parts: all.map((x) => x.part), wires: all.flatMap((x) => x.wires) });
  rig.run(1000);
  const last = (id: string) => rig.all.findLast((u) => u.tones[id])?.tones[id].hz ?? 0;
  assert.ok(Math.abs(last("a") - 440) < 3 && Math.abs(last("b") - 440) < 3, `${last("a")} ${last("b")}`);
  assert.deepEqual([last("c"), last("d")], [2700, 0]);
  assert.match(rig.all.findLast((u) => u.warnings.d)?.warnings.d ?? "", /steady level/);
});
