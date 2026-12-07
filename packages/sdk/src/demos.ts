// Ready-made wiring for the bundled "Parts tour" sketch (firmware/arduino/parts).

import { BOARDS } from "./boards.ts";
import type { Project } from "./parts.ts";

interface Wiring {
  button: string;
  led: string;
  /** Empty on chips without an ADC. */
  pot: string;
  trig: string;
  echo: string;
  sda: string;
  scl: string;
  vcc: string;
  five: string;
  gnd: string;
}

const arduino: Wiring = { button: "D2", led: "D9", pot: "A0", trig: "D7", echo: "D8", sda: "SDA", scl: "SCL", vcc: "5V", five: "5V", gnd: "GND" };
const WIRING: Record<string, Wiring> = {
  uno: arduino,
  mega: arduino,
  pico: { button: "GP15", led: "GP14", pot: "GP26", trig: "GP16", echo: "GP17", sda: "GP4", scl: "GP5", vcc: "3V3", five: "VBUS", gnd: "GND" },
  bluepill: { button: "PB12", led: "PA6", pot: "PA0", trig: "PB13", echo: "PB14", sda: "PB7", scl: "PB6", vcc: "3V3", five: "5V", gnd: "GND" },
  rpi3: { button: "GPIO17", led: "GPIO18", pot: "", trig: "GPIO23", echo: "GPIO24", sda: "GPIO2", scl: "GPIO3", vcc: "3V3", five: "5V", gnd: "GND" },
  esp32: { button: "IO4", led: "IO25", pot: "IO34", trig: "IO26", echo: "IO27", sda: "IO21", scl: "IO22", vcc: "3V3", five: "5V", gnd: "GND" },
  esp32c3: { button: "IO3", led: "IO4", pot: "IO0", trig: "IO5", echo: "IO6", sda: "IO18", scl: "IO19", vcc: "3V3", five: "5V", gnd: "GND" },
  esp32s3: { button: "IO4", led: "IO5", pot: "IO1", trig: "IO6", echo: "IO7", sda: "IO8", scl: "IO9", vcc: "3V3", five: "5V", gnd: "GND" },
};

export function partsTour(board: string): Project | null {
  const w = WIRING[board];
  if (!w) return null;
  const b = (pin: string) => `board.${pin}`;
  const red = "#e5484d";
  const black = "#555";
  const project: Project = {
    version: 1,
    board,
    boardPos: { x: 320, y: 40 },
    customParts: [],
    parts: [
      { id: "button1", type: "button", x: 80, y: 60 },
      { id: "led1", type: "led", x: 180, y: 110, props: { color: "red" } },
      { id: "r1", type: "resistor", x: 210, y: 190, props: { ohms: 330 } },
      { id: "pot1", type: "potentiometer", x: 80, y: 200 },
      { id: "sonar1", type: "hc-sr04", x: 60, y: 300 },
      { id: "oled1", type: "ssd1306", x: 380 + BOARDS[board].width, y: 60 },
      { id: "r2", type: "resistor", x: 200, y: 420, props: { ohms: 1000 } },
      { id: "r3", type: "resistor", x: 200, y: 460, props: { ohms: 2000 } },
    ],
    wires: [
      { from: "button1.1a", to: b(w.button), color: "#3b82f6" },
      { from: "button1.2a", to: b(w.gnd), color: black },
      { from: "led1.A", to: b(w.led), color: "#f59e0b" },
      { from: "led1.K", to: "r1.1", color: black },
      { from: "r1.2", to: b(w.gnd), color: black },
      { from: "pot1.1", to: b(w.gnd), color: black },
      { from: "pot1.2", to: b(w.vcc), color: red },
      { from: "pot1.W", to: b(w.pot), color: "#22c55e" },
      { from: "sonar1.VCC", to: b(w.five), color: red },
      { from: "sonar1.GND", to: b(w.gnd), color: black },
      { from: "sonar1.TRIG", to: b(w.trig), color: "#a855f7" },
      // Divider: the sensor answers with 5 V.
      { from: "sonar1.ECHO", to: "r2.1", color: "#14b8a6" },
      { from: "r2.2", to: b(w.echo), color: "#14b8a6" },
      { from: "r3.1", to: "r2.2", color: "#14b8a6" },
      { from: "r3.2", to: b(w.gnd), color: black },
      { from: "oled1.VCC", to: b(w.vcc), color: red },
      { from: "oled1.GND", to: b(w.gnd), color: black },
      { from: "oled1.SDA", to: b(w.sda), color: "#3b82f6" },
      { from: "oled1.SCL", to: b(w.scl), color: "#eab308" },
    ],
  };
  if (!w.pot) {
    project.parts = project.parts.filter((p) => p.id !== "pot1");
    project.wires = project.wires.filter((x) => !x.from.startsWith("pot1."));
  }
  return project;
}
