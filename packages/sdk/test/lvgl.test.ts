// End-to-end tests for MicroPython + LVGL 9.4 across ALL LiosLab graphical displays:
// ESP32 CYD (ILI9341 + XPT2046 Touch), ST7789, ST7735, SSD1306, SH1106, Nokia 5110 (PCD8544),
// plus ESP32-C3 & ESP32-S3 LVGL verification.

import assert from "node:assert/strict";
import { test } from "node:test";
import { EventKind } from "../src/layout.ts";
import { MICROPYTHON_CATALOG } from "../src/micropython-libs.ts";
import { bundlePythonModules, CTRL_C, MICROPYTHON_RUNTIMES, RawPasteUploader } from "../src/micropython.ts";
import { file, Rig } from "./rig.ts";

async function runLvgl(rig: Rig, uart: number, code: string) {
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
  for (let i = 0; i < 160; i++) {
    stepMs(50);
    if (!interrupted && out.includes("corrupted")) {
      interrupted = true;
      rig.engine.uartReceive(uart, new Uint8Array([CTRL_C, CTRL_C]));
    }
    if (out.includes(">>>")) break;
  }
  assert.match(out, />>>/, "MicroPython+LVGL must reach REPL");
  out = "";
  const full = bundlePythonModules([], "main.py", code, MICROPYTHON_CATALOG);
  uploader = new RawPasteUploader({ write: (d) => rig.engine.uartReceive(uart, d) }, full);
  uploader.start();
  let mode: string | null = null;
  void uploader.done.then((m) => { mode = m; });
  for (let i = 0; i < 4000 && !mode; i++) {
    stepMs(1);
    await Promise.resolve();
  }
  uploader = null;
  assert.equal(mode, "raw-paste");
  return { stepMs, output: () => out };
}

test("LVGL 9.4 renders widgets on ESP32 CYD (hardware SPI ILI9341) and clicks button via XPT2046 touch", async () => {
  const rt = MICROPYTHON_RUNTIMES.esp32cyd;
  const rig = await Rig.make("esp32cyd", file(`runtimes/${rt.file}`), {});
  const sess = await runLvgl(rig, rt.uart, `
import lvgl as lv, time
import lvgl_display

disp, indev = lvgl_display.cyd()
scr = lv.screen_active()
scr.set_style_bg_color(lv.color_hex(0x0f172a), 0)
btn = lv.button(scr)
btn.set_size(180, 64)
btn.center()
lbl = lv.label(btn)
lbl.set_text("LIOSLAB LVGL")
lbl.center()

clicks = [0]
def on_click(e):
    clicks[0] += 1
    print("LV_CLICKED", clicks[0])

btn.add_event_cb(on_click, lv.EVENT.CLICKED, None)
lvgl_display.step(30)
print("CYD_LV_OK", lv.version_major(), lv.version_minor())

while True:
    lvgl_display.step(20)
    time.sleep_ms(20)
`);

  for (let i = 0; i < 80 && !sess.output().includes("CYD_LV_OK"); i++) sess.stepMs(25);
  assert.match(sess.output(), /CYD_LV_OK 9 4/, `CYD LVGL render output: ${sess.output()}`);
  const upd = rig.bench.takeUpdate();
  assert.equal(upd.shown["cyd-tft"]?.on, 1, "CYD TFT must be ON");
  assert.ok(Number(upd.shown["cyd-tft"]?.lit ?? 0) > 10000, `CYD TFT must have rendered LVGL pixels, got lit=${upd.shown["cyd-tft"]?.lit}`);

  // Tap and release center of screen where the LVGL button sits -> must fire LV_CLICKED 1!
  rig.bench.setControl("cyd-tft", "tx", 500);
  rig.bench.setControl("cyd-tft", "ty", 500);
  rig.bench.setControl("cyd-tft", "touch", 1);
  for (let i = 0; i < 6; i++) sess.stepMs(25);
  rig.bench.setControl("cyd-tft", "touch", 0);
  for (let i = 0; i < 12 && !sess.output().includes("LV_CLICKED"); i++) sess.stepMs(25);
  assert.match(sess.output(), /LV_CLICKED 1/, `Tapping LVGL button should fire CLICKED callback, got: ${sess.output()}`);
});

test("LVGL 9.4 renders onto ST7789 (240x240) and ST7735 (128x160) SPI TFT displays", async () => {
  const rt = MICROPYTHON_RUNTIMES.esp32;
  const rig = await Rig.make("esp32", file(`runtimes/${rt.file}`), {
    parts: [
      { id: "t89", type: "st7789", x: 180, y: 20 },
      { id: "t35", type: "st7735", x: 320, y: 20 },
    ],
    wires: [
      { from: "board.3V3", to: "t89.VCC" }, { from: "board.GND", to: "t89.GND" },
      { from: "board.IO18", to: "t89.SCK" }, { from: "board.IO23", to: "t89.SDA" },
      { from: "board.IO2", to: "t89.DC" }, { from: "board.IO4", to: "t89.RST" },
      { from: "board.IO5", to: "t89.CS" }, { from: "board.3V3", to: "t89.BL" },
      { from: "board.3V3", to: "t35.VCC" }, { from: "board.GND", to: "t35.GND" },
      { from: "board.IO18", to: "t35.SCK" }, { from: "board.IO23", to: "t35.SDA" },
      { from: "board.IO2", to: "t35.DC" }, { from: "board.IO4", to: "t35.RST" },
      { from: "board.IO15", to: "t35.CS" }, { from: "board.3V3", to: "t35.BL" },
    ],
  });

  const sess = await runLvgl(rig, rt.uart, `
import lvgl as lv
from machine import Pin, SPI
import lvgl_display

spi = SPI(1, baudrate=20000000, sck=Pin(18), mosi=Pin(23), miso=Pin(19))
Pin(5, Pin.OUT, value=1)
Pin(15, Pin.OUT, value=1)

d1 = lvgl_display.st7789(spi, dc=Pin(2), cs=Pin(5), rst=Pin(4), width=240, height=240)
d1.set_default()
lv.screen_active().set_style_bg_color(lv.color_hex(0x2563eb), 0)
lbl1 = lv.label(lv.screen_active()); lbl1.set_text("ST7789"); lbl1.center()
lvgl_display.step(30)

d2 = lvgl_display.st7735(spi, dc=Pin(2), cs=Pin(15), width=128, height=160)
d2.set_default()
lv.screen_active().set_style_bg_color(lv.color_hex(0x16a34a), 0)
lbl2 = lv.label(lv.screen_active()); lbl2.set_text("ST7735"); lbl2.center()
lvgl_display.step(30)
print("TFTS_OK")
`);

  for (let i = 0; i < 80 && !sess.output().includes("TFTS_OK"); i++) sess.stepMs(25);
  assert.match(sess.output(), /TFTS_OK/, `TFT LVGL output: ${sess.output()}`);
  const upd = rig.bench.takeUpdate();
  assert.equal(upd.shown.t89?.on, 1, "ST7789 must be ON");
  assert.ok(Number(upd.shown.t89?.lit ?? 0) > 1000, "ST7789 must have LVGL pixels");
  assert.equal(upd.shown.t35?.on, 1, "ST7735 must be ON");
  assert.ok(Number(upd.shown.t35?.lit ?? 0) > 1000, "ST7735 must have LVGL pixels");
});

test("LVGL 9.4 renders onto SSD1306, SH1106 (I2C OLEDs), and Nokia 5110 (PCD8544 SPI)", async () => {
  const rt = MICROPYTHON_RUNTIMES.esp32;
  const rig = await Rig.make("esp32", file(`runtimes/${rt.file}`), {
    parts: [
      { id: "o1", type: "ssd1306", x: 180, y: 20, props: { address: "0x3C" } },
      { id: "o2", type: "sh1106", x: 300, y: 20, props: { address: "0x3D" } },
      { id: "n5", type: "pcd8544", x: 180, y: 150 },
    ],
    wires: [
      { from: "board.3V3", to: "o1.VCC" }, { from: "board.GND", to: "o1.GND" },
      { from: "board.IO21", to: "o1.SDA" }, { from: "board.IO22", to: "o1.SCL" },
      { from: "board.3V3", to: "o2.VCC" }, { from: "board.GND", to: "o2.GND" },
      { from: "board.IO21", to: "o2.SDA" }, { from: "board.IO22", to: "o2.SCL" },
      { from: "board.3V3", to: "n5.VCC" }, { from: "board.GND", to: "n5.GND" },
      { from: "board.IO18", to: "n5.CLK" }, { from: "board.IO23", to: "n5.DIN" },
      { from: "board.IO2", to: "n5.DC" }, { from: "board.IO5", to: "n5.CE" },
      { from: "board.IO4", to: "n5.RST" }, { from: "board.3V3", to: "n5.LIGHT" },
    ],
  });

  const sess = await runLvgl(rig, rt.uart, `
import lvgl as lv
from machine import Pin, I2C, SPI
import lvgl_display

i2c = I2C(0, scl=Pin(22), sda=Pin(21))
d1 = lvgl_display.ssd1306(i2c, addr=0x3C)
d1.set_default()
lv.screen_active().set_style_bg_color(lv.color_hex(0x000000), 0)
b1 = lv.bar(lv.screen_active()); b1.set_size(100, 14); b1.center(); b1.set_value(75, False)
lvgl_display.step(30)

d2 = lvgl_display.sh1106(i2c, addr=0x3D)
d2.set_default()
lv.screen_active().set_style_bg_color(lv.color_hex(0x000000), 0)
b2 = lv.bar(lv.screen_active()); b2.set_size(100, 14); b2.center(); b2.set_value(60, False)
lvgl_display.step(30)

spi = SPI(1, baudrate=4000000, sck=Pin(18), mosi=Pin(23), miso=Pin(19))
d3 = lvgl_display.pcd8544(spi, dc=Pin(2), cs=Pin(5), rst=Pin(4))
d3.set_default()
lv.screen_active().set_style_bg_color(lv.color_hex(0x000000), 0)
b3 = lv.bar(lv.screen_active()); b3.set_size(64, 12); b3.center(); b3.set_value(80, False)
lvgl_display.step(30)
print("MONO_OK")
`);

  for (let i = 0; i < 100 && !sess.output().includes("MONO_OK"); i++) sess.stepMs(25);
  assert.match(sess.output(), /MONO_OK/, `Mono LVGL output: ${sess.output()}`);
  const upd = rig.bench.takeUpdate();
  assert.equal(upd.shown.o1?.on, 1, "SSD1306 must be ON");
  assert.ok(Number(upd.shown.o1?.lit ?? 0) > 100, `SSD1306 must have LVGL pixels, got ${upd.shown.o1?.lit}`);
  assert.equal(upd.shown.o2?.on, 1, "SH1106 must be ON");
  assert.ok(Number(upd.shown.o2?.lit ?? 0) > 100, `SH1106 must have LVGL pixels, got ${upd.shown.o2?.lit}`);
  assert.equal(upd.shown.n5?.on, 1, "PCD8544 Nokia 5110 must be ON");
  assert.ok(Number(upd.shown.n5?.lit ?? 0) > 50, `PCD8544 must have LVGL pixels, got ${upd.shown.n5?.lit}`);
});

for (const boardId of ["esp32c3", "esp32s3"] as const) {
  test(`LVGL 9.4 is built-in and functional on ${boardId}`, async () => {
    const rt = MICROPYTHON_RUNTIMES[boardId];
    const rig = await Rig.make(boardId, file(`runtimes/${rt.file}`), {});
    const sess = await runLvgl(rig, rt.uart, `
import lvgl as lv
lv.init()
print("LV_OK", lv.version_major(), lv.version_minor())
`);
    for (let i = 0; i < 40 && !sess.output().includes("LV_OK"); i++) sess.stepMs(25);
    assert.match(sess.output(), /LV_OK 9 4/, `${boardId} LVGL output: ${sess.output()}`);
  });
}
