// Scans, joins the lab's access point, gets an address, resolves a name, makes
// a TCP connection, and serves a page.
#include <WiFi.h>

WiFiServer server(80);

void setup() {
  Serial.begin(115200);
  Serial.println("wifi");
  WiFi.mode(WIFI_STA);
  Serial.println(WiFi.macAddress());
  int n = WiFi.scanNetworks();
  Serial.printf("networks=%d\n", n);
  for (int i = 0; i < n; i++) Serial.printf("  %s %d\n", WiFi.SSID(i).c_str(), (int)WiFi.RSSI(i));
  WiFi.begin("lioslab");
  for (int i = 0; i < 100 && WiFi.status() != WL_CONNECTED; i++) delay(100);
  Serial.printf("status=%d ip=%s\n", WiFi.status(), WiFi.localIP().toString().c_str());
  IPAddress a;
  Serial.printf("dns=%d %s\n", WiFi.hostByName("lab.local.test", a), a.toString().c_str());
  WiFiClient c;
  if (c.connect("lab.local.test", 80)) {
    c.print("GET /hello HTTP/1.0\r\nHost: lab.local.test\r\n\r\n");
    while (c.connected() || c.available()) {
      if (c.available()) Serial.write(c.read());
      else delay(1);
    }
    Serial.println();
  } else {
    Serial.println("connect failed");
  }
  server.begin();
  Serial.println("ready");
}

void loop() {
  WiFiClient c = server.accept();
  if (c) {
    String line = c.readStringUntil('\n');
    Serial.println("request " + line);
    while (c.connected() && c.readStringUntil('\n').length() > 1) {}
    c.print("HTTP/1.0 200 OK\r\nContent-Type: text/html\r\n\r\n<h1>Hello from the board</h1><p>Up for ");
    c.print(millis());
    c.print(" ms. <a href=/>Again</a></p>");
    c.stop();
  }
  delay(10);
}
