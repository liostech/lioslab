// A BLE server with a value that needs a passkey, and, after "c" on the
// serial port, a client of a device with a value that needs encryption.
#include <BLEDevice.h>
#include <BLESecurity.h>
#include <BLEServer.h>
#include <BLEUtils.h>

class Security : public BLESecurityCallbacks {
#if defined(CONFIG_BLUEDROID_ENABLED)
  void onAuthenticationComplete(esp_ble_auth_cmpl_t d) override {
    Serial.printf("auth %d\n", d.success);
  }
#else
  void onAuthenticationComplete(ble_gap_conn_desc *d) override {
    Serial.printf("auth %d\n", d->sec_state.encrypted);
  }
#endif
};

static BLESecurity *security;

void setup() {
  Serial.begin(115200);
  BLEDevice::init("vault");
  security = new BLESecurity();
  security->setPassKey(true, 246813);
  security->setCapability(ESP_IO_CAP_OUT);
  security->setAuthenticationMode(true, true, true);
  BLEDevice::setSecurityCallbacks(new Security());
  BLEServer *server = BLEDevice::createServer();
  server->advertiseOnDisconnect(true);
  BLEService *service = server->createService("1234");
  BLECharacteristic *c = service->createCharacteristic("5678",
    BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_READ_AUTHEN);
  c->setAccessPermissions(ESP_GATT_PERM_READ_ENC_MITM);
  c->setValue("secret");
  service->start();
  BLEDevice::startAdvertising();
  Serial.println("ready");
}

static void client() {
  BLEDevice::stopAdvertising();
  security->setCapability(ESP_IO_CAP_NONE);
  security->setAuthenticationMode(true, false, true);
  BLEScanResults *found = BLEDevice::getScan()->start(1);
  for (int i = 0; i < found->getCount(); i++) {
    BLEAdvertisedDevice d = found->getDevice(i);
    if (d.getName() != "safe") continue;
    BLEClient *c = BLEDevice::createClient();
    Serial.printf("connect %d\n", c->connect(&d));
    BLERemoteService *s = c->getService("1234");
    BLERemoteCharacteristic *v = s ? s->getCharacteristic("5678") : nullptr;
    Serial.printf("value %s\n", v ? v->readValue().c_str() : "?");
    c->disconnect();
    return;
  }
  Serial.println("not found");
}

void loop() {
  if (Serial.read() == 'c') client();
  delay(10);
}
