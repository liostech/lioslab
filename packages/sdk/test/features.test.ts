// End-to-end tests for MicroPython Library Manager, CYD SD+Speaker, new IoT/Radio/CAN parts,
// wire waypoints, and Signals protocol decoders (I2C, SPI, UART).

import assert from "node:assert/strict";
import { test } from "node:test";
import { BOARDS } from "../src/boards.ts";
import { CHIPS } from "../src/chips.ts";
import { Engine } from "../src/engine.ts";
import { detectEspFlashSize } from "../src/firmware.ts";
import { EventKind, Region } from "../src/layout.ts";
import { MICROPYTHON_CATALOG } from "../src/micropython-libs.ts";
import { bundlePythonModules, CTRL_C, MICROPYTHON_RUNTIMES, RawPasteUploader } from "../src/micropython.ts";
import { checkedWires } from "../src/parts.ts";
import { decodeI2c, decodeSpi, decodeUart, type LogicTrace } from "../src/protocol-decode.ts";
import { file, Rig } from "./rig.ts";

async function runPython(rig: Rig, uart: number, code: string) {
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
  assert.match(out, />>>/);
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

test("bundlePythonModules tree-shakes catalog libraries, resolves nested packages and transitive deps", () => {
  const simple = bundlePythonModules([], "main.py", "print(1)\n", MICROPYTHON_CATALOG);
  assert.equal(simple, "print(1)\n", "unused catalog libraries must not be bundled");

  const mqtt = bundlePythonModules([], "main.py", "from umqtt.simple import MQTTClient\n", MICROPYTHON_CATALOG);
  assert.match(mqtt, /"umqtt"/);
  assert.match(mqtt, /"umqtt\.simple"/);
  assert.doesNotMatch(mqtt, /"ssd1306"/);

  const st = bundlePythonModules([], "main.py", "from st7789 import ST7789\n", MICROPYTHON_CATALOG);
  assert.match(st, /"ili9341"/, "transitive dependency ili9341 must be included for st7789");
  assert.match(st, /"st7789"/);
});

test("ESP32 CYD MicroPython uses ili9341 + xpt2046 libraries and plays tone on on-board speaker IO26", async () => {
  const fixedIds = BOARDS.esp32cyd.fixed.map((f) => f.part.id);
  assert.ok(fixedIds.includes("cyd-sd"), "CYD must have on-board microSD slot");
  assert.ok(fixedIds.includes("cyd-spk"), "CYD must have on-board speaker on IO26");

  const rt = MICROPYTHON_RUNTIMES.esp32cyd;
  const rig = await Rig.make("esp32cyd", file(`runtimes/${rt.file}`), {});
  const sess = await runPython(rig, rt.uart, `
from machine import Pin, SPI, SoftSPI, PWM
import time
from ili9341 import Display, color565
from xpt2046 import Touch

spi = SPI(1, baudrate=20000000, sck=Pin(14), mosi=Pin(13), miso=Pin(12))
tft = Display(spi, dc=Pin(2), cs=Pin(15), bl=Pin(21))
tft.fill_rect(0, 0, 40, 20, color565(255, 0, 0))
tspi = SoftSPI(baudrate=1000000, sck=Pin(25), mosi=Pin(32), miso=Pin(39))
touch = Touch(tspi, cs=Pin(33), int_pin=Pin(36))
spk = PWM(Pin(26), freq=880, duty_u16=32768)
print("LIB_OK")
while True:
    pt = touch.get_touch()
    if pt:
        print("PT", pt[0], pt[1])
    time.sleep_ms(20)
`);
  for (let i = 0; i < 60 && !sess.output().includes("LIB_OK"); i++) sess.stepMs(25);
  assert.match(sess.output(), /LIB_OK/);

  // Speaker on IO26 should report ~880 Hz
  sess.stepMs(30);
  const upd = rig.bench.takeUpdate();
  const spkHz = Number(upd.shown["cyd-spk"]?.hz ?? 0);
  assert.ok(Math.abs(spkHz - 880) <= 30, `expected CYD speaker ~880 Hz, got ${spkHz}`);

  // Touch should return scaled (x, y) pixel coordinates via xpt2046 library
  rig.bench.setControl("cyd-tft", "tx", 500);
  rig.bench.setControl("cyd-tft", "ty", 500);
  rig.bench.setControl("cyd-tft", "touch", 1);
  for (let i = 0; i < 30 && !sess.output().includes("PT "); i++) sess.stepMs(20);
  const m = sess.output().match(/PT (\d+) (\d+)/);
  assert.ok(m, `expected PT x y output, got: ${sess.output()}`);
  assert.ok(Math.abs(Number(m[1]) - 160) <= 8);
  assert.ok(Math.abs(Number(m[2]) - 120) <= 8);
});

test("New I2C sensors MAX30102 and VL53L0X work end-to-end with MicroPython library drivers", async () => {
  const rt = MICROPYTHON_RUNTIMES.esp32;
  const rig = await Rig.make("esp32", file(`runtimes/${rt.file}`), {
    parts: [
      { id: "ox1", type: "max30102", x: 200, y: 20 },
      { id: "tof1", type: "vl53l0x", x: 200, y: 120 },
    ],
    wires: [
      { from: "board.3V3", to: "ox1.VIN" },
      { from: "board.GND", to: "ox1.GND" },
      { from: "board.IO21", to: "ox1.SDA" },
      { from: "board.IO22", to: "ox1.SCL" },
      { from: "board.3V3", to: "tof1.VIN" },
      { from: "board.GND", to: "tof1.GND" },
      { from: "board.IO21", to: "tof1.SDA" },
      { from: "board.IO22", to: "tof1.SCL" },
    ],
  });
  rig.bench.setControl("tof1", "mm", 415);
  const sess = await runPython(rig, rt.uart, `
from machine import Pin, I2C
from max30102 import MAX30102
from vl53l0x import VL53L0X

i2c = I2C(0, scl=Pin(22), sda=Pin(21))
ox = MAX30102(i2c)
tof = VL53L0X(i2c)
red, ir = ox.read_fifo()
print("OX", hex(ox.part_id()), red, ir)
print("TOF", hex(tof.model_id()), tof.read())
`);
  for (let i = 0; i < 60 && !sess.output().includes("TOF "); i++) sess.stepMs(25);
  assert.match(sess.output(), /OX 0x15 [1-9]\d+ [1-9]\d+/, `MAX30102 output: ${sess.output()}`);
  assert.match(sess.output(), /TOF 0xee 415/, `VL53L0X output: ${sess.output()}`);
});

test("LoRa SX1278, nRF24L01+, and CAN MCP2515 exchange packets live over virtual air/bus", async () => {
  const rt = MICROPYTHON_RUNTIMES.esp32;
  const rig = await Rig.make("esp32", file(`runtimes/${rt.file}`), {
    parts: [
      { id: "l1", type: "lora-sx1278", x: 180, y: 20 },
      { id: "l2", type: "lora-sx1278", x: 300, y: 20 },
      { id: "c1", type: "mcp2515", x: 180, y: 150 },
      { id: "c2", type: "mcp2515", x: 300, y: 150 },
    ],
    wires: [
      // Shared SPI bus (SCK=18, MOSI=23, MISO=19) with separate CS pins
      { from: "board.3V3", to: "l1.VCC" }, { from: "board.GND", to: "l1.GND" },
      { from: "board.IO18", to: "l1.SCK" }, { from: "board.IO23", to: "l1.MOSI" }, { from: "board.IO19", to: "l1.MISO" }, { from: "board.IO5", to: "l1.NSS" },
      { from: "board.3V3", to: "l2.VCC" }, { from: "board.GND", to: "l2.GND" },
      { from: "board.IO18", to: "l2.SCK" }, { from: "board.IO23", to: "l2.MOSI" }, { from: "board.IO19", to: "l2.MISO" }, { from: "board.IO17", to: "l2.NSS" },
      { from: "board.3V3", to: "c1.VCC" }, { from: "board.GND", to: "c1.GND" },
      { from: "board.IO18", to: "c1.SCK" }, { from: "board.IO23", to: "c1.SI" }, { from: "board.IO19", to: "c1.SO" }, { from: "board.IO16", to: "c1.CS" },
      { from: "board.3V3", to: "c2.VCC" }, { from: "board.GND", to: "c2.GND" },
      { from: "board.IO18", to: "c2.SCK" }, { from: "board.IO23", to: "c2.SI" }, { from: "board.IO19", to: "c2.SO" }, { from: "board.IO4", to: "c2.CS" },
    ],
  });
  const sess = await runPython(rig, rt.uart, `
from machine import Pin, SoftSPI
from lora_sx127x import SX1278
from mcp2515 import MCP2515

spi = SoftSPI(baudrate=1000000, sck=Pin(18), mosi=Pin(23), miso=Pin(19))
can1 = MCP2515(spi, Pin(16))
can2 = MCP2515(spi, Pin(4))
tx_lora = SX1278(spi, Pin(5))
rx_lora = SX1278(spi, Pin(17))
tx_lora.send("HI-LORA")
print("LORA", hex(tx_lora.version()), rx_lora.recv())

can1.send(0x123, b"\\xDE\\xAD\\xBE\\xEF")
cid, cdata = can2.recv()
print("CAN", hex(cid), cdata.hex())
`);
  for (let i = 0; i < 60 && !sess.output().includes("CAN "); i++) sess.stepMs(25);
  assert.match(sess.output(), /LORA 0x12 b'HI-LORA'/, `LoRa output: ${sess.output()}`);
  assert.match(sess.output(), /CAN 0x123 deadbeef/, `CAN output: ${sess.output()}`);
});

test("Protocol decoders decode I2C, SPI, and UART waveforms accurately", () => {
  // 1. I2C: START, 0x3C W [ACK], 0x55 [ACK], STOP
  const scl: LogicTrace = { t: [0], v: [1] };
  const sda: LogicTrace = { t: [0], v: [1] };
  let t = 1e-5;
  const push = (tr: LogicTrace, v: number, dt = 1e-6) => { t += dt; tr.t.push(t); tr.v.push(v); };
  push(sda, 0); // START
  push(scl, 0);
  const sendI2cByte = (b: number) => {
    for (let i = 7; i >= 0; i--) {
      push(sda, (b >> i) & 1);
      push(scl, 1);
      push(scl, 0);
    }
    push(sda, 0); // ACK
    push(scl, 1);
    push(scl, 0);
  };
  sendI2cByte((0x3c << 1) | 0);
  sendI2cByte(0x55);
  push(sda, 0);
  push(scl, 1);
  push(sda, 1); // STOP
  const i2c = decodeI2c(scl, sda, 0, t + 1e-5);
  assert.deepEqual(i2c.map((f) => f.label), ["S", "0x3C W", "0x55", "P"]);

  // 2. SPI Mode 0: byte 0xA5
  const sclk: LogicTrace = { t: [0], v: [0] };
  const mosi: LogicTrace = { t: [0], v: [0] };
  const cs: LogicTrace = { t: [0, 1e-6], v: [1, 0] };
  let st = 2e-6;
  for (let i = 7; i >= 0; i--) {
    mosi.t.push(st); mosi.v.push((0xa5 >> i) & 1);
    st += 1e-6; sclk.t.push(st); sclk.v.push(1);
    st += 1e-6; sclk.t.push(st); sclk.v.push(0);
    st += 1e-6;
  }
  const spi = decodeSpi(sclk, mosi, cs, 0, st + 1e-5);
  assert.equal(spi.length, 1);
  assert.equal(spi[0].label, "0xA5");

  // 3. UART 115200 8N1: 'A' (0x41)
  const bit = 1 / 115200;
  const tx: LogicTrace = { t: [0], v: [1] };
  let ut = 1e-4;
  const uartByte = (b: number) => {
    tx.t.push(ut); tx.v.push(0); ut += bit; // start
    for (let i = 0; i < 8; i++) {
      tx.t.push(ut); tx.v.push((b >> i) & 1); ut += bit;
    }
    tx.t.push(ut); tx.v.push(1); ut += bit * 2; // stop
  };
  uartByte(0x41);
  uartByte(0x42);
  const uart = decodeUart(tx, 0, ut + 1e-4, 115200);
  assert.deepEqual(uart.map((f) => f.label), ["0x41 'A'", "0x42 'B'"]);
});

test("checkedWires preserves valid waypoints and drops invalid entries", () => {
  const out = checkedWires([
    { from: "board.IO2", to: "led1.A", color: "#22c55e", via: [{ x: 100, y: 50 }, { x: Number.NaN, y: 10 } as unknown as { x: number; y: number }] },
  ]);
  assert.deepEqual(out[0].via, [{ x: 100, y: 50 }]);
});

test("MICROPYTHON_CATALOG includes sdcard SPI driver for os.mount", () => {
  const lib = MICROPYTHON_CATALOG.find((l) => l.name === "sdcard");
  assert.ok(lib, "sdcard library must be in MICROPYTHON_CATALOG");
  const bundled = bundlePythonModules([], "main.py", "import sdcard, os\n", MICROPYTHON_CATALOG);
  assert.match(bundled, /_reg\("sdcard"/);
  assert.match(bundled, /class SDCard:/);
});

test("ESP flash size adapts per device, supports custom sizes, and auto-detects binary header/partitions", async () => {
  // 1. Header & partition table auto-detection
  const fake8mb = new Uint8Array(0x10010);
  fake8mb[0] = 0xe9; fake8mb[3] = 0x3f; // 8 MB header
  assert.equal(detectEspFlashSize([{ address: 0, data: fake8mb }]), 8 << 20);

  const fake16mb = new Uint8Array(0x9000);
  fake16mb[0] = 0xe9; fake16mb[3] = 0x2f; // 4 MB header, but partition ends at 16 MB
  fake16mb[0x8000] = 0xaa; fake16mb[0x8001] = 0x50;
  new DataView(fake16mb.buffer).setUint32(0x8004, 0x200000, true);
  new DataView(fake16mb.buffer).setUint32(0x8008, 0xe00000, true); // ends at 16 MB
  assert.equal(detectEspFlashSize([{ address: 0, data: fake16mb }]), 16 << 20);

  // 2. Per-device defaults & runtime custom resizing on esp.wasm
  const wasm = file("engines/esp.wasm");
  const esp32 = await Engine.instantiate(wasm, CHIPS.esp32, { rom: file("roms/esp32.bin") });
  assert.equal(esp32.regions[Region.Flash].length, 4 << 20);
  assert.equal(esp32.setFlashSize(16 << 20), 16 << 20);
  assert.equal(esp32.regions[Region.Flash].length, 16 << 20);

  const esp32p4 = await Engine.instantiate(wasm, CHIPS.esp32p4);
  assert.equal(esp32p4.regions[Region.Flash].length, 16 << 20);

  // 3. ESP32-S3 boots 8 MB MicroPython cleanly with zero Probe failed and working internal VFS
  const rt = MICROPYTHON_RUNTIMES.esp32s3;
  const rig = await Rig.make("esp32s3", file(`runtimes/${rt.file}`), {});
  assert.equal(rig.engine.regions[Region.Flash].length, 8 << 20);
  const sess = await runPython(rig, rt.uart, `import os, esp
print("FLASH_MB", esp.flash_size() // (1024 * 1024))
with open("/probe_ok.txt", "w") as f:
    f.write("ok")
print("VFS_READ", open("/probe_ok.txt").read())
`);
  for (let i = 0; i < 80 && !sess.output().includes("VFS_READ ok"); i++) sess.stepMs(25);
  assert.match(sess.output(), /FLASH_MB 8/);
  assert.match(sess.output(), /VFS_READ ok/);
});
