// Serial over classic Bluetooth: answers lines in capitals.
#include <BluetoothSerial.h>

BluetoothSerial bt;

void setup() {
  Serial.begin(115200);
  bt.register_callback([](esp_spp_cb_event_t e, esp_spp_cb_param_t *) {
    if (e == ESP_SPP_SRV_OPEN_EVT) Serial.println("open");
    if (e == ESP_SPP_CLOSE_EVT) Serial.println("close");
  });
  Serial.println(bt.begin("echo-box") ? "ready" : "failed");
}

void loop() {
  static int lines;
  while (bt.available()) {
    char c = bt.read();
    if (c == '\n') Serial.printf("line %d\n", ++lines);
    bt.write(toupper(c));
  }
  delay(5);
}
