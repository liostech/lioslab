// Exercises every peripheral the emulator models through the stock Arduino API.
// The expected output is checked by the engine tests on every chip that runs it.
#include <SPI.h>
#include <Wire.h>

#if defined(ARDUINO_ARCH_ESP32)
#if CONFIG_IDF_TARGET_ESP32C3
#define PIN_IRQ 3
#else
#define PIN_IRQ 4
#endif
#define PIN_PWM 6
#if CONFIG_IDF_TARGET_ESP32
#define PIN_ANALOG 36
#undef PIN_PWM
#define PIN_PWM 25
#elif CONFIG_IDF_TARGET_ESP32S3
#define PIN_ANALOG 1
#else
#define PIN_ANALOG 0
#endif
#ifndef LED_BUILTIN
#define LED_BUILTIN 2
#endif
#elif defined(ARDUINO_ARCH_RP2040)
#define PIN_IRQ 15
#define PIN_PWM 14
#define PIN_ANALOG A0
#define Serial Serial1
#elif defined(ARDUINO_ARCH_STM32)
#define PIN_IRQ PB12
#define PIN_PWM PA6
#define PIN_ANALOG PA0
#else
#define PIN_IRQ 2
#define PIN_PWM 9
#define PIN_ANALOG A0
#endif

volatile int irqs = 0;
void onIrq() { irqs++; }

void setup() {
  Serial.begin(115200);
  Serial.println(F("selftest"));

  pinMode(LED_BUILTIN, OUTPUT);
  pinMode(PIN_IRQ, INPUT_PULLUP);
  Serial.print(F("pullup="));
  Serial.println(digitalRead(PIN_IRQ));
  attachInterrupt(digitalPinToInterrupt(PIN_IRQ), onIrq, FALLING);

  unsigned long t0 = micros();
  delay(10);
  unsigned long dt = micros() - t0;
  Serial.print(F("delay10="));
  Serial.println(dt > 8900 && dt < 10200 ? F("ok") : F("bad"));

  Serial.print(F("analog="));
  Serial.println(analogRead(PIN_ANALOG));

  Serial.print(F("float="));
  Serial.println(sqrt(2.0) * 1000.0, 3);

  Wire.begin();
  Wire.beginTransmission(0x3C);
  Serial.print(F("i2c3c="));
  Serial.println(Wire.endTransmission());
  Wire.beginTransmission(0x3D);
  Serial.print(F("i2c3d="));
  Serial.println(Wire.endTransmission());
  Wire.requestFrom(0x3C, 2);
  Serial.print(F("i2cread="));
  while (Wire.available()) Serial.print(Wire.read(), HEX);
  Serial.println();

  SPI.begin();
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  Serial.print(F("spi="));
  Serial.println(SPI.transfer(0x5A), HEX);
  SPI.endTransaction();

  analogWrite(PIN_PWM, 64);
  Serial.println(F("ready"));
}

void loop() {
  static int seen = 0;
  if (seen != irqs) {
    seen = irqs;
    Serial.print(F("irq="));
    Serial.println(seen);
  }
  if (Serial.available()) {
    Serial.print(F("echo="));
    Serial.println((char)Serial.read());
  }
  digitalWrite(LED_BUILTIN, (millis() / 250) % 2);
}
