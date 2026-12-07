// Tours the parts bench: a button, a potentiometer, a PWM-dimmed LED, an HC-SR04
// distance sensor and an SSD1306 OLED on I2C, without any library but Wire.
#include <Wire.h>

#if defined(ARDUINO_ARCH_ESP32)
  #if defined(CONFIG_IDF_TARGET_ESP32)
    enum { BUTTON = 4, LED = 25, POT = 34, TRIG = 26, ECHO = 27, SDA_ = 21, SCL_ = 22 };
  #elif defined(CONFIG_IDF_TARGET_ESP32C3)
    enum { BUTTON = 3, LED = 4, POT = 0, TRIG = 5, ECHO = 6, SDA_ = 18, SCL_ = 19 };
  #else
    enum { BUTTON = 4, LED = 5, POT = 1, TRIG = 6, ECHO = 7, SDA_ = 8, SCL_ = 9 };
  #endif
  const int ADC_MAX = 4095;
#elif defined(ARDUINO_ARCH_RP2040)
  enum { BUTTON = 15, LED = 14, POT = A0, TRIG = 16, ECHO = 17 };
  const int ADC_MAX = 1023;
  #define Serial Serial1
#elif defined(ARDUINO_ARCH_STM32)
  enum { BUTTON = PB12, LED = PA6, POT = PA0, TRIG = PB13, ECHO = PB14 };
  const int ADC_MAX = 1023;
#else
  enum { BUTTON = 2, LED = 9, POT = A0, TRIG = 7, ECHO = 8 };
  const int ADC_MAX = 1023;
#endif

#if defined(ARDUINO_ARCH_STM32)
// The core's pulseIn keeps the pin mask in 8 bits, so it misses pins 8 to 15.
static unsigned long pulse(int pin, unsigned long timeout) {
  unsigned long t0 = micros();
  while (!digitalRead(pin)) if (micros() - t0 > timeout) return 0;
  unsigned long t = micros();
  while (digitalRead(pin)) if (micros() - t0 > timeout) return 0;
  return micros() - t;
}
#else
#define pulse(pin, timeout) pulseIn(pin, HIGH, timeout)
#endif

static void cmd(uint8_t c) {
  Wire.beginTransmission(0x3C);
  Wire.write(0x00);
  Wire.write(c);
  Wire.endTransmission();
}

static bool oled;

// Fills page rows: one bar per value, 0..128 columns wide.
static void bar(uint8_t page, int width) {
  if (!oled) return;
  cmd(0xB0 | page);
  cmd(0x00);
  cmd(0x10);
  for (int x = 0; x < 128; x += 16) {
    Wire.beginTransmission(0x3C);
    Wire.write(0x40);
    for (int i = x; i < x + 16; i++) Wire.write(i < width ? 0x7E : (i == 127 || i == 0 ? 0x7E : 0x42));
    Wire.endTransmission();
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(BUTTON, INPUT_PULLUP);
  pinMode(LED, OUTPUT);
  pinMode(TRIG, OUTPUT);
  pinMode(ECHO, INPUT);
#if defined(ARDUINO_ARCH_ESP32)
  Wire.begin(SDA_, SCL_);
#else
  Wire.begin();
#endif
  Wire.beginTransmission(0x3C);
  oled = Wire.endTransmission() == 0;
  if (oled) {
    const uint8_t init[] = {0xAE, 0x20, 0x02, 0x8D, 0x14, 0xA1, 0xC8, 0x81, 0xCF, 0xA6, 0xA4, 0xAF};
    for (unsigned i = 0; i < sizeof init; i++) cmd(init[i]);
    for (uint8_t p = 0; p < 8; p++) bar(p, 0);
  }
  Serial.print("oled=");
  Serial.println(oled ? "yes" : "no");
}

void loop() {
  static int n = 0;
  bool pressed = digitalRead(BUTTON) == LOW;
  int pot = (long)analogRead(POT) * 100 / ADC_MAX;
  digitalWrite(TRIG, LOW);
  delayMicroseconds(4);
  digitalWrite(TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG, LOW);
  long us = pulse(ECHO, 40000);
  int cm = us / 58;
  analogWrite(LED, pressed ? 255 : pot * 255 / 100);
  bar(1, pot * 128 / 100);
  bar(3, cm > 400 ? 128 : cm * 128 / 400);
  bar(5, pressed ? 128 : 0);
  if (n++ % 5 == 0) {
    Serial.print("button=");
    Serial.print(pressed);
    Serial.print(" pot=");
    Serial.print(pot);
    Serial.print("% distance=");
    Serial.print(cm);
    Serial.println("cm");
  }
  delay(40);
}
