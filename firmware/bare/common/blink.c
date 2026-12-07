#include "hal.h"

int main(void) {
  hal_init();
  print("blink\n");
  for (int n = 1;; n++) {
    pin_set(PIN_ONBOARD, n & 1);
    delay_us(500000);
    if (!(n & 1)) { print("tick "); print_int(n / 2); print("\n"); }
  }
}
