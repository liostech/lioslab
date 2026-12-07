// STM32F103 (Blue Pill) at 72 MHz from the 8 MHz crystal.
#include "../common/hal.h"
#define REG(a) (*(volatile uint32_t *)(a))
#define RCC(o) REG(0x40021000u + (o))
#define GPIOA(o) REG(0x40010800u + (o))
#define GPIOB(o) REG(0x40010C00u + (o))
#define GPIOC(o) REG(0x40011000u + (o))
#define USART(o) REG(0x40013800u + (o))
#define I2C(o) REG(0x40005400u + (o))
#define ADC(o) REG(0x40012400u + (o))
#define TIM2(o) REG(0x40000000u + (o))
#define TIM3(o) REG(0x40000400u + (o))

extern uint32_t __data_load, __data_start, __data_end, __bss_start, __bss_end, __stack_top;
int main(void);
void Reset_Handler(void) {
  uint32_t *src = &__data_load;
  for (volatile uint32_t *d = &__data_start; d < &__data_end;) *d++ = *src++;
  for (volatile uint32_t *d = &__bss_start; d < &__bss_end;) *d++ = 0;
  main();
  for (;;) {}
}
static void hang(void) { for (;;) {} }

// TIM2 counts microseconds; its update interrupt extends it to 32 bits.
static volatile uint32_t high;
static void tim2(void) {
  TIM2(0x10) = ~1u;
  high += 0x10000;
}
__attribute__((section(".vectors"), used)) void (*const vectors[16 + 60])(void) = {
  (void (*)(void))&__stack_top, Reset_Handler, hang, hang, hang, hang, hang, [16 + 28] = tim2,
};
uint32_t micros(void) {
  for (;;) {
    uint32_t h = high;
    uint32_t c = TIM2(0x24);
    if (h != high) continue;
    // Overflowed, interrupt still on its way.
    if (TIM2(0x10) & 1) continue;
    return h + c;
  }
}
void *memcpy(void *d, const void *s, unsigned n) { char *p = d; const char *q = s; while (n--) *p++ = *q++; return d; }
void __aeabi_memcpy(void *d, const void *s, unsigned n) { memcpy(d, s, n); }

// Button PB12, LED PA6, trigger PB13, echo PB14, onboard LED PC13 (low = on).
void hal_init(void) {
  REG(0x40022000) = 0x12; // two wait states
  RCC(0) |= 1 << 16;
  while (!(RCC(0) & 1 << 17)) {}
  RCC(4) = 7 << 18 | 1 << 16 | 4 << 8 | 2 << 14; // x9, APB1 / 2, ADC / 6
  RCC(0) |= 1 << 24;
  while (!(RCC(0) & 1 << 25)) {}
  RCC(4) |= 2;
  while ((RCC(4) & 12) != 8) {}
  RCC(0x18) |= 1 | 7 << 2 | 1 << 9 | 1 << 14;
  RCC(0x1C) |= 3 | 1 << 21;
  GPIOA(0) = 0x4B444440;           // PA6 PWM, PA0 analog
  GPIOA(4) = 0x444444B4;           // PA9 TX, PA10 RX
  GPIOB(0) = 0xFF444444;           // PB6, PB7 I2C
  GPIOB(4) = 0x44384444; // PB12 pull-up, PB13 out, PB14 in
  GPIOB(0x10) = 1 << 12;
  GPIOC(4) = 0x44344444;
  USART(8) = 625; // 115200 at 72 MHz
  USART(0xC) = 0x200C;
  TIM2(0x28) = 71;
  TIM2(0x2C) = 0xFFFF;
  TIM2(0x14) = 1;
  TIM2(0x10) = 0;
  TIM2(0x0C) = 1;
  REG(0xE000E100) = 1 << 28;
  TIM2(0) = 1;
  TIM3(0x28) = 71;
  TIM3(0x2C) = 254;
  TIM3(0x18) = 0x68;
  TIM3(0x20) = 1;
  TIM3(0x14) = 1;
  TIM3(0) = 0x81;
  ADC(8) = 1;
  ADC(0x10) = 7;
  ADC(8) = 1 | 1 << 2;
  while (ADC(8) & 1 << 2) {}
  I2C(4) = 36;
  I2C(0x1C) = 1 << 15 | 30;
  I2C(0x20) = 12;
  I2C(0) = 1;
}
void pin_set(enum pin p, int v) {
  if (p == PIN_ONBOARD) GPIOC(0x10) = v ? 1 << 29 : 1 << 13;
  else if (p == PIN_TRIG) GPIOB(0x10) = v ? 1 << 13 : 1 << 29;
  else if (p == PIN_LED) led_duty(v ? 255 : 0);
}
int pin_get(enum pin p) { return GPIOB(8) >> (p == PIN_BUTTON ? 12 : 14) & 1; }
void led_duty(int v) { TIM3(0x34) = (uint32_t)v; }
int adc_percent(void) {
  ADC(8) = 1;
  while (!(ADC(0) & 2)) {}
  return (int)(ADC(0x4C) * 100 / 4095);
}
int i2c_write(int addr, const uint8_t *b, int n) {
  int ok = 1;
  while (I2C(0x18) & 2) {}
  I2C(0) |= 1 << 8;
  while (!(I2C(0x14) & 1)) {}
  I2C(0x10) = (uint32_t)addr << 1;
  for (;;) {
    uint32_t s = I2C(0x14);
    if (s & 1 << 10) { ok = 0; break; }
    if (s & 2) { (void)I2C(0x18); break; }
  }
  for (int i = 0; ok && i < n; i++) {
    while (!(I2C(0x14) & 0x480)) {}
    if (I2C(0x14) & 1 << 10) ok = 0;
    else I2C(0x10) = b[i];
  }
  while (ok && !(I2C(0x14) & 0x404)) {}
  if (I2C(0x14) & 1 << 10) { ok = 0; I2C(0x14) = ~(1u << 10); }
  I2C(0) |= 1 << 9;
  while (I2C(0x18) & 2) {}
  return ok;
}
void putch(char c) {
  if (c == '\n') putch('\r');
  while (!(USART(0) & 0x80)) {}
  USART(4) = (uint8_t)c;
}
