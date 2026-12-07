// A BLE server: a counter that notifies, and a characteristic that switches
// the LED with "on" and "off". Connect with the phone in the Bluetooth tab.
#include <BLEDevice.h>
#include <BLEServer.h>
#include <BLE2902.h>

#define SERVICE "4fafc201-1fb5-459e-8fcc-c5c9c331914b"
#define COUNTER "beb5483e-36e1-4688-b7f5-ea07361b26a8"
#define LED_CHAR "beb5483f-36e1-4688-b7f5-ea07361b26a8"

#ifndef LED_BUILTIN
#define LED_BUILTIN 2
#endif

BLECharacteristic *counter;
bool connected = false;

class Connection : public BLEServerCallbacks {
  void onConnect(BLEServer *) override {
    connected = true;
    Serial.println("connected");
  }
  void onDisconnect(BLEServer *s) override {
    connected = false;
    Serial.println("disconnected");
    s->startAdvertising();
  }
};

class Led : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override {
    String v = c->getValue();
    Serial.println("led " + v);
    digitalWrite(LED_BUILTIN, v == "on");
  }
};

void setup() {
  Serial.begin(115200);
  pinMode(LED_BUILTIN, OUTPUT);
  BLEDevice::init("lioslab board");
  BLEServer *server = BLEDevice::createServer();
  server->setCallbacks(new Connection());
  BLEService *service = server->createService(SERVICE);
  counter = service->createCharacteristic(COUNTER, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_NOTIFY);
  counter->addDescriptor(new BLE2902());
  counter->setValue("0");
  BLECharacteristic *led = service->createCharacteristic(LED_CHAR, BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE);
  led->setCallbacks(new Led());
  led->setValue("off");
  service->start();
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(SERVICE);
  adv->setScanResponse(true);
  BLEDevice::startAdvertising();
  Serial.println("advertising");
}

void loop() {
  static int n = 0;
  delay(500);
  if (!connected) return;
  String s(++n);
  counter->setValue(s);
  counter->notify();
}
