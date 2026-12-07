// LED on the board blinks, the button on D2 (to GND) speeds it up.
#if defined(ARDUINO_ARCH_ESP32) && !defined(LED_BUILTIN)
#define LED_BUILTIN 2
#endif
#define BUTTON 2
unsigned n = 0;
void setup() {
  Serial.begin(9600);
  pinMode(LED_BUILTIN, OUTPUT);
  pinMode(BUTTON, INPUT_PULLUP);
  Serial.println("lioslab blink");
}
void loop() {
  digitalWrite(LED_BUILTIN, HIGH);
  delay(digitalRead(BUTTON) ? 500 : 100);
  digitalWrite(LED_BUILTIN, LOW);
  delay(digitalRead(BUTTON) ? 500 : 100);
  Serial.print("tick ");
  Serial.println(++n);
}
