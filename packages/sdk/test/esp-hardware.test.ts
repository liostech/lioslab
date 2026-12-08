import assert from "node:assert/strict";
import { test } from "node:test";
import { LIBRARY } from "../src/index.ts";
import { CTRL_C, encodeRawReplExec, MICROPYTHON_RUNTIMES } from "../src/micropython.ts";
import { file, Rig } from "./rig.ts";

async function bootMicroPython(board: "esp32" | "esp32s3" | "esp32c3", project = {}) {
  const rt = MICROPYTHON_RUNTIMES[board];
  const rig = await Rig.make(board, file(`runtimes/${rt.file}`), project);
  rig.serial = rt.uart;
  const waitRepl = (from: number) => {
    let intr = false;
    for (let i = 0; i < 140; i++) {
      rig.run(50);
      const t = rig.text.slice(from);
      if (!intr && t.includes("corrupted")) {
        intr = true;
        rig.engine.uartReceive(rt.uart, new Uint8Array([CTRL_C, CTRL_C]));
      }
      if (t.includes(">>>")) return true;
    }
    return false;
  };
  assert.ok(waitRepl(0), `${board} should boot MicroPython REPL`);
  const exec = (code: string) => {
    const chunks = encodeRawReplExec(code, 64);
    for (let i = 0; i < chunks.length; i++) {
      rig.engine.uartReceive(rt.uart, chunks[i]);
      rig.run(i < 2 ? 40 : 18);
    }
  };
  return { rig, waitRepl, exec };
}

test("ESP32-S3 8 MB Quad PSRAM boots cleanly with >3.5 MB free heap and 2 MB buffer R/W", async () => {
  const { rig, exec } = await bootMicroPython("esp32s3");
  assert.ok(!rig.text.includes("quad_psram"), `unexpected PSRAM error in boot log:\n${rig.text}`);
  assert.ok(!rig.text.includes("Failed to init external RAM"), "external RAM init should succeed");

  const start = rig.text.length;
  exec(`import gc
gc.collect()
free = gc.mem_free()
buf = bytearray(2 * 1024 * 1024)
buf[0] = 0x5A
buf[-1] = 0xA5
print("PSRAM_OK:", free, len(buf), buf[0], buf[-1])
`);
  for (let i = 0; i < 40 && !rig.text.slice(start).includes("PSRAM_OK:"); i++) rig.run(50);
  const m = /PSRAM_OK:\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/.exec(rig.text.slice(start));
  assert.ok(m, `expected PSRAM_OK in output:\n${rig.text.slice(start)}`);
  assert.ok(Number(m[1]) > 3_500_000, `expected >3.5 MB free heap, got ${m[1]}`);
  assert.equal(Number(m[2]), 2 * 1024 * 1024);
  assert.equal(Number(m[3]), 0x5a);
  assert.equal(Number(m[4]), 0xa5);
});

for (const board of ["esp32", "esp32s3", "esp32c3"] as const) {
  test(`${board}: lightsleep, deepsleep, wake_reason, DEEPSLEEP_RESET, and RTC.memory retention`, async () => {
    const { rig, waitRepl, exec } = await bootMicroPython(board);

    const b1 = rig.text.length;
    exec(`import machine, utime
r = machine.RTC()
r.memory(b"LIOS_RTC_123")
t0 = utime.ticks_ms()
machine.lightsleep(150)
dt = utime.ticks_diff(utime.ticks_ms(), t0)
print("LS_OK:", dt, machine.wake_reason(), r.memory())
`);
    for (let i = 0; i < 30 && !rig.text.slice(b1).includes("LS_OK:"); i++) rig.run(50);
    const m1 = /LS_OK:\s*(\d+)\s+(\d+)\s+b'LIOS_RTC_123'/.exec(rig.text.slice(b1));
    assert.ok(m1, `${board} lightsleep failed:\n${rig.text.slice(b1)}`);
    assert.ok(Number(m1[1]) >= 130 && Number(m1[1]) <= 220, `${board} lightsleep dt=${m1[1]} ms`);
    assert.equal(Number(m1[2]), 4, `${board} lightsleep wake_reason should be TIMER (4)`);

    const b2 = rig.text.length;
    exec("import machine\nmachine.deepsleep(200)\n");
    assert.ok(waitRepl(b2), `${board} should reboot cleanly after deepsleep(200)`);
    assert.ok(rig.text.slice(b2).includes("MicroPython"), `${board} should print MicroPython banner after deep sleep`);

    const b3 = rig.text.length;
    exec(`import machine
print("DS_OK:", machine.reset_cause(), machine.DEEPSLEEP_RESET, machine.wake_reason(), machine.RTC().memory())
`);
    for (let i = 0; i < 25 && !rig.text.slice(b3).includes("DS_OK:"); i++) rig.run(50);
    const m3 = /DS_OK:\s*(\d+)\s+(\d+)\s+(\d+)\s+b'LIOS_RTC_123'/.exec(rig.text.slice(b3));
    assert.ok(m3, `${board} deepsleep state failed:\n${rig.text.slice(b3)}`);
    assert.equal(Number(m3[1]), Number(m3[2]), `${board} reset_cause should equal DEEPSLEEP_RESET`);
    assert.equal(Number(m3[3]), 4, `${board} deepsleep wake_reason should be TIMER (4)`);
  });
}

test("ESP32-S3 EXT0 hardware GPIO wakeup from lightsleep via push button", async () => {
  const { rig, exec } = await bootMicroPython("esp32s3", {
    parts: [{ id: "btn", type: "button", x: 0, y: 0, rotate: 0, props: {} }],
    wires: [
      { from: "board.3V3", to: "btn.1a" },
      { from: "board.IO4", to: "btn.2a" },
    ],
  });
  const start = rig.text.length;
  exec(`import machine, esp32
p = machine.Pin(4, machine.Pin.IN, machine.Pin.PULL_DOWN)
esp32.wake_on_ext0(pin=p, level=esp32.WAKEUP_ANY_HIGH)
print("SLEEPING")
machine.lightsleep()
print("GPIO_WOKE:", machine.wake_reason(), machine.PIN_WAKE)
`);
  for (let i = 0; i < 20 && !rig.text.slice(start).includes("SLEEPING"); i++) rig.run(50);
  rig.run(150);
  assert.ok(!rig.text.slice(start).includes("GPIO_WOKE:"), "should remain asleep until button is pressed");

  rig.bench.setControl("btn", "press", 1);
  for (let i = 0; i < 20 && !rig.text.slice(start).includes("GPIO_WOKE:"); i++) rig.run(50);
  const m = /GPIO_WOKE:\s*(\d+)\s+(\d+)/.exec(rig.text.slice(start));
  assert.ok(m, `expected GPIO_WOKE after pressing button:\n${rig.text.slice(start)}`);
  assert.equal(Number(m[1]), Number(m[2]), "wake_reason should equal PIN_WAKE");
});

test("Real current draw (INMP441, MAX98357A, SG90) and 3.3 V brownout overload warning", async () => {
  const rig = await Rig.make("esp32s3", file(`runtimes/${MICROPYTHON_RUNTIMES.esp32s3.file}`), {
    parts: [
      { id: "mic", type: "inmp441", x: 0, y: 0, rotate: 0, props: {} },
      { id: "spk", type: "max98357a", x: 100, y: 0, rotate: 0, props: { gain: 1.5 } },
      { id: "r_overload", type: "resistor", x: 200, y: 0, rotate: 0, props: { ohms: 5 } },
    ],
    wires: [
      { from: "board.3V3", to: "mic.VDD" },
      { from: "board.GND", to: "mic.GND" },
      { from: "board.3V3", to: "spk.VIN" },
      { from: "board.GND", to: "spk.GND" },
      // 3.3 V / 5 Ω = 660 mA > 500 mA onboard LDO rating -> triggers 3.3 V brownout warning
      { from: "board.3V3", to: "r_overload.1" },
      { from: "board.GND", to: "r_overload.2" },
    ],
  });
  rig.run(20);
  const micMa = Math.abs(rig.bench.amps("mic") ?? 0);
  const spkIdleMa = Math.abs(rig.bench.amps("spk") ?? 0);
  assert.ok(micMa > 1.0 && micMa < 2.0, `INMP441 should draw ~1.4 mA, got ${micMa}`);
  assert.ok(spkIdleMa > 2.0 && spkIdleMa < 6.0, `MAX98357A idle should draw ~3.5 mA, got ${spkIdleMa}`);
  const warns = rig.warnings();
  assert.ok(
    warns.some((w) => w.includes("board:") && w.includes("3.3 V rail overload") && w.includes("brownout")),
    `expected 3.3 V brownout warning, got: ${JSON.stringify(warns)}`,
  );
});

test("Standalone ov2640-module and onboard xiao-esp32s3-sense camera accept live host JPEG frames", async () => {
  const mod = LIBRARY["ov2640-module"];
  assert.ok(mod, "ov2640-module should be registered in LIBRARY");
  assert.equal(mod.category, "Sensors");
  assert.equal(mod.pins.length, 16);

  const rig = await Rig.make("xiao-esp32s3-sense", file(`runtimes/${MICROPYTHON_RUNTIMES.esp32s3.file}`), {
    parts: [{ id: "extcam", type: "ov2640-module", x: 180, y: 40, rotate: 0, props: {} }],
    wires: [
      { from: "board.3V3", to: "extcam.3V3" },
      { from: "board.GND", to: "extcam.GND" },
    ],
  });
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  rig.bench.sendData("sense-cam", { camFrame: { jpeg: fakeJpeg, fmt: 0, source: "webcam" } });
  rig.bench.sendData("extcam", { camFrame: { jpeg: fakeJpeg, fmt: 0, source: "image" } });
  rig.run(10);
  assert.equal(rig.shown("sense-cam", "source"), "webcam");
  assert.equal(rig.shown("sense-cam", "bytes"), fakeJpeg.length);
  assert.equal(rig.shown("extcam", "source"), "image");
  assert.equal(rig.shown("extcam", "bytes"), fakeJpeg.length);

  // Reverting to test pattern clears live bytes cleanly
  rig.bench.sendData("sense-cam", { camFrame: { jpeg: null, fmt: 0, source: "pattern" } });
  rig.run(10);
  assert.equal(rig.shown("sense-cam", "source"), "pattern");
  assert.equal(rig.shown("sense-cam", "bytes"), 0);
});
