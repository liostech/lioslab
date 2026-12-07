// Built-in multi-board templates ready to load and run with 1 click.

import type { Project } from "@lioslab/sdk";
import { MAIN, type SourceFile } from "./files.ts";

export interface MultiBoardPreset {
  id: string;
  name: string;
  project: Project;
  filesByBoard: Record<string, SourceFile[]>;
}

const UNO_UART_TX = `// Board #1 (Uno) — sends PING over TX (D1) to Board #2 RX (D0)
// and prints any PONG reply received on RX (D0).

unsigned long lastPing = 0;
int seq = 1;
String line;

void setup() {
  pinMode(LED_BUILTIN, OUTPUT);
  Serial.begin(115200);
  Serial.println("Board #1 ready (UART TX -> Board #2 RX)");
}

void loop() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\\n') {
      line.trim();
      if (line.length()) {
        digitalWrite(LED_BUILTIN, HIGH);
        Serial.print("Got reply: ");
        Serial.println(line);
        delay(80);
        digitalWrite(LED_BUILTIN, LOW);
      }
      line = "";
    } else if (c != '\\r') {
      line += c;
    }
  }

  if (millis() - lastPing >= 1200) {
    lastPing = millis();
    Serial.print("PING ");
    Serial.println(seq++);
  }
}
`;

const UNO_UART_RX = `// Board #2 (Uno) — receives PING on RX (D0), blinks LED, and replies PONG on TX (D1).

String line;

void setup() {
  pinMode(LED_BUILTIN, OUTPUT);
  Serial.begin(115200);
  Serial.println("Board #2 ready (waiting for PING)");
}

void loop() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\\n') {
      line.trim();
      if (line.startsWith("PING")) {
        digitalWrite(LED_BUILTIN, HIGH);
        Serial.print("PONG ");
        Serial.println(line.substring(5));
        delay(120);
        digitalWrite(LED_BUILTIN, LOW);
      }
      line = "";
    } else if (c != '\\r') {
      line += c;
    }
  }
}
`;

const UNO_GPIO_TX = `// Board #1 (Uno) — Press the push button on D4 to send HIGH on D8 -> Board #2 D2.
// On boot it sends one short test pulse, then directly follows the button.

const int BTN_PIN = 4;
const int OUT_PIN = 8;
int lastSent = -1;

void setup() {
  pinMode(BTN_PIN, INPUT_PULLUP);
  pinMode(OUT_PIN, OUTPUT);
  pinMode(LED_BUILTIN, OUTPUT);
  Serial.begin(115200);
  Serial.println("Board #1 GPIO Sender ready — press button to trigger Board #2 LED");
  // Short startup handshake pulse so both boards confirm the link.
  digitalWrite(OUT_PIN, HIGH);
  digitalWrite(LED_BUILTIN, HIGH);
  delay(300);
  digitalWrite(OUT_PIN, LOW);
  digitalWrite(LED_BUILTIN, LOW);
}

void loop() {
  int out = (digitalRead(BTN_PIN) == LOW) ? HIGH : LOW;
  digitalWrite(OUT_PIN, out);
  digitalWrite(LED_BUILTIN, out);
  if (out != lastSent) {
    lastSent = out;
    Serial.println(out ? "BTN pressed -> TX D8 = HIGH" : "BTN released -> TX D8 = LOW");
  }
  delay(10);
}
`;

const UNO_GPIO_RX = `// Board #2 (Uno) — reads digital input on D2 (from Board #1 D8)
// and mirrors it to external LED on D9 + onboard LED.

const int IN_PIN = 2;
const int LED_PIN = 9;
int lastVal = -1;

void setup() {
  pinMode(IN_PIN, INPUT);
  pinMode(LED_PIN, OUTPUT);
  pinMode(LED_BUILTIN, OUTPUT);
  Serial.begin(115200);
  Serial.println("Board #2 GPIO Receiver ready (listening on D2)");
}

void loop() {
  int val = digitalRead(IN_PIN);
  digitalWrite(LED_PIN, val);
  digitalWrite(LED_BUILTIN, val);
  if (val != lastVal) {
    lastVal = val;
    Serial.println(val ? "RX D2 = HIGH -> LED ON" : "RX D2 = LOW -> LED OFF");
  }
  delay(10);
}
`;

const ESP32_HTTP_SERVER = `// Board #1 (ESP32, 192.168.77.50 / board.local) — HTTP Server on port 80.
// Receives sensor readings from Board #2 and turns on LED (IO2) when temp >= 28 C.

#include <WiFi.h>

WiFiServer server(80);
const int LED_PIN = 2;

void setup() {
  pinMode(LED_PIN, OUTPUT);
  Serial.begin(115200);
  WiFi.begin("lioslab");
  while (WiFi.status() != WL_CONNECTED) delay(100);
  server.begin();
  Serial.print("Server ready at http://");
  Serial.println(WiFi.localIP());
}

void loop() {
  WiFiClient client = server.available();
  if (!client) {
    delay(10);
    return;
  }
  String req = client.readStringUntil('\\n');
  req.trim();
  while (client.available()) client.read();

  int idx = req.indexOf("v=");
  float temp = idx > 0 ? req.substring(idx + 2).toFloat() : 0;
  digitalWrite(LED_PIN, temp >= 28.0 ? HIGH : LOW);

  Serial.print("HTTP RX: ");
  Serial.print(req);
  Serial.print(" -> temp=");
  Serial.print(temp, 1);
  Serial.println(" C");

  client.println("HTTP/1.1 200 OK");
  client.println("Content-Type: text/plain");
  client.println("Connection: close");
  client.println();
  client.print(temp >= 28.0 ? "ALERT HIGH TEMP" : "OK");
  client.stop();
}
`;

const ESP32_HTTP_CLIENT = `// Board #2 (ESP32, 192.168.77.51 / board2.local) — Sensor HTTP Client.
// Reads potentiometer on IO34 and sends GET /temp?v=... to board.local every 2 s.

#include <WiFi.h>

unsigned long lastSend = 0;

void setup() {
  Serial.begin(115200);
  WiFi.begin("lioslab");
  while (WiFi.status() != WL_CONNECTED) delay(100);
  Serial.print("Sensor ready at ");
  Serial.println(WiFi.localIP());
}

void loop() {
  if (millis() - lastSend < 2000) {
    delay(20);
    return;
  }
  lastSend = millis();

  int raw = analogRead(34);
  float temp = 20.0 + (raw / 4095.0) * 16.0;

  WiFiClient client;
  if (!client.connect("board.local", 80)) {
    Serial.println("Cannot reach board.local:80");
    return;
  }
  client.print("GET /temp?v=");
  client.print(temp, 1);
  client.println(" HTTP/1.1");
  client.println("Host: board.local");
  client.println("Connection: close");
  client.println();

  unsigned long start = millis();
  while (client.connected() && !client.available() && millis() - start < 1500) delay(10);
  String body;
  while (client.available()) body += (char)client.read();
  client.stop();
  int split = body.indexOf("\\r\\n\\r\\n");
  Serial.print("Sent ");
  Serial.print(temp, 1);
  Serial.print(" C -> ");
  Serial.println(split >= 0 ? body.substring(split + 4) : body);
}
`;

const UNO_SPI_MASTER = `// Board #1 (Uno) — Hardware SPI Master.
// Sends a counter byte over MOSI (D11), then clocks back the Slave's doubled reply on MISO (D12).

#include <SPI.h>

uint8_t value = 1;

void setup() {
  pinMode(SS, OUTPUT);
  digitalWrite(SS, HIGH);
  SPI.begin();
  Serial.begin(115200);
  Serial.println("Board #1 SPI Master ready");
}

void loop() {
  digitalWrite(SS, LOW);
  SPI.transfer(value);
  delayMicroseconds(150);
  uint8_t reply = SPI.transfer(0);
  digitalWrite(SS, HIGH);

  Serial.print("Master TX=");
  Serial.print(value);
  Serial.print(" -> Slave RX=");
  Serial.println(reply);

  value = (value >= 100) ? 1 : (value + 1);
  delay(900);
}
`;

const UNO_SPI_SLAVE = `// Board #2 (Uno) — Hardware SPI Slave using ISR(SPI_STC_vect).
// Receives a byte from Master, doubles it into SPDR, and blinks the LED on D6.

const int LED_PIN = 6;
volatile uint8_t lastRx = 0;
volatile bool gotByte = false;

ISR(SPI_STC_vect) {
  uint8_t b = SPDR;
  if (b != 0) {
    lastRx = b;
    SPDR = (uint8_t)(b * 2);
    gotByte = true;
  }
}

void setup() {
  pinMode(LED_PIN, OUTPUT);
  pinMode(MISO, OUTPUT);
  SPCR |= _BV(SPE) | _BV(SPIE);
  Serial.begin(115200);
  Serial.println("Board #2 SPI Slave ready (doubler)");
}

void loop() {
  if (gotByte) {
    uint8_t rx = lastRx;
    gotByte = false;
    digitalWrite(LED_PIN, HIGH);
    Serial.print("Slave got ");
    Serial.print(rx);
    Serial.print(" -> replied ");
    Serial.println((uint8_t)(rx * 2));
    delay(120);
    digitalWrite(LED_PIN, LOW);
  }
}
`;

export const MULTI_BOARD_PRESETS: MultiBoardPreset[] = [
  {
    id: "uno-uart-chat",
    name: "2× Uno: Serial UART Ping-Pong",
    project: {
      version: 2,
      board: "uno",
      boardPos: { x: 40, y: 80 },
      boards: [
        { id: "board", board: "uno", x: 40, y: 80 },
        { id: "board2", board: "uno", x: 420, y: 80 },
      ],
      parts: [],
      wires: [
        { from: "board.D1", to: "board2.D0", color: "#f59e0b" },
        { from: "board2.D1", to: "board.D0", color: "#3b82f6" },
        { from: "board.GND", to: "board2.GND", color: "#555" },
      ],
      customParts: [],
    },
    filesByBoard: {
      board: [{ name: MAIN, text: UNO_UART_TX }],
      board2: [{ name: MAIN, text: UNO_UART_RX }],
    },
  },
  {
    id: "uno-gpio-bridge",
    name: "2× Uno: Digital GPIO Trigger",
    project: {
      version: 2,
      board: "uno",
      boardPos: { x: 40, y: 80 },
      boards: [
        { id: "board", board: "uno", x: 40, y: 80 },
        { id: "board2", board: "uno", x: 420, y: 80 },
      ],
      parts: [
        { id: "button1", type: "button", x: 40, y: 320 },
        { id: "led1", type: "led", x: 770, y: 110, props: { color: "green" } },
        { id: "r1", type: "resistor", x: 770, y: 200, props: { ohms: 330 } },
      ],
      wires: [
        { from: "board.D8", to: "board2.D2", color: "#10b981" },
        { from: "board.GND", to: "board2.GND", color: "#555" },
        { from: "button1.1a", to: "board.D4", color: "#3b82f6" },
        { from: "button1.2a", to: "board.GND", color: "#555" },
        { from: "led1.A", to: "board2.D9", color: "#f59e0b" },
        { from: "led1.K", to: "r1.1", color: "#555" },
        { from: "r1.2", to: "board2.GND", color: "#555" },
      ],
      customParts: [],
    },
    filesByBoard: {
      board: [{ name: MAIN, text: UNO_GPIO_TX }],
      board2: [{ name: MAIN, text: UNO_GPIO_RX }],
    },
  },
  {
    id: "esp32-lan-http",
    name: "2× ESP32: Virtual LAN HTTP",
    project: {
      version: 2,
      board: "esp32",
      boardPos: { x: 80, y: 70 },
      boards: [
        { id: "board", board: "esp32", x: 80, y: 70 },
        { id: "board2", board: "esp32", x: 320, y: 70 },
      ],
      parts: [
        { id: "pot1", type: "potentiometer", x: 490, y: 120 },
      ],
      wires: [
        { from: "pot1.1", to: "board2.GND", color: "#555" },
        { from: "pot1.2", to: "board2.3V3", color: "#e5484d" },
        { from: "pot1.W", to: "board2.IO34", color: "#10b981" },
      ],
      customParts: [],
    },
    filesByBoard: {
      board: [{ name: MAIN, text: ESP32_HTTP_SERVER }],
      board2: [{ name: MAIN, text: ESP32_HTTP_CLIENT }],
    },
  },
  {
    id: "uno-spi-bridge",
    name: "2× Uno: Hardware SPI Master ↔ Slave",
    project: {
      version: 2,
      board: "uno",
      boardPos: { x: 40, y: 80 },
      boards: [
        { id: "board", board: "uno", x: 40, y: 80 },
        { id: "board2", board: "uno", x: 420, y: 80 },
      ],
      parts: [
        { id: "led1", type: "led", x: 770, y: 110, props: { color: "blue" } },
        { id: "r1", type: "resistor", x: 770, y: 200, props: { ohms: 330 } },
      ],
      wires: [
        { from: "board.D13", to: "board2.D13", color: "#a855f7" },
        { from: "board.D11", to: "board2.D11", color: "#f59e0b" },
        { from: "board.D12", to: "board2.D12", color: "#3b82f6" },
        { from: "board.D10", to: "board2.D10", color: "#10b981" },
        { from: "board.GND", to: "board2.GND", color: "#555" },
        { from: "led1.A", to: "board2.D6", color: "#60a5fa" },
        { from: "led1.K", to: "r1.1", color: "#555" },
        { from: "r1.2", to: "board2.GND", color: "#555" },
      ],
      customParts: [],
    },
    filesByBoard: {
      board: [{ name: MAIN, text: UNO_SPI_MASTER }],
      board2: [{ name: MAIN, text: UNO_SPI_SLAVE }],
    },
  },
];
