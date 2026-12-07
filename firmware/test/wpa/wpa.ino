// A network with a wrong and the right password, UDP and TLS on it, then a
// network of its own.
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WiFiUdp.h>

WiFiServer server(80);
WiFiUDP udp;

void join(const char *pass) {
  WiFi.begin("lioslab-wpa", pass);
  for (int i = 0; i < 80 && WiFi.status() != WL_CONNECTED; i++) delay(100);
  Serial.printf("\nwith %s: %s ip=%s\n", pass, WiFi.status() == WL_CONNECTED ? "joined" : "refused", WiFi.localIP().toString().c_str());
}

void setup() {
  Serial.begin(115200);
  WiFi.onEvent([](WiFiEvent_t, WiFiEventInfo_t info) { Serial.printf("reason=%d\n", info.wifi_sta_disconnected.reason); }, ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  WiFi.mode(WIFI_STA);
  int n = WiFi.scanNetworks();
  for (int i = 0; i < n; i++) Serial.printf("net %s auth=%d\n", WiFi.SSID(i).c_str(), WiFi.encryptionType(i));
  join("not the one");
  WiFi.disconnect();
  delay(200);
  join("lioslab123");
  WiFiClient c;
  if (c.connect("lab.local.test", 80)) {
    c.print("GET /hello HTTP/1.0\r\nHost: lab.local.test\r\n\r\n");
    while (c.connected() || c.available()) {
      if (c.available()) Serial.write(c.read());
      else delay(1);
    }
  }
  udp.begin(4210);
  udp.beginPacket("udp.example", 7);
  udp.print("over there");
  udp.endPacket();
  for (int i = 0; i < 300 && !udp.parsePacket(); i++) delay(10);
  Serial.printf("\nudp: %s\n", udp.readString().c_str());

  WiFiClientSecure tls;
  tls.setInsecure();
  if (tls.connect("tls.example", 443)) {
    for (int i = 0; i < 40; i++) tls.printf("line %d of something long enough to need more than one block\n", i);
    tls.print("end\n");
    while (tls.connected() || tls.available()) {
      if (tls.available()) Serial.write(tls.read());
      else delay(1);
    }
  } else {
    char why[100];
    Serial.printf("tls: %d %s\n", tls.lastError(why, sizeof why), why);
  }
  tls.stop();

  // Until someone says so from outside.
  while (!udp.parsePacket()) delay(10);
  Serial.printf("told: %s\n", udp.readString().c_str());
  udp.beginPacket(udp.remoteIP(), udp.remotePort());
  udp.print("bye");
  udp.endPacket();
  delay(100);
  WiFi.disconnect(true);
  delay(200);
  WiFi.mode(WIFI_AP);
  Serial.printf("ap=%d\n", WiFi.softAP("board", "12345678"));
  server.begin();
}

void loop() {
  WiFiClient c = server.accept();
  if (c) {
    while (c.connected() && c.readStringUntil('\n').length() > 1) {}
    c.print("HTTP/1.0 200 OK\r\n\r\nsecret page");
    c.stop();
  }
  delay(10);
}
