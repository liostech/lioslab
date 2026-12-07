import assert from "node:assert/strict";
import { test } from "node:test";
import { EventKind } from "../src/layout.ts";
import { bundlePythonModules, CTRL_B, CTRL_C, encodeRawReplExec, MICROPYTHON_RUNTIMES, RawPasteUploader } from "../src/micropython.ts";
import { file, Rig } from "./rig.ts";

for (const [boardId, rt] of Object.entries(MICROPYTHON_RUNTIMES)) {
  test(`MicroPython full flow (boot, 5KB multi-file Raw-Paste, interrupt & re-run, interactive REPL) on ${boardId}`, async () => {
    const rig = await Rig.make(boardId, file(`runtimes/${rt.file}`), {});
    const slice = rig.engine.clockHz / 1000;
    let out = "";
    let interrupted = false;
    let uploader: RawPasteUploader | null = null;
    const dec = new TextDecoder();

    const stepMs = (ms: number) => {
      for (let i = 0; i < ms; i++) {
        const end = rig.engine.cycles + slice;
        while (rig.engine.cycles < end) rig.engine.run(end - rig.engine.cycles);
        const batch: number[] = [];
        for (const e of rig.engine.drainEvents()) {
          if (e.kind === EventKind.UartTx && e.a === rt.uart) batch.push(e.data);
        }
        if (batch.length) {
          const u8 = new Uint8Array(batch);
          const swallowed = uploader ? uploader.feed(u8) : false;
          if (!swallowed) out += dec.decode(u8, { stream: true });
        }
      }
    };

    // 1. Boot to >>>
    for (let i = 0; i < 80; i++) {
      stepMs(50);
      if (!interrupted && out.includes("corrupted")) {
        interrupted = true;
        rig.engine.uartReceive(rt.uart, new Uint8Array([CTRL_C, CTRL_C]));
      }
      if (out.includes(">>>")) break;
    }
    assert.match(out, /MicroPython/, `${boardId} should print MicroPython banner`);
    assert.match(out, />>>/, `${boardId} should reach REPL prompt`);

    const runPaste = async (src: string) => {
      uploader = new RawPasteUploader({ write: (d) => rig.engine.uartReceive(rt.uart, d) }, src);
      uploader.start();
      let mode: string | null = null;
      void uploader.done.then((m) => { mode = m; });
      for (let i = 0; i < 100 && !mode; i++) {
        stepMs(25);
        await Promise.resolve();
      }
      uploader = null;
      return mode;
    };

    // 2. Upload & run a 5.3KB multi-file script (with sibling helper module + GPIO toggle)
    const pin = boardId === "pico" ? 25 : boardId === "esp32c3" ? 8 : 2;
    const bigScript = bundlePythonModules(
      [
        { name: "main.py", text: "" },
        { name: "melody_lib.py", text: `NOTES = [${Array.from({ length: 450 }, (_, i) => 262 + (i % 12) * 30).join(", ")}]\ndef checksum(): return sum(NOTES)\n` },
      ],
      "main.py",
      `import melody_lib, time
from melody_lib import checksum
from machine import Pin
DATA = [
${Array.from({ length: 300 }, (_, i) => `    ${i * 3 + 1},`).join("\n")}
]
p = Pin(${pin}, Pin.OUT)
p.value(1)
print("MPY_5KB_OK", len(DATA), len(melody_lib.NOTES), checksum(), p.value())
while True:
    time.sleep_ms(20)
`,
    );
    assert.ok(bigScript.length > 5000, "stress test script should exceed 5KB");
    const mode1 = await runPaste(bigScript);
    assert.equal(mode1, "raw-paste", `${boardId} should use flow-controlled Raw-Paste`);
    for (let i = 0; i < 60 && !out.includes("MPY_5KB_OK 300 450 191610 1"); i++) stepMs(50);
    assert.match(out, /MPY_5KB_OK 300 450 191610 1/, `${boardId} should execute 5KB multi-file script cleanly`);
    assert.equal(rig.engine.pins()[pin]?.level, 1, `${boardId} GPIO${pin} should be HIGH`);

    // 3. Interrupt running while-True loop & re-upload a second script via Raw-Paste
    const mode2 = await runPaste(`print("RERUN_OK")\n`);
    assert.equal(mode2, "raw-paste", `${boardId} should cleanly interrupt while-True and re-upload`);
    for (let i = 0; i < 40 && !out.includes("RERUN_OK"); i++) stepMs(25);
    assert.match(out, /RERUN_OK/, `${boardId} should execute re-uploaded script`);

    // 4. Return to friendly REPL (Ctrl+B) and evaluate interactive command with \r
    rig.engine.uartReceive(rt.uart, new Uint8Array([CTRL_B]));
    stepMs(100);
    rig.engine.uartReceive(rt.uart, new TextEncoder().encode("print(21 * 2)\r"));
    stepMs(150);
    assert.match(out, /42/, `${boardId} interactive REPL should evaluate expressions`);
    assert.equal(rig.engine.stats().lockedUp, false);
  });
}

test("MicroPython mid-sleep hardware reset keeps looping on Pico", async () => {
  const rt = MICROPYTHON_RUNTIMES.pico;
  const rig = await Rig.make("pico", file(`runtimes/${rt.file}`), {});
  const slice = rig.engine.clockHz / 1000;
  let out = "";
  let uploader: RawPasteUploader | null = null;
  const dec = new TextDecoder();

  const stepMs = (ms: number) => {
    for (let i = 0; i < ms; i++) {
      const end = rig.engine.cycles + slice;
      while (rig.engine.cycles < end) rig.engine.run(end - rig.engine.cycles);
      const batch: number[] = [];
      for (const e of rig.engine.drainEvents()) {
        if (e.kind === EventKind.UartTx && e.a === rt.uart) batch.push(e.data);
      }
      if (batch.length) {
        const u8 = new Uint8Array(batch);
        if (!uploader || !uploader.feed(u8)) out += dec.decode(u8, { stream: true });
      }
    }
  };
  const waitPrompt = () => {
    for (let i = 0; i < 60 && !out.includes(">>>"); i++) stepMs(25);
    assert.ok(out.includes(">>>"), "Pico should boot to >>> prompt");
  };
  const loopCode = "import time\nwhile True:\n    print('Nyala')\n    time.sleep(0.5)\n";
  const runLoop = (ms: number) => {
    out = "";
    uploader = new RawPasteUploader({ write: (b) => rig.engine.uartReceive(rt.uart, b) }, loopCode);
    rig.engine.uartReceive(rt.uart, new Uint8Array([CTRL_C, CTRL_C]));
    stepMs(40);
    rig.engine.uartReceive(rt.uart, new Uint8Array([0x01]));
    stepMs(ms);
  };

  waitPrompt();
  runLoop(1100);
  assert.ok((out.match(/Nyala/g) || []).length >= 2, "initial loop should print multiple ticks");

  // Reset mid-sleep while ALARM3 is armed in the future
  rig.engine.reset();
  out = "";
  uploader = null;
  waitPrompt();
  runLoop(1650);
  const afterReset = (out.match(/Nyala/g) || []).length;
  assert.ok(afterReset >= 3, `loop must keep running after mid-sleep reset, got ${afterReset} ticks: ${JSON.stringify(out)}`);
});

test("MicroPython PWM buzzer on ESP32 IO33 produces 440 Hz tone", async () => {
  const rt = MICROPYTHON_RUNTIMES.esp32;
  const rig = await Rig.make("esp32", file(`runtimes/${rt.file}`), {
    parts: [{ id: "bz", type: "buzzer", x: 0, y: 0, rotate: 0, props: {} }],
    wires: [{ from: "board.IO33", to: "bz.+" }, { from: "board.GND", to: "bz.-" }],
  });
  let interrupted = false;
  for (let i = 0; i < 80; i++) {
    rig.run(50);
    if (!interrupted && rig.text.includes("corrupted")) {
      interrupted = true;
      rig.engine.uartReceive(rt.uart, new Uint8Array([CTRL_C, CTRL_C]));
    }
    if (rig.text.includes(">>>")) break;
  }
  const code = "from machine import Pin, PWM\nb = PWM(Pin(33), freq=440, duty_u16=32768)\nprint('PWM_440_OK', b.freq())\n";
  for (let i = 0; i < encodeRawReplExec(code, 64).length; i++) {
    rig.engine.uartReceive(rt.uart, encodeRawReplExec(code, 64)[i]);
    rig.run(i < 2 ? 40 : 18);
  }
  rig.all = [];
  rig.run(300);
  assert.match(rig.text, /PWM_440_OK 440/);
  assert.ok(rig.all.some((u) => u.tones.bz?.hz === 440), "ESP32 buzzer on IO33 should play 440 Hz tone");
});
