/*
 * Blink for the lioslab RP2040 model.
 *
 *   GP25  LED, toggles every 500 ms
 *   GP0   UART0 TX, prints a tick counter
 *   GP15  button input with pull-up (active low)
 *   GP16  output, high while the button is held
 *
 * Emulator-only: there is no second-stage bootloader and no clock setup, so
 * this image will not boot on a physical Pico. It assumes clk_sys = 125 MHz.
 */
#include <stdint.h>

#define REG(addr) (*(volatile uint32_t *)(addr))

#define RESETS_BASE     0x4000c000u
#define IO_BANK0_BASE   0x40014000u
#define PADS_BANK0_BASE 0x4001c000u
#define UART0_BASE      0x40034000u
#define SIO_BASE        0xd0000000u
#define ALIAS_CLR       0x3000u

#define RESETS_RESET_DONE REG(RESETS_BASE + 0x08)
#define GPIO_CTRL(n)      REG(IO_BANK0_BASE + 4 + 8 * (n))
#define PAD(n)            REG(PADS_BANK0_BASE + 4 + 4 * (n))
#define UART0_DR          REG(UART0_BASE + 0x00)
#define UART0_FR          REG(UART0_BASE + 0x18)
#define UART0_IBRD        REG(UART0_BASE + 0x24)
#define UART0_FBRD        REG(UART0_BASE + 0x28)
#define UART0_LCR_H       REG(UART0_BASE + 0x2c)
#define UART0_CR          REG(UART0_BASE + 0x30)
#define SIO_GPIO_IN       REG(SIO_BASE + 0x04)
#define SIO_GPIO_OUT_SET  REG(SIO_BASE + 0x14)
#define SIO_GPIO_OUT_CLR  REG(SIO_BASE + 0x18)
#define SIO_GPIO_OUT_XOR  REG(SIO_BASE + 0x1c)
#define SIO_GPIO_OE_SET   REG(SIO_BASE + 0x24)

#define SYST_CSR REG(0xe000e010u)
#define SYST_RVR REG(0xe000e014u)
#define SYST_CVR REG(0xe000e018u)

#define LED    25
#define BUTTON 15
#define MIRROR 16

static volatile uint32_t ticks;

void SysTick_Handler(void) {
    ticks++;
}

static void uart_putc(char c) {
    while (UART0_FR & (1u << 5)) {}
    UART0_DR = (uint32_t)c;
}

static void uart_puts(const char *s) {
    while (*s) uart_putc(*s++);
}

/* Decimal without division: the M0+ has no divide instruction. */
static void uart_putu(uint32_t v) {
    static const uint32_t pow10[] = {1000000000u, 100000000u, 10000000u, 1000000u, 100000u,
                                     10000u,      1000u,      100u,      10u,      1u};
    int started = 0;
    for (int i = 0; i < 10; i++) {
        char digit = '0';
        while (v >= pow10[i]) {
            v -= pow10[i];
            digit++;
        }
        if (digit != '0' || started || i == 9) {
            uart_putc(digit);
            started = 1;
        }
    }
}

int main(void) {
    const uint32_t blocks = (1u << 5) | (1u << 8) | (1u << 22); /* IO_BANK0, PADS_BANK0, UART0 */
    REG(RESETS_BASE + ALIAS_CLR) = blocks;
    while ((RESETS_RESET_DONE & blocks) != blocks) {}

    GPIO_CTRL(LED) = 5;
    GPIO_CTRL(MIRROR) = 5;
    GPIO_CTRL(BUTTON) = 5;
    PAD(BUTTON) = (1u << 6) | (1u << 3); /* input enable, pull-up */
    SIO_GPIO_OE_SET = (1u << LED) | (1u << MIRROR);

    GPIO_CTRL(0) = 2; /* UART0 TX */
    UART0_IBRD = 67;  /* 115200 baud at 125 MHz */
    UART0_FBRD = 52;
    UART0_LCR_H = 0x70;
    UART0_CR = 0x301;

    uart_puts("lioslab blink\r\n");

    SYST_RVR = 125000 - 1; /* 1 ms */
    SYST_CVR = 0;
    SYST_CSR = 7;

    uint32_t next_toggle = 500;
    uint32_t count = 0;
    for (;;) {
        __asm__ volatile("wfi");

        if (SIO_GPIO_IN & (1u << BUTTON))
            SIO_GPIO_OUT_CLR = 1u << MIRROR;
        else
            SIO_GPIO_OUT_SET = 1u << MIRROR;

        if ((int32_t)(ticks - next_toggle) >= 0) {
            next_toggle += 500;
            SIO_GPIO_OUT_XOR = 1u << LED;
            uart_puts("tick ");
            uart_putu(++count);
            uart_puts("\r\n");
        }
    }
}
