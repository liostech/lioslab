import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BOARDS, BOARD_LIST, CHIPS, CHIP_LIST, LIBRARY, PALETTE, PartTrial,
  chipOf, hydrateChip, parseFirmware, registerBoard, registerChip, registerPart,
  serializeChip, unregisterBoard, unregisterChip, unregisterPart,
  type BoardDef, type ChipDef, type PartDef,
} from "../src/index.ts";

test("custom CPU and custom Board can be registered, hydrated, and cleanly unregistered", () => {
  const customChip: ChipDef = {
    id: "test-rv32",
    name: "Test Custom RV32",
    family: "custom-rv32",
    engineFile: "custom-rv32.wasm",
    variant: 0,
    regs: ["x0", "ra", "sp", "pc"],
    pc: 3,
    sp: 2,
    flashBase: 0x2000_0000,
    binOffset: 0,
    vcc: 3300,
    elfMachine: 243,
    gdbArch: "riscv:rv32",
    uarts: ["UART0"],
    padPrefix: "IO",
    pad: (p) => `IO${p}`,
    bus: () => null,
    wordBytes: 4,
  };

  const customBoard: BoardDef = {
    id: "test-rv32-dev",
    name: "Test RV32 DevKit",
    chip: "test-rv32",
    width: 100,
    height: 100,
    svg: "<rect width='100' height='100'/>",
    pins: [{ name: "IO0", x: 10, y: 10, pad: 0, out: "left", kind: "io" }],
    fixed: [],
    serial: 0,
    demos: [],
    network: false,
  };

  try {
    // Built-ins are protected
    assert.throws(() => registerChip({ ...customChip, id: "rp2040" }), /built-in/);
    assert.equal(unregisterChip("rp2040"), false);
    assert.throws(() => registerBoard({ ...customBoard, id: "uno" }), /built-in/);
    assert.equal(unregisterBoard("uno"), false);

    registerChip(customChip);
    assert.equal(CHIPS["test-rv32"].custom, true);
    assert.ok(CHIP_LIST.some((c) => c.id === "test-rv32"));

    registerBoard(customBoard);
    assert.equal(BOARDS["test-rv32-dev"].custom, true);
    assert.equal(chipOf(BOARDS["test-rv32-dev"]).id, "test-rv32");
    assert.ok(BOARD_LIST.some((b) => b.id === "test-rv32-dev"));

    // Worker serialization roundtrip preserves custom chip metadata & pad naming
    const hydrated = hydrateChip(serializeChip(CHIPS["test-rv32"]));
    assert.equal(hydrated.id, "test-rv32");
    assert.equal(hydrated.elfMachine, 243);
    assert.equal(hydrated.pad(7), "IO7");

    // Firmware loader uses custom chip's flashBase & elfMachine dynamically
    const raw = parseFirmware(new Uint8Array([0x13, 0x00, 0x00, 0x00]), CHIPS["test-rv32"]);
    assert.equal(raw.format, "bin");
    assert.equal(raw.segments[0].address, 0);
  } finally {
    assert.equal(unregisterBoard("test-rv32-dev"), true);
    assert.equal(unregisterChip("test-rv32"), true);
    assert.equal(BOARDS["test-rv32-dev"], undefined);
    assert.equal(CHIPS["test-rv32"], undefined);
  }
});

test("custom Part can be registered via SDK registry and simulated in PartTrial", () => {
  const customPart: PartDef = {
    type: "test-inverter",
    name: "Test Inverter",
    category: "Custom",
    width: 40,
    height: 30,
    pins: [
      { name: "IN", x: 0, y: 15 },
      { name: "OUT", x: 40, y: 15 },
    ],
    svg: '<rect width="40" height="30"/>',
    logic: `
      const inp = part.pin("IN");
      const out = part.pin("OUT");
      const sync = () => out.drive(inp.read() ? 0 : 1);
      inp.onEdge(sync);
      sync();
    `,
  };

  try {
    assert.throws(() => registerPart({ ...customPart, type: "led" }), /built-in/);
    assert.equal(unregisterPart("led"), false);

    registerPart(customPart);
    assert.equal(LIBRARY["test-inverter"].custom, true);
    assert.ok(PALETTE.some((p) => p.type === "test-inverter"));

    const trial = new PartTrial(LIBRARY["test-inverter"]);
    trial.drive("IN", "low");
    trial.run(1000);
    assert.equal(trial.pin("OUT"), 5000);

    trial.drive("IN", "high");
    trial.run(1000);
    assert.equal(trial.pin("OUT"), 0);
  } finally {
    assert.equal(unregisterPart("test-inverter"), true);
    assert.equal(LIBRARY["test-inverter"], undefined);
    assert.ok(!PALETTE.some((p) => p.type === "test-inverter"));
  }
});
