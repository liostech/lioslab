// End-to-end hardware tests for ESP32 Cheap Yellow Display (ESP32-2432S028R)
// board and standalone ILI9341 + XPT2046 TFT Touch module.

import assert from "node:assert/strict";
import { test } from "node:test";
import { BOARDS } from "../src/boards.ts";
import { EventKind } from "../src/layout.ts";
import { CTRL_C, MICROPYTHON_RUNTIMES, PYTHON_TEMPLATES, RawPasteUploader } from "../src/micropython.ts";
import { file, Rig } from "./rig.ts";

async function bootAndRunPython(rig: Rig, uart: number, code: string) {
  const slice = rig.engine.clockHz / 1000;
  let out = "";
  let uploader: RawPasteUploader | null = null;
  const dec = new TextDecoder();

  const stepMs = (ms: number) => {
    for (let i = 0; i < ms; i++) {
      const end = rig.engine.cycles + slice;
      while (rig.engine.cycles < end) rig.engine.run(end - rig.engine.cycles);
      rig.bench.sync();
      const batch: number[] = [];
      for (const e of rig.engine.drainEvents()) {
        if (e.kind === EventKind.UartTx && e.a === uart) batch.push(e.data);
      }
      if (batch.length) {
        const u8 = new Uint8Array(batch);
        const swallowed = uploader ? uploader.feed(u8) : false;
        if (!swallowed) out += dec.decode(u8, { stream: true });
      }
    }
  };

  let interrupted = false;
  for (let i = 0; i < 120; i++) {
    stepMs(50);
    if (!interrupted && out.includes("corrupted")) {
      interrupted = true;
      rig.engine.uartReceive(uart, new Uint8Array([CTRL_C, CTRL_C]));
    }
    if (out.includes(">>>")) break;
  }
  assert.match(out, />>>/, "MicroPython must reach REPL prompt");

  out = "";
  uploader = new RawPasteUploader({ write: (d) => rig.engine.uartReceive(uart, d) }, code);
  uploader.start();
  let mode: string | null = null;
  void uploader.done.then((m) => { mode = m; });
  for (let i = 0; i < 2000 && !mode; i++) {
    stepMs(1);
    await Promise.resolve();
  }
  uploader = null;
  assert.equal(mode, "raw-paste", "Raw-Paste upload must succeed");

  return {
    stepMs,
    output: () => out,
  };
}

test("ESP32 Cheap Yellow Display (esp32cyd) runs MicroPython TFT + XPT2046 Touch + RGB + LDR", async () => {
  assert.ok(BOARDS.esp32cyd, "esp32cyd board must exist");
  const rt = MICROPYTHON_RUNTIMES.esp32cyd;
  assert.ok(rt, "esp32cyd MicroPython runtime must be registered");

  const rig = await Rig.make("esp32cyd", file(`runtimes/${rt.file}`), {});
  const sess = await bootAndRunPython(rig, rt.uart, PYTHON_TEMPLATES.esp32cyd);

  // Wait for CYD template to initialize ILI9341, draw rectangles, and print ready banner
  for (let i = 0; i < 80 && !sess.output().includes("CYD 2.8 ready"); i++) {
    sess.stepMs(50);
  }
  assert.match(sess.output(), /CYD 2\.8 ready/, `CYD should print ready message, got: ${sess.output()}`);

  // Verify ILI9341 screen is ON and RGB LED is glowing BLUE (active-LOW on IO17)
  let upd = rig.bench.takeUpdate();
  assert.equal(upd.shown["cyd-tft"]?.on, 1, "CYD TFT display must be lit (BL=IO21 HIGH + Display ON)");
  assert.equal(upd.shown["cyd-rgb"]?.b, 1, "CYD active-LOW RGB LED blue channel must be ON");
  assert.equal(upd.shown["cyd-rgb"]?.g, 0, "CYD active-LOW RGB LED green channel must be OFF before touch");

  // Simulate user clicking/touching the CYD screen at normalized (750, 250)
  rig.bench.setControl("cyd-tft", "tx", 750);
  rig.bench.setControl("cyd-tft", "ty", 250);
  rig.bench.setControl("cyd-tft", "touch", 1);
  for (let i = 0; i < 30 && !sess.output().includes("TOUCH "); i++) {
    sess.stepMs(25);
  }
  const m = sess.output().match(/TOUCH (\d+) (\d+)/);
  assert.ok(m, `CYD should read XPT2046 touch over SPI, got: ${sess.output()}`);
  const rx = Number(m[1]);
  const ry = Number(m[2]);
  // Expected: 200 + 0.75 * 3700 = 2975, 200 + 0.25 * 3700 = 1125
  assert.ok(Math.abs(rx - 2975) <= 20, `expected XPT2046 X ~2975, got ${rx}`);
  assert.ok(Math.abs(ry - 1125) <= 20, `expected XPT2046 Y ~1125, got ${ry}`);

  // RGB LED should have switched to GREEN on touch
  upd = rig.bench.takeUpdate();
  assert.equal(upd.shown["cyd-rgb"]?.g, 1, "CYD RGB green must light on touch");

  // Verify on-board LDR (IO34) responds to ambient light control
  rig.bench.setControl("cyd-ldr", "light", 90);
  sess.stepMs(10);
  const brightMv = rig.engine.pins()[34]?.millivolts ?? 9999;
  rig.bench.setControl("cyd-ldr", "light", 10);
  sess.stepMs(10);
  const darkMv = rig.engine.pins()[34]?.millivolts ?? 0;
  assert.ok(darkMv > brightMv + 2000, `CYD LDR voltage should rise in dark (bright=${brightMv}mV, dark=${darkMv}mV)`);
});

test("Standalone ili9341-touch module works on ESP32 DevKitC with XPT2046 touch", async () => {
  const rt = MICROPYTHON_RUNTIMES.esp32;
  const rig = await Rig.make("esp32", file(`runtimes/${rt.file}`), {
    parts: [{ id: "tft1", type: "ili9341-touch", x: 200, y: 20 }],
    wires: [
      { from: "board.3V3", to: "tft1.VCC" },
      { from: "board.GND", to: "tft1.GND" },
      { from: "board.IO15", to: "tft1.CS" },
      { from: "board.IO2", to: "tft1.DC" },
      { from: "board.IO13", to: "tft1.MOSI" },
      { from: "board.IO14", to: "tft1.SCK" },
      { from: "board.IO12", to: "tft1.MISO" },
      { from: "board.IO21", to: "tft1.LED" },
      { from: "board.IO25", to: "tft1.T_CLK" },
      { from: "board.IO33", to: "tft1.T_CS" },
      { from: "board.IO32", to: "tft1.T_DIN" },
      { from: "board.IO39", to: "tft1.T_DO" },
      { from: "board.IO36", to: "tft1.T_IRQ" },
    ],
  });

  const code = `
from machine import Pin, SoftSPI
import time
Pin(21, Pin.OUT, value=1)
tspi = SoftSPI(baudrate=1_000_000, sck=Pin(25), mosi=Pin(32), miso=Pin(39))
tcs = Pin(33, Pin.OUT, value=1)
tirq = Pin(36, Pin.IN)
print("READY")
while True:
    if tirq.value() == 0:
        buf = bytearray(3)
        tcs(0); tspi.write_readinto(bytes([0xD0, 0, 0]), buf); tcs(1)
        x = ((buf[1] << 8) | buf[2]) >> 3
        tcs(0); tspi.write_readinto(bytes([0xB0, 0, 0]), buf); tcs(1)
        z1 = ((buf[1] << 8) | buf[2]) >> 3
        print("MOD", x, z1)
        break
    time.sleep_ms(20)
`;
  const sess = await bootAndRunPython(rig, rt.uart, code);
  for (let i = 0; i < 40 && !sess.output().includes("READY"); i++) sess.stepMs(25);
  rig.bench.setControl("tft1", "tx", 500);
  rig.bench.setControl("tft1", "touch", 1);
  for (let i = 0; i < 40 && !sess.output().includes("MOD "); i++) sess.stepMs(25);
  const m = sess.output().match(/MOD (\d+) (\d+)/);
  assert.ok(m, `standalone ili9341-touch should report touch, got: ${sess.output()}`);
  assert.ok(Math.abs(Number(m[1]) - 2050) <= 20, `expected center X ~2050, got ${m[1]}`);
  assert.equal(Number(m[2]), 1200, "expected Z1 pressure = 1200 while touched");
});
