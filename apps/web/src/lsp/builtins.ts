// Structured built-in API knowledge base for Arduino C++ and MicroPython.
// Supplies rich signatures, parameter docs, class/object members, and snippets.

import type { LspSymbolKind } from "./types.ts";

export interface BuiltinFn {
  name: string;
  params: string[];
  returns: string;
  doc: string;
  /** True if the first parameter expects a board pin literal (triggers Circuit-Aware pin suggestions). */
  pinParam?: number;
}

export interface BuiltinMember {
  name: string;
  kind: "method" | "property" | "constant";
  params?: string[];
  returns?: string;
  doc: string;
  pinParam?: number;
}

export interface BuiltinClass {
  name: string;
  doc: string;
  /** Constructor overloads/params (optional). */
  ctorParams?: string[];
  members: readonly BuiltinMember[];
}

export interface BuiltinSymbol {
  name: string;
  kind: LspSymbolKind;
  detail: string;
  doc: string;
  /** Mapped class name if this is a singleton object (e.g. `Serial` -> `HardwareSerial`). */
  className?: string;
}

// ---- Arduino C++ Core Functions ----

export const CPP_CORE_FUNCTIONS: readonly BuiltinFn[] = [
  { name: "pinMode", params: ["pin", "mode"], returns: "void", doc: "Configure a digital pin as INPUT, OUTPUT, or INPUT_PULLUP.", pinParam: 0 },
  { name: "digitalWrite", params: ["pin", "value"], returns: "void", doc: "Write HIGH or LOW to a digital output pin.", pinParam: 0 },
  { name: "digitalRead", params: ["pin"], returns: "int", doc: "Read HIGH (1) or LOW (0) from a digital pin.", pinParam: 0 },
  { name: "analogRead", params: ["pin"], returns: "int", doc: "Read ADC value from an analog input pin (0–1023 on AVR, 0–4095 on ESP32).", pinParam: 0 },
  { name: "analogWrite", params: ["pin", "value"], returns: "void", doc: "Write a PWM duty cycle (0–255) to a PWM-capable pin.", pinParam: 0 },
  { name: "analogReference", params: ["type"], returns: "void", doc: "Configure the reference voltage used for analog input (DEFAULT, INTERNAL, EXTERNAL)." },
  { name: "delay", params: ["ms"], returns: "void", doc: "Pause execution for the specified number of milliseconds." },
  { name: "delayMicroseconds", params: ["us"], returns: "void", doc: "Pause execution for the specified number of microseconds." },
  { name: "millis", params: [], returns: "unsigned long", doc: "Return milliseconds elapsed since the board started running." },
  { name: "micros", params: [], returns: "unsigned long", doc: "Return microseconds elapsed since the board started running." },
  { name: "pulseIn", params: ["pin", "value", "timeout"], returns: "unsigned long", doc: "Measure duration (in µs) of a HIGH or LOW pulse on a pin (e.g., HC-SR04 echo).", pinParam: 0 },
  { name: "tone", params: ["pin", "frequency", "duration"], returns: "void", doc: "Generate a square wave of the specified frequency (Hz) on a pin.", pinParam: 0 },
  { name: "noTone", params: ["pin"], returns: "void", doc: "Stop tone generation started by tone().", pinParam: 0 },
  { name: "shiftOut", params: ["dataPin", "clockPin", "bitOrder", "value"], returns: "void", doc: "Shift out a byte of data one bit at a time (MSBFIRST or LSBFIRST).", pinParam: 0 },
  { name: "shiftIn", params: ["dataPin", "clockPin", "bitOrder"], returns: "byte", doc: "Shift in a byte of data one bit at a time.", pinParam: 0 },
  { name: "map", params: ["value", "fromLow", "fromHigh", "toLow", "toHigh"], returns: "long", doc: "Re-map a number from one range to another." },
  { name: "constrain", params: ["x", "a", "b"], returns: "T", doc: "Constrain a number to stay within the range [a, b]." },
  { name: "min", params: ["a", "b"], returns: "T", doc: "Return the smaller of two numbers." },
  { name: "max", params: ["a", "b"], returns: "T", doc: "Return the larger of two numbers." },
  { name: "abs", params: ["x"], returns: "T", doc: "Return the absolute value of a number." },
  { name: "sq", params: ["x"], returns: "T", doc: "Return the square of a number (x * x)." },
  { name: "sqrt", params: ["x"], returns: "double", doc: "Return the square root of a number." },
  { name: "pow", params: ["base", "exponent"], returns: "double", doc: "Raise base to the power of exponent." },
  { name: "sin", params: ["rad"], returns: "double", doc: "Sine of an angle in radians." },
  { name: "cos", params: ["rad"], returns: "double", doc: "Cosine of an angle in radians." },
  { name: "tan", params: ["rad"], returns: "double", doc: "Tangent of an angle in radians." },
  { name: "random", params: ["min", "max"], returns: "long", doc: "Generate a pseudo-random number in [min, max)." },
  { name: "randomSeed", params: ["seed"], returns: "void", doc: "Initialize the pseudo-random number generator." },
  { name: "attachInterrupt", params: ["interrupt", "ISR", "mode"], returns: "void", doc: "Attach an interrupt handler function (RISING, FALLING, CHANGE, LOW)." },
  { name: "detachInterrupt", params: ["interrupt"], returns: "void", doc: "Disable the specified external interrupt." },
  { name: "digitalPinToInterrupt", params: ["pin"], returns: "int", doc: "Convert a digital pin number to its external interrupt number.", pinParam: 0 },
  { name: "interrupts", params: [], returns: "void", doc: "Re-enable global interrupts." },
  { name: "noInterrupts", params: [], returns: "void", doc: "Disable global interrupts for critical sections." },
  { name: "bitRead", params: ["x", "n"], returns: "int", doc: "Read bit n (0 = LSB) of number x." },
  { name: "bitWrite", params: ["x", "n", "b"], returns: "void", doc: "Write bit b (0 or 1) to position n of x." },
  { name: "bitSet", params: ["x", "n"], returns: "void", doc: "Set bit n of x to 1." },
  { name: "bitClear", params: ["x", "n"], returns: "void", doc: "Clear bit n of x to 0." },
  { name: "lowByte", params: ["x"], returns: "byte", doc: "Extract the lowest (rightmost) byte of a variable." },
  { name: "highByte", params: ["x"], returns: "byte", doc: "Extract the second-lowest byte of a word." },
  { name: "F", params: ["stringLiteral"], returns: "const __FlashStringHelper*", doc: "Keep a string literal in flash memory (PROGMEM) to save SRAM on AVR." },
];

// ---- Arduino / Embedded Built-in Classes & Objects ----

export const CPP_BUILTIN_CLASSES: Record<string, BuiltinClass> = {
  HardwareSerial: {
    name: "HardwareSerial",
    doc: "UART serial port for communicating with the Serial Monitor or peripherals.",
    members: [
      { name: "begin", kind: "method", params: ["baud"], returns: "void", doc: "Set serial baud rate in bits/sec (e.g., 9600 or 115200)." },
      { name: "end", kind: "method", params: [], returns: "void", doc: "Disable serial communication and release TX/RX pins." },
      { name: "print", kind: "method", params: ["val"], returns: "size_t", doc: "Print human-readable ASCII text without a trailing newline." },
      { name: "println", kind: "method", params: ["val"], returns: "size_t", doc: "Print human-readable ASCII text followed by CR+LF." },
      { name: "printf", kind: "method", params: ["format", "..."], returns: "int", doc: "Formatted printf-style output (ESP32 / RP2040 / STM32)." },
      { name: "available", kind: "method", params: [], returns: "int", doc: "Return number of bytes waiting in the receive buffer." },
      { name: "read", kind: "method", params: [], returns: "int", doc: "Read one incoming byte, or -1 if no data is available." },
      { name: "peek", kind: "method", params: [], returns: "int", doc: "Peek at the next incoming byte without removing it." },
      { name: "readString", kind: "method", params: [], returns: "String", doc: "Read characters from serial into a String until timeout." },
      { name: "readStringUntil", kind: "method", params: ["terminator"], returns: "String", doc: "Read characters into a String until the terminator character." },
      { name: "parseInt", kind: "method", params: [], returns: "long", doc: "Parse the next valid integer from the serial stream." },
      { name: "parseFloat", kind: "method", params: [], returns: "float", doc: "Parse the next valid floating-point number from serial." },
      { name: "write", kind: "method", params: ["byte"], returns: "size_t", doc: "Write raw binary byte(s) to the serial port." },
      { name: "flush", kind: "method", params: [], returns: "void", doc: "Wait for transmission of outgoing serial data to complete." },
      { name: "setTimeout", kind: "method", params: ["ms"], returns: "void", doc: "Set maximum milliseconds to wait for serial stream reads." },
    ],
  },
  TwoWire: {
    name: "TwoWire",
    doc: "I²C (TWI) master/slave bus controller (`<Wire.h>`).",
    members: [
      { name: "begin", kind: "method", params: [], returns: "void", doc: "Join the I²C bus as controller (or pass 7-bit address for peripheral)." },
      { name: "setClock", kind: "method", params: ["clockHz"], returns: "void", doc: "Set I²C SCL clock frequency in Hz (100000 or 400000)." },
      { name: "beginTransmission", kind: "method", params: ["address"], returns: "void", doc: "Begin a transmission to the I²C peripheral at 7-bit address." },
      { name: "write", kind: "method", params: ["data"], returns: "size_t", doc: "Queue byte(s) for transmission to the active I²C target." },
      { name: "endTransmission", kind: "method", params: ["stop"], returns: "uint8_t", doc: "Transmit queued bytes and return status (0 = success)." },
      { name: "requestFrom", kind: "method", params: ["address", "quantity"], returns: "size_t", doc: "Request `quantity` bytes from a peripheral device." },
      { name: "available", kind: "method", params: [], returns: "int", doc: "Return number of bytes available to read via Wire.read()." },
      { name: "read", kind: "method", params: [], returns: "int", doc: "Read the next received byte from the I²C buffer." },
    ],
  },
  SPIClass: {
    name: "SPIClass",
    doc: "SPI serial bus controller (`<SPI.h>`).",
    members: [
      { name: "begin", kind: "method", params: [], returns: "void", doc: "Initialize the SPI bus (SCK, MOSI, MISO)." },
      { name: "end", kind: "method", params: [], returns: "void", doc: "Disable the SPI bus." },
      { name: "beginTransaction", kind: "method", params: ["settings"], returns: "void", doc: "Configure SPI clock, bit order, and mode with SPISettings." },
      { name: "endTransaction", kind: "method", params: [], returns: "void", doc: "Release the SPI bus after a transaction." },
      { name: "transfer", kind: "method", params: ["val"], returns: "uint8_t", doc: "Simultaneously send and receive one byte over SPI." },
      { name: "transfer16", kind: "method", params: ["val"], returns: "uint16_t", doc: "Simultaneously send and receive a 16-bit word over SPI." },
    ],
  },
  Servo: {
    name: "Servo",
    doc: "RC hobby servo controller (`<Servo.h>`), 0°–180°.",
    members: [
      { name: "attach", kind: "method", params: ["pin"], returns: "uint8_t", doc: "Attach this Servo instance to a digital PWM pin.", pinParam: 0 },
      { name: "write", kind: "method", params: ["angle"], returns: "void", doc: "Set target servo shaft angle in degrees (0–180)." },
      { name: "writeMicroseconds", kind: "method", params: ["us"], returns: "void", doc: "Set exact pulse width in microseconds (typically 544–2400 µs)." },
      { name: "read", kind: "method", params: [], returns: "int", doc: "Return the last angle written to the servo (0–180)." },
      { name: "attached", kind: "method", params: [], returns: "bool", doc: "Return true if this Servo is attached to a pin." },
      { name: "detach", kind: "method", params: [], returns: "void", doc: "Detach the Servo from its pin and stop PWM pulses." },
    ],
  },
  String: {
    name: "String",
    doc: "Arduino mutable text string object.",
    members: [
      { name: "length", kind: "method", params: [], returns: "unsigned int", doc: "Return number of characters in the string." },
      { name: "charAt", kind: "method", params: ["index"], returns: "char", doc: "Return character at the given index." },
      { name: "substring", kind: "method", params: ["from", "to"], returns: "String", doc: "Return a slice of the string from `from` up to `to`." },
      { name: "indexOf", kind: "method", params: ["val"], returns: "int", doc: "Return first index of substring/char, or -1 if not found." },
      { name: "startsWith", kind: "method", params: ["prefix"], returns: "bool", doc: "Return true if the string starts with `prefix`." },
      { name: "endsWith", kind: "method", params: ["suffix"], returns: "bool", doc: "Return true if the string ends with `suffix`." },
      { name: "toInt", kind: "method", params: [], returns: "long", doc: "Parse string as a signed integer." },
      { name: "toFloat", kind: "method", params: [], returns: "float", doc: "Parse string as a floating-point number." },
      { name: "trim", kind: "method", params: [], returns: "void", doc: "Remove leading and trailing whitespace in place." },
      { name: "toUpperCase", kind: "method", params: [], returns: "void", doc: "Convert all characters to uppercase in place." },
      { name: "toLowerCase", kind: "method", params: [], returns: "void", doc: "Convert all characters to lowercase in place." },
      { name: "replace", kind: "method", params: ["find", "replace"], returns: "void", doc: "Replace all occurrences of `find` with `replace`." },
      { name: "c_str", kind: "method", params: [], returns: "const char*", doc: "Return null-terminated C string pointer." },
      { name: "equals", kind: "method", params: ["other"], returns: "bool", doc: "Compare two strings for exact equality." },
    ],
  },
  WiFiClass: {
    name: "WiFiClass",
    doc: "ESP32 / Pico W Wi-Fi station and access point controller (`<WiFi.h>`).",
    members: [
      { name: "begin", kind: "method", params: ["ssid", "password"], returns: "wl_status_t", doc: "Connect to a Wi-Fi network." },
      { name: "status", kind: "method", params: [], returns: "wl_status_t", doc: "Return connection status (compare with `WL_CONNECTED`)." },
      { name: "localIP", kind: "method", params: [], returns: "IPAddress", doc: "Return the assigned local IPv4 address." },
      { name: "disconnect", kind: "method", params: [], returns: "bool", doc: "Disconnect from the current Wi-Fi network." },
      { name: "mode", kind: "method", params: ["m"], returns: "bool", doc: "Set Wi-Fi mode (`WIFI_STA`, `WIFI_AP`, `WIFI_AP_STA`)." },
      { name: "softAP", kind: "method", params: ["ssid", "password"], returns: "bool", doc: "Start a local Wi-Fi access point." },
      { name: "RSSI", kind: "method", params: [], returns: "int32_t", doc: "Return current Wi-Fi signal strength in dBm." },
      { name: "macAddress", kind: "method", params: [], returns: "String", doc: "Return the hardware MAC address string." },
    ],
  },
  LiquidCrystal: {
    name: "LiquidCrystal",
    doc: "HD44780 parallel character LCD driver (`<LiquidCrystal.h>`).",
    members: [
      { name: "begin", kind: "method", params: ["cols", "rows"], returns: "void", doc: "Initialize display dimensions (e.g., 16, 2)." },
      { name: "clear", kind: "method", params: [], returns: "void", doc: "Clear screen and return cursor to (0, 0)." },
      { name: "home", kind: "method", params: [], returns: "void", doc: "Return cursor to (0, 0) without clearing." },
      { name: "setCursor", kind: "method", params: ["col", "row"], returns: "void", doc: "Move cursor to column `col` and row `row` (0-indexed)." },
      { name: "print", kind: "method", params: ["text"], returns: "size_t", doc: "Write text or number at the current cursor position." },
      { name: "createChar", kind: "method", params: ["num", "bitmap"], returns: "void", doc: "Define a custom 5×8 character glyph (slots 0–7)." },
    ],
  },
  LiquidCrystal_I2C: {
    name: "LiquidCrystal_I2C",
    doc: "I²C backpack character LCD driver (`<LiquidCrystal_I2C.h>`).",
    members: [
      { name: "init", kind: "method", params: [], returns: "void", doc: "Initialize the I²C LCD controller." },
      { name: "begin", kind: "method", params: ["cols", "rows"], returns: "void", doc: "Initialize LCD columns and rows." },
      { name: "backlight", kind: "method", params: [], returns: "void", doc: "Turn the LCD backlight ON." },
      { name: "noBacklight", kind: "method", params: [], returns: "void", doc: "Turn the LCD backlight OFF." },
      { name: "clear", kind: "method", params: [], returns: "void", doc: "Clear display contents." },
      { name: "setCursor", kind: "method", params: ["col", "row"], returns: "void", doc: "Position cursor at `(col, row)`." },
      { name: "print", kind: "method", params: ["text"], returns: "size_t", doc: "Print text at cursor position." },
    ],
  },
  Adafruit_SSD1306: {
    name: "Adafruit_SSD1306",
    doc: "128×64 / 128×32 monochrome OLED graphics driver (`<Adafruit_SSD1306.h>`).",
    members: [
      { name: "begin", kind: "method", params: ["vcs", "addr"], returns: "bool", doc: "Initialize display (e.g., `SSD1306_SWITCHCAPVCC, 0x3C`)." },
      { name: "clearDisplay", kind: "method", params: [], returns: "void", doc: "Clear the off-screen framebuffer (call `display()` to push)." },
      { name: "display", kind: "method", params: [], returns: "void", doc: "Flush the framebuffer to the OLED screen." },
      { name: "setTextSize", kind: "method", params: ["size"], returns: "void", doc: "Set integer font magnification scale (1, 2, 3…)." },
      { name: "setTextColor", kind: "method", params: ["color"], returns: "void", doc: "Set text foreground color (`SSD1306_WHITE` / `WHITE`)." },
      { name: "setCursor", kind: "method", params: ["x", "y"], returns: "void", doc: "Set text cursor position in pixels." },
      { name: "print", kind: "method", params: ["text"], returns: "size_t", doc: "Draw text at the current cursor." },
      { name: "println", kind: "method", params: ["text"], returns: "size_t", doc: "Draw text followed by a newline." },
      { name: "drawPixel", kind: "method", params: ["x", "y", "color"], returns: "void", doc: "Set a single pixel at `(x, y)`." },
      { name: "drawLine", kind: "method", params: ["x0", "y0", "x1", "y1", "color"], returns: "void", doc: "Draw a straight line between two pixels." },
      { name: "drawRect", kind: "method", params: ["x", "y", "w", "h", "color"], returns: "void", doc: "Draw a rectangle outline." },
      { name: "fillRect", kind: "method", params: ["x", "y", "w", "h", "color"], returns: "void", doc: "Draw a solid filled rectangle." },
      { name: "drawCircle", kind: "method", params: ["x", "y", "r", "color"], returns: "void", doc: "Draw a circle outline." },
      { name: "fillCircle", kind: "method", params: ["x", "y", "r", "color"], returns: "void", doc: "Draw a filled circle." },
    ],
  },
  Adafruit_NeoPixel: {
    name: "Adafruit_NeoPixel",
    doc: "WS2812B addressable RGB LED strip/ring/matrix driver.",
    members: [
      { name: "begin", kind: "method", params: [], returns: "void", doc: "Configure the NeoPixel data pin for output." },
      { name: "show", kind: "method", params: [], returns: "void", doc: "Transmit buffered pixel colors to the LEDs." },
      { name: "clear", kind: "method", params: [], returns: "void", doc: "Set all pixels in buffer to off (0)." },
      { name: "setPixelColor", kind: "method", params: ["n", "r", "g", "b"], returns: "void", doc: "Set pixel `n` color using RGB (0–255) or packed `Color()`." },
      { name: "Color", kind: "method", params: ["r", "g", "b"], returns: "uint32_t", doc: "Pack 8-bit R, G, B channels into a 32-bit color value." },
      { name: "setBrightness", kind: "method", params: ["b"], returns: "void", doc: "Set overall strip brightness (0–255)." },
      { name: "fill", kind: "method", params: ["color", "first", "count"], returns: "void", doc: "Fill a range of pixels with one color." },
      { name: "numPixels", kind: "method", params: [], returns: "uint16_t", doc: "Return the number of LEDs configured in this strip." },
    ],
  },
  DHT: {
    name: "DHT",
    doc: "DHT11 / DHT22 temperature & humidity sensor driver (`<DHT.h>`).",
    members: [
      { name: "begin", kind: "method", params: [], returns: "void", doc: "Initialize the DHT data pin." },
      { name: "readTemperature", kind: "method", params: ["isFahrenheit"], returns: "float", doc: "Read ambient temperature (°C by default)." },
      { name: "readHumidity", kind: "method", params: [], returns: "float", doc: "Read relative humidity (%)." },
      { name: "computeHeatIndex", kind: "method", params: ["temp", "humidity", "isFahrenheit"], returns: "float", doc: "Compute feels-like heat index." },
    ],
  },
  Stepper: {
    name: "Stepper",
    doc: "Unipolar/bipolar stepper motor driver (`<Stepper.h>`).",
    members: [
      { name: "setSpeed", kind: "method", params: ["rpm"], returns: "void", doc: "Set motor speed in revolutions per minute (RPM)." },
      { name: "step", kind: "method", params: ["steps"], returns: "void", doc: "Move motor by `steps` (positive or negative)." },
    ],
  },
  EEPROMClass: {
    name: "EEPROMClass",
    doc: "Non-volatile byte storage (`<EEPROM.h>`).",
    members: [
      { name: "read", kind: "method", params: ["addr"], returns: "uint8_t", doc: "Read one byte from EEPROM address." },
      { name: "write", kind: "method", params: ["addr", "val"], returns: "void", doc: "Write one byte to EEPROM address." },
      { name: "update", kind: "method", params: ["addr", "val"], returns: "void", doc: "Write byte only if it differs from stored value (saves wear)." },
      { name: "get", kind: "method", params: ["addr", "obj"], returns: "T&", doc: "Read any struct/POD value from EEPROM." },
      { name: "put", kind: "method", params: ["addr", "obj"], returns: "const T&", doc: "Write any struct/POD value to EEPROM." },
      { name: "length", kind: "method", params: [], returns: "uint16_t", doc: "Return total EEPROM capacity in bytes." },
    ],
  },
};

export const CPP_SINGLETONS: readonly BuiltinSymbol[] = [
  { name: "Serial", kind: "variable", detail: "HardwareSerial", doc: "Primary USB/UART serial port.", className: "HardwareSerial" },
  { name: "Serial1", kind: "variable", detail: "HardwareSerial", doc: "Secondary hardware UART port.", className: "HardwareSerial" },
  { name: "Serial2", kind: "variable", detail: "HardwareSerial", doc: "Third hardware UART port.", className: "HardwareSerial" },
  { name: "Wire", kind: "variable", detail: "TwoWire", doc: "Primary I²C bus controller (`<Wire.h>`).", className: "TwoWire" },
  { name: "Wire1", kind: "variable", detail: "TwoWire", doc: "Secondary I²C bus controller.", className: "TwoWire" },
  { name: "SPI", kind: "variable", detail: "SPIClass", doc: "Primary SPI bus controller (`<SPI.h>`).", className: "SPIClass" },
  { name: "WiFi", kind: "variable", detail: "WiFiClass", doc: "Wi-Fi station/AP controller (`<WiFi.h>`).", className: "WiFiClass" },
  { name: "EEPROM", kind: "variable", detail: "EEPROMClass", doc: "Non-volatile EEPROM storage (`<EEPROM.h>`).", className: "EEPROMClass" },
];

export const CPP_CONSTANTS: readonly BuiltinSymbol[] = [
  { name: "HIGH", kind: "constant", detail: "1", doc: "Logic high pin level (5V / 3.3V)." },
  { name: "LOW", kind: "constant", detail: "0", doc: "Logic low pin level (0V / GND)." },
  { name: "INPUT", kind: "constant", detail: "0x0", doc: "High-impedance digital input mode." },
  { name: "OUTPUT", kind: "constant", detail: "0x1", doc: "Push-pull digital output mode." },
  { name: "INPUT_PULLUP", kind: "constant", detail: "0x2", doc: "Digital input with internal pull-up resistor enabled." },
  { name: "LED_BUILTIN", kind: "constant", detail: "pin", doc: "Board's built-in status LED pin." },
  { name: "RISING", kind: "constant", detail: "interrupt", doc: "Trigger interrupt on LOW → HIGH transition." },
  { name: "FALLING", kind: "constant", detail: "interrupt", doc: "Trigger interrupt on HIGH → LOW transition." },
  { name: "CHANGE", kind: "constant", detail: "interrupt", doc: "Trigger interrupt on any pin level change." },
  { name: "LSBFIRST", kind: "constant", detail: "0", doc: "Shift least-significant bit first." },
  { name: "MSBFIRST", kind: "constant", detail: "1", doc: "Shift most-significant bit first." },
  { name: "WL_CONNECTED", kind: "constant", detail: "3", doc: "Wi-Fi station connected status." },
  { name: "PI", kind: "constant", detail: "3.14159", doc: "Mathematical constant π." },
  { name: "DEC", kind: "constant", detail: "10", doc: "Base-10 formatting for Serial.print()." },
  { name: "HEX", kind: "constant", detail: "16", doc: "Base-16 formatting for Serial.print()." },
  { name: "BIN", kind: "constant", detail: "2", doc: "Base-2 formatting for Serial.print()." },
  { name: "PROGMEM", kind: "keyword", detail: "attr", doc: "Store constant data in program flash memory instead of RAM." },
  { name: "true", kind: "constant", detail: "bool", doc: "Boolean true literal." },
  { name: "false", kind: "constant", detail: "bool", doc: "Boolean false literal." },
  { name: "nullptr", kind: "constant", detail: "null", doc: "C++ null pointer literal." },
];

export const CPP_TYPES = [
  "void", "bool", "byte", "char", "int", "long", "short", "float", "double", "unsigned", "signed",
  "uint8_t", "int8_t", "uint16_t", "int16_t", "uint32_t", "int32_t", "size_t", "String",
  "Servo", "LiquidCrystal", "LiquidCrystal_I2C", "Adafruit_SSD1306", "Adafruit_NeoPixel", "DHT", "Stepper",
] as const;

export const CPP_KEYWORDS = [
  "const", "static", "volatile", "struct", "class", "enum", "typedef", "using", "auto", "constexpr",
  "public", "private", "protected", "return", "break", "continue", "switch", "case", "default",
  "sizeof", "new", "delete", "this", "else", "do",
] as const;

// ---- MicroPython Built-in Modules, Classes & Functions ----

export const PY_BUILTIN_CLASSES: Record<string, BuiltinClass> = {
  machine: {
    name: "machine",
    doc: "MicroPython hardware control module (GPIO, PWM, ADC, I²C, SPI, UART, Timers).",
    members: [
      { name: "Pin", kind: "method", params: ["id", "mode", "pull"], returns: "Pin", doc: "Create a GPIO Pin controller.", pinParam: 0 },
      { name: "PWM", kind: "method", params: ["pin", "freq", "duty_u16"], returns: "PWM", doc: "Create a hardware PWM output on a pin.", pinParam: 0 },
      { name: "ADC", kind: "method", params: ["pin"], returns: "ADC", doc: "Create an analog-to-digital converter on an ADC pin.", pinParam: 0 },
      { name: "I2C", kind: "method", params: ["id", "scl", "sda", "freq"], returns: "I2C", doc: "Create a hardware I²C bus controller." },
      { name: "SoftI2C", kind: "method", params: ["scl", "sda", "freq"], returns: "I2C", doc: "Create a software bit-banged I²C bus." },
      { name: "SPI", kind: "method", params: ["id", "baudrate", "sck", "mosi", "miso"], returns: "SPI", doc: "Create an SPI bus controller." },
      { name: "UART", kind: "method", params: ["id", "baudrate", "tx", "rx"], returns: "UART", doc: "Create a UART serial interface." },
      { name: "Timer", kind: "method", params: ["id"], returns: "Timer", doc: "Create a periodic or one-shot hardware timer." },
      { name: "freq", kind: "method", params: [], returns: "int", doc: "Get or set CPU frequency in Hz." },
      { name: "reset", kind: "method", params: [], returns: "None", doc: "Reset the microcontroller." },
    ],
  },
  Pin: {
    name: "Pin",
    doc: "MicroPython GPIO pin (`from machine import Pin`).",
    ctorParams: ["id", "mode", "pull"],
    members: [
      { name: "value", kind: "method", params: ["x"], returns: "int", doc: "Get pin level (0/1) or set output value." },
      { name: "on", kind: "method", params: [], returns: "None", doc: "Drive output pin HIGH (1)." },
      { name: "off", kind: "method", params: [], returns: "None", doc: "Drive output pin LOW (0)." },
      { name: "toggle", kind: "method", params: [], returns: "None", doc: "Invert current output pin state." },
      { name: "irq", kind: "method", params: ["handler", "trigger"], returns: "None", doc: "Register an edge interrupt callback." },
      { name: "IN", kind: "constant", doc: "Input pin mode." },
      { name: "OUT", kind: "constant", doc: "Output pin mode." },
      { name: "PULL_UP", kind: "constant", doc: "Enable internal pull-up resistor." },
      { name: "PULL_DOWN", kind: "constant", doc: "Enable internal pull-down resistor." },
      { name: "IRQ_RISING", kind: "constant", doc: "Trigger IRQ on rising edge." },
      { name: "IRQ_FALLING", kind: "constant", doc: "Trigger IRQ on falling edge." },
    ],
  },
  PWM: {
    name: "PWM",
    doc: "MicroPython PWM controller (`from machine import PWM`).",
    ctorParams: ["pin", "freq", "duty_u16"],
    members: [
      { name: "freq", kind: "method", params: ["hz"], returns: "int", doc: "Get or set PWM frequency in Hz." },
      { name: "duty", kind: "method", params: ["val"], returns: "int", doc: "Set 10-bit duty cycle (0–1023, ESP32)." },
      { name: "duty_u16", kind: "method", params: ["val"], returns: "int", doc: "Set 16-bit duty cycle (0–65535)." },
      { name: "duty_ns", kind: "method", params: ["ns"], returns: "int", doc: "Set pulse width directly in nanoseconds (great for servos!)." },
      { name: "deinit", kind: "method", params: [], returns: "None", doc: "Disable PWM output on this pin." },
    ],
  },
  ADC: {
    name: "ADC",
    doc: "MicroPython analog input (`from machine import ADC`).",
    ctorParams: ["pin"],
    members: [
      { name: "read", kind: "method", params: [], returns: "int", doc: "Read 12-bit analog value (0–4095, ESP32)." },
      { name: "read_u16", kind: "method", params: [], returns: "int", doc: "Read normalized 16-bit analog value (0–65535)." },
      { name: "atten", kind: "method", params: ["level"], returns: "None", doc: "Set ESP32 input attenuation (e.g., `ADC.ATTN_11DB` for 0–3.3V)." },
      { name: "ATTN_11DB", kind: "constant", doc: "Full-scale ~0–3.3V input range on ESP32." },
    ],
  },
  I2C: {
    name: "I2C",
    doc: "MicroPython I²C bus controller.",
    members: [
      { name: "scan", kind: "method", params: [], returns: "list[int]", doc: "Scan bus and return list of responding 7-bit addresses." },
      { name: "writeto", kind: "method", params: ["addr", "buf"], returns: "int", doc: "Write bytes to I²C peripheral at `addr`." },
      { name: "readfrom", kind: "method", params: ["addr", "nbytes"], returns: "bytes", doc: "Read `nbytes` from I²C peripheral at `addr`." },
      { name: "readfrom_mem", kind: "method", params: ["addr", "memaddr", "nbytes"], returns: "bytes", doc: "Read bytes starting at register `memaddr`." },
      { name: "writeto_mem", kind: "method", params: ["addr", "memaddr", "buf"], returns: "None", doc: "Write bytes starting at register `memaddr`." },
    ],
  },
  SPI: {
    name: "SPI",
    doc: "MicroPython SPI bus controller.",
    members: [
      { name: "write", kind: "method", params: ["buf"], returns: "None", doc: "Write bytes out over MOSI." },
      { name: "read", kind: "method", params: ["nbytes"], returns: "bytes", doc: "Read `nbytes` from MISO." },
      { name: "write_readinto", kind: "method", params: ["write_buf", "read_buf"], returns: "None", doc: "Full-duplex SPI transfer." },
    ],
  },
  UART: {
    name: "UART",
    doc: "MicroPython UART serial port.",
    members: [
      { name: "any", kind: "method", params: [], returns: "int", doc: "Return number of bytes available to read." },
      { name: "read", kind: "method", params: ["nbytes"], returns: "bytes", doc: "Read bytes from UART receive buffer." },
      { name: "readline", kind: "method", params: [], returns: "bytes", doc: "Read a newline-terminated line." },
      { name: "write", kind: "method", params: ["buf"], returns: "int", doc: "Write bytes/string to UART TX." },
    ],
  },
  Timer: {
    name: "Timer",
    doc: "MicroPython periodic / one-shot timer.",
    members: [
      { name: "init", kind: "method", params: ["period", "mode", "callback"], returns: "None", doc: "Start timer (`period` in ms, `Timer.PERIODIC` or `Timer.ONE_SHOT`)." },
      { name: "deinit", kind: "method", params: [], returns: "None", doc: "Stop and release the timer." },
      { name: "PERIODIC", kind: "constant", doc: "Repeat callback every `period` ms." },
      { name: "ONE_SHOT", kind: "constant", doc: "Fire callback once after `period` ms." },
    ],
  },
  time: {
    name: "time",
    doc: "MicroPython timing and sleep utilities.",
    members: [
      { name: "sleep", kind: "method", params: ["seconds"], returns: "None", doc: "Sleep for the given number of seconds (float allowed)." },
      { name: "sleep_ms", kind: "method", params: ["ms"], returns: "None", doc: "Sleep for `ms` milliseconds." },
      { name: "sleep_us", kind: "method", params: ["us"], returns: "None", doc: "Sleep for `us` microseconds." },
      { name: "ticks_ms", kind: "method", params: [], returns: "int", doc: "Return increasing millisecond counter." },
      { name: "ticks_us", kind: "method", params: [], returns: "int", doc: "Return increasing microsecond counter." },
      { name: "ticks_diff", kind: "method", params: ["ticks1", "ticks2"], returns: "int", doc: "Compute wrap-safe difference `ticks1 - ticks2`." },
    ],
  },
  network: {
    name: "network",
    doc: "MicroPython Wi-Fi networking module.",
    members: [
      { name: "WLAN", kind: "method", params: ["interface_id"], returns: "WLAN", doc: "Create Wi-Fi interface (`network.STA_IF` or `network.AP_IF`)." },
      { name: "STA_IF", kind: "constant", doc: "Wi-Fi station (client) interface ID." },
      { name: "AP_IF", kind: "constant", doc: "Wi-Fi access point interface ID." },
    ],
  },
  WLAN: {
    name: "WLAN",
    doc: "MicroPython Wi-Fi interface object.",
    members: [
      { name: "active", kind: "method", params: ["is_active"], returns: "bool", doc: "Power on (`True`) or off (`False`) the Wi-Fi radio." },
      { name: "connect", kind: "method", params: ["ssid", "password"], returns: "None", doc: "Connect to a Wi-Fi access point." },
      { name: "isconnected", kind: "method", params: [], returns: "bool", doc: "Return True when connected with an IP address." },
      { name: "ifconfig", kind: "method", params: [], returns: "tuple", doc: "Return `(ip, subnet, gateway, dns)` tuple." },
      { name: "scan", kind: "method", params: [], returns: "list", doc: "Scan for nearby Wi-Fi networks." },
    ],
  },
  SSD1306_I2C: {
    name: "SSD1306_I2C",
    doc: "MicroPython SSD1306 128×64 OLED framebuffer driver (`from ssd1306 import SSD1306_I2C`).",
    ctorParams: ["width", "height", "i2c", "addr"],
    members: [
      { name: "fill", kind: "method", params: ["col"], returns: "None", doc: "Fill entire screen (0 = black, 1 = white)." },
      { name: "text", kind: "method", params: ["string", "x", "y", "col"], returns: "None", doc: "Draw 8×8 text string at pixel `(x, y)`." },
      { name: "pixel", kind: "method", params: ["x", "y", "col"], returns: "None", doc: "Set pixel `(x, y)` to `col` (0 or 1)." },
      { name: "line", kind: "method", params: ["x1", "y1", "x2", "y2", "col"], returns: "None", doc: "Draw a line from `(x1, y1)` to `(x2, y2)`." },
      { name: "rect", kind: "method", params: ["x", "y", "w", "h", "col"], returns: "None", doc: "Draw rectangle outline." },
      { name: "fill_rect", kind: "method", params: ["x", "y", "w", "h", "col"], returns: "None", doc: "Draw solid filled rectangle." },
      { name: "show", kind: "method", params: [], returns: "None", doc: "Push framebuffer to the OLED display." },
      { name: "invert", kind: "method", params: ["flag"], returns: "None", doc: "Invert display colors (`1` or `0`)." },
    ],
  },
  NeoPixel: {
    name: "NeoPixel",
    doc: "MicroPython WS2812 RGB LED driver (`from neopixel import NeoPixel`).",
    ctorParams: ["pin", "n"],
    members: [
      { name: "fill", kind: "method", params: ["rgb"], returns: "None", doc: "Fill all pixels with an `(r, g, b)` tuple." },
      { name: "write", kind: "method", params: [], returns: "None", doc: "Send buffered RGB values to the LEDs." },
    ],
  },
  DHT22: {
    name: "DHT22",
    doc: "MicroPython DHT22 temperature/humidity sensor (`import dht`).",
    ctorParams: ["pin"],
    members: [
      { name: "measure", kind: "method", params: [], returns: "None", doc: "Trigger a new sensor measurement." },
      { name: "temperature", kind: "method", params: [], returns: "float", doc: "Return last measured temperature in °C." },
      { name: "humidity", kind: "method", params: [], returns: "float", doc: "Return last measured relative humidity (%)." },
    ],
  },
  DHT11: {
    name: "DHT11",
    doc: "MicroPython DHT11 temperature/humidity sensor (`import dht`).",
    ctorParams: ["pin"],
    members: [
      { name: "measure", kind: "method", params: [], returns: "None", doc: "Trigger a new sensor measurement." },
      { name: "temperature", kind: "method", params: [], returns: "int", doc: "Return last measured temperature in °C." },
      { name: "humidity", kind: "method", params: [], returns: "int", doc: "Return last measured relative humidity (%)." },
    ],
  },
  dht: {
    name: "dht",
    doc: "MicroPython DHT11 / DHT22 sensor module.",
    members: [
      { name: "DHT11", kind: "method", params: ["pin"], returns: "DHT11", doc: "Create a DHT11 sensor on `pin`." },
      { name: "DHT22", kind: "method", params: ["pin"], returns: "DHT22", doc: "Create a DHT22 sensor on `pin`." },
    ],
  },
  neopixel: {
    name: "neopixel",
    doc: "MicroPython addressable WS2812 RGB LED module.",
    members: [
      { name: "NeoPixel", kind: "method", params: ["pin", "n"], returns: "NeoPixel", doc: "Create a NeoPixel strip of `n` LEDs on `pin`." },
    ],
  },
  ssd1306: {
    name: "ssd1306",
    doc: "MicroPython SSD1306 OLED display module.",
    members: [
      { name: "SSD1306_I2C", kind: "method", params: ["width", "height", "i2c", "addr"], returns: "SSD1306_I2C", doc: "Create an I²C SSD1306 OLED display." },
    ],
  },
};

export const PY_CORE_FUNCTIONS: readonly BuiltinFn[] = [
  { name: "print", params: ["*values"], returns: "None", doc: "Print values to the Serial REPL." },
  { name: "len", params: ["obj"], returns: "int", doc: "Return the number of items in a container." },
  { name: "range", params: ["start", "stop", "step"], returns: "range", doc: "Generate an immutable integer sequence." },
  { name: "int", params: ["x"], returns: "int", doc: "Convert value to integer." },
  { name: "float", params: ["x"], returns: "float", doc: "Convert value to floating-point number." },
  { name: "str", params: ["x"], returns: "str", doc: "Convert value to string." },
  { name: "bytes", params: ["source"], returns: "bytes", doc: "Create an immutable byte sequence." },
  { name: "bytearray", params: ["size"], returns: "bytearray", doc: "Create a mutable byte buffer." },
  { name: "min", params: ["a", "b"], returns: "T", doc: "Return the smallest argument." },
  { name: "max", params: ["a", "b"], returns: "T", doc: "Return the largest argument." },
  { name: "abs", params: ["x"], returns: "number", doc: "Return absolute value of x." },
  { name: "round", params: ["x", "ndigits"], returns: "number", doc: "Round number to `ndigits` decimal places." },
  { name: "sum", params: ["iterable"], returns: "number", doc: "Sum items of an iterable." },
  { name: "enumerate", params: ["iterable"], returns: "iterator", doc: "Yield `(index, value)` pairs." },
  { name: "zip", params: ["*iterables"], returns: "iterator", doc: "Aggregate elements from multiple iterables." },
  { name: "isinstance", params: ["obj", "cls"], returns: "bool", doc: "Return True if `obj` is an instance of `cls`." },
  { name: "Pin", params: ["id", "mode", "pull"], returns: "Pin", doc: "Create a GPIO Pin (`from machine import Pin`).", pinParam: 0 },
  { name: "PWM", params: ["pin", "freq", "duty_u16"], returns: "PWM", doc: "Create a PWM output (`from machine import PWM`).", pinParam: 0 },
  { name: "ADC", params: ["pin"], returns: "ADC", doc: "Create an ADC input (`from machine import ADC`).", pinParam: 0 },
  { name: "I2C", params: ["id", "scl", "sda", "freq"], returns: "I2C", doc: "Create an I²C bus (`from machine import I2C`)." },
  { name: "SPI", params: ["id", "baudrate"], returns: "SPI", doc: "Create an SPI bus (`from machine import SPI`)." },
  { name: "UART", params: ["id", "baudrate"], returns: "UART", doc: "Create a UART port (`from machine import UART`)." },
  { name: "Timer", params: ["id"], returns: "Timer", doc: "Create a Timer (`from machine import Timer`)." },
  { name: "NeoPixel", params: ["pin", "n"], returns: "NeoPixel", doc: "Create a NeoPixel strip (`from neopixel import NeoPixel`)." },
  { name: "SSD1306_I2C", params: ["width", "height", "i2c", "addr"], returns: "SSD1306_I2C", doc: "Create an SSD1306 OLED (`from ssd1306 import SSD1306_I2C`)." },
];

export const PY_KEYWORDS = [
  "import", "from", "as", "def", "class", "return", "if", "elif", "else", "for", "while", "break",
  "continue", "pass", "try", "except", "finally", "raise", "with", "yield", "lambda", "global",
  "nonlocal", "and", "or", "not", "in", "is", "async", "await", "True", "False", "None",
] as const;

export const PY_MODULES = [
  "machine", "time", "utime", "network", "neopixel", "dht", "ssd1306", "ujson", "json",
  "urequests", "math", "random", "sys", "os", "gc", "asyncio", "uasyncio", "struct",
] as const;
