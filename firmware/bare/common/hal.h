// What the shared demos need from a chip. Each directory next to this one
// implements it.
#pragma once
#include <stdint.h>
enum pin { PIN_BUTTON, PIN_LED, PIN_TRIG, PIN_ECHO, PIN_ONBOARD };
void hal_init(void); // console, pins, I2C, PWM on PIN_LED
void pin_set(enum pin p, int v);
int pin_get(enum pin p);
void led_duty(int v); // 0..255
int adc_percent(void); // -1 without an ADC
int i2c_write(int addr, const uint8_t *b, int n); // 1 when acknowledged
uint32_t micros(void);
void putch(char c);

static inline void delay_us(uint32_t us) { uint32_t t = micros(); while (micros() - t < us) {} }
static inline void print(const char *s) { while (*s) putch(*s++); }
static inline void print_int(int v) {
  char b[12];
  int n = 0;
  unsigned u = v < 0 ? -(unsigned)v : (unsigned)v;
  do b[n++] = (char)('0' + u % 10); while (u /= 10);
  if (v < 0) putch('-');
  while (n) putch(b[--n]);
}
