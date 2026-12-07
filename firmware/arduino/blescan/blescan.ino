// A BLE client: scans, connects to the device called "lioslab" and uses its
// battery level and echo characteristics. Real devices added in the Bluetooth
// tab show up in the scan too.
#include <BLEDevice.h>

void notified(BLERemoteCharacteristic *, uint8_t *data, size_t len, bool) {
  Serial.printf("notified: %.*s\n", (int)len, (char *)data);
}

BLERemoteCharacteristic *echo = nullptr;

bool start(BLEAdvertisedDevice &d) {
  BLEClient *client = BLEDevice::createClient();
  if (!client->connect(&d)) return false;
  Serial.println("connected");
  BLERemoteService *battery = client->getService(BLEUUID((uint16_t)0x180F));
  BLERemoteCharacteristic *level = battery ? battery->getCharacteristic(BLEUUID((uint16_t)0x2A19)) : nullptr;
  if (level) Serial.printf("battery %d%%\n", (uint8_t)level->readValue()[0]);
  BLERemoteService *service = client->getService(BLEUUID((uint16_t)0xFFE0));
  echo = service ? service->getCharacteristic(BLEUUID((uint16_t)0xFFE1)) : nullptr;
  if (echo && echo->canNotify()) echo->registerForNotify(notified);
  return true;
}

void setup() {
  Serial.begin(115200);
  BLEDevice::init("");
  BLEScan *scan = BLEDevice::getScan();
  scan->setActiveScan(true);
  scan->setInterval(100);
  scan->setWindow(99);
  BLEScanResults *found = scan->start(2, false);
  Serial.printf("devices=%d\n", found->getCount());
  for (int i = 0; i < found->getCount(); i++) {
    BLEAdvertisedDevice d = found->getDevice(i);
    Serial.printf("  %s %s %d\n", d.getAddress().toString().c_str(), d.getName().c_str(), d.getRSSI());
  }
  for (int i = 0; i < found->getCount(); i++) {
    BLEAdvertisedDevice d = found->getDevice(i);
    if (d.getName() == "lioslab") Serial.println(start(d) ? "ready" : "failed");
  }
}

void loop() {
  static int n = 0;
  delay(1000);
  if (echo) echo->writeValue("hello " + String(++n));
}
