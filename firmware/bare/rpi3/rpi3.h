#pragma once
#include <stdint.h>
#define REG(a) (*(volatile uint32_t *)(uintptr_t)(a))
#define IO 0x3F000000UL
#define GPFSEL(n) REG(IO + 0x200000 + 4 * (n))
#define GPSET0 REG(IO + 0x20001C)
#define GPCLR0 REG(IO + 0x200028)
#define GPLEV0 REG(IO + 0x200034)
#define GPEDS0 REG(IO + 0x200040)
#define GPFEN0 REG(IO + 0x200058)
#define GPPUD REG(IO + 0x200094)
#define GPPUDCLK0 REG(IO + 0x200098)
#define ST_CS REG(IO + 0x3000)
#define ST_CLO REG(IO + 0x3004)
#define ST_C1 REG(IO + 0x3010)

enum { IN = 0, OUT = 1, ALT0 = 4, ALT5 = 2 };
void gpio_func(int pin, int func);
void gpio_pull(int pin, int pull); // 0 none, 1 down, 2 up
static inline void gpio_write(int pin, int v) { if (v) GPSET0 = 1u << pin; else GPCLR0 = 1u << pin; }
static inline int gpio_read(int pin) { return GPLEV0 >> pin & 1; }
uint32_t micros(void);
void delay_us(uint32_t us);
void uart_init(void);
void putch(char c);
int getch(void); // -1 when nothing waits
void print(const char *s);
void print_int(long v);
void print_hex(uint64_t v);
int mbox_call(volatile uint32_t *buf); // property channel
