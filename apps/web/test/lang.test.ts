// Every text of the library and of the page can be read in Indonesian.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { BOARDS, LIBRARY } from "@lioslab/sdk";

import { indonesian } from "../src/lang.ts";
import { PARTS } from "../src/lang/id-parts.ts";
import { PAGE } from "../src/lang/id.ts";

/** Names that are the same in both. */
const SAME = /^(?:[A-Z0-9×|<>+*#\-. "/²(),°µ]+|.*\((?:SSD1306|SH1106|HD44780|ILI9341|ST7735|ST7789|SG90|Nokia).*|LED|Resistor|Servo.*|Stepper.*|Keypad.*|Beta|Model|high|low|0x[0-9A-F]+)$/;
const missing = (texts: (string | undefined)[]) => [...new Set(texts.filter((x): x is string => !!x && indonesian(x) === undefined && !SAME.test(x)))];

test("parts in Indonesian", () => {
  const defs = Object.values(LIBRARY);
  assert.deepEqual(missing(defs.flatMap((d) => [d.name, d.category, d.description])), []);
  assert.deepEqual(missing(defs.flatMap((d) => (d.props ?? []).flatMap((p) => [p.label, ...(p.options ?? [])]))), []);
  assert.deepEqual(missing(defs.flatMap((d) => (d.controls ?? []).map((c) => c.label))), []);
  assert.deepEqual(missing(defs.flatMap((d) => d.pins.filter((p) => !p.hidden).map((p) => p.info))), []);
});

test("pins of boards in Indonesian", () => {
  const parts = Object.values(BOARDS).flatMap((b) => b.pins.flatMap((p) => {
    const m = /^Input(?: and output)?(?: [\w.]+)?, [\d.]+ V(?:: (.*))?\.$/.exec(p.info ?? "");
    return (m ? m[1] ?? "" : (p.info ?? "").replace(/\.$/, "")).split(/ · |; |: |\. /);
  }));
  assert.deepEqual(missing(parts).filter((x) => !/^(?:UART|USART|SPI|I²C|PWM|USB|JTAG|Wi-Fi)[\w #+−().]*$/.test(x)), []);
});

test("the page in Indonesian", () => {
  const dir = new URL("../src/", import.meta.url);
  const said: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    const text = readFileSync(new URL(f, dir), "utf8");
    for (const m of text.matchAll(/\b(?:t|say|tl)\(\s*(?:[^"()]*\? )?"((?:[^"\\]|\\.)+)"/g)) said.push(JSON.parse(`"${m[1]}"`));
    for (const m of text.matchAll(/(?:"aria-label"|title|placeholder): "([^"]+)"/g)) said.push(m[1]);
    for (const m of text.matchAll(/h\("(?:button|h2|h3|label|option|span|p|summary|dd)", \{(?:[^{}]|\{[^{}]*\})*\}, "((?:[^"\\]|\\.)+)"/g)) said.push(JSON.parse(`"${m[1]}"`));
  }
  assert.ok(said.length > 200);
  assert.deepEqual(missing(said.filter((x) => /[a-z]{2}/.test(x) && !/^(?:lioslab.*|\w+:.*|http.*)$/i.test(x))), []);
});

test("what is filled in is filled in both", () => {
  const holes = (x: string) => (x.match(/\{\d\}|#/g) ?? []).sort().join();
  for (const [en, id] of Object.entries({ ...PARTS, ...PAGE })) assert.equal(holes(id), holes(en), en);
});
