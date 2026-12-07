// More parts of the bench with the Arduino libraries people use for them; see
// ../modules. packages/sdk/test/modules2.test.ts wires them (Arduino Mega).
#include <AccelStepper.h>
#include <Adafruit_ADS1X15.h>
#include <Adafruit_AHTX0.h>
#include <Adafruit_BME280.h>
#include <Adafruit_BMP280.h>
#include <Adafruit_HMC5883_U.h>
#include <Adafruit_INA219.h>
#include <Adafruit_MCP23X17.h>
#include <Adafruit_MCP3008.h>
#include <Adafruit_MLX90614.h>
#include <Adafruit_NeoPixel.h>
#include <Adafruit_PCD8544.h>
#include <Adafruit_PWMServoDriver.h>
#include <Adafruit_SH110X.h>
#include <Adafruit_SHT31.h>
#include <Adafruit_ST7735.h>
#include <Adafruit_ST7789.h>
#include <Adafruit_TCS34725.h>
#include <BH1750.h>
#include <HX711.h>
#define DECODE_NEC
#include <IRremote.hpp>
#include <LiquidCrystal_I2C.h>
#include <MFRC522.h>
#include <PCF8574.h>
#include <RTClib.h>
#include <SD.h>
#include <TM1637Display.h>
#include <TinyGPSPlus.h>
#include <Wire.h>
#include <max6675.h>

Adafruit_BME280 bme;
Adafruit_BMP280 bmp;
Adafruit_AHTX0 aht;
Adafruit_SHT31 sht;
BH1750 light;
Adafruit_INA219 ina;
Adafruit_ADS1115 ads;
Adafruit_MCP23X17 mcp;
PCF8574 pcf(0x21);
Adafruit_PWMServoDriver pwm(0x41);
Adafruit_TCS34725 tcs(TCS34725_INTEGRATIONTIME_154MS, TCS34725_GAIN_4X);
Adafruit_HMC5883_Unified mag(1);
Adafruit_MLX90614 mlx;
RTC_DS3231 rtc;
Adafruit_SH1106G oled(128, 64, &Wire, -1);
LiquidCrystal_I2C lcd(0x27, 20, 4);
HX711 scale;
MAX6675 thermo(24, 25, 26);
Adafruit_MCP3008 adc, adcSoft;
MFRC522 rfid(53, 32);
Adafruit_ST7735 tft(35, 36, 37);
Adafruit_ST7789 tft2(38, 39, 40);
Adafruit_PCD8544 nokia(41, 42, 43, 44, 45);
TM1637Display clock4(46, 47);
TinyGPSPlus gps;
AccelStepper stepper(AccelStepper::DRIVER, 3, 4);
Adafruit_NeoPixel ring(16, 16);

void out(const char *name, float v, int digits = 2) { Serial.print(name); Serial.print('='); Serial.println(v, digits); }

byte flash(byte op, long addr, byte *data, int n, bool write) {
  digitalWrite(34, LOW);
  SPI.transfer(op);
  if (addr >= 0) { SPI.transfer(addr >> 16); SPI.transfer(addr >> 8); SPI.transfer(addr); }
  for (int i = 0; i < n; i++) { if (write) SPI.transfer(data[i]); else data[i] = SPI.transfer(0); }
  digitalWrite(34, HIGH);
  return n ? data[0] : 0;
}

void setup() {
  Serial.begin(115200);
  Serial1.begin(9600);
  Wire.begin();
  SPI.begin();
  static const byte high[] = {27, 31, 33, 34, 35, 38, 53, 8};
  for (byte p : high) { pinMode(p, OUTPUT); digitalWrite(p, HIGH); }
  static const byte outs[] = {5, 7, 9, 11, 12, 13, 15, 48, 49, 67};
  for (byte p : outs) pinMode(p, OUTPUT);
  Serial.println("ready");
}

void loop() {
  while (Serial1.available()) gps.encode(Serial1.read());
  if (!Serial.available()) return;
  char c = Serial.read();
  switch (c) {
    case 'w':
      out("bme", bme.begin(0x76));
      out("t", bme.readTemperature()); out("p", bme.readPressure() / 100); out("h", bme.readHumidity());
      out("bmp", bmp.begin(0x77));
      out("t2", bmp.readTemperature()); out("p2", bmp.readPressure() / 100);
      break;
    case 'h': {
      out("aht", aht.begin());
      sensors_event_t h, t;
      aht.getEvent(&h, &t);
      out("t", t.temperature); out("h", h.relative_humidity);
      out("sht", sht.begin(0x44));
      out("t2", sht.readTemperature()); out("h2", sht.readHumidity());
      break;
    }
    case 'l': light.begin(BH1750::CONTINUOUS_HIGH_RES_MODE, 0x23, &Wire); delay(200); out("lux", light.readLightLevel()); break;
    case 'i': ina.begin(); delay(5); ina.getCurrent_mA(); delay(5); out("ma", ina.getCurrent_mA()); out("bus", ina.getBusVoltage_V()); break;
    case 'a': out("ads", ads.begin(0x48)); out("a0", ads.computeVolts(ads.readADC_SingleEnded(0))); out("diff", ads.computeVolts(ads.readADC_Differential_0_1())); break;
    case 'm':
      out("mcp", mcp.begin_I2C(0x20));
      mcp.pinMode(0, OUTPUT); mcp.pinMode(8, INPUT_PULLUP); mcp.pinMode(9, INPUT);
      mcp.digitalWrite(0, HIGH);
      out("b0", mcp.digitalRead(8)); out("b1", mcp.digitalRead(9));
      mcp.digitalWrite(0, LOW);
      out("b1", mcp.digitalRead(9));
      break;
    case 'M':
      mcp.setupInterrupts(false, false, LOW);
      mcp.setupInterruptPin(8, CHANGE);
      break;
    case 'n': out("last", mcp.getLastInterruptPin()); mcp.clearInterrupts(); break;
    case 'f':
      pcf.pinMode(0, OUTPUT); pcf.pinMode(1, INPUT_PULLUP); pcf.pinMode(2, INPUT_PULLUP);
      out("pcf", pcf.begin());
      pcf.digitalWrite(0, LOW); delay(20); out("p1", pcf.digitalRead(1, true)); out("p2", pcf.digitalRead(2, true));
      pcf.digitalWrite(0, HIGH); delay(20); out("p1", pcf.digitalRead(1, true));
      break;
    case 'p': pwm.begin(); pwm.setPWMFreq(50); pwm.writeMicroseconds(0, 2400); pwm.setPWM(1, 0, 1024); pwm.setPin(2, 4095); break;
    case 'P': pwm.setPWMFreq(1000); break;
    case 'c': {
      out("tcs", tcs.begin());
      uint16_t r, g, b, k;
      tcs.getRawData(&r, &g, &b, &k);
      out("r", (float)r / k); out("g", (float)g / k);
      break;
    }
    case 'k': {
      out("mag", mag.begin());
      sensors_event_t e;
      mag.getEvent(&e);
      float a = atan2(-e.magnetic.y, e.magnetic.x) * 57.29578;
      out("heading", a < 0 ? a + 360 : a);
      break;
    }
    case 'o': out("mlx", mlx.begin()); out("object", mlx.readObjectTempC()); out("ambient", mlx.readAmbientTempC()); break;
    case 'r':
      out("rtc", rtc.begin());
      out("lost", rtc.lostPower());
      rtc.adjust(DateTime(2028, 12, 31, 23, 59, 58));
      out("lost", rtc.lostPower());
      delay(3100);
      Serial.print("now="); Serial.println(rtc.now().timestamp());
      out("temp", rtc.getTemperature());
      break;
    case 'x': scale.begin(22, 23); scale.set_scale(420); scale.set_offset(8000); out("g", scale.get_units(2)); break;
    case 't': out("thermo", thermo.readCelsius()); break;
    case '8':
      adc.begin(27); adcSoft.begin(28, 30, 29, 31);
      out("ch2", adc.readADC(2)); out("ch7", adc.readADC(7));
      out("soft2", adcSoft.readADC(2)); out("soft5", adcSoft.readADC(5));
      break;
    case 'R': {
      rfid.PCD_Init();
      out("version", rfid.PCD_ReadRegister(MFRC522::VersionReg));
      bool card = rfid.PICC_IsNewCardPresent() && rfid.PICC_ReadCardSerial();
      out("card", card);
      if (!card) break;
      Serial.print("uid=");
      for (byte i = 0; i < rfid.uid.size; i++) Serial.print(rfid.uid.uidByte[i], HEX);
      Serial.println();
      out("type", rfid.PICC_GetType(rfid.uid.sak));
      MFRC522::MIFARE_Key key;
      memset(key.keyByte, 0xFF, 6);
      byte buf[18], n = 18;
      out("early", rfid.MIFARE_Read(4, buf, &n) == MFRC522::STATUS_OK);
      rfid.PICC_HaltA();
      rfid.PICC_IsNewCardPresent();
      byte atqa[2], an = 2;
      rfid.PICC_WakeupA(atqa, &an);
      rfid.PICC_ReadCardSerial();
      out("auth", rfid.PCD_Authenticate(MFRC522::PICC_CMD_MF_AUTH_KEY_A, 4, &key, &rfid.uid) == MFRC522::STATUS_OK);
      byte data[16] = "lioslab card!!!";
      out("write", rfid.MIFARE_Write(4, data, 16) == MFRC522::STATUS_OK);
      n = 18;
      out("read", rfid.MIFARE_Read(4, buf, &n) == MFRC522::STATUS_OK);
      Serial.print("text="); Serial.println((char *)buf);
      rfid.PICC_HaltA();
      rfid.PCD_StopCrypto1();
      break;
    }
    case 'S': {
      out("sd", SD.begin(33));
      File f = SD.open("HELLO.TXT");
      Serial.print("text="); while (f.available()) Serial.write(f.read()); Serial.println();
      f.close();
      f = SD.open("LOG.CSV", FILE_WRITE);
      for (int i = 0; i < 300; i++) { f.print(i); f.println(",sample"); }
      f.close();
      f = SD.open("LOG.CSV");
      out("size", f.size());
      f.seek(f.size() - 12);
      Serial.print("tail="); while (f.available()) Serial.write(f.read());
      f.close();
      out("removed", SD.remove("LOG.CSV") && !SD.exists("LOG.CSV"));
      break;
    }
    case 'F': {
      byte b[8];
      flash(0x9F, -1, b, 3, false);
      out("id", b[0] * 65536.0 + b[1] * 256 + b[2], 0);
      byte data[8] = {1, 2, 3, 4, 5, 6, 7, 8};
      flash(0x06, -1, b, 0, true);
      flash(0x02, 0x1234FC, data, 8, true);  // wraps around in its page
      flash(0x03, 0x1234FC, b, 4, false);
      out("end", b[3]);
      flash(0x03, 0x123400, b, 4, false);
      out("start", b[3]);
      flash(0x06, -1, b, 0, true);
      flash(0x20, 0x123000, b, 0, true);
      flash(0x03, 0x123400, b, 1, false);
      out("erased", b[0]);
      break;
    }
    case 'd':
      tft.initR(INITR_BLACKTAB);
      tft.fillScreen(ST77XX_BLUE);
      tft.fillRect(0, 0, 10, 5, ST77XX_RED);
      tft2.init(240, 240);
      tft2.fillScreen(ST77XX_GREEN);
      tft2.fillRect(0, 0, 10, 5, ST77XX_RED);
      tft2.setRotation(2);
      tft2.fillRect(0, 0, 10, 5, ST77XX_BLUE);
      break;
    case 'N': nokia.begin(); nokia.clearDisplay(); nokia.fillRect(80, 40, 4, 8, BLACK); nokia.display(); break;
    case 'O':
      out("oled", oled.begin(0x3C, true));
      oled.clearDisplay();
      oled.fillRect(0, 0, 4, 4, SH110X_WHITE);
      oled.fillRect(124, 60, 4, 4, SH110X_WHITE);
      oled.display();
      break;
    case 'L': lcd.init(); lcd.backlight(); for (byte r = 0; r < 4; r++) { lcd.setCursor(r, r); lcd.write((uint8_t)0xFF); } break;
    case '4': clock4.setBrightness(7); clock4.showNumberDecEx(1234, 0x40, true); break;
    case 'I': IrReceiver.begin(2); break;
    case 'J':
      while (IrReceiver.decode()) {
        Serial.print(IrReceiver.decodedIRData.flags & IRDATA_FLAGS_IS_REPEAT ? "rep=" : "key=");
        Serial.println(IrReceiver.decodedIRData.command, HEX);
        IrReceiver.resume();
      }
      break;
    case 'G': out("valid", gps.location.isValid()); out("lat", gps.location.lat(), 4); out("lon", gps.location.lng(), 4); out("kmh", gps.speed.kmph()); out("year", gps.date.year()); out("alt", gps.altitude.meters()); out("bad", gps.failedChecksum()); break;
    case 's': stepper.setMaxSpeed(1000); stepper.setAcceleration(2000); stepper.runToNewPosition(50); break;
    case 'H': digitalWrite(48, HIGH); digitalWrite(49, LOW); analogWrite(5, 255); break;
    case 'j': digitalWrite(48, LOW); digitalWrite(49, HIGH); analogWrite(5, 128); break;
    case 'g': analogWrite(7, 255); break;
    case 'v': analogWrite(7, 64); break;
    case 'V': analogWrite(7, 0); break;
    case '5': {
      digitalWrite(8, LOW); delayMicroseconds(5); digitalWrite(8, HIGH);
      pinMode(10, INPUT);
      out("in", shiftIn(10, 9, MSBFIRST));
      break;
    }
    case '6':
      digitalWrite(11, 1); digitalWrite(12, 1); digitalWrite(13, 0); delay(1); out("y3", analogRead(A0));
      digitalWrite(11, 1); digitalWrite(12, 0); digitalWrite(13, 1); delay(1); out("y5", analogRead(A0));
      break;
    case '7': {
      // Not pulseIn: the IR receiver's interrupts disturb it.
      unsigned long at[3];
      while (digitalRead(14)) {}
      for (byte i = 0; i < 3; i++) { while (digitalRead(14) == (i & 1)) {} at[i] = micros(); }
      out("high", at[1] - at[0]); out("low", at[2] - at[1]);
      break;
    }
    case 'C':
      digitalWrite(15, LOW); delay(600);
      digitalWrite(15, HIGH); delay(100); out("rc1", analogRead(A1)); delay(100); out("rc2", analogRead(A1)); delay(500); out("rc7", analogRead(A1));
      break;
    case 'z': digitalWrite(67, LOW); delay(1); out("nand", digitalRead(68)); digitalWrite(67, HIGH); delay(1); out("nand", digitalRead(68)); break;
    case 'T': out("tmp36", (analogRead(A15) * 5.0 / 1024 - 0.5) * 100); out("soil", analogRead(A3)); break;
    case 'q': ring.begin(); ring.setPixelColor(15, 255, 0, 0); ring.show(); break;
    case 'Q': {
      // "12" on two digits in turn.
      static const byte segs[2] = {0b0000110, 0b1011011};
      for (byte i = 0; i < 9; i++) { pinMode(58 + i, OUTPUT); digitalWrite(58 + i, i >= 7); }
      for (int k = 0; k < 200; k++) {
        byte d = k & 1;
        digitalWrite(66 - d, HIGH);
        for (byte i = 0; i < 7; i++) digitalWrite(58 + i, segs[d] >> i & 1);
        digitalWrite(65 + d, LOW);
        delay(1);
        digitalWrite(65 + d, HIGH);
      }
      break;
    }
  }
  Serial.println("ok");
}
