// Boots Linux from an SD card image on the Raspberry Pi 3. The image is not in
// the repository: LIOSLAB_LINUX=<alpine-rpi image> npm test. See the README.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Bluetooth } from "../src/bt.ts";
import { bytesCard } from "../src/card.ts";
import { CHIPS } from "../src/chips.ts";
import { Engine } from "../src/engine.ts";
import { KEYBOARD, Keys, MOUSE, mouseReports } from "../src/keys.ts";
import { EventKind } from "../src/layout.ts";
import { Net } from "../src/net.ts";
import { file } from "./rig.ts";

const image = process.env.LIOSLAB_LINUX;

test("Raspberry Pi 3: Linux boots, logs in, sees four cores, the network, a keyboard and a mouse", { skip: image ? false : "set LIOSLAB_LINUX" }, async () => {
  const e = await Engine.instantiate(file("engines/bcm.wasm"), CHIPS.bcm2837, {});
  e.net = new Net();
  e.bt = new Bluetooth("bcm");
  e.insertCard(bytesCard(new Uint8Array(readFileSync(image!))));
  let text = "";
  const until = async (re: RegExp, seconds: number) => {
    for (let i = 0; i < seconds * 100 && !re.test(text); i++) {
      e.run(e.clockHz / 100);
      for (const ev of e.drainEvents()) if (ev.kind === EventKind.UartTx) text += String.fromCharCode(ev.data);
      if (i % 50 === 0) await new Promise((r) => setImmediate(r));
    }
    assert.match(text, re, text.slice(-2000));
  };
  const type = (s: string) => {
    text = "";
    e.uartReceive(1, new TextEncoder().encode(`${s}\n`));
  };
  await until(/login: $/, 120);
  type("root");
  await until(/# (\x1b\[6n)?$/, 30);
  type("nproc; ip link set eth0 up; sleep 1; udhcpc -i eth0 -n -q; wget -qO- http://demo.local.test/; echo DO''NE");
  await until(/DONE/, 60);
  assert.match(text, /^4\r?$/m);
  assert.match(text, /hello from the lab/);

  // The console on the display.
  const keys = new Keys();
  const press = (...codes: string[]) => {
    for (const c of codes) {
      for (const down of [true, false]) e.uartReceive(KEYBOARD, keys.set(c, down)!);
      for (let i = 0; i < 10; i++) e.run(e.clockHz / 100);
    }
  };
  const line = (s: string) => press(...[...s].map((c) => (c === " " ? "Space" : `Key${c.toUpperCase()}`)), "Enter");
  line("root");
  await until(/nothing/, 3).catch(() => {});
  line("touch typed");
  type("sleep 1; ls -1 --color=never; echo DO''NE");
  await until(/DONE/, 20);
  assert.match(text, /^typed/m);

  type("dd bs=3 count=2 if=/dev/input/mice 2>/dev/null | hexdump -C & sleep 1; echo RE''ADY");
  await until(/READY/, 10);
  e.uartReceive(MOUSE, mouseReports(1, 5, 6));
  await until(/nothing/, 1).catch(() => {});
  e.uartReceive(MOUSE, mouseReports(0, 0, 0));
  await until(/29 05 fa .*08 00 00/, 10);
});
