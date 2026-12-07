// Bluetooth pairing with the stacks of real chips: Bluedroid on the ESP32,
// NimBLE on the C3 (firmware/test/pair).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Bluetooth } from "../src/bt.ts";
import { Prop } from "../src/gatt.ts";
import { c1, s1 } from "../src/smp.ts";
import { Rig } from "./rig.ts";

const hex = (s: string) => Array.from(Buffer.from(s, "hex"));

test("the functions, with the specification's samples", () => {
  const zero = new Array(16).fill(0);
  assert.deepEqual(
    c1(zero, hex("5783D52156AD6F0E6388274EC6702EE0"), hex("07071000000101").reverse(), hex("05000800000302").reverse(),
      { type: 1, bytes: hex("A1A2A3A4A5A6") }, { type: 0, bytes: hex("B1B2B3B4B5B6") }),
    hex("1e1e3fef878988ead2a74dc5bef13b86"));
  assert.deepEqual(s1(zero, hex("000F0E0D0C0B0A091122334455667788"), hex("010203040506070899AABBCCDDEEFF00")), hex("9a1fe1f0e8b0f49b5b4216ae796da062"));
});

for (const id of ["esp32", "esp32c3"]) {
  test(`${id}: pairs as a server, with a passkey, and as a client`, async () => {
    const rig = await Rig.make(id, new Uint8Array(readFileSync(new URL(`fixtures/pair-${id}.bin`, import.meta.url))));
    const bt = new Bluetooth("esp");
    rig.engine.bt = bt;
    rig.engine.reset();
    let served = "";
    bt.addDevice({ id: "safe", name: "safe", services: [{ uuid: "1234", chars: [{ uuid: "5678", props: Prop.Read, secure: true, read: () => hex("6f70656e") }] }] });
    const until = async (done: () => boolean, seconds: number) => {
      for (let i = 0; i < seconds * 100 && !done(); i++) {
        rig.run(10);
        await new Promise((r) => setImmediate(r));
      }
      assert.ok(done(), `${served} ${rig.text}\n${bt.status().log.join("\n")}`);
    };
    const connect = async () => {
      await until(() => bt.status().advertising !== null, 8);
      bt.connectPhone();
      await until(() => bt.status().services.some((s) => s.uuid === "1234"), 5);
    };
    const value = () => bt.status().services.flatMap((s) => s.chars).find((c) => c.uuid === "5678")!;
    const read = () => bt.phoneClient().read(value().handle).then(() => (served = String.fromCharCode(...value().value!)), (e: Error) => (served = e.message));

    await connect();
    void read();
    await until(() => bt.status().passkey === "", 3);
    bt.enterPasskey(111111);
    await until(() => served !== "", 3);
    assert.match(served, /did not succeed/);
    assert.match(bt.status().log.join(), /passkey is wrong/);
    served = "";
    // Bluedroid does not pair twice on one connection.
    bt.disconnectPhone();
    await connect();
    void read();
    await until(() => bt.status().passkey === "", 3);
    bt.enterPasskey(246813);
    await until(() => served !== "", 3);
    assert.equal(served, "secret");
    assert.equal(bt.status().encrypted, true);
    assert.match(rig.text, /auth 1/);

    // They know each other now.
    bt.disconnectPhone();
    await until(() => bt.status().advertising !== null, 3);
    served = "";
    await connect();
    void read();
    await until(() => served !== "", 3);
    assert.equal(served, "secret");
    assert.equal(bt.status().encrypted, true);

    // The board forgets the phone with its flash.
    bt.disconnectPhone();
    await until(() => bt.status().advertising !== null, 3);

    rig.engine.uartReceive(rig.serial, new TextEncoder().encode("c"));
    await until(() => /value open/.test(rig.text), 10);
    assert.match(bt.status().log.join(), /safe: the connection is encrypted/);
  });
}
