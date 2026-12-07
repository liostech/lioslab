// Checks exceptions, interrupts and peripherals. Lines up to "core done" also
// hold on other Cortex-M3 machines such as QEMU's stm32vldiscovery.
#include "../common/hal.h"
#define REG(a) (*(volatile uint32_t *)(a))
#define REG16(a) (*(volatile uint16_t *)(a))
extern uint32_t __bss_start, __bss_end, __stack_top;
int main(void);
void Reset_Handler(void) {
  for (volatile uint32_t *d = &__bss_start; d < &__bss_end;) *d++ = 0;
  main();
  for (;;) {}
}
static volatile uint32_t order, svc_arg, faults, cfsr, ticks, tim2n, exti, dma;
static void note(uint32_t d) { order = order * 10 + d; }
__attribute__((naked)) static void svc(void) {
  __asm__("tst lr, #4\n ite eq\n mrseq r0, msp\n mrsne r0, psp\n b svc_c\n");
}
__attribute__((used)) void svc_c(uint32_t *f) {
  svc_arg = ((uint8_t *)f[6])[-2];
  f[0] += 5;
  REG(0xE000ED04) = 1 << 28; // PendSV has to wait
  note(1);
  __asm__("dsb\n isb");
  note(2);
}
static void pendsv(void) { note(3); }
__attribute__((naked)) static void hardfault(void) { __asm__("mrs r0, msp\n b fault_c\n"); }
__attribute__((used)) void fault_c(uint32_t *f) {
  faults++;
  cfsr = REG(0xE000ED28);
  REG(0xE000ED28) = cfsr;
  REG(0xE000ED2C) = 0xFFFFFFFF;
  f[6] += (*(uint16_t *)f[6] >> 11) >= 0x1D ? 4 : 2;
}
static void systick(void) { ticks++; }
static void irq_low(void) { note(4); REG(0xE000EF00) = 11; __asm__("dsb\n isb"); note(5); }
static void irq_high(void) { note(6); }
static void tim2(void) { REG(0x40000010) = ~1u; tim2n++; }
static void exti0(void) { REG(0x40010414) = 1; exti++; }
static void dma1(void) { REG(0x40020004) = 1 << 16; dma++; }
static void hang(void) { for (;;) {} }
__attribute__((section(".vectors"), used)) void (*const vectors[16 + 60])(void) = {
  (void (*)(void))&__stack_top, Reset_Handler, hang, hardfault, hardfault, hardfault, hardfault,
  [11] = svc, [14] = pendsv, [15] = systick, [16 + 6] = exti0, [16 + 10] = irq_low, [16 + 11] = irq_high, [16 + 15] = dma1, [16 + 28] = tim2,
};
void putch(char c) {
  if (c == '\n') putch('\r');
  while (!(REG(0x40013800) & 0x80)) {}
  REG(0x40013804) = (uint8_t)c;
}
static int bad;
static void check(const char *name, uint32_t got, uint32_t want) {
  print(name);
  if (got == want) { print(" ok\n"); return; }
  bad++;
  print(" FAIL got ");
  print_int((int)got);
  print(" want ");
  print_int((int)want);
  putch('\n');
}
__attribute__((noinline)) static int sel(int x) {
  switch (x) { case 0: return 11; case 1: return 7; case 2: return 90; case 3: return 41; case 4: return 5; default: return -1; }
}
static uint32_t psp_stack[64];
static uint8_t src[40], dst[40];

int main(void) {
  REG(0x40021014) |= 1;
  REG(0x40021018) |= 1 << 14 | 1 << 2 | 1;
  REG(0x4002101C) |= 1 | 3 << 27;
  REG(0x40010804) = 0x444444B4;
  REG(0x40013808) = 69;
  REG(0x4001380C) = 0x200C;

  REG(0xE000ED1C) = 0x20u << 24;                  // SVCall
  REG(0xE000ED20) = 0xF0u << 16 | 0x40u << 24;    // PendSV, SysTick
  register uint32_t r0 __asm__("r0") = 37;
  __asm__ volatile("svc #42" : "+r"(r0) : : "r1", "r2", "r3", "r12", "lr", "memory");
  check("svc result", r0, 42);
  check("svc number", svc_arg, 42);
  check("pendsv is last", order, 123);

  order = 0;
  REG(0xE000E408) = 0x80u << 16 | 0x30u << 24;    // IRQ 10, 11
  REG(0xE000E100) = 3 << 10;
  REG(0xE000EF00) = 10;
  __asm__("dsb\n isb");
  check("preemption", order, 465);
  order = 0;
  __asm__("msr basepri, %0" : : "r"(0x50));
  REG(0xE000EF00) = 10;
  __asm__("dsb\n isb");
  check("basepri masks", order, 0);
  REG(0xE000EF00) = 11;
  __asm__("dsb\n isb");
  check("basepri passes", order, 6);
  __asm__("msr basepri, %0" : : "r"(0));
  __asm__("dsb\n isb");
  check("basepri released", order, 6465);
  order = 0;
  __asm__("cpsid i");
  REG(0xE000EF00) = 11;
  __asm__("dsb\n isb");
  check("primask", order | (REG(0xE000E200) >> 11 & 1) << 8, 256);
  __asm__("cpsie i\n isb");
  check("primask released", order, 6);
  // Same group: no preemption.
  order = 0;
  REG(0xE000ED0C) = 0x05FA0700;
  REG(0xE000EF00) = 10;
  __asm__("dsb\n isb");
  check("priority groups", order, 456);
  REG(0xE000ED0C) = 0x05FA0000;

  __asm__ volatile("udf #0");
  check("undefined instruction", faults << 16 | cfsr >> 16, 0x10001);
  REG(0xE000ED14) |= 16;
  __asm__ volatile("udiv r0, r0, %0" : : "r"(0) : "r0");
  check("divide by zero", faults << 16 | cfsr >> 16, 0x20200);
  REG(0xE000ED24) |= 1 << 18;
  __asm__ volatile("udf.w #0");
  check("usage fault", faults << 16 | cfsr >> 16, 0x30001);

  __asm__("msr psp, %0" : : "r"(psp_stack + 64));
  uint32_t ctl;
  __asm__ volatile("movs r1, #2\n msr control, r1\n isb\n movs r0, #1\n svc #7\n mrs %0, control\n movs r1, #0\n msr control, r1\n isb" : "=&r"(ctl) : : "r0", "r1", "r2", "r3", "r12", "lr", "memory");
  check("process stack", ctl << 8 | svc_arg, 0x207);
  uint32_t v = 5, a = 0, b = 0;
  __asm__ volatile("ldrex r1, [%2]\n adds r1, #1\n strex %0, r1, [%2]\n strex %1, r1, [%2]" : "=&r"(a), "=&r"(b) : "r"(&v) : "r1", "memory", "cc");
  check("exclusive", v << 8 | b << 4 | a, 0x610);
  check("table branch", (uint32_t)(sel(0) + sel(2) * 100 + sel(4) * 10000), 59011);
  REG(0x22000000 + ((uint32_t)&v - 0x20000000) * 32 + 4 * 4) = 1;
  check("bit band", v, 22);
  REG(0xE000E014) = 999;
  REG(0xE000E018) = 0;
  REG(0xE000E010) = 7;
  while (ticks < 5) __asm__("wfi");
  REG(0xE000E010) = 0;
  check("systick", ticks, 5);
  print("core done\n");

  REG(0x40000028) = 7;
  REG(0x4000002C) = 99;
  REG(0x40000014) = 1;
  REG(0x40000010) = 0;
  REG(0x4000000C) = 1;
  REG(0xE000E100) = 1 << 28 | 1 << 6 | 1 << 15;
  REG(0x40000000) = 1;
  while (tim2n < 10) __asm__("wfi");
  REG(0x40000000) = 0;
  check("timer interrupt", tim2n, 10);
  REG(0x40010400) = 1;
  REG(0x40010410) = 1;
  __asm__("dsb\n isb");
  check("software exti", exti, 1);
  for (int i = 0; i < 40; i++) src[i] = (uint8_t)(i * 7 + 1);
  REG(0x40020058) = 0;
  // Channel 5: memory to memory.
  REG(0x4002005C) = 40;
  REG(0x40020060) = (uint32_t)src;
  REG(0x40020064) = (uint32_t)dst;
  REG(0x40020058) = 0x40C3;
  while (!dma) {}
  uint32_t same = 0;
  for (int i = 0; i < 40; i++) same += src[i] == dst[i];
  check("dma copy", same, 40);
  // Channel 4: console output.
  static const char text[] = "dma console ok\r\n";
  REG(0x40013814) = 0x80;
  REG(0x40020048) = sizeof text - 1;
  REG(0x4002004C) = 0x40013804;
  REG(0x40020050) = (uint32_t)text;
  REG(0x40020044) = 0x91;
  while (!(REG(0x40020000) & 1 << 13)) {}
  REG(0x40013814) = 0;
  REG(0x40020044) = 0;
  REG(0x40021014) |= 1 << 6;
  REG(0x40023008) = 1;
  REG(0x40023000) = 0x12345678;
  check("crc", REG(0x40023000), 0xDF8A8A2B);
  REG(0x40022004) = 0x45670123;
  REG(0x40022004) = 0xCDEF89AB;
  REG(0x40022010) = 2;
  REG(0x40022014) = 0x0801FC00;
  REG(0x40022010) = 0x42;
  while (REG(0x4002200C) & 1) {}
  REG(0x40022010) = 1;
  REG16(0x0801FC02) = 0xBEEF;
  REG(0x40022010) = 0x80;
  REG16(0x0801FC04) = 0x1111; // locked: ignored
  faults = 0;
  check("flash", REG(0x0801FC00) ^ REG16(0x0801FC04), 0xBEEFFFFF ^ 0xFFFF);
  REG(0x40007000) |= 1 << 8;
  REG(0x40006C04) = 0x55AA;
  check("backup register", REG(0x40006C04), 0x55AA);
  check("chip id", REG(0x1FFFF7E0) & 0xFFFF, 128);
  print(bad ? "FAILED\n" : "ALL OK\n");
  for (;;) __asm__("wfi");
}
