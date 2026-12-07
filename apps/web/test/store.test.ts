import assert from "node:assert/strict";
import { test } from "node:test";

const kept = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => void kept.set(k, v),
};
const { Store, emptyProject, parseProject, safeParts } = await import("../src/store.ts");
const { parseFiles } = await import("../src/files.ts");
const { MULTI_BOARD_PRESETS } = await import("../src/multi-demos.ts");
const { BOARDS, LIBRARY, boardsOf, pinSpot } = await import("@lioslab/sdk");

test("project files: what is wrong is refused or left out", () => {
  for (const bad of [null, 1, "x", [], {}, { ...emptyProject("uno"), version: 3 }, { ...emptyProject("uno"), board: "constructor" }, { ...emptyProject("uno"), wires: 1 }]) {
    assert.throws(() => parseProject(bad), /not a lioslab project/, JSON.stringify(bad));
  }
  const p = parseProject({
    version: 1, board: "pico", boardPos: { x: "a" }, extra: 1, customParts: "no",
    parts: [{ id: "a", type: "led", x: 1, y: 2, rotate: "90", junk: 1 }, { id: "a", type: "led", x: 0, y: 0 }, { id: "b.c", type: "led", x: 0, y: 0 }, { id: "n", type: "led", x: NaN, y: 0 }, null],
    wires: [{ from: "a.A", to: "board.GP1", color: "red;x" }, { from: "a.K", to: "board.GND", color: "#f00" }, { from: 1, to: 2 }],
  });
  assert.deepEqual(p.parts, [{ id: "a", type: "led", x: 1, y: 2, rotate: 90, props: undefined }]);
  assert.deepEqual(p.wires.map((w) => w.color), [undefined, "#f00"]);
  assert.deepEqual([p.boardPos, p.customParts], [{ x: 320, y: 60 }, []]);
  assert.throws(() => parseProject({ ...emptyProject("uno"), customParts: [{ type: "UPPER" }] }), /type/);
});

test("the files of a sketch: what is wrong is refused", () => {
  const f = (...names: string[]) => names.map((name) => ({ name, text: "x\r\ny" }));
  assert.deepEqual(parseFiles(f("a.ino", "b.cpp"))[1], { name: "b.cpp", text: "x\ny" });
  assert.deepEqual(parseFiles(f("a.ino", "b/c.h"))[1], { name: "b/c.h", text: "x\ny" });
  for (const bad of [null, {}, [], f("a.h"), f("a.ino", "A.ino"), f("a.ino", "../b.h"), f("a.ino", "/b.h"), f("a.ino", "b//c.h"), f("a.ino", "b"), f("a.ino", ".h"), f("a.ino", "-o.h"), f("a.ino", "b\n.h"), [null], [{ name: "a.ino", text: 1 }], [{ name: "a.ino", text: "x".repeat(600_000) }]]) {
    assert.throws(() => parseFiles(bad), JSON.stringify(bad)?.slice(0, 60));
  }
});

test("editing, undo, redo, and what is kept", () => {
  const s = new Store();
  const seen: string[] = [];
  s.onChange((w) => seen.push(w));
  const a = s.addPart(LIBRARY.led, 1, 1);
  const b = s.addPart(LIBRARY.led, 2, 2);
  assert.deepEqual([a, b], ["led1", "led2"]);
  s.edit("circuit", (p) => p.wires.push({ from: "led1.A", to: "led2.A" }, { from: "led2.K", to: "board.GND" }));
  s.removePart("led1");
  assert.deepEqual(s.project.wires.map((w) => w.from), ["led2.K"]);
  s.undo();
  assert.equal(s.project.wires.length, 2);
  s.redo();
  assert.equal(s.project.parts.length, 1);
  s.undo();
  s.replace(emptyProject("pico"));
  s.undo();
  assert.deepEqual([s.project.board, s.project.parts.length, seen.at(-1)], ["uno", 2, "board"]);
  const again = new Store();
  assert.deepEqual(again.project.parts.map((p) => p.id), ["led1", "led2"]);
  kept.set("lioslab.sketch.uno", "old");
  assert.deepEqual(again.files("uno"), [{ name: "sketch.ino", text: "old" }]);
  s.saveFiles("uno", [{ name: "sketch.ino", text: "a" }, { name: "b.h", text: "b" }]);
  assert.deepEqual(again.files("uno")!.map((f) => f.text), ["a", "b"]);
  assert.equal(s.files("pico"), null);
  assert.equal(s.def("constructor"), undefined);
});

test("the person's own parts", () => {
  const s = new Store();
  const def = (pins: string[]) => ({ type: "mine", name: "Mine", category: "Custom", width: 10, height: 10, svg: "", custom: true, pins: pins.map((name) => ({ name, x: 0, y: 0 })) });
  s.saveUserPart(def(["A", "B"]));
  const id = s.addPart(s.def("mine")!, 0, 0);
  s.edit("circuit", (p) => p.wires.push({ from: `${id}.A`, to: "board.D2" }, { from: `${id}.B`, to: "board.D3" }));
  // B is gone, and the wire on it.
  s.saveUserPart(def(["A"]));
  assert.ok(s.project.wires.some((w) => w.from === `${id}.A`) && !s.project.wires.some((w) => w.from === `${id}.B`));
  assert.equal(s.project.customParts[0].pins.length, 1);
  assert.equal(new Store().userParts.length, 1);
  s.deleteUserPart("mine");
  // Still in the project that uses it.
  assert.ok(s.def("mine"));
  s.removePart(id);
  assert.equal(s.def("mine"), undefined);
  kept.set("lioslab.project", "{");
  kept.set("lioslab.parts", "nonsense");
  const warn = console.warn;
  console.warn = () => {};
  assert.deepEqual([new Store().project.board, new Store().userParts.length], ["uno", 0]);
  console.warn = warn;
});

test("a chip of a selection: wires that leave are its pins, one per supply", () => {
  const store = new Store(false, { ...emptyProject("uno"), parts: [
    { id: "r1", type: "resistor", x: 0, y: 0 }, { id: "q1", type: "transistor", x: 60, y: 0 }, { id: "r2", type: "resistor", x: 120, y: 0 }, { id: "led", type: "led", x: 300, y: 0 },
  ], wires: [
    { from: "board.D3", to: "r1.1" }, { from: "r1.2", to: "q1.B" }, { from: "q1.E", to: "board.GND" }, { from: "r2.2", to: "board.GND" },
    { from: "q1.C", to: "led.K" }, { from: "r2.1", to: "board.D4" },
  ] });
  const pins = store.icPins(["r1", "q1", "r2"]);
  assert.deepEqual(pins.map((p) => [p.name, p.kind ?? "", p.outer.join()]), [["1", "", "board.D3"], ["GND", "gnd", "board.GND"], ["C", "", "led.K"], ["r2_1", "", "board.D4"]]);
  const id = store.combine(["r1", "q1", "r2"], "AMP 2T", { package: { kind: "DIP", pins: 4 }, pins: pins.map((p, i) => ({ terminal: p.terminal, name: p.name, kind: p.kind, no: i + 1 })) });
  const def = store.def(store.project.parts.find((p) => p.id === id)!.type)!;
  assert.equal(def.type, "ic-amp-2t");
  assert.deepEqual(def.pins.map((p) => [p.no, p.name, p.x, p.y]), [[1, "1", 10, 30], [2, "GND", 20, 30], [3, "C", 20, 0], [4, "r2_1", 10, 0]]);
  // Both wires to GND go through the one pin.
  assert.ok(def.circuit!.wires.some((w) => w.from === "self.GND" && w.to === "r2.2"));
  assert.deepEqual(store.project.wires.filter((w) => w.from.startsWith(`${id}.`)).map((w) => w.from).sort(), [`${id}.1`, `${id}.C`, `${id}.GND`, `${id}.r2_1`]);
});

test("chips from elsewhere: no code, and only drawings made from data", () => {
  const chip = { type: "ic-x", name: "X", package: { kind: "DIP", pins: 4 }, svg: "<script>alert(1)</script>", pins: [{ name: "A", no: 1 }], circuit: { parts: [{ id: "r", type: "resistor", x: 0, y: 0 }], wires: [] } };
  const odd = { type: "box", name: "Box", width: 20, height: 20, svg: '<image href="x" onerror="alert(1)"/>', pins: [{ name: "A", x: 0, y: 0 }], circuit: { parts: [], wires: [] } };
  const [a, b] = safeParts([chip, odd, { ...chip, type: "ic-y", logic: "while(1);" }, { type: "led" }]);
  assert.doesNotMatch(a.svg + b.svg, /script|onerror/);
  assert.match(b.svg, /^<rect/);
  assert.equal(safeParts([chip, odd]).length, 2);
  assert.equal(safeParts([{ ...chip, logic: "1" }]).length, 0);
});

test("multi-board projects: add, remove, switch, undo/redo, and cap", () => {
  const s = new Store(false, emptyProject("esp32"));
  assert.equal(s.boards().length, 1);
  assert.equal(s.fileKey("board", "esp32"), "esp32");

  const b2 = s.addBoard("uno");
  const b3 = s.addBoard("pico");
  const b4 = s.addBoard("esp32c3");
  const b5 = s.addBoard("uno");
  assert.deepEqual([b2?.id, b3?.id, b4?.id, b5], ["board2", "board3", "board4", null]);
  assert.equal(s.project.version, 2);
  assert.equal(s.boards().length, 4);
  assert.equal(s.fileKey("board2", "uno"), "board2.uno");

  s.edit("circuit", (p) => p.wires.push({ from: "board.2", to: "board2.D0" }));
  s.removeBoard("board2");
  assert.equal(s.boards().length, 3);
  assert.equal(s.project.wires.length, 0);

  s.undo();
  assert.equal(s.boards().length, 4);
  assert.equal(s.project.wires.length, 1);

  s.setBoardType("board3", "bluepill");
  assert.equal(s.boards().find((b) => b.id === "board3")?.board, "bluepill");

  const parsed = parseProject(JSON.parse(JSON.stringify(s.project)));
  assert.equal(parsed.version, 2);
  assert.equal(parsed.boards?.length, 4);
});

test("multi-board presets: valid v2 projects, wires, and sketch files", () => {
  assert.ok(MULTI_BOARD_PRESETS.length >= 3);
  for (const preset of MULTI_BOARD_PRESETS) {
    const p = parseProject(JSON.parse(JSON.stringify(preset.project)));
    assert.equal(p.version, 2, preset.id);
    assert.ok((p.boards?.length ?? 0) >= 2, preset.id);
    const boardPins = new Map(p.boards!.map((b) => [b.id, new Set(BOARDS[b.board].pins.map((x) => x.name))]));
    const partPins = new Map(p.parts.map((x) => [x.id, new Set(LIBRARY[x.type].pins.map((pin) => pin.name))]));
    for (const w of p.wires) {
      for (const end of [w.from, w.to]) {
        const dot = end.indexOf(".");
        const [id, pin] = [end.slice(0, dot), end.slice(dot + 1)];
        const set = boardPins.get(id) ?? partPins.get(id);
        assert.ok(set?.has(pin), `${preset.id}: invalid terminal ${end}`);
      }
    }
    for (const b of p.boards!) {
      const files = parseFiles(preset.filesByBoard[b.id]);
      assert.ok(files.length >= 1, `${preset.id}:${b.id}`);
    }
  }
});

test("board rotation: persists in v1 and v2, survives undo/redo, and rotates pin coordinates", () => {
  const s = new Store(false, emptyProject("esp32cyd"));
  s.edit("layout", (p) => {
    p.boardPos = { x: 100, y: 50, rotate: 90 };
  });
  assert.equal(boardsOf(s.project)[0].rotate, 90);
  const parsedV1 = parseProject(JSON.parse(JSON.stringify(s.project)));
  assert.equal(parsedV1.boardPos?.rotate, 90);
  assert.equal(boardsOf(parsedV1)[0].rotate, 90);

  // Pin coordinate rotates 90° clockwise around board center
  const cyd = BOARDS.esp32cyd;
  const p0 = cyd.pins[0];
  const rotatedPin = pinSpot(boardsOf(parsedV1)[0], cyd, p0);
  const cx = cyd.width / 2;
  const cy = cyd.height / 2;
  assert.equal(rotatedPin.x, Math.round((100 + cx - (p0.y - cy)) * 1000) / 1000);
  assert.equal(rotatedPin.y, Math.round((50 + cy + (p0.x - cx)) * 1000) / 1000);

  // Adding a second board preserves board 1 rotation and allows independent rotation on board 2
  const b2 = s.addBoard("uno");
  assert.ok(b2);
  assert.equal(s.boards()[0].rotate, 90);
  s.edit("layout", (p) => {
    p.boards!.find((b) => b.id === "board2")!.rotate = 270;
  });
  const parsedV2 = parseProject(JSON.parse(JSON.stringify(s.project)));
  assert.equal(parsedV2.version, 2);
  assert.equal(parsedV2.boards?.find((b) => b.id === "board")?.rotate, 90);
  assert.equal(parsedV2.boards?.find((b) => b.id === "board2")?.rotate, 270);

  // Removing board 2 back to v1 keeps board 1 rotation
  s.removeBoard("board2");
  assert.equal(s.project.version, 1);
  assert.equal(s.project.boardPos?.rotate, 90);

  // Undo restores v2 with both rotations
  s.undo();
  assert.equal(s.project.version, 2);
  assert.equal(s.boards().find((b) => b.id === "board2")?.rotate, 270);
});
