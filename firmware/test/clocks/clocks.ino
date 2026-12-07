// The clock of the CPU changes; what the pin does is measured from outside.
#ifdef __AVR__
#include <avr/power.h>
#include <util/delay.h>
#define PIN 7
#else
#include "esp_rom_sys.h"
#define PIN 4
#endif

void pulse(void (*wait)()) {
  digitalWrite(PIN, HIGH);
  wait();
  digitalWrite(PIN, LOW);
  delay(1);
}

void setup() {
  pinMode(PIN, OUTPUT);
  Serial.begin(115200);
#ifdef __AVR__
  clock_div_t divs[] = {clock_div_1, clock_div_2, clock_div_8};
  for (auto d : divs) {
    clock_prescale_set(d);
    pulse([] { delay(40); });
    pulse([] { _delay_ms(40); });
  }
#else
  int freqs[] = {240, 160, 80, 160};
  for (int mhz : freqs) {
    if (!setCpuFrequencyMhz(mhz)) continue;
    pulse([] { delay(40); });
    pulse([] { esp_rom_delay_us(40000); });
    uint32_t a = ESP.getCycleCount();
    delayMicroseconds(2000);
    Serial.printf("mhz=%d cycles=%u\n", mhz, (unsigned)(ESP.getCycleCount() - a) / 2000);
  }
#endif
  Serial.println("end");
}

void loop() {}
