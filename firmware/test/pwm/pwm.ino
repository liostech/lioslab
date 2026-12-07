// Corners of the PWM units: centre-aligned and down-counting timers,
// complementary outputs, the repetition counter and the master switch of the
// STM32; slices of the RP2040 that listen on their B pin.

#if defined(ARDUINO_ARCH_STM32)
#define out Serial1

static void line(const char *name, uint32_t a, uint32_t b) {
  out.print(name);
  out.print(' ');
  out.print(a);
  out.print(' ');
  out.println(b);
}

// Share of time, in thousandths, the pins are high, and samples in which the
// two agree.
static void sample(const char *name) {
  uint32_t high = 0, same = 0, n = 20000;
  for (uint32_t i = 0; i < n; i++) {
    bool a = GPIOA->IDR & 1 << 8, b = GPIOB->IDR & 1 << 13;
    high += a;
    same += a == b;
    delayMicroseconds(1);
  }
  line(name, high * 1000 / n, same);
}

void setup() {
  out.begin(115200);
  RCC->APB2ENR |= RCC_APB2ENR_TIM1EN | RCC_APB2ENR_IOPAEN | RCC_APB2ENR_IOPBEN;
  RCC->APB1ENR |= RCC_APB1ENR_TIM3EN;
  GPIOA->CRH = (GPIOA->CRH & ~0xFu) | 0xB;
  GPIOB->CRH = (GPIOB->CRH & ~0xF00000u) | 0xB00000;
  TIM1->PSC = 71;
  TIM1->ARR = 500;  // a period of 1 ms, up and down
  TIM1->CCR1 = 100;
  TIM1->CCMR1 = 0x60;
  TIM1->CCER = 5;
  TIM1->CR1 = 0x21;
  sample("off");
  TIM1->BDTR = 0x8000;
  sample("pair");
  TIM1->CCER = 7;
  sample("inverted");
  TIM1->CCER = 5;
  TIM1->CCMR1 = 0x70;
  sample("mode2");

  // Matches in centre-aligned mode 1 come while counting down only, in mode 3
  // both ways; updates at both ends.
  uint16_t mode[] = {0x21, 0x61};
  for (int m = 0; m < 2; m++) {
    TIM1->CR1 = 0;
    TIM1->CR1 = mode[m];
    uint32_t match = 0, update = 0, down = 0;
    TIM1->SR = 0;
    for (uint32_t t = millis(); millis() - t < 100;) {
      if (TIM1->SR & 2) {
        TIM1->SR = ~2;
        match++;
        down += TIM1->CR1 >> 4 & 1;
      }
      if (TIM1->SR & 1) {
        TIM1->SR = ~1;
        update++;
      }
    }
    line("match", match, down);
    line("update", update, 0);
  }

  // Every fourth.
  TIM1->CR1 = 0;
  TIM1->RCR = 3;
  TIM1->EGR = 1;
  TIM1->SR = 0;
  TIM1->CR1 = 1;
  TIM1->ARR = 999;
  uint32_t update = 0;
  for (uint32_t t = millis(); millis() - t < 100;) {
    if (TIM1->SR & 1) {
      TIM1->SR = ~1;
      update++;
    }
  }
  line("repeat", update, 0);

  TIM3->PSC = 71;
  TIM3->ARR = 60000;
  TIM3->EGR = 1;
  TIM3->CR1 = 0x11;
  uint32_t a = TIM3->CNT;
  delay(5);
  line("down", a - TIM3->CNT, 0);
}

#else
#include <hardware/gpio.h>
#include <hardware/pwm.h>

// GP2 drives GP5, the B pin of slice 2, over a wire.
static void pulses(int n, int us) {
  for (int i = 0; i < n; i++) {
    digitalWrite(2, 1);
    delayMicroseconds(us);
    digitalWrite(2, 0);
    delayMicroseconds(us);
  }
}

void setup() {
  Serial1.begin(115200);
  pinMode(2, OUTPUT);
  digitalWrite(2, 0);
  gpio_set_function(5, GPIO_FUNC_PWM);  // slice 2 B
  pwm_config c = pwm_get_default_config();

  pwm_config_set_clkdiv_mode(&c, PWM_DIV_B_RISING);
  pwm_init(2, &c, true);
  pulses(37, 20);
  Serial1.printf("rising %u\n", pwm_get_counter(2));

  pwm_config_set_clkdiv_mode(&c, PWM_DIV_B_FALLING);
  pwm_config_set_clkdiv_int(&c, 2);
  pwm_config_set_wrap(&c, 9);
  pwm_init(2, &c, true);
  pwm_clear_irq(2);
  pulses(26, 20);
  Serial1.printf("falling %u wrapped %lu\n", pwm_get_counter(2), pwm_get_irq_status_mask() >> 2 & 1 | pwm_hw->intr >> 2 & 1);

  c = pwm_get_default_config();
  pwm_config_set_clkdiv_mode(&c, PWM_DIV_B_HIGH);
  pwm_config_set_clkdiv_int(&c, F_CPU / 1000000);
  pwm_init(2, &c, true);
  pulses(10, 100);
  delay(5);
  Serial1.printf("gated %u\n", pwm_get_counter(2));
}
#endif

void loop() {}
