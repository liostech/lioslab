// Runs the cases from gen.py and prints a hash of the results per class. The
// same image gives the same output on QEMU and on lioslab's CPU cores.
#include <stdint.h>
#include "cases.h"

typedef uint32_t u32;
#ifdef __AVR__
typedef uint8_t word;
#define WORDS 33                        // r0-r31, SREG
#else
typedef u32 word;
#define WORDS 32
#endif

#ifdef __AVR__
word area[WORDS];
word mem[64];
#define NMEM 64
#define R(i) area[i]
#define M(i) mem[i]
void run(uint16_t at, uint8_t high);
// Code addresses take 17 bits here.
static u32 base(void) {
  uint8_t a, b, c;
  __asm__("ldi %0, lo8(cases)\n ldi %1, hi8(cases)\n ldi %2, hlo8(cases)" : "=d"(a), "=d"(b), "=d"(c));
  return (u32)c << 16 | (u32)b << 8 | a;
}
#else
// Cases find memory 128 bytes after the registers.
struct { word r[WORDS]; word m[32]; } area __attribute__((aligned(16)));
#define NMEM 32
#define R(i) area.r[i]
#define M(i) area.m[i]
void run(char *at);
#endif

extern char cases[];
static const uint16_t counts[] = {COUNTS};
static const uint8_t uses_mem[] = {USES_MEM};

#if defined(__riscv)
#define PUT(c) (*(volatile uint8_t *)0x10000000 = (c))
#define FIRST 1
#define LAST 30
__asm__(".section .init,\"ax\"\n.global _start\n_start: la sp, __stack\n call main\n1: j 1b\n.text\n"
        ".global run\nrun:\n addi sp, sp, -64\n"
        "sw ra,0(sp)\n sw s0,4(sp)\n sw s1,8(sp)\n sw s2,12(sp)\n sw s3,16(sp)\n sw s4,20(sp)\n sw s5,24(sp)\n sw s6,28(sp)\n"
        "sw s7,32(sp)\n sw s8,36(sp)\n sw s9,40(sp)\n sw s10,44(sp)\n sw s11,48(sp)\n sw gp,52(sp)\n sw tp,56(sp)\n"
        "la x31, area\n la x30, saved_sp\n sw sp, 0(x30)\n csrw mepc, a0\n li x30, 0x1800\n csrs mstatus, x30\n"
        ".macro each op\n.irp n,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30\n \\op x\\n, 4*\\n(x31)\n.endr\n.endm\n"
        "each lw\n mret\n"
        ".global back\nback: each sw\n la x30, saved_sp\n lw sp, 0(x30)\n"
        "lw ra,0(sp)\n lw s0,4(sp)\n lw s1,8(sp)\n lw s2,12(sp)\n lw s3,16(sp)\n lw s4,20(sp)\n lw s5,24(sp)\n lw s6,28(sp)\n"
        "lw s7,32(sp)\n lw s8,36(sp)\n lw s9,40(sp)\n lw s10,44(sp)\n lw s11,48(sp)\n lw gp,52(sp)\n lw tp,56(sp)\n addi sp, sp, 64\n ret\n"
        ".bss\n.balign 4\nsaved_sp: .word 0\n.text\n");
#elif defined(__XTENSA__)
static char chr;
static void PUT(char c) {
  chr = c;
  register int a2 __asm__("a2") = 4, a3 __asm__("a3") = 1, a5 __asm__("a5") = 1;
  register char *a4 __asm__("a4") = &chr;
  __asm__ volatile("memw\n simcall\n memw" : "+r"(a2), "+r"(a3) : "r"(a4), "r"(a5) : "memory");
}
#define FIRST 2
#define LAST 19                         // a2-a15, SAR, ACCLO, ACCHI, M0
__asm__(".section .init,\"ax\"\n.global _start\n.begin literal_prefix .init\n.align 4\n"
        "_start: j 1f\n.align 4\n.Lstack: .word __stack\n.Lmain: .word main\n"
        "1: movi a2, 15\n wsr.ps a2\n rsync\n movi a2, 1\n wsr.cpenable a2\n rsync\n l32r a1, .Lstack\n l32r a0, .Lmain\n callx0 a0\n2: j 2b\n.end literal_prefix\n.text\n"
        ".align 4\n.Larea: .word area\n.Lsaved: .word saved\n"
        ".global run\n.align 4\nrun:\n l32r a3, .Lsaved\n"
        "s32i a0,a3,0\n s32i a1,a3,4\n s32i a12,a3,8\n s32i a13,a3,12\n s32i a14,a3,16\n s32i a15,a3,20\n"
        "l32r a1, .Larea\n l32i a4,a1,64\n wsr.sar a4\n l32i a4,a1,68\n wsr.acclo a4\n l32i a4,a1,72\n wsr.acchi a4\n l32i a4,a1,76\n wsr.m0 a4\n"
        "wsr.m1 a4\n wsr.m2 a4\n s32i a2,a1,0\n"
        ".irp n,3,4,5,6,7,8,9,10,11,12,13,14,15\n l32i a\\n,a1,4*\\n\n.endr\n"
        "l32i a0,a1,0\n l32i a2,a1,8\n callx0 a0\n"
        ".irp n,2,3,4,5,6,7,8,9,10,11,12,13,14,15\n s32i a\\n,a1,4*\\n\n.endr\n"
        "rsr.sar a4\n s32i a4,a1,64\n rsr.acclo a4\n s32i a4,a1,68\n rsr.acchi a4\n s32i a4,a1,72\n rsr.m0 a4\n s32i a4,a1,76\n"
        "l32r a3, .Lsaved\n l32i a0,a3,0\n l32i a1,a3,4\n l32i a12,a3,8\n l32i a13,a3,12\n l32i a14,a3,16\n l32i a15,a3,20\n ret\n"
        ".bss\n.align 4\nsaved: .space 24\n.text\n");
#elif defined(__arm__)
#define REG(a) (*(volatile u32 *)(a))
static void PUT(char c) {
  REG(0x4000211C) = 0;
  REG(0x4000251C) = (uint8_t)c;
  while (!REG(0x4000211C)) {}
}
#define FIRST 0
#define LAST 13                         // r0-r12, APSR
extern u32 __stack;
int main(void);
static void fault(void) { PUT('F'); for (;;) {} }
__attribute__((section(".init"), used)) void (*const vectors[16])(void) = {(void (*)(void))&__stack, (void (*)(void))main, fault, fault};
__asm__(".syntax unified\n.thumb\n.text\n.global run\n.thumb_func\nrun:\n push {r4-r7, lr}\n mov r4, r8\n mov r5, r9\n mov r6, r10\n mov r7, r11\n push {r4-r7}\n"
        "sub sp, #4\n adds r0, #1\n str r0, [sp]\n ldr r0, =area\n ldr r1, [r0, #52]\n msr apsr_nzcvq, r1\n"
        "ldr r1, [r0, #32]\n mov r8, r1\n ldr r1, [r0, #36]\n mov r9, r1\n ldr r1, [r0, #40]\n mov r10, r1\n ldr r1, [r0, #44]\n mov r11, r1\n ldr r1, [r0, #48]\n mov r12, r1\n"
        "ldr r1, =back+1\n mov lr, r1\n ldmia r0!, {r1-r7}\n subs r0, #28\n ldr r1, [r0, #52]\n msr apsr_nzcvq, r1\n ldr r1, [r0, #4]\n"
        "ldr r2, [r0, #8]\n ldr r3, [r0, #12]\n ldr r4, [r0, #16]\n ldr r5, [r0, #20]\n ldr r6, [r0, #24]\n ldr r7, [r0, #28]\n ldr r0, [r0, #0]\n pop {pc}\n"
        ".global back\n.thumb_func\nback:\n push {r0, r1}\n ldr r0, =area\n str r2, [r0, #8]\n mrs r1, apsr\n str r1, [r0, #52]\n"
        "str r3, [r0, #12]\n str r4, [r0, #16]\n str r5, [r0, #20]\n str r6, [r0, #24]\n str r7, [r0, #28]\n pop {r1, r2}\n str r1, [r0, #0]\n str r2, [r0, #4]\n"
        "mov r1, r8\n str r1, [r0, #32]\n mov r1, r9\n str r1, [r0, #36]\n mov r1, r10\n str r1, [r0, #40]\n mov r1, r11\n str r1, [r0, #44]\n mov r1, r12\n str r1, [r0, #48]\n"
        "pop {r4-r7}\n mov r8, r4\n mov r9, r5\n mov r10, r6\n mov r11, r7\n pop {r4-r7, pc}\n.ltorg\n");
#else
static void PUT(char c) {
  while (!(*(volatile uint8_t *)0xC0 & 0x20)) {}
  *(volatile uint8_t *)0xC6 = c;
}
#define FIRST 0
#define LAST 32
__asm__(".text\n.global run\nrun:\n"
        ".irp n,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,28,29\n push r\\n\n.endr\n"
        // The case's word address, for RET.
        "push r24\n push r25\n push r22\n"
        "lds r0, area+32\n out 0x3f, r0\n"
        ".irp n,0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31\n lds r\\n, area+\\n\n.endr\n ret\n"
        ".global back\nback:\n"
        ".irp n,0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31\n sts area+\\n, r\\n\n.endr\n"
        "in r0, 0x3f\n sts area+32, r0\n clr r1\n"
        ".irp n,29,28,17,16,15,14,13,12,11,10,9,8,7,6,5,4,3,2\n pop r\\n\n.endr\n ret\n");
#endif

static u32 seed;
static u32 rnd(void) { seed ^= seed << 13; seed ^= seed >> 17; seed ^= seed << 5; return seed; }
static word interesting(void) {
  const uint8_t top = 8 * sizeof(word) - 1;
  switch (rnd() >> 5 & 7) {
    case 0: return (word)(rnd() >> 24) & 31;
    case 1: return (word)-1 - (word)(rnd() >> 28);
    case 2: return ((word)1 << top) + (word)(rnd() >> 28);
    case 3: return ((word)1 << top) - 1 - (word)(rnd() >> 28);
    case 4: return 0;
    default: return (word)(rnd() >> (32 - 8 * sizeof(word)));
  }
}
static void hex(u32 v) { for (int8_t i = 28; i >= 0; i -= 4) PUT("0123456789abcdef"[v >> i & 15]); }

int main(void) {
seed = 1;
#if defined(__arm__)
  REG(0x40002500) = 4;
  REG(0x40002008) = 1;
#elif defined(__AVR__)
  *(volatile uint8_t *)0xC1 = 8;
#endif
  u32 at = 0;
  for (uint8_t k = 0; k < CLASSES; k++) {
    u32 h = 0x811C9DC5;
    for (uint8_t i = 0; i < NMEM; i++) M(i) = (word)rnd();
    for (uint16_t n = 0; n < counts[k]; n++, at += STRIDE) {
      for (uint8_t i = FIRST; i <= LAST; i++) R(i) = interesting();
#if defined(__riscv)
      run(cases + at);
#elif defined(__XTENSA__)
      R(16) &= 63;                      // SAR
      R(18) = (u32)((int32_t)(R(18) << 24) >> 24);
      run(cases + at);
#elif defined(__arm__)
      R(13) &= 0xF0000000;
      if (uses_mem[k]) R(7) = (u32)&M(0);
      run(cases + at);
      R(13) &= 0xF0000000;              // ARMv6-M has no Q; QEMU keeps it
#else
      R(32) &= 0x7F;
      { u32 w = (base() + at) >> 1; run((uint16_t)w, w >> 16); }
#endif
      for (uint8_t i = FIRST; i <= LAST; i++) h = (h ^ R(i)) * 16777619u;
      if (uses_mem[k]) for (uint8_t i = 0; i < NMEM; i++) h = (h ^ M(i)) * 16777619u;
#ifdef TRACE
      if (k == TRACE) { hex(at); PUT(' '); hex(h); PUT('\n'); }
#endif
    }
    hex(h);
    PUT('\n');
  }
  PUT('E');
  for (;;) {}
}
