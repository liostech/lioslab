// D3 (490 Hz) is wired to D5 (T1) and D8 (ICP1), D1 to D0.
static uint8_t spi(uint8_t v) {
  while (!(UCSR0A & _BV(UDRE0))) {}
  UDR0 = v;
  while (!(UCSR0A & _BV(RXC0))) {}
  return UDR0;
}

void setup() {
  // The USART as an SPI master.
  UBRR0 = 0;
  pinMode(4, OUTPUT);
  UCSR0C = _BV(UMSEL01) | _BV(UMSEL00);
  UCSR0B = _BV(RXEN0) | _BV(TXEN0);
  UBRR0 = 7;
  uint8_t a = spi(0xA5), b = spi(0x3C);
  unsigned long t = micros();
  for (int i = 0; i < 100; i++) spi(i);
  t = micros() - t;
  UCSR0B = 0;
  UCSR0C = _BV(UCSZ01) | _BV(UCSZ00);
  Serial.begin(115200);
  Serial.print("spi "); Serial.print(a, HEX); Serial.print(' '); Serial.print(b, HEX); Serial.print(' '); Serial.println(t);

  analogWrite(3, 100);
  TCCR1A = 0;
  TCCR1B = _BV(CS12) | _BV(CS11) | _BV(CS10);  // rising edges of T1
  TCNT1 = 0;
  delay(1000);
  Serial.print("counted "); Serial.println(TCNT1);

  TCCR1B = _BV(ICES1) | _BV(CS11) | _BV(CS10);  // 250 kHz, capture rising edges
  TIFR1 = _BV(ICF1);
  uint16_t at[3];
  for (int i = 0; i < 3; i++) {
    while (!(TIFR1 & _BV(ICF1))) {}
    if (i == 2) break;
    at[i] = ICR1;
    if (i == 1) TCCR1B &= ~_BV(ICES1);  // then the falling one
    TIFR1 = _BV(ICF1);
  }
  at[2] = ICR1;
  Serial.print("period "); Serial.print(at[1] - at[0]); Serial.print(" high "); Serial.println(at[2] - at[1]);
}

void loop() {}
