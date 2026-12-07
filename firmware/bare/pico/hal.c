// RP2040. Emulator-only like firmware/blink: no second-stage boot loader, and
// clk_sys is assumed to be 125 MHz.
#include "../common/hal.h"
#define REG(a) (*(volatile uint32_t *)(a))
#define RESETS 0x4000C000u
#define GPIO_CTRL(n) REG(0x40014004u + 8 * (n))
#define PAD(n) REG(0x4001C004u + 4 * (n))
#define UART(o) REG(0x40034000u + (o))
#define I2C(o) REG(0x40044000u + (o))
#define ADC(o) REG(0x4004C000u + (o))
#define PWM(o) REG(0x40050000u + 0x14 * 7 + (o))
#define SIO(o) REG(0xD0000000u + (o))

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
__attribute__((section(".vectors"), used)) void (*const vectors[16])(void) = {
  (void (*)(void))&__stack_top, Reset_Handler, hang, hang,
};

// The M0+ has no divider.
typedef struct { unsigned q, r; } divmod;
static divmod udivide(unsigned a, unsigned b) {
  divmod d = {0, 0};
  for (int i = 31; i >= 0; i--) {
    d.r = d.r << 1 | (a >> i & 1);
    if (d.r >= b) { d.r -= b; d.q |= 1u << i; }
  }
  return d;
}
unsigned __aeabi_uidiv(unsigned a, unsigned b) { return udivide(a, b).q; }
int __aeabi_idiv(int a, int b) {
  unsigned q = udivide(a < 0 ? -(unsigned)a : a, b < 0 ? -(unsigned)b : b).q;
  return (a ^ b) < 0 ? -(int)q : (int)q;
}
// Quotient in r0, remainder in r1.
uint64_t __aeabi_uidivmod(unsigned a, unsigned b) {
  divmod d = udivide(a, b);
  return d.q | (uint64_t)d.r << 32;
}
uint64_t __aeabi_idivmod(int a, int b) {
  int q = __aeabi_idiv(a, b);
  return (unsigned)q | (uint64_t)(unsigned)(a - q * b) << 32;
}
void *memcpy(void *d, const void *s, unsigned n) { char *p = d; const char *q = s; while (n--) *p++ = *q++; return d; }
void __aeabi_memcpy(void *d, const void *s, unsigned n) { memcpy(d, s, n); }

static const uint8_t PINS[] = {15, 14, 16, 17, 25};

void hal_init(void) {
  uint32_t blocks = 1 | 1 << 3 | 1 << 5 | 1 << 8 | 1 << 14 | 1 << 21 | 1 << 22;
  REG(RESETS + 0x3000) = blocks;
  while ((REG(RESETS + 8) & blocks) != blocks) {}
  REG(0x4005802C) = 1 << 9 | 12; // 1 µs tick
  GPIO_CTRL(0) = 2;
  GPIO_CTRL(1) = 2;
  UART(0x24) = 67;
  UART(0x28) = 52;
  UART(0x2C) = 0x70;
  UART(0x30) = 0x301;
  GPIO_CTRL(15) = GPIO_CTRL(16) = GPIO_CTRL(17) = GPIO_CTRL(25) = 5;
  PAD(15) = 1 << 6 | 1 << 3;
  PAD(17) = 1 << 6;
  SIO(0x24) = 1 << 16 | 1 << 25;
  GPIO_CTRL(14) = 4; // PWM 7A
  PWM(4) = 125 << 4;
  PWM(0x10) = 1019;
  PWM(0) = 1;
  GPIO_CTRL(26) = 31;
  PAD(26) = 0;
  ADC(0) = 1;
  while (!(ADC(0) & 1 << 8)) {}
  PAD(4) = PAD(5) = 1 << 6 | 1 << 3;
  GPIO_CTRL(4) = GPIO_CTRL(5) = 3;
  I2C(0x6C) = 0;
  I2C(0x00) = 0x165; // master, fast, restart, no slave, stop status when empty
  I2C(0x1C) = 120;
  I2C(0x20) = 190;
  I2C(0x6C) = 1;
}
void pin_set(enum pin p, int v) { SIO(v ? 0x14 : 0x18) = 1u << PINS[p]; }
int pin_get(enum pin p) { return SIO(4) >> PINS[p] & 1; }
void led_duty(int v) { PWM(0x0C) = (uint32_t)v * 4; }
int adc_percent(void) {
  ADC(0) = 1 | 1 << 2;
  while (!(ADC(0) & 1 << 8)) {}
  return (int)(ADC(4) * 100 / 4095);
}
int i2c_write(int addr, const uint8_t *b, int n) {
  I2C(0x6C) = 0;
  I2C(0x04) = (uint32_t)addr;
  I2C(0x6C) = 1;
  (void)I2C(0x40);
  for (int i = 0; i < n; i++) {
    while (!(I2C(0x70) & 2)) {}
    I2C(0x10) = b[i] | (i == n - 1) << 9;
  }
  while (!(I2C(0x34) & 1 << 9)) {}
  int ok = !(I2C(0x34) & 1 << 6);
  (void)I2C(0x40);
  return ok;
}
uint32_t micros(void) { return REG(0x40054028); }
void putch(char c) {
  if (c == '\n') putch('\r');
  while (UART(0x18) & 1 << 5) {}
  UART(0) = (uint8_t)c;
}
