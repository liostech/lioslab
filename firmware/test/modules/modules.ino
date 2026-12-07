// Drives the parts of the bench with the Arduino libraries people use for them.
// A letter on the serial port runs one check; packages/sdk/test/modules.test.ts
// wires the parts (Arduino Mega) and compares.
#include <Adafruit_ILI9341.h>
#include <Adafruit_MPU6050.h>
#include <Adafruit_NeoPixel.h>
#include <Adafruit_SSD1306.h>
#include <DHT.h>
#include <DallasTemperature.h>
#include <Encoder.h>
#include <Keypad.h>
#include <LedControl.h>
#include <LiquidCrystal.h>
#include <LiquidCrystal_I2C.h>
#include <OneWire.h>
#include <RTClib.h>
#include <Servo.h>
#include <Stepper.h>
#include <Wire.h>

DHT dht22(14, DHT22), dht11(15, DHT11);
OneWire wire(4);
DallasTemperature probes(&wire);
Servo servo;
Adafruit_NeoPixel strip(16, 6), matrix(64, 7);
Stepper stepper(2048, 8, 10, 9, 11);
LiquidCrystal lcd(22, 23, 24, 25, 26, 27);
LiquidCrystal_I2C lcd2(0x27, 16, 2);
LedControl leds(28, 29, 30, 1);
char keys[4][4] = {{'1', '2', '3', 'A'}, {'4', '5', '6', 'B'}, {'7', '8', '9', 'C'}, {'*', '0', '#', 'D'}};
byte rows[4] = {34, 35, 36, 37}, cols[4] = {38, 39, 40, 41};
Keypad keypad(makeKeymap(keys), rows, cols, 4, 4);
Encoder encoder(2, 3);
Adafruit_MPU6050 mpu;
RTC_DS1307 rtc;
Adafruit_ILI9341 tft(53, 49, 48);
Adafruit_SSD1306 oled(128, 64, &Wire, -1);

void out(const char *name, float v) { Serial.print(name); Serial.print('='); Serial.println(v, 2); }

void setup() {
  Serial.begin(115200);
  Serial2.begin(9600);
  Wire.begin();
  dht22.begin();
  dht11.begin();
  static const byte outs[] = {13, 44, 45, 46, 31, 32, 33};
  for (byte p : outs) pinMode(p, OUTPUT);
  pinMode(42, INPUT_PULLUP);
  pinMode(47, INPUT_PULLUP);
  Serial.println("ready");
}

void loop() {
  static bool scan;
  if (scan) {
    char k = keypad.getKey();
    if (k) { Serial.print("key="); Serial.println(k); }
  }
  if (Serial2.available()) Serial.print((char)Serial2.read());
  if (!Serial.available()) return;
  char c = Serial.read();
  switch (c) {
    case 'h': out("t22", dht22.readTemperature()); out("h22", dht22.readHumidity()); break;
    case 'H': out("t11", dht11.readTemperature()); out("h11", dht11.readHumidity()); break;
    case 'w':
      probes.begin();
      out("probes", probes.getDeviceCount());
      probes.requestTemperatures();
      out("probe", probes.getTempCByIndex(0));
      break;
    case 'S': servo.attach(5); servo.write(30); break;
    case 'p':
      strip.begin();
      strip.setPixelColor(0, 255, 0, 0);
      strip.setPixelColor(7, 0, 0, 255);
      strip.setPixelColor(8, 0, 255, 0);
      strip.show();
      matrix.begin();
      matrix.setPixelColor(9, 255, 255, 255);
      matrix.show();
      break;
    case 't': stepper.setSpeed(15); stepper.step(512); break;
    case 'b': tone(12, 440); break;
    case 'B': noTone(12); break;
    case 'r': digitalWrite(13, HIGH); delay(5); out("relay", analogRead(A4)); digitalWrite(13, LOW); delay(5); out("relay", analogRead(A4)); break;
    case 'q': digitalWrite(45, HIGH); delay(2); out("npn", analogRead(A5)); digitalWrite(45, LOW); delay(2); out("npn", analogRead(A5)); break;
    case 'm': analogWrite(44, 128); break;
    case 'M': analogWrite(44, 0); break;
    case 'g': analogWrite(46, 255); break;
    case 'l':
      lcd.begin(16, 2);
      lcd.print("Hi");
      lcd.setCursor(15, 1);
      lcd.write((uint8_t)0xFF);
      lcd2.init();
      lcd2.backlight();
      lcd2.print("Hi");
      lcd2.setCursor(15, 1);
      lcd2.write((uint8_t)0xFF);
      break;
    case 'x':
      leds.shutdown(0, false);
      leds.setIntensity(0, 15);
      leds.setLed(0, 2, 3, true);
      digitalWrite(33, LOW);
      shiftOut(31, 32, MSBFIRST, 0b00000110);  // segments B and C: "1"
      digitalWrite(33, HIGH);
      break;
    case 'k': scan = true; break;
    case 'e': out("enc", encoder.read()); break;
    case 'j': out("x", analogRead(A0)); out("y", analogRead(A1)); out("sw", digitalRead(42)); break;
    case 'a': out("ldr", analogRead(A2)); out("ntc", analogRead(A3)); out("slide", digitalRead(47)); out("pir", digitalRead(43)); break;
    case 'i': {
      out("mpu", mpu.begin(0x69));
      sensors_event_t a, g, t;
      mpu.getEvent(&a, &g, &t);
      out("ax", a.acceleration.x);
      out("az", a.acceleration.z);
      out("gy", g.gyro.y * 57.29578);
      out("mt", t.temperature);
      break;
    }
    case 'c': {
      rtc.begin();
      rtc.adjust(DateTime(2024, 2, 28, 23, 59, 58));
      delay(3100);
      Serial.print("rtc=");
      Serial.println(rtc.now().timestamp());
      break;
    }
    case 'E': {
      Wire.beginTransmission(0x50);
      Wire.write(0x12); Wire.write(0x3E);
      for (int i = 0; i < 4; i++) Wire.write(i + 1);  // runs over the end of a page
      Wire.endTransmission();
      delay(6);
      Wire.beginTransmission(0x50);
      Wire.write(0x12); Wire.write(0x00);
      Wire.endTransmission();
      Wire.requestFrom(0x50, 2);
      int a = Wire.read(), b = Wire.read();
      Wire.beginTransmission(0x50);
      Wire.write(0x12); Wire.write(0x3E);
      Wire.endTransmission();
      Wire.requestFrom(0x50, 2);
      Serial.print("ee="); Serial.print(a); Serial.print(b); Serial.print(Wire.read()); Serial.println(Wire.read());
      break;
    }
    case 'f':
      tft.begin();
      tft.fillScreen(ILI9341_BLUE);
      tft.fillRect(10, 20, 30, 40, ILI9341_RED);
      tft.setRotation(1);
      tft.fillRect(0, 0, 5, 5, ILI9341_GREEN);
      break;
    case 'o':
      out("oled", oled.begin(SSD1306_SWITCHCAPVCC, 0x3C));
      oled.clearDisplay();
      oled.fillRect(100, 10, 5, 5, SSD1306_WHITE);
      oled.display();
      break;
    case 's': Serial2.println("hello"); break;
  }
  Serial.println("ok");
}
