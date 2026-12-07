import assert from "node:assert/strict";
import { test } from "node:test";
import { CTRL_C, encodeRawReplExec, MICROPYTHON_RUNTIMES } from "../src/micropython.ts";
import { file, Rig } from "./rig.ts";

test("ESP32 real-hardware I2S loopback: INMP441 mic -> machine.I2S -> MAX98357A speaker", async () => {
  const rt = MICROPYTHON_RUNTIMES.esp32;
  const rig = await Rig.make("esp32", file(`runtimes/${rt.file}`), {
    parts: [
      { id: "mic", type: "inmp441", x: 0, y: 0, rotate: 0, props: { gain: 1, toneHz: 440 } },
      { id: "spk", type: "max98357a", x: 120, y: 0, rotate: 0, props: { gain: 1 } },
    ],
    wires: [
      { from: "board.3V3", to: "mic.VDD" },
      { from: "board.GND", to: "mic.GND" },
      { from: "board.GND", to: "mic.L/R" },
      { from: "board.IO14", to: "mic.SCK" },
      { from: "board.IO15", to: "mic.WS" },
      { from: "board.IO32", to: "mic.SD" },
      { from: "board.3V3", to: "spk.VIN" },
      { from: "board.GND", to: "spk.GND" },
      { from: "board.IO26", to: "spk.BCLK" },
      { from: "board.IO25", to: "spk.LRC" },
      { from: "board.IO22", to: "spk.DIN" },
    ],
  });
  rig.serial = rt.uart;

  let intr = false;
  for (let i = 0; i < 80; i++) {
    rig.run(50);
    if (!intr && rig.text.includes("corrupted")) {
      intr = true;
      rig.engine.uartReceive(rt.uart, new Uint8Array([CTRL_C, CTRL_C]));
    }
    if (rig.text.includes(">>>")) break;
  }
  assert.ok(rig.text.includes(">>>"), "ESP32 should boot MicroPython REPL");

  // Feed live 16 kHz PCM audio into INMP441 (simulating real browser microphone capture)
  const pcmIn = new Int16Array(4096);
  for (let i = 0; i < pcmIn.length; i++) {
    pcmIn[i] = Math.round(Math.sin((2 * Math.PI * 500 * i) / 16000) * 16000);
  }
  rig.bench.sendData("mic", { pcmIn: { rate: 16000, samples: pcmIn } });

  const code = `from machine import I2S, Pin
import struct

mic = I2S(1, sck=Pin(14), ws=Pin(15), sd=Pin(32), mode=I2S.RX, bits=16, format=I2S.MONO, rate=16000, ibuf=2048)
spk = I2S(0, sck=Pin(26), ws=Pin(25), sd=Pin(22), mode=I2S.TX, bits=16, format=I2S.MONO, rate=16000, ibuf=2048)

buf = bytearray(512)
peak = 0
for _ in range(6):
    n = mic.readinto(buf)
    if n > 0:
        mv = memoryview(buf)[:n]
        spk.write(mv)
        for s in struct.unpack("<" + str(n // 2) + "h", mv):
            a = -s if s < 0 else s
            if a > peak:
                peak = a
print("LOOP_PEAK:", peak)
`;
  const chunks = encodeRawReplExec(code, 64);
  for (let i = 0; i < chunks.length; i++) {
    rig.engine.uartReceive(rt.uart, chunks[i]);
    rig.run(i < 2 ? 40 : 18);
  }
  rig.all = [];
  for (let i = 0; i < 20 && !rig.text.includes("LOOP_PEAK:"); i++) rig.run(50);
  rig.run(150);

  const m = /LOOP_PEAK:\s*(\d+)/.exec(rig.text);
  assert.ok(m && Number(m[1]) > 8000, `ESP32 should capture real PCM signal from INMP441, got: ${rig.text.slice(-160)}`);

  const outChunks = rig.all
    .flatMap((u) => u.data)
    .filter((d) => d.part === "spk" && (d.value as { pcmOut?: { samples?: Int16Array } })?.pcmOut?.samples)
    .map((d) => (d.value as { pcmOut: { rate: number; samples: Int16Array } }).pcmOut);

  assert.ok(outChunks.length > 0, "MAX98357A should emit PCM audio chunks to the page");
  assert.equal(outChunks[0].rate, 16000, "MAX98357A should report 16 kHz I2S sample rate");
  const maxOut = outChunks.reduce((acc, c) => {
    for (let i = 0; i < c.samples.length; i++) acc = Math.max(acc, Math.abs(c.samples[i]));
    return acc;
  }, 0);
  assert.ok(maxOut > 5000, `MAX98357A should receive real audio waveform (peak=${maxOut})`);
});

test("ESP32-S3 real-hardware GDMA I2S loopback: INMP441 test tone -> machine.I2S -> MAX98357A", async () => {
  const rt = MICROPYTHON_RUNTIMES.esp32s3;
  const rig = await Rig.make("esp32s3", file(`runtimes/${rt.file}`), {
    parts: [
      { id: "mic", type: "inmp441", x: 0, y: 0, rotate: 0, props: { gain: 1, toneHz: 600 } },
      { id: "spk", type: "max98357a", x: 120, y: 0, rotate: 0, props: { gain: 1 } },
    ],
    wires: [
      { from: "board.3V3", to: "mic.VDD" },
      { from: "board.GND", to: "mic.GND" },
      { from: "board.GND", to: "mic.L/R" },
      { from: "board.IO15", to: "mic.SCK" },
      { from: "board.IO16", to: "mic.WS" },
      { from: "board.IO17", to: "mic.SD" },
      { from: "board.3V3", to: "spk.VIN" },
      { from: "board.GND", to: "spk.GND" },
      { from: "board.IO5", to: "spk.BCLK" },
      { from: "board.IO6", to: "spk.LRC" },
      { from: "board.IO7", to: "spk.DIN" },
    ],
  });
  rig.serial = rt.uart;
  for (let i = 0; i < 80 && !rig.text.includes(">>>"); i++) rig.run(50);
  assert.ok(rig.text.includes(">>>"), "ESP32-S3 should boot MicroPython REPL");

  rig.bench.setControl("mic", "level", 75);

  const code = `from machine import I2S, Pin
import struct

mic = I2S(1, sck=Pin(15), ws=Pin(16), sd=Pin(17), mode=I2S.RX, bits=16, format=I2S.MONO, rate=16000, ibuf=2048)
spk = I2S(0, sck=Pin(5), ws=Pin(6), sd=Pin(7), mode=I2S.TX, bits=16, format=I2S.MONO, rate=16000, ibuf=2048)

buf = bytearray(512)
peak = 0
for _ in range(6):
    n = mic.readinto(buf)
    if n > 0:
        mv = memoryview(buf)[:n]
        spk.write(mv)
        for s in struct.unpack("<" + str(n // 2) + "h", mv):
            a = -s if s < 0 else s
            if a > peak:
                peak = a
print("S3_PEAK:", peak)
`;
  const chunks = encodeRawReplExec(code, 64);
  for (let i = 0; i < chunks.length; i++) {
    rig.engine.uartReceive(rt.uart, chunks[i]);
    rig.run(i < 2 ? 40 : 18);
  }
  rig.all = [];
  for (let i = 0; i < 25 && !rig.text.includes("S3_PEAK:"); i++) rig.run(50);
  rig.run(150);

  const m = /S3_PEAK:\s*(\d+)/.exec(rig.text);
  assert.ok(m && Number(m[1]) > 8000, `ESP32-S3 should capture INMP441 audio via GDMA, got: ${rig.text.slice(-160)}`);

  const outChunks = rig.all
    .flatMap((u) => u.data)
    .filter((d) => d.part === "spk" && (d.value as { pcmOut?: { samples?: Int16Array } })?.pcmOut?.samples)
    .map((d) => (d.value as { pcmOut: { rate: number; samples: Int16Array } }).pcmOut);

  assert.ok(outChunks.length > 0, "MAX98357A on ESP32-S3 should emit PCM audio chunks");
  const maxOut = outChunks.reduce((acc, c) => {
    for (let i = 0; i < c.samples.length; i++) acc = Math.max(acc, Math.abs(c.samples[i]));
    return acc;
  }, 0);
  assert.ok(maxOut > 5000, `MAX98357A on ESP32-S3 should output real audio waveform (peak=${maxOut})`);
});
