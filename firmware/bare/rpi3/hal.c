#include "rpi3.h"
#define delay_us unused_delay_us
#define print unused_print
#define print_int unused_print_int
#include "../common/hal.h"
#undef delay_us
#undef print
#undef print_int

static const uint8_t PINS[] = {17, 18, 23, 24};
static volatile uint32_t __attribute__((aligned(16))) mb[8];
#define PWM(o) REG(IO + 0x20C000 + (o))
#define CM(o) REG(IO + 0x101000 + (o))
#define BSC1(o) REG(IO + 0x804000 + (o))

void on_irq(void) {}
void on_exception(uint64_t esr, uint64_t elr, uint64_t far) {
  print("exception "); print_hex(esr); print(" at "); print_hex(elr); print(" address "); print_hex(far); print("\n");
  for (;;) __asm__ volatile("wfe");
}
void secondary(uint64_t core) { (void)core; }

void hal_init(void) {
  uart_init();
  gpio_func(17, IN);
  gpio_pull(17, 2);
  gpio_func(23, OUT);
  gpio_func(24, IN);
  gpio_pull(24, 0);
  // PWM0 at 1 kHz from the 19.2 MHz oscillator.
  gpio_func(18, ALT5);
  CM(0xA0) = 0x5A000001;
  CM(0xA4) = 0x5A000000 | 19 << 12;
  CM(0xA0) = 0x5A000011;
  PWM(0x10) = 1020;
  PWM(0x14) = 0;
  PWM(0x00) = 0x81;
  gpio_func(2, ALT0);
  gpio_func(3, ALT0);
  BSC1(0x14) = 1500;
}
void pin_set(enum pin p, int v) {
  if (p != PIN_ONBOARD) return gpio_write(PINS[p], v);
  // The activity LED hangs off the GPU's expander.
  mb[0] = 32; mb[1] = 0; mb[2] = 0x38041; mb[3] = 8; mb[4] = 0; mb[5] = 130; mb[6] = (uint32_t)v; mb[7] = 0;
  mbox_call(mb);
}
int pin_get(enum pin p) { return gpio_read(PINS[p]); }
void led_duty(int v) { PWM(0x14) = (uint32_t)v * 4; }
int adc_percent(void) { return -1; }
int i2c_write(int addr, const uint8_t *b, int n) {
  BSC1(0x0C) = (uint32_t)addr;
  BSC1(0x00) = 0x8010;
  BSC1(0x04) = 0x302;
  BSC1(0x08) = (uint32_t)n;
  BSC1(0x00) = 0x8080;
  for (int i = 0; i < n;) {
    uint32_t s = BSC1(0x04);
    if (s & 0x302) break;
    if (s & 0x10) BSC1(0x10) = b[i++];
  }
  while (!(BSC1(0x04) & 2)) {}
  uint32_t s = BSC1(0x04);
  BSC1(0x04) = 0x302;
  return !(s & 0x300);
}
