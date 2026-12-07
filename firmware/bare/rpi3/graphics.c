// Draws on the HDMI framebuffer: a moving plasma and bouncing balls, with the
// four cores sharing the work.
#include "rpi3.h"

enum { W = 320, H = 240 };
static volatile uint32_t __attribute__((aligned(16))) mb[36];
static uint32_t *fb, pitch;
static volatile int frame, done;
static uint8_t wave[256];
void on_irq(void) {}
void on_exception(uint64_t esr, uint64_t elr, uint64_t far) {
  print("exception "); print_hex(esr); print(" at "); print_hex(elr); print(" address "); print_hex(far); print("\n");
  for (;;) __asm__ volatile("wfe");
}

static void rows(int core, int f) {
  for (int y = core; y < H; y += 4) {
    uint32_t *p = (uint32_t *)((char *)fb + y * pitch);
    unsigned a = wave[(y + f * 2) & 255], b = wave[(y * 2 - f) & 255];
    for (int x = 0; x < W; x++) {
      unsigned v = a + wave[(x + b) & 255] + wave[(x + y + f) & 255];
      p[x] = (v & 255) << 16 | (v * 2 / 3 & 255) << 8 | (255 - (v / 3 & 255));
    }
  }
}

extern void secondary_start(void);
void secondary(uint64_t core) {
  for (int seen = 0;;) {
    while (frame == seen) __asm__ volatile("wfe");
    seen = frame;
    rows((int)core, seen);
    __atomic_add_fetch(&done, 1, __ATOMIC_SEQ_CST);
    __asm__ volatile("sev");
  }
}

static const uint8_t setup[] = {0};
int main(void) {
  (void)setup;
  uart_init();
  // A sine table by the rotation recurrence.
  double s = 0, c = 1;
  for (int i = 0; i < 256; i++) {
    wave[i] = (uint8_t)(128 + s * 127);
    double n = s + c * 0.0245436926;
    c -= n * 0.0245436926;
    s = n;
  }
  uint32_t q[] = {
    0, 0, 0x48003, 8, 0, W, H, 0x48004, 8, 0, W, H, 0x48005, 4, 0, 32, 0x48006, 4, 0, 0,
    0x40001, 8, 0, 16, 0, 0x40008, 4, 0, 0, 0,
  };
  for (unsigned i = 0; i < sizeof q / 4; i++) mb[i] = q[i];
  mb[0] = sizeof q;
  if (!mbox_call(mb) || !mb[23]) { print("no framebuffer\n"); return 1; }
  fb = (uint32_t *)(uintptr_t)(mb[23] & 0x3FFFFFFF);
  pitch = mb[28];
  print("framebuffer "); print_hex((uintptr_t)fb); print(" pitch "); print_int(pitch); print("\n");
  for (int core = 1; core < 4; core++) *(volatile uint64_t *)(0xD8 + 8UL * core) = (uint64_t)secondary_start;
  __asm__ volatile("dsb sy; sev");
  uint32_t t0 = micros();
  for (int f = 1;; f++) {
    done = 0;
    frame = f;
    __asm__ volatile("dsb sy; sev");
    rows(0, f);
    while (done < 3) __asm__ volatile("wfe");
    for (int k = 0; k < 6; k++) {
      int x = wave[(f * (k + 1) + k * 40) & 255] * (W - 20) / 256 + 10, y = wave[(f * (k + 2) + 64) & 255] * (H - 20) / 256 + 10;
      for (int dy = -8; dy <= 8; dy++)
        for (int dx = -8; dx <= 8; dx++)
          if (dx * dx + dy * dy <= 64) ((uint32_t *)((char *)fb + (y + dy) * pitch))[x + dx] = 0xFFFFFF - dy * 0x080808 - 0x404040 * (dy > 0);
    }
    if (f % 100 == 0) {
      print("frame "); print_int(f); print(", "); print_int(100000000L / (micros() - t0)); print(" fps\n");
      t0 = micros();
    }
    uint32_t t = micros();
    while (micros() - t < 8000) {}
  }
}
