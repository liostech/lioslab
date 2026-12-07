// Runs random instructions from RAM and prints a hash of the results per
// class. Comparing the output with another Cortex-M3 (real or QEMU's
// stm32vldiscovery) checks the CPU core.
#include "../common/hal.h"
#define REG(a) (*(volatile uint32_t *)(a))
extern uint32_t __stack_top;
int main(void);
static void hang(void);
void Reset_Handler(void) { main(); for (;;) {} }
static void fault(void);
__attribute__((section(".vectors"), used)) void (*const vectors[16])(void) = {
  (void (*)(void))&__stack_top, Reset_Handler, hang, fault, hang, hang, hang,
};
static uint32_t state[16]; // r0-r12, apsr
static uint32_t mem[160];
static uint16_t code[16] __attribute__((aligned(8)));
static uint32_t seed;
static uint32_t insn0, insn1;

void putch(char c) {
  while (!(REG(0x40013800) & 0x80)) {}
  REG(0x40013804) = (uint8_t)c;
}
static void hex(uint32_t v) { for (int i = 28; i >= 0; i -= 4) putch("0123456789abcdef"[v >> i & 15]); }
static void hang(void) { print("hang\n"); for (;;) {} }
static void fault(void) { print("fault "); hex(insn0); putch(' '); hex(insn1); putch('\n'); for (;;) {} }
static uint32_t rnd(void) { seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5; return seed; }
static uint32_t r16(void) { uint32_t r; do r = rnd() >> 7 & 15; while (r > 12 || r == 8); return r; }
static uint32_t interesting(void) {
  switch (rnd() >> 5 & 7) {
    case 0: return rnd() >> 24;
    case 1: return 0xFFFFFFFF - (rnd() >> 24);
    case 2: return 0x80000000 + (rnd() >> 28);
    case 3: return 0x7FFFFFFF - (rnd() >> 28);
    case 4: return 0;
    default: return rnd();
  }
}
__attribute__((naked)) static void run(uint32_t *s, void *f) {
  __asm__("push {r4-r11, lr}\n push {r0}\n mov lr, r1\n"
          "ldr r1, [r0, #52]\n msr apsr_nzcvq, r1\n"
          "push {lr}\n"
          "ldm r0, {r0-r12}\n"
          "pop {lr}\n bx lr\n");
}
// The random code ends by branching here.
__attribute__((naked, used)) static void back(void) {
  __asm__("push {r12}\n ldr r12, [sp, #4]\n stm r12, {r0-r11}\n"
          "pop {r0}\n str r0, [r12, #48]\n mrs r1, apsr\n str r1, [r12, #52]\n"
          "add sp, #4\n pop {r4-r11, pc}\n");
}
static void emit(int cls) {
  uint32_t a = 0, b = 0, w = 1;
  switch (cls) {
    case 0: a = rnd() >> 16 & 0x3FFF; w = 0; break;                       // shift, add, mov, cmp imm
    case 1: a = 0x4000 | (rnd() >> 16 & 0x3FF); w = 0; break;             // ALU
    case 2: a = 0x4400 | (rnd() >> 22 & 3) << 8; if ((a >> 8 & 3) == 3) a &= ~0x300u;
            { uint32_t d = r16(); a |= r16() << 3 | (d & 7) | (d & 8) << 4; } w = 0;
            if ((a & 0x300) == 0x100 && !(a & 0xC0)) a = 0x4288;
            break; // hi regs
    case 3: a = 0xB200 | (rnd() >> 24); w = 0; break;                     // extend
    case 4: a = 0xBA00 | (rnd() >> 24); if ((a & 0xC0) == 0x80) a ^= 0x40; w = 0; break;
    case 5: { static const uint8_t ops[] = {0, 1, 2, 3, 4, 8, 10, 11, 13, 14};  // modified immediate
            a = 0xF000 | ops[rnd() % 10] << 5 | (rnd() >> 20 & 0x400) | (rnd() >> 9 & 16) | r16();
            b = (rnd() >> 8 & 0x70FF) | r16() << 8; if ((b >> 12 & 7) < 4 && !(a & 0x400) && (b >> 12 & 3)) b |= 1; break; }
    case 6: { static const uint8_t ops[] = {0, 1, 2, 3, 4, 8, 10, 11, 13, 14};  // shifted register
            a = 0xEA00 | ops[rnd() % 10] << 5 | (rnd() >> 9 & 16) | r16();
            b = (rnd() >> 8 & 0x70F0) | r16() << 8 | r16(); break; }
    case 7: { // TST TEQ CMN CMP
            static const uint8_t t[] = {0, 4, 8, 13};
            a = ((rnd() & 64) ? 0xF010 : 0xEA10) | t[rnd() >> 9 & 3] << 5 | r16();
            b = a & 0x1000 ? 0xF00 | (rnd() >> 8 & 0xFF) | 0x4000 : 0xF00 | (rnd() >> 8 & 0x70F0) | r16(); break; }
    case 8: { static const uint8_t ops[] = {0, 10, 4, 12};                // plain immediate
            a = 0xF200 | ops[rnd() >> 8 & 3] << 4 | (rnd() >> 20 & 0x400) | r16(); b = (rnd() >> 8 & 0x70FF) | r16() << 8; break; }
    case 9: { uint32_t l = rnd() >> 9 & 31, m = rnd() >> 9 & 31;          // bit fields
            if (m < l) { uint32_t t = l; l = m; m = t; }
            switch (rnd() >> 9 & 3) {
              case 0: a = 0xF360 | r16(); b = m; break;
              case 1: a = 0xF36F; b = m; break;
              case 2: a = 0xF340 | r16(); b = m - l; break;
              default: a = 0xF3C0 | r16(); b = m - l; }
            b |= r16() << 8 | (l >> 2) << 12 | (l & 3) << 6; break; }
    case 10: { uint32_t n = rnd() >> 9 & 31, u = rnd() >> 11 & 1, s = rnd() >> 12 & 1; // saturate
            if (s && !n) n = 1;
            a = (u ? 0xF380 : 0xF300) | s << 5 | r16(); b = r16() << 8 | (n >> 2) << 12 | (n & 3) << 6 | (rnd() >> 9 & 31); break; }
    case 11: a = 0xFA00 | (rnd() >> 9 & 7) << 4 | r16(); b = 0xF000 | r16() << 8 | r16(); break;
    case 12: { static const uint8_t k[] = {0, 1, 4, 5}; a = 0xFA0F | k[rnd() >> 9 & 3] << 4; b = 0xF080 | r16() << 8 | r16() | (rnd() >> 9 & 0x30); break; }
    case 13: { uint32_t m = r16(); a = 0xFA90 | m; b = 0xF080 | r16() << 8 | m | (rnd() >> 9 & 0x30);
            if (rnd() & 32) { a |= 0x20; b &= ~0x30u; } break; }
    case 14: { uint32_t s = rnd() >> 9 & 1; a = 0xFB00 | r16(); b = r16() << 8 | r16() | s << 4 | (s ? r16() : (rnd() & 256) ? 15 : r16()) << 12; break; }
    case 15: { static const uint8_t k[] = {0, 2, 4, 6}; uint32_t lo = r16(), hi; do hi = r16(); while (hi == lo);
            a = 0xFB80 | k[rnd() >> 9 & 3] << 4 | r16(); b = lo << 12 | hi << 8 | r16(); break; }
    case 16: a = 0xFB90 | (rnd() >> 9 & 2) << 4 | r16(); b = 0xF0F0 | r16() << 8 | r16(); break;
    case 17: { uint32_t t = r16();     // loads and stores, imm8
            static const uint16_t op[] = {0xF800, 0xF820, 0xF840, 0xF810, 0xF830, 0xF850, 0xF910, 0xF930};
            a = op[rnd() >> 9 & 7] | 8; b = t << 12 | 0x800 | (rnd() >> 8 & 0xFF);
            static const uint16_t pw[] = {0x400, 0x500, 0x700, 0x300, 0x100}; b |= pw[rnd() % 5];
            if ((b & 0x700) == 0x600) b ^= 0x200; break; }
    case 18: { static const uint16_t op[] = {0xF880, 0xF8A0, 0xF8C0, 0xF890, 0xF8B0, 0xF8D0, 0xF990, 0xF9B0};
            a = op[rnd() >> 9 & 7] | 8; b = r16() << 12 | (rnd() >> 8 & 0xFF); break; }
    case 19: a = 0xE840 | (rnd() >> 9 & 1) << 4 | (rnd() >> 9 & 2) << 4 | 0x100 | (rnd() & 0x80) | 8;
            { uint32_t t = r16(), u; do u = r16(); while (u == t); b = t << 12 | u << 8 | (rnd() >> 10 & 31); } break;
    case 20: { uint32_t up = rnd() >> 9 & 1; a = (up ? 0xE880 : 0xE900) | (rnd() >> 11 & 1) << 4 | (rnd() >> 11 & 2) << 4 | 8;
            b = (rnd() >> 8 & 0x1EFF) | 3; break; }
    case 21: a = 0x6000 + rnd() % 0x3000; a = (a & ~0x38u) | 7 << 3; w = 0; break; // 16-bit loads and stores through r7
    case 22: a = 0xF3AF; b = 0x8000; break;                               // NOP.W
  }
  int n = 0;
  // A third of them under IT with a random condition; IT is not for flag-only hints.
  if (cls < 17 && rnd() % 3 == 0) code[n++] = 0xBF08 | (rnd() % 14) << 4;
  code[n++] = a;
  if (w) code[n++] = b;
  if (n & 1) code[n++] = 0xBF00;
  insn0 = a; insn1 = b;
  // push {r0}; push {r0}; ldr r0,[pc,#4]; str r0,[sp,#4]; pop {r0, pc}; target
  code[n++] = 0xB401; code[n++] = 0xB401; code[n++] = 0x4801; code[n++] = 0x9001; code[n++] = 0xBD01;
  if (n & 1) code[n++] = 0xBF00;
  // Literal where the LDR looks: aligned (its address + 4) + 4.
  uint32_t t = (uint32_t)back | 1;
  code[n] = (uint16_t)t; code[n + 1] = (uint16_t)(t >> 16);
}
int main(void) {
  seed = 1;
  REG(0x40021018) |= 1 << 14 | 1 << 2;
  REG(0x40010804) = 0x444444B4;
  REG(0x40013808) = 69;
  REG(0x4001380C) = 0x200C;
  for (int cls = 0; cls < 23; cls++) {
    uint32_t h = 0x811C9DC5;
    for (int i = 0; i < 4000; i++) {
      for (int k = 0; k < 13; k++) state[k] = interesting();
      state[13] = rnd() & 0xF0000000;
      for (int k = 0; k < 160; k++) if (i == 0) mem[k] = rnd();
      if (cls >= 17) state[8] = (uint32_t)(mem + 80) + (cls == 19 || cls == 20 ? 0 : rnd() & 3);
      if (cls == 21) state[7] = (uint32_t)mem + (rnd() & 0x1C);
      emit(cls);
      run(state, (void *)((uint32_t)code | 1));
      if (cls >= 17) state[8] -= (uint32_t)mem;
      if (cls == 21) state[7] = 0;
      for (int k = 0; k < 14; k++) h = (h ^ state[k]) * 16777619u;
      for (int k = 0; cls >= 17 && k < 160; k++) h = (h ^ mem[k]) * 16777619u;
#ifdef TRACE
      if (cls == TRACE) { hex(insn0); putch(' '); hex(insn1); putch(' '); hex(code[0]); putch(' '); hex(h); putch('\n'); }
#endif
    }
    print("class ");
    print_int(cls);
    putch(' ');
    hex(h);
    putch('\n');
  }
  print("done\n");
  for (;;) {}
}
