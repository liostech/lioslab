#include "rpi3.h"
uint32_t micros(void) { return ST_CLO; }

void gpio_func(int pin, int func) {
  volatile uint32_t *r = &GPFSEL(pin / 10);
  int s = pin % 10 * 3;
  *r = (*r & ~(7u << s)) | (uint32_t)func << s;
}
void delay_us(uint32_t us) {
  uint32_t t = micros();
  while (micros() - t < us) {}
}
void gpio_pull(int pin, int pull) {
  GPPUD = pull;
  delay_us(2);
  GPPUDCLK0 = 1u << pin;
  delay_us(2);
  GPPUD = 0;
  GPPUDCLK0 = 0;
}
#define UART(o) REG(IO + 0x201000 + (o))
void uart_init(void) {
  UART(0x30) = 0;
  gpio_func(14, ALT0);
  gpio_func(15, ALT0);
  UART(0x44) = 0x7FF;
  UART(0x24) = 26; // 115200 at 48 MHz
  UART(0x28) = 3;
  UART(0x2C) = 0x70;
  UART(0x30) = 0x301;
}
void putch(char c) {
  if (c == '\n') putch('\r');
  while (UART(0x18) & 0x20) {}
  UART(0) = (uint8_t)c;
}
int getch(void) { return UART(0x18) & 0x10 ? -1 : (int)(UART(0) & 0xFF); }
void print(const char *s) { while (*s) putch(*s++); }
void print_int(long v) {
  char b[24];
  int n = 0;
  unsigned long u = v < 0 ? -(unsigned long)v : v;
  do b[n++] = '0' + u % 10; while (u /= 10);
  if (v < 0) putch('-');
  while (n) putch(b[--n]);
}
void print_hex(uint64_t v) {
  for (int i = 60; i >= 0; i -= 4) putch("0123456789abcdef"[v >> i & 15]);
}
int mbox_call(volatile uint32_t *buf) {
  uint32_t a = (uint32_t)(uintptr_t)buf | 8;
  __asm__ volatile("dsb sy");
  while (REG(IO + 0xB8B8) & 0x80000000) {}
  REG(IO + 0xB8A0) = a;
  for (;;) {
    while (REG(IO + 0xB898) & 0x40000000) {}
    if (REG(IO + 0xB880) == a) break;
  }
  __asm__ volatile("dsb sy");
  return buf[1] == 0x80000000;
}
void *memset(void *d, int c, unsigned long n) { for (char *p = d; n--;) *p++ = c; return d; }
void *memcpy(void *d, const void *s, unsigned long n) { char *p = d; const char *q = s; while (n--) *p++ = *q++; return d; }
