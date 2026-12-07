// The same tour as firmware/arduino/parts, without Arduino.
#include "hal.h"

static int oled;
static void cmd(uint8_t c) {
  uint8_t b[2] = {0, c};
  i2c_write(0x3C, b, 2);
}
static void bar(int page, int width) {
  if (!oled) return;
  cmd(0xB0 | page);
  cmd(0x00);
  cmd(0x10);
  for (int x = 0; x < 128; x += 8) {
    uint8_t b[9];
    b[0] = 0x40;
    for (int i = x; i < x + 8; i++) b[1 + i - x] = i < width || i == 127 || i == 0 ? 0x7E : 0x42;
    i2c_write(0x3C, b, 9);
  }
}
static int pulse(void) {
  uint32_t t = micros();
  while (!pin_get(PIN_ECHO)) if (micros() - t > 40000) return 0;
  t = micros();
  while (pin_get(PIN_ECHO)) if (micros() - t > 40000) return 0;
  return (int)(micros() - t);
}

int main(void) {
  static const uint8_t setup[] = {0xAE, 0x20, 0x02, 0x8D, 0x14, 0xA1, 0xC8, 0x81, 0xCF, 0xA6, 0xA4, 0xAF};
  hal_init();
  uint8_t none = 0;
  oled = i2c_write(0x3C, &none, 1);
  if (oled) {
    for (unsigned i = 0; i < sizeof setup; i++) cmd(setup[i]);
    for (int p = 0; p < 8; p++) bar(p, 0);
  }
  print("oled=");
  print(oled ? "yes\n" : "no\n");
  for (int n = 0;; n++) {
    int pressed = !pin_get(PIN_BUTTON);
    int pot = adc_percent();
    // Without a knob the LED breathes.
    int level = pot >= 0 ? pot : (n % 50 < 25 ? n % 50 : 50 - n % 50) * 4;
    pin_set(PIN_TRIG, 1);
    delay_us(10);
    pin_set(PIN_TRIG, 0);
    int cm = pulse() / 58;
    led_duty(pressed ? 255 : level * 255 / 100);
    bar(1, level * 128 / 100);
    bar(3, cm > 400 ? 128 : cm * 128 / 400);
    bar(5, pressed ? 128 : 0);
    if (n % 5 == 0) {
      print("button=");
      print_int(pressed);
      if (pot >= 0) { print(" pot="); print_int(pot); print("%"); }
      print(" distance=");
      print_int(cm);
      print("cm\n");
    }
    pin_set(PIN_ONBOARD, n / 5 & 1);
    delay_us(40000);
  }
}
