// What Arduino has, to complete code with.

import { snippetCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";

const fn = (text: string, detail = ""): Completion => snippetCompletion(text.replace(/\(([^)]*)\)$/, (_, a: string) => `(${a.split(/,\s*/).filter(Boolean).map((x) => `\${${x}}`).join(", ")})`), { label: /^[\w.]+/.exec(text)![0], detail, type: "function" });
const words = (type: string, list: string): Completion[] => list.split(" ").map((label) => ({ label, type }));
const ARDUINO: Completion[] = [
  ...["pinMode(pin, mode)", "digitalWrite(pin, value)", "digitalRead(pin)", "analogRead(pin)", "analogWrite(pin, value)", "analogReference(type)", "delay(ms)", "delayMicroseconds(us)", "millis()", "micros()",
    "tone(pin, hz)", "noTone(pin)", "pulseIn(pin, value)", "shiftOut(data, clock, order, value)", "shiftIn(data, clock, order)", "map(x, inMin, inMax, outMin, outMax)", "constrain(x, low, high)",
    "min(a, b)", "max(a, b)", "abs(x)", "sq(x)", "sqrt(x)", "pow(base, exponent)", "sin(rad)", "cos(rad)", "tan(rad)", "random(min, max)", "randomSeed(seed)", "attachInterrupt(interrupt, handler, mode)", "detachInterrupt(interrupt)",
    "digitalPinToInterrupt(pin)", "interrupts()", "noInterrupts()", "bitRead(x, n)", "bitWrite(x, n, value)", "bitSet(x, n)", "bitClear(x, n)", "lowByte(x)", "highByte(x)", "F(text)",
    "Serial.begin(baud)", "Serial.print(value)", "Serial.println(value)", "Serial.printf(format)", "Serial.available()", "Serial.read()", "Serial.write(value)", "Serial.readString()", "Serial.readStringUntil(end)", "Serial.parseInt()", "Serial.flush()",
    "Wire.begin()", "Wire.beginTransmission(address)", "Wire.write(value)", "Wire.endTransmission()", "Wire.requestFrom(address, count)", "Wire.available()", "Wire.read()", "SPI.begin()", "SPI.transfer(value)", "SPI.beginTransaction(settings)", "SPI.endTransaction()"].map((f) => fn(f)),
  ...words("constant", "HIGH LOW INPUT OUTPUT INPUT_PULLUP LED_BUILTIN RISING FALLING CHANGE LSBFIRST MSBFIRST A0 A1 A2 A3 A4 A5 PI DEC HEX BIN OCT true false PROGMEM"),
  ...words("type", "void bool byte word char int long short float double unsigned String uint8_t int8_t uint16_t int16_t uint32_t int32_t size_t"),
  ...words("keyword", "const static volatile struct class enum return break continue switch case default sizeof"),
  snippetCompletion("for (int ${i} = 0; ${i} < ${count}; ${i}++) {\n\t${}\n}", { label: "for", type: "keyword" }),
  snippetCompletion("if (${condition}) {\n\t${}\n}", { label: "if", type: "keyword" }),
  snippetCompletion("while (${condition}) {\n\t${}\n}", { label: "while", type: "keyword" }),
];

/** `headers`: those there are to include. */
export const arduino = (headers: () => string[]) => (c: CompletionContext): CompletionResult | null => {
  const inc = c.matchBefore(/#\s*include\s*[<"][\w./+-]*/);
  if (inc) {
    const from = inc.from + /[<"]/.exec(inc.text)!.index + 1;
    return { from, options: headers().map((label) => ({ label, type: "class" })), validFor: /^[\w./+-]*$/ };
  }
  const word = c.matchBefore(/[A-Za-z_][\w.]*/);
  if (!word && !c.explicit) return null;
  const dotted = word?.text.includes(".") ?? false;
  return { from: word?.from ?? c.pos, options: ARDUINO.filter((o) => !dotted || o.label.startsWith(word!.text.slice(0, word!.text.indexOf(".") + 1))), validFor: /^[\w.]*$/ };
};

const MICROPYTHON: Completion[] = [
  ...[
    "Pin(id, mode)", "Pin.value(x)", "Pin.on()", "Pin.off()", "Pin.toggle()", "Pin.irq(handler, trigger)",
    "PWM(pin, freq, duty)", "PWM.freq(hz)", "PWM.duty(val)", "PWM.duty_u16(val)", "PWM.deinit()",
    "ADC(pin)", "ADC.read()", "ADC.read_u16()", "ADC.atten(level)",
    "I2C(id, scl, sda, freq)", "I2C.scan()", "I2C.writeto(addr, buf)", "I2C.readfrom(addr, nbytes)",
    "SPI(id, baudrate, sck, mosi, miso)", "SPI.write(buf)", "SPI.read(nbytes)",
    "UART(id, baudrate, tx, rx)", "UART.any()", "UART.read()", "UART.readline()", "UART.write(buf)",
    "Timer(id)", "Timer.init(period, mode, callback)", "Timer.deinit()",
    "time.sleep(seconds)", "time.sleep_ms(ms)", "time.sleep_us(us)", "time.ticks_ms()", "time.ticks_diff(a, b)",
    "network.WLAN(interface)", "WLAN.active(True)", "WLAN.connect(ssid, password)", "WLAN.isconnected()", "WLAN.ifconfig()",
    "NeoPixel(pin, n)", "NeoPixel.fill(color)", "NeoPixel.write()",
    "DHT22(pin)", "DHT11(pin)", "measure()", "temperature()", "humidity()",
    "print(value)", "len(x)", "range(start, stop)", "int(x)", "float(x)", "str(x)", "bytes(x)", "bytearray(n)",
  ].map((f) => fn(f)),
  ...words("constant", "Pin.IN Pin.OUT Pin.PULL_UP Pin.PULL_DOWN Pin.IRQ_RISING Pin.IRQ_FALLING Timer.PERIODIC Timer.ONE_SHOT network.STA_IF network.AP_IF True False None"),
  ...words("class", "machine time network neopixel dht ujson urequests math random sys os gc"),
  ...words("keyword", "import from as def class return if elif else for while break continue pass try except finally with yield lambda global nonlocal and or not in is async await"),
  snippetCompletion("from machine import Pin\nimport time\n\nled = Pin(${2}, Pin.OUT)\nwhile True:\n    led.value(not led.value())\n    time.sleep(${0.5})\n", { label: "blink", detail: "MicroPython blink", type: "snippet" }),
  snippetCompletion("def ${name}(${args}):\n    ${}\n", { label: "def", type: "keyword" }),
  snippetCompletion("for ${i} in range(${10}):\n    ${}\n", { label: "for", type: "keyword" }),
  snippetCompletion("while ${True}:\n    ${}\n", { label: "while", type: "keyword" }),
  snippetCompletion("if ${condition}:\n    ${}\n", { label: "if", type: "keyword" }),
  snippetCompletion("try:\n    ${}\nexcept Exception as e:\n    print(e)\n", { label: "try", type: "keyword" }),
];

/** MicroPython / CircuitPython autocomplete source. */
export const micropython = (c: CompletionContext): CompletionResult | null => {
  const word = c.matchBefore(/[A-Za-z_][\w.]*/);
  if (!word && !c.explicit) return null;
  const dotted = word?.text.includes(".") ?? false;
  const prefix = dotted ? word!.text.slice(0, word!.text.indexOf(".") + 1) : "";
  return {
    from: word?.from ?? c.pos,
    options: dotted ? MICROPYTHON.filter((o) => o.label.startsWith(prefix)) : MICROPYTHON,
    validFor: /^[\w.]*$/,
  };
};
