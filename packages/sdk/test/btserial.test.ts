// Serial over classic Bluetooth, with the ESP32's own stack (firmware/test/btserial).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Bluetooth } from "../src/bt.ts";
import { fcs } from "../src/classic.ts";
import { Rig } from "./rig.ts";

test("RFCOMM's check sequence", () => {
  assert.equal(fcs([0x03, 0x3f, 0x01]), 0x1c);
  assert.equal(fcs([0x03, 0x73, 0x01]), 0xd7);
});

test("esp32: the phone talks to the board's serial port", async () => {
  const rig = await Rig.make("esp32", new Uint8Array(readFileSync(new URL("fixtures/btserial-esp32.bin", import.meta.url))));
  const bt = new Bluetooth("esp32");
  rig.engine.bt = bt;
  rig.engine.reset();
  const serial = () => bt.status().serial!;
  const until = async (done: () => boolean, seconds: number) => {
    for (let i = 0; i < seconds * 100 && !done(); i++) {
      rig.run(10);
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(done(), `${rig.text}\n${JSON.stringify(serial())}\n${bt.status().log.join("\n")}`);
  };
  assert.throws(() => bt.serialPort().send([1]));
  await until(() => /ready/.test(rig.text) && serial().visible, 8);
  assert.equal(serial().name, "echo-box");
  for (let round = 1; round <= 2; round++) {
    bt.serialPort().connect();
    await until(() => serial().state === "connected", 12);
    assert.equal(serial().encrypted, true);
    await until(() => rig.text.split("open").length === round + 1, 2);
    bt.serialPort().send(new TextEncoder().encode("hello, board\n"));
    await until(() => serial().text.includes("HELLO, BOARD\n"), 4);
    // Many frames, as many at once as the library's buffer takes.
    for (let i = 0; i < 12; i++) {
      const block = `${i} ${"the quick brown fox ".repeat(20)}`;
      bt.serialPort().send(new TextEncoder().encode(block));
      await until(() => serial().text.endsWith(block.toUpperCase()), 4);
    }
    bt.serialPort().send([10]);
    await until(() => rig.text.includes(`line ${2 * round}`), 2);
    bt.serialPort().disconnect();
    await until(() => rig.text.split("close").length === round + 1 && serial().visible, 4);
  }
  // Known the second time.
  assert.equal(bt.status().log.filter((l) => /paired/.test(l)).length, 1);
});
