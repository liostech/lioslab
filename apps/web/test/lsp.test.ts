import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BrowserLanguageEngine } from "../src/lsp/engine.ts";
import { resolveCircuitPins } from "../src/lsp/circuit.ts";
import type { LspDocumentContext } from "../src/lsp/types.ts";

describe("In-Browser LSP Language Engine", () => {
  const lsp = new BrowserLanguageEngine();

  it("completes C++ object members from built-in classes, user structs, and installed library headers", () => {
    const libHeader = `
      class CustomMotor {
      public:
        void setRpm(int rpm);
        float readCurrent();
        int maxRpm;
      };
    `;
    const helperHeader = `
      struct SensorPack {
        float tempC;
        void calibrate(int samples);
      };
    `;
    const mainCode = [
      '#include <Servo.h>',
      '#include "helpers.h"',
      'Servo myServo;',
      'CustomMotor drive;',
      'SensorPack pack;',
      'void loop() {',
      '  myServo.',
      '  drive.',
      '  pack.',
      '}',
    ].join("\n");

    const ctx: LspDocumentContext = {
      language: "cpp",
      activeFile: "sketch.ino",
      files: [
        { name: "sketch.ino", text: mainCode },
        { name: "helpers.h", text: helperHeader },
      ],
      board: "uno",
      libraryHeaders: [{ name: "CustomMotor/CustomMotor.h", text: libHeader }],
      availableHeaders: ["Servo.h", "Wire.h", "helpers.h"],
    };

    // 1. Built-in Servo member completion (`myServo.`)
    const posServo = mainCode.indexOf("myServo.") + "myServo.".length;
    const servoComp = lsp.complete(ctx, posServo, true);
    assert.ok(servoComp);
    assert.ok(servoComp.items.some((i) => i.label === "attach"));
    assert.ok(servoComp.items.some((i) => i.label === "write"));

    // 2. Third-party installed library header completion (`drive.`)
    const posDrive = mainCode.indexOf("drive.") + "drive.".length;
    const driveComp = lsp.complete(ctx, posDrive, true);
    assert.ok(driveComp);
    assert.ok(driveComp.items.some((i) => i.label === "setRpm"));
    assert.ok(driveComp.items.some((i) => i.label === "readCurrent"));
    assert.ok(driveComp.items.some((i) => i.label === "maxRpm"));

    // 3. Cross-tab user struct completion (`pack.`)
    const posPack = mainCode.indexOf("pack.") + "pack.".length;
    const packComp = lsp.complete(ctx, posPack, true);
    assert.ok(packComp);
    assert.ok(packComp.items.some((i) => i.label === "calibrate"));
    assert.ok(packComp.items.some((i) => i.label === "tempC"));

    // 4. Cross-tab Go-to-Definition (`SensorPack` -> helpers.h)
    const posType = mainCode.indexOf("SensorPack") + 2;
    const defLoc = lsp.definition(ctx, posType);
    assert.equal(defLoc?.file, "helpers.h");
    assert.equal(defLoc?.line, 2);
  });

  it("provides Circuit-Aware pin completions and hover wiring notes from 2D bench wires", () => {
    const pins = resolveCircuitPins(
      {
        parts: [
          { id: "sonar1", type: "hc-sr04", x: 0, y: 0 },
          { id: "led1", type: "led", x: 0, y: 0 },
        ],
        wires: [
          { from: "board.5V", to: "sonar1.VCC" },
          { from: "board.GND", to: "sonar1.GND" },
          { from: "board.D11", to: "sonar1.TRIG" },
          { from: "board.D12", to: "sonar1.ECHO" },
          { from: "board.D13", to: "led1.A" },
        ],
      },
      "board",
      "cpp",
    );
    assert.equal(pins.length, 3);
    assert.equal(pins[0].codeLiteral, "11");
    assert.equal(pins[0].target, "sonar1.TRIG");

    const code = "const int TRIG = 11;\nvoid setup() {\n  digitalWrite(\n  pinMode(TRIG, OUTPUT);\n}\n";
    const ctx: LspDocumentContext = {
      language: "cpp",
      activeFile: "sketch.ino",
      files: [{ name: "sketch.ino", text: code }],
      board: "uno",
      circuitPins: pins,
    };

    // Pin completion right inside `digitalWrite(`
    const posCall = code.indexOf("digitalWrite(") + "digitalWrite(".length;
    const comp = lsp.complete(ctx, posCall, false);
    assert.ok(comp);
    const trigPinItem = comp.items.find((i) => i.label === "11" && i.kind === "pin");
    assert.ok(trigPinItem);
    assert.ok(trigPinItem.detail?.includes("sonar1.TRIG"));

    // Hover over `TRIG` shows wired circuit note!
    const posTrig = code.indexOf("pinMode(TRIG") + 9;
    const hov = lsp.hover(ctx, posTrig);
    assert.ok(hov);
    assert.ok(hov.circuitNote?.includes("sonar1.TRIG"));

    // Signature help highlights active parameter index 1 (`mode`) inside `pinMode(TRIG, OUTPUT)`
    const posMode = code.indexOf("OUTPUT") + 2;
    const sig = lsp.signatureHelp(ctx, posMode);
    assert.ok(sig);
    assert.equal(sig.activeParameter, 1);
    assert.deepEqual(sig.parameters, ["pin", "mode"]);
  });

  it("infers MicroPython object types for dot completion and checks syntax diagnostics", () => {
    const pyCode = [
      "from machine import Pin, I2C",
      "from ssd1306 import SSD1306_I2C",
      "led = Pin(2, Pin.OUT)",
      "i2c = I2C(0)",
      "oled = SSD1306_I2C(128, 64, i2c)",
      "led.",
      "oled.",
    ].join("\n");

    const ctx: LspDocumentContext = {
      language: "py",
      activeFile: "main.py",
      files: [{ name: "main.py", text: pyCode }],
      board: "esp32",
    };

    const ledComp = lsp.complete(ctx, pyCode.indexOf("led.") + 4, true);
    assert.ok(ledComp?.items.some((i) => i.label === "toggle"));
    assert.ok(ledComp?.items.some((i) => i.label === "value"));

    const oledComp = lsp.complete(ctx, pyCode.indexOf("oled.") + 5, true);
    assert.ok(oledComp?.items.some((i) => i.label === "text"));
    assert.ok(oledComp?.items.some((i) => i.label === "show"));

    // Diagnostics catch unclosed brace and missing local header
    const brokenCpp = '#include "missing.h"\nvoid setup() {\n  Serial.println("oops);\n';
    const diags = lsp.diagnostics({
      language: "cpp",
      activeFile: "sketch.ino",
      files: [{ name: "sketch.ino", text: brokenCpp }],
      board: "uno",
      availableHeaders: ["Servo.h"],
    });
    assert.ok(diags.some((d) => d.severity === "warning" && d.message.includes("missing.h")));
    assert.ok(diags.some((d) => d.severity === "error" && d.message.includes("Unterminated string")));
    assert.ok(diags.some((d) => d.severity === "error" && d.message.includes("Unclosed `{`")));
  });
});
