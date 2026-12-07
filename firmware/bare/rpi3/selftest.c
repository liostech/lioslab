// Exercises the parts of a Raspberry Pi 3 that bare-metal programs rely on.
#include "rpi3.h"

static int fails;
static void check(const char *name, int ok) {
  print(name);
  print(ok ? ": ok\n" : ": FAIL\n");
  fails += !ok;
}

static volatile int ticks, svc, aborts, cntticks, edges;
#define LOCAL(o) REG(0x40000000 + (o))
void on_irq(void) {
  uint32_t src = LOCAL(0x60);
  if (src & 2) {
    cntticks++;
    __asm__ volatile("msr cntp_tval_el0, %0" :: "r"(19200UL));
  }
  if (src & 0x100) {
    uint32_t p1 = REG(IO + 0xB204);
    if (p1 & 2) {
      ST_CS = 2;
      ST_C1 = ST_CLO + 500;
      ticks++;
    }
    if (REG(IO + 0xB208) & 1 << (49 - 32)) {
      GPEDS0 = GPEDS0;
      edges++;
    }
  }
}
void on_exception(uint64_t esr, uint64_t elr, uint64_t far) {
  uint32_t ec = esr >> 26;
  if (ec == 0x15) { svc = esr & 0xFFFF; return; }
  if (ec == 0x25) {
    aborts++;
    __asm__ volatile("msr elr_el1, %0" :: "r"(elr + 4));
    return;
  }
  print("exception esr=");
  print_hex(esr);
  print(" elr=");
  print_hex(elr);
  print(" far=");
  print_hex(far);
  print("\n");
  for (;;) __asm__ volatile("wfe");
}

static volatile long counter;
static volatile int online;
void secondary(uint64_t core) {
  (void)core;
  for (int i = 0; i < 1000; i++) __atomic_add_fetch(&counter, 1, __ATOMIC_SEQ_CST);
  __atomic_add_fetch(&online, 1, __ATOMIC_SEQ_CST);
}
extern void secondary_start(void);

static uint64_t l1[512] __attribute__((aligned(4096)));
static uint64_t l2[512] __attribute__((aligned(4096)));
static uint64_t l3[512] __attribute__((aligned(4096)));
static void mmu_on(void) {
  l1[0] = (uint64_t)l2 | 3;
  l1[1] = 0x40000000 | 1 << 10 | 1 << 2 | 1;
  for (uint64_t i = 0; i < 512; i++) {
    uint64_t pa = i << 21;
    l2[i] = pa | 1 << 10 | (pa >= 0x3F000000 ? 1 << 2 : 0) | 1;
  }
  // One 2 MB slot of small pages: an alias of 0x200000, a read-only one, and
  // the rest unmapped.
  l2[502] = (uint64_t)l3 | 3;
  l3[1] = 0x200000 | 1 << 10 | 3;
  l3[2] = 0x200000 | 2 << 6 | 1 << 10 | 3;
  __asm__ volatile("msr mair_el1, %0" :: "r"(0x00FFUL));
  __asm__ volatile("msr tcr_el1, %0" :: "r"(25UL | 25UL << 16 | 1UL << 23 | 2UL << 32 | 3UL << 12 | 1UL << 10 | 1UL << 8));
  __asm__ volatile("msr ttbr0_el1, %0" :: "r"(l1));
  __asm__ volatile("isb; tlbi vmalle1; dsb sy; isb");
  uint64_t s;
  __asm__ volatile("mrs %0, sctlr_el1" : "=r"(s));
  __asm__ volatile("msr sctlr_el1, %0; isb" :: "r"(s | 1 | 4 | 1 << 12));
}

static volatile uint32_t __attribute__((aligned(16))) mb[36];

int main(void) {
  uart_init();
  print("Raspberry Pi 3 self-test\n");
  uint64_t el;
  __asm__ volatile("mrs %0, CurrentEL" : "=r"(el));
  check("runs at EL1", el == 4);
  __asm__ volatile("svc #7");
  check("svc", svc == 7);

  uint32_t t = micros();
  uint64_t c0, c1, f;
  __asm__ volatile("mrs %0, cntfrq_el0; mrs %1, cntpct_el0" : "=r"(f), "=r"(c0));
  delay_us(2000);
  __asm__ volatile("mrs %0, cntpct_el0" : "=r"(c1));
  t = micros() - t;
  check("system timer", t >= 2000 && t < 2400);
  uint64_t us = (c1 - c0) * 1000000 / f;
  check("generic timer agrees", us >= 1950 && us < 2400);

  volatile double two = 2.0;
  double r = two;
  for (int i = 0; i < 6; i++) r = (r + two / r) / 2;
  check("double", (long)(r * 1e9) == 1414213562);
  float a[4] = {1, 2, 3, 4}, b[4] = {10, 20, 30, 40}, sum = 0;
  volatile float *va = a;
  for (int i = 0; i < 4; i++) sum += va[i] * b[i];
  check("float", sum == 300.0f);

  LOCAL(0x0C) = 0;
  REG(IO + 0xB210) = 2;
  ST_CS = 2;
  ST_C1 = ST_CLO + 500;
  LOCAL(0x40) = 2;
  __asm__ volatile("msr cntp_tval_el0, %0; msr cntp_ctl_el0, %1; msr daifclr, #2" :: "r"(19200UL), "r"(1UL));
  t = micros();
  while (micros() - t < 10300) __asm__ volatile("wfi");
  __asm__ volatile("msr cntp_ctl_el0, xzr");
  REG(IO + 0xB21C) = 2;
  check("system timer interrupt", ticks >= 18 && ticks <= 21);
  check("core timer interrupt", cntticks >= 9 && cntticks <= 11);

  gpio_func(17, OUT);
  gpio_write(17, 1);
  check("gpio high", gpio_read(17));
  gpio_write(17, 0);
  check("gpio low", !gpio_read(17));
  gpio_func(22, OUT);
  gpio_write(22, 1);
  GPFEN0 = 1 << 22;
  REG(IO + 0xB214) = 1 << (49 - 32);
  gpio_write(22, 0);
  delay_us(50);
  GPFEN0 = 0;
  REG(IO + 0xB220) = 1 << (49 - 32);
  check("gpio edge interrupt", edges == 1);
  __asm__ volatile("msr daifset, #2");

  uint32_t q[] = {0, 0, 0x10005, 8, 0, 0, 0, 0x10002, 4, 0, 0, 0};
  for (unsigned i = 0; i < sizeof q / 4; i++) mb[i] = q[i];
  mb[0] = sizeof q;
  check("mailbox", mbox_call(mb));
  check("memory size", mb[6] >= 64u << 20);

  *(volatile uint32_t *)0x200000 = 0x12345678;
  mmu_on();
  uint64_t alias = 502UL << 21;
  check("mmu alias", *(volatile uint32_t *)(alias + 0x1000) == 0x12345678);
  *(volatile uint32_t *)(alias + 0x1000) = 0xCAFE;
  check("mmu write", *(volatile uint32_t *)0x200000 == 0xCAFE);
  *(volatile uint32_t *)(alias + 0x2000) = 1;
  check("read-only page", aborts == 1 && *(volatile uint32_t *)0x200000 == 0xCAFE);
  (void)*(volatile uint32_t *)(alias + 0x3000);
  check("unmapped page", aborts == 2);

  uint64_t s;
  __asm__ volatile("mrs %0, sctlr_el1" : "=r"(s));
  __asm__ volatile("msr sctlr_el1, %0; isb" :: "r"(s & ~1UL));
  for (int c = 1; c < 4; c++) *(volatile uint64_t *)(0xD8 + 8UL * c) = (uint64_t)secondary_start;
  __asm__ volatile("dsb sy; sev");
  for (int i = 0; i < 1000; i++) __atomic_add_fetch(&counter, 1, __ATOMIC_SEQ_CST);
  t = micros();
  while (online < 3 && micros() - t < 500000) {}
  check("four cores", online == 3 && counter == 4000);

  print(fails ? "FAILED\n" : "ALL OK\n");
  for (;;) {
    int ch = getch();
    if (ch >= 0) { print("echo "); putch(ch); print("\n"); }
  }
}
