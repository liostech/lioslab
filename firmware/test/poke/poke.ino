// Reads and writes peripheral registers at random. The emulator may report a
// lock-up or a reset, but must not fall over. The test replaces the seed.
volatile const uint32_t seed[4] PROGMEM = {0x5EED5EED, 0x5EED0001, 0x5EED0002, 0x5EED0003};

#if defined(__AVR__)
static const uint32_t bases[][2] = {{0x23, 0x200 - 0x23}};
#elif defined(ARDUINO_ARCH_RP2040)
static const uint32_t bases[][2] = {{0x40000000, 0x70000}, {0x50100000, 0x1000}, {0x50110000, 0x1000}, {0x50200000, 0x1000}, {0x50300000, 0x1000}, {0xD0000000, 0x200}, {0x18000000, 0x100}, {0xE000E000, 0x1000}};
#elif defined(ARDUINO_ARCH_STM32)
static const uint32_t bases[][2] = {{0x40000000, 0x8000}, {0x40010000, 0x4000}, {0x40020000, 0x1400}, {0x40021000, 0x400}, {0x40022000, 0x400}, {0xE000E000, 0x1000}, {0x42000000, 0x400000}};
#elif CONFIG_IDF_TARGET_ESP32
static const uint32_t bases[][2] = {{0x3FF40000, 0x30000}, {0x3FF00000, 0x3000}};
#else
static const uint32_t bases[][2] = {{0x60000000, 0x40000}, {0x600C0000, 0x10000}};
#endif

uint32_t s;
uint32_t rnd() {
  s ^= s << 13;
  s ^= s >> 17;
  return s ^= s << 5;
}

void setup() {
#if defined(__AVR__)
  s = pgm_read_dword(&seed[0]);
#else
  s = seed[0] ^ 1;
#endif
  // Even seeds keep interrupts on.
  if (s & 1) noInterrupts();
  uint32_t block = 0;
  for (;;) {
    uint32_t n = rnd() % (sizeof(bases) / sizeof(*bases));
    // Stay in one 4 KB block for a while, so that registers add up.
    if (rnd() % 32 == 0) block = rnd();
    uint32_t off = bases[n][1] > 0x1000 ? (block % (bases[n][1] >> 10) << 10) + rnd() % 0x400 : rnd() % bases[n][1];
    uint32_t a = bases[n][0] + off;
    uint32_t v = rnd() >> (rnd() % 32);
#if defined(__AVR__)
    if (rnd() & 1) *(volatile uint8_t *)(uint16_t)a = v;
    else (void)*(volatile uint8_t *)(uint16_t)a;
    if (rnd() % 64 == 0) SP = RAMEND - 64;
#else
    a &= ~3u;
    if (rnd() & 1) *(volatile uint32_t *)a = v;
    else (void)*(volatile uint32_t *)a;
#endif
  }
}

void loop() {}
