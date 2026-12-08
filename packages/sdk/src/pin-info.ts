// What each pin is for: of the parts, and of the boards' headers.

import { CHIPS } from "./chips.ts";

// ---- parts ----

/** Names that mean the same on most modules. */
const COMMON: Record<string, string> = {
  GND: "Ground, 0 V. Connect it to the board's GND.",
  VCC: "Supply of the module.",
  VDD: "Supply.",
  SCL: "I²C clock, from the board.",
  SDA: "I²C data, both ways.",
  SCK: "SPI clock, from the board.",
  CLK: "Clock, from the board.",
  MOSI: "SPI data from the board to the module.",
  MISO: "SPI data from the module to the board.",
  CS: "SPI chip select: low while the board talks to this module.",
  RST: "Reset: low restarts the module.",
  DC: "Data or command: high for pixels, low for commands.",
  BL: "Backlight: high is on.",
  NC: "Not connected inside.",
};

const each = (prefix: string, from: number, to: number, what: (n: number) => string, after = "") =>
  Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [`${prefix}${from + i}${after}`, what(from + i)]));
const V33_5 = "Supply, 3.3 to 5 V.";
const V5 = "Supply, 5 V.";
const V33 = "Supply, 3.3 V.";
const i2c = (vcc = V33_5) => ({ VCC: vcc });
const analog = (what: string) => ({ VCC: V33_5, AO: `Analog output: ${what}. Connect it to an analog input.`, DO: "Digital output: low once the level set with the trimmer is reached." });
const tft = (vcc = V33) => ({ VCC: vcc, SDA: "SPI data from the board (MOSI).", SCL: "SPI clock.", SCK: "SPI clock, from the board." });
const twoLegs = (what: string) => ({ 1: `${what} Either way round.`, 2: `The other end. Either way round.` });
const segments = Object.fromEntries([..."ABCDEFG"].map((s) => [s, `Segment ${s}. Needs a resistor.`]));
const pixels = {
  DIN: "Data in, from the board or the pixels before.", DOUT: "Data out, to the DIN of the next pixels.", VDD: "Supply, 5 V. Each pixel takes up to 60 mA.",
};

const PARTS: Record<string, Record<string, string>> = {
  led: { A: "Anode (+), the longer leg. Connect it to an output through a resistor.", K: "Cathode (−), the shorter leg. Connect it to GND." },
  "rgb-led": { R: "Anode of the red LED, through a resistor.", G: "Anode of the green LED, through a resistor.", B: "Anode of the blue LED, through a resistor.", K: "Common cathode (−). Connect it to GND." },
  resistor: twoLegs("One end."),
  button: { "1a": "First contact. Always joined to 1b.", "1b": "First contact. Always joined to 1a.", "2a": "Second contact, joined to the first while pressed. Always joined to 2b.", "2b": "Second contact, joined to the first while pressed. Always joined to 2a." },
  "slide-switch": { 1: "Joined to C in the off position.", C: "Common contact.", 2: "Joined to C in the on position." },
  potentiometer: { 1: "One end of the track: GND for a voltage that rises when turned up.", W: "Wiper: the voltage between the ends. Connect it to an analog input.", 2: "Other end of the track: the supply of the board." },
  photoresistor: twoLegs("One end. The resistance falls in light."),
  thermistor: twoLegs("One end. The resistance falls with heat."),
  diode: { A: "Anode: current goes in here.", K: "Cathode, the side with the ring: current comes out here." },
  buzzer: { "+": "Signal: tone() on an output, or power for an active buzzer.", "-": "Ground." },
  max98357a: {
    VIN: "Supply, 2.5 to 5.5 V.",
    BCLK: "I2S bit clock from the board (SCK).",
    LRC: "I2S left/right word clock from the board (WS).",
    DIN: "I2S serial audio data from the board.",
    SD: "Shutdown: leave open or high to enable; pull low to mute.",
    GAIN: "Amplifier gain select pin.",
  },
  relay: { VCC: "Supply of the coil, 5 V.", IN: "Control: switches the relay, at the level chosen in the settings.", COM: "Common contact of the switch.", NO: "Normally open: joined to COM while the relay is on.", NC: "Normally closed: joined to COM while the relay is off." },
  transistor: { C: "Collector: the load, whose other end is at the supply.", B: "Base: a small current in, through a resistor, switches it on.", E: "Emitter: to GND." },
  pnp: { C: "Collector: the load, whose other end is at GND.", B: "Base: pulled low through a resistor, it switches on.", E: "Emitter: to the supply." },
  mosfet: { G: "Gate: a voltage above the threshold switches it on; takes no current.", D: "Drain: the load, whose other end is at the supply.", S: "Source: to GND." },
  capacitor: { "+": "Positive end.", "-": "Negative end, the side with the stripe." },
  inductor: twoLegs("One end of the coil."),
  supply: { "+": "Positive output of the supply.", "-": "Negative output. Join it to the board's GND." },
  motor: { "+": "Turns forwards when this is positive. Needs a driver: too much current for a pin.", "-": "The other end. Reversing both reverses the motor." },
  battery: { "+": "Plus end of the battery.", "-": "Minus end. Join it to GND, or to the plus end of the next battery." },
  multimeter: { V: "Red lead for volts and ohms.", COM: "Black lead, the reference: usually GND.", A: "Red lead for current: the current goes in here and out at COM." },
  zener: { A: "Anode: towards GND when it regulates.", K: "Cathode, the side with the stripe: towards the supply, through a resistor." },
  "logic-probe": { "+": "Where the voltage is measured.", "-": "What it is measured against, usually GND." },
  "dip-switch": { ...each("", 1, 4, (n) => `One side of switch ${n}.`, "a"), ...each("", 1, 4, (n) => `Other side of switch ${n}, joined to ${n}a when on.`, "b") },
  tilt: twoLegs("One contact, joined to the other while closed."),
  "traffic-light": { R: "Red LED: high is on. Has its resistor.", Y: "Yellow LED: high is on. Has its resistor.", G: "Green LED: high is on. Has its resistor." },
  "led-bar": { ...each("A", 1, 10, (n) => `Anode (+) of LED ${n}. Needs a resistor.`), ...each("K", 1, 10, (n) => `Cathode (−) of LED ${n}.`) },
  ws2812: pixels, neoring: pixels, neomatrix: pixels,
  ssd1306: i2c(), sh1106: i2c(),
  lcd1602: {
    VSS: "Ground.", VDD: V5, V0: "Contrast: the wiper of a potentiometer, or GND.", RS: "Register select: high for text, low for commands.", RW: "Read or write: GND for writing only.", E: "Enable: the display takes the data when this falls.",
    ...each("D", 0, 3, (n) => `Data bit ${n}. Left free with four data wires.`), ...each("D", 4, 7, (n) => `Data bit ${n}.`), A: "Backlight +, 5 V.", K: "Backlight −, GND.",
  },
  "lcd1602-i2c": i2c(V5), "lcd2004-i2c": i2c(V5),
  ili9341: { VCC: V33_5, LED: "Backlight: high, or 3.3 V, is on." },
  "ili9341-touch": {
    VCC: V33_5,
    LED: "Backlight: high, or 3.3 V, is on.",
    T_CLK: "Touch SPI clock (XPT2046).",
    T_CS: "Touch SPI chip select, active low.",
    T_DIN: "Touch SPI data from the board (MOSI).",
    T_DO: "Touch SPI data to the board (MISO).",
    T_IRQ: "Touch interrupt: low while the screen is touched.",
  },
  st7735: tft(), st7789: tft(), "st7789-320": tft(),
  pcd8544: { VCC: V33, CE: "Chip enable: low while the board talks to the display.", DIN: "Data from the board (MOSI).", LIGHT: "Backlight." },
  tm1637: { VCC: V33_5, DIO: "Data, both ways." },
  "four-digit": { ...segments, DP: "Decimal point. Needs a resistor.", ...each("D", 1, 4, (n) => `Common pin of digit ${n} from the left: chooses the digit.`), D: "Segment D. Needs a resistor." },
  "seven-segment": { ...segments, DP: "Decimal point. Needs a resistor.", COM: "Common pin of all segments: GND or supply, by the kind in the settings.", COM2: "The same as COM." },
  max7219: { VCC: V5, DIN: "Data from the board (MOSI).", CS: "Load: the data is shown when this rises." },
  servo: { GND: "Ground, brown wire.", "V+": "Supply, 4.8 to 6 V, red wire.", PWM: "Control, orange wire: a pulse of 0.5 to 2.5 ms every 20 ms sets the angle." },
  stepper: { ...each("IN", 1, 4, (n) => `Coil ${n}: high is on. Switch the four in turn to step.`), VCC: "Supply of the motor, 5 V." },
  "hc-sr04": { VCC: V5, TRIG: "Trigger: a pulse of 10 µs starts a measurement.", ECHO: "Echo: high for as long as the sound is away, 58 µs per cm. At 5 V: use a divider for 3.3 V boards." },
  dht22: { VCC: V33_5, DATA: "Data, both ways. Needs a pull-up of 10 kΩ." }, dht11: { VCC: V33_5, DATA: "Data, both ways. Needs a pull-up of 10 kΩ." },
  ds18b20: { DQ: "1-Wire data. Needs a pull-up of 4.7 kΩ to VCC.", VCC: "Supply, 3 to 5.5 V." },
  pir: { VCC: V5, OUT: "High, 3.3 V, while motion is seen." },
  mpu6050: { VCC: V33_5, AD0: "Address: low is 0x68, high is 0x69.", INT: "Interrupt to the board: new data is ready." },
  ds1307: i2c(V5), ds3231: { VCC: V33_5, SQW: "Square wave or alarm. Open drain: needs a pull-up." },
  eeprom: { VCC: "Supply, 1.8 to 5.5 V." },
  keypad: { ...each("R", 1, 4, (n) => `Row ${n}, from the top. Joined to a column while a key is down.`), ...each("C", 1, 4, (n) => `Column ${n}, from the left. Use a pull-up.`) },
  encoder: { VCC: V33_5, SW: "Push button: low while pressed. Use a pull-up.", DT: "Second output: its order against CLK tells the direction.", CLK: "First output: changes with each step." },
  joystick: { VCC: "Supply of both potentiometers: the voltage of the board.", VRX: "Analog output: left to right. Half the supply in the middle.", VRY: "Analog output: up and down. Half the supply in the middle.", SW: "Push button: low while pressed. Use a pull-up." },
  "74hc595": { ...Object.fromEntries([..."ABCDEFGH"].map((c, i) => [`Q${c}`, `Output ${i}.`])), DS: "Serial data in.", SHCP: "Shift clock: takes a bit when it rises.", STCP: "Latch: the outputs change when it rises.", OE: "Output enable: low is on.", MR: "Clear: low empties the register. Tie it to VCC.", Q7S: "Serial out, to the DS of the next chip.", VCC: "Supply, 2 to 6 V." },
  terminal: { RX: "Receives: connect it to the TX of the board.", TX: "Sends: connect it to the RX of the board." },
  tmp36: { VCC: "Supply, 2.7 to 5.5 V.", OUT: "Analog output: 10 mV per °C. The TMP36 starts at 500 mV for 0 °C." },
  soil: analog("falls as the soil gets wet"), mq2: analog("rises with the gas"), flame: analog("falls near a flame"), sound: analog("follows the loudness"), microphone: analog("follows the loudness"),
  inmp441: {
    VDD: "Supply, 1.8 to 3.3 V.",
    SCK: "I2S bit clock from the board (BCLK).",
    WS: "I2S word select clock from the board (LRC).",
    SD: "I2S serial audio data to the board.",
    "L/R": "Channel select: GND for Left channel, VDD for Right channel.",
  },
  rain: analog("falls as it gets wet"), hall: analog("half the supply without a magnet"),
  touch: { VCC: "Supply, 2 to 5.5 V.", IO: "High while touched (SIG)." },
  obstacle: { VCC: V33_5, OUT: "Low while something is in front." },
  "ir-remote": { OUT: "Low while a 38 kHz signal is received: the remote's code.", VCC: V33_5 },
  bmp280: { VCC: V33, SDO: "Address: low is 0x76, high is 0x77." }, bme280: { VCC: V33, SDO: "Address: low is 0x76, high is 0x77." },
  aht20: i2c(), sht31: { VCC: V33_5, ADR: "Address: low is 0x44, high is 0x45." }, bh1750: { VCC: V33_5, ADDR: "Address: low is 0x23, high is 0x5C." },
  ina219: { VCC: V33_5, "VIN+": "From the supply that is measured.", "VIN-": "To the load. The current from VIN+ to here is measured." },
  ads1115: { VDD: "Supply, 2 to 5.5 V.", ADDR: "Address: GND 0x48, VDD 0x49, SDA 0x4A, SCL 0x4B.", ...each("A", 0, 3, (n) => `Analog input ${n}, up to the supply.`) },
  tcs34725: i2c(), hmc5883: { VCC: V33_5, DRDY: "Data ready: tells the board that there is a new reading." }, mlx90614: i2c(),
  hx711: { VCC: V33_5, DT: "Data: low when a reading is ready.", SCK: "Clock, from the board: one pulse for each bit." },
  max6675: { VCC: V33_5, SO: "Data from the module (MISO)." },
  mcp3008: { ...each("CH", 0, 7, (n) => `Analog input ${n}, up to VREF.`), VDD: "Supply, 2.7 to 5.5 V.", VREF: "Reference: the voltage that reads as 1023.", AGND: "Analog ground.", DOUT: "Data from the chip (MISO).", DIN: "Data to the chip (MOSI)." },
  gps: { VCC: V33_5, TX: "Sends the position: connect it to the RX of the board.", RX: "Receives settings: connect it to the TX of the board." },
  rfid: { VCC: V33, SDA: "SPI chip select (SS), in spite of the name.", IRQ: "Interrupt to the board. Seldom used." },
  l298n: {
    VS: "Supply of the motors, 5 to 35 V (marked 12V).", ENA: "Enable of motor A: high is on, PWM sets the speed.", ENB: "Enable of motor B: high is on, PWM sets the speed.",
    IN1: "Motor A: high puts OUT1 at the supply.", IN2: "Motor A: high puts OUT2 at the supply.", IN3: "Motor B: high puts OUT3 at the supply.", IN4: "Motor B: high puts OUT4 at the supply.",
    OUT1: "Motor A, one end.", OUT2: "Motor A, other end.", OUT3: "Motor B, one end.", OUT4: "Motor B, other end.",
  },
  drv8833: {
    VCC: "Supply of the motors, 2.7 to 10.8 V.", IN1: "Motor A forwards: high, or PWM for speed.", IN2: "Motor A backwards: high, or PWM for speed.", IN3: "Motor B forwards: high, or PWM for speed.", IN4: "Motor B backwards: high, or PWM for speed.",
    OUT1: "Motor A, one end.", OUT2: "Motor A, other end.", OUT3: "Motor B, one end.", OUT4: "Motor B, other end.",
  },
  a4988: { EN: "Enable: low is on.", ...each("MS", 1, 3, (n) => `Step size, bit ${n}: all low is full steps.`), RST: "Reset: low stops the driver. Often joined to SLP.", SLP: "Sleep: low switches the driver off.", STEP: "One step each time it rises.", DIR: "Direction of the next steps.", VCC: "Supply of the logic, 3 to 5.5 V." },
  pca9685: { OE: "Output enable: low is on.", VCC: "Supply of the logic, 3 to 5 V.", ...each("CH", 0, 15, (n) => `PWM output ${n}, for a servo or an LED.`), ...each("A", 0, 5, (n) => `Address, bit ${n}: 0x40 plus the bits.`), "V+": "Supply of the servos, 5 to 6 V: the screw terminal or this pin.", ...each("V+", 0, 15, (n) => `Supply for the servo on channel ${n}, joined to V+.`), ...each("GND", 0, 15, (n) => `Ground for the servo on channel ${n}.`) },
  mcp23017: { VCC: "Supply, 1.8 to 5.5 V.", ...each("PA", 0, 7, (n) => `Port A, bit ${n}: input or output.`), ...each("PB", 0, 7, (n) => `Port B, bit ${n}: input or output.`), INTA: "Interrupt of port A.", INTB: "Interrupt of port B.", RST: "Reset: low restarts the chip. Tie it to VCC.", ...each("A", 0, 2, (n) => `Address, bit ${n}: 0x20 plus the bits.`) },
  pcf8574: { VCC: "Supply, 2.5 to 6 V.", ...each("P", 0, 7, (n) => `Port, bit ${n}: input, or a weak output.`), INT: "Interrupt: low when an input has changed. Open drain.", ...each("A", 0, 2, (n) => `Address, bit ${n}.`) },
  "74hc165": { ...each("D", 0, 7, (n) => `Input ${n}.`), PL: "Load: low takes in all inputs.", CP: "Clock: shifts by one bit when it rises.", CE: "Clock enable: low is on.", DS: "Serial in, from the Q7 of another chip.", Q7: "Serial out, bit 7 first.", Q7N: "Q7 inverted.", VCC: "Supply, 2 to 6 V." },
  4051: { ...each("Y", 0, 7, (n) => `Channel ${n}, joined to Z when chosen.`), Z: "Common side.", A: "Choice of channel, bit 0.", B: "Choice of channel, bit 1.", C: "Choice of channel, bit 2.", E: "Enable: low is on.", VEE: "Lowest voltage of the signals, usually GND.", VCC: "Supply, 3 to 15 V." },
  gate: { A: "Input A.", B: "Input B. Not used by a gate with one input.", Y: "Output." },
  lm358: { OUT1: "Output of op-amp 1.", "IN1-": "Inverting input of op-amp 1.", "IN1+": "Non-inverting input of op-amp 1.", GND: "Ground, or the negative supply.", "IN2+": "Non-inverting input of op-amp 2.", "IN2-": "Inverting input of op-amp 2.", OUT2: "Output of op-amp 2.", VCC: "Supply, 3 to 32 V." },
  regulator: { IN: "Input: at least 2 V above the output. A 0.33 µF capacitor to GND keeps it calm.", GND: "Ground, for input and output both.", OUT: "Regulated output. A 0.1 µF capacitor to GND." },
  ne555: { VCC: "Supply, 4.5 to 16 V.", TRG: "Trigger: below a third of the supply, the output goes high.", OUT: "Output.", RST: "Reset: low holds the output low. Tie it to VCC.", DIS: "Discharge: pulled to GND while the output is low.", THR: "Threshold: above two thirds of the supply, the output goes low.", CTL: "Control voltage. Left free, or 10 nF to GND." },
  w25q32: { DO: "Data from the chip (MISO).", DI: "Data to the chip (MOSI).", VCC: V33 },
  sdcard: { VCC: "Supply, 5 V: the module has a regulator." },
  max30102: { VIN: "Supply, 1.8 to 5 V (on-board regulator).", INT: "Interrupt: low when a PPG sample is ready." },
  vl53l0x: { VIN: "Supply, 2.6 to 5.5 V.", XSHUT: "Shutdown: low disables the sensor; tie high or leave free to enable." },
  "lora-sx1278": { VCC: V33, NSS: "SPI chip select: low while the board talks to the radio.", DIO0: "Interrupt: rises on TxDone or RxDone." },
  nrf24l01: { VCC: V33, CE: "Chip enable: high activates RX or TX mode.", CSN: "SPI chip select: low while the board talks to the radio.", IRQ: "Interrupt: low on RX_DR, TX_DS, or MAX_RT." },
  mcp2515: { VCC: V5, SI: "SPI data from the board (MOSI).", SO: "SPI data to the board (MISO).", INT: "Interrupt: low when a CAN frame arrives.", CANH: "CAN bus differential high line.", CANL: "CAN bus differential low line." },
  "ov2640-module": {
    "3V3": V33,
    SIOC: "SCCB (I²C) clock.",
    SIOD: "SCCB (I²C) data (0x30).",
    VSYNC: "Vertical frame sync pulse.",
    HREF: "Horizontal line valid pulse.",
    PCLK: "Pixel output clock.",
    XCLK: "External camera clock input (20 MHz).",
    ...each("D", 0, 7, (n) => `Parallel DVP data bit ${n}.`),
  },
};

/** What a pin of a built-in part is for. */
export function partPin(type: string, pin: string): string | undefined {
  if (type === "breadboard") {
    const rail = /^([npmq])\d+$/.exec(pin)?.[1];
    if (rail) return rail === "n" || rail === "m" ? "Blue rail, −: usually GND. All its holes are joined." : "Red rail, +: usually the supply. All its holes are joined.";
    const c = /^([tb])(\d+)[a-e]$/.exec(pin);
    return c ? `Column ${c[2]}, ${c[1] === "t" ? "upper" : "lower"} half: its five holes are joined.` : undefined;
  }
  return PARTS[type]?.[pin] ?? (PARTS[type] ? COMMON[pin] : undefined);
}

// ---- boards ----

const POWER: Record<string, string> = {
  GND: "Ground, 0 V.",
  AGND: "Ground for analog measurements.",
  "3V3": "3.3 V out, for sensors and modules.",
  "5V": "5 V, from USB.",
  VBUS: "5 V from USB. Nothing here without USB.",
  VSYS: "Supply in, 1.8 to 5.5 V, or 5 V from USB out.",
  VIN: "Supply in, 7 to 12 V, through the regulator.",
  IOREF: "Voltage of the I/O pins, so that shields know it.",
  AREF: "Reference for the analog inputs.",
  "3V3_EN": "Low switches the 3.3 V regulator off.",
  RUN: "Low resets the chip.",
  RESET: "Low resets the chip.",
  RST: "Low resets the chip.",
  EN: "Low resets the chip; high lets it run.",
  VBAT: "Battery of the clock, 1.8 to 3.6 V.",
  NC: "Not connected.",
};

const SIGNAL: Record<string, string> = { sda: "SDA", scl: "SCL", clk: "SCK", mosi: "MOSI", miso: "MISO", cs: "CS", tx: "TX", rx: "RX" };
const at = (list: number[], pad: number) => list.indexOf(pad);

type Roles = (pad: number) => string[];
const ESP32_ADC2 = [4, 0, 2, 15, 13, 12, 14, 27, 25, 26];
const ESP32_TOUCH = [4, 0, 2, 15, 13, 12, 14, 27, 33, 32];
const only = (pad: number, table: Record<number, string>) => (table[pad] ? [table[pad]] : []);

const CHIP_ROLES: Record<string, Roles> = {
  rp2040: (p) => [`PWM ${(p >> 1) & 7}${p & 1 ? "B" : "A"}`, ...(p >= 26 && p <= 28 ? [`analog input ADC${p - 26}`] : [])],
  rp2350: (p) => [`PWM ${(p >> 1) & 7}${p & 1 ? "B" : "A"}`, ...(p >= 26 && p <= 28 ? [`analog input ADC${p - 26}`] : [])],
  esp32c6: (p) => [
    ...(p <= 6 ? [`analog input ADC1 channel ${p}`] : []),
    ...only(p, { 8: "RGB LED", 9: "BOOT button; read at start-up: low enters the loader", 16: "UART0 TX, the serial monitor", 17: "UART0 RX, the serial monitor" }),
  ],
  esp32h2: (p) => [
    ...only(p, { 8: "RGB LED", 9: "BOOT button; read at start-up: low enters the loader", 24: "UART0 TX, the serial monitor", 23: "UART0 RX, the serial monitor" }),
  ],
  esp32p4: (p) => [
    ...only(p, { 2: "on-board LED", 35: "BOOT button; read at start-up: low enters the loader", 37: "UART0 TX, the serial monitor", 38: "UART0 RX, the serial monitor" }),
  ],
  esp32: (p) => {
    const adc1 = at([36, 37, 38, 39, 32, 33, 34, 35], p);
    const adc2 = at(ESP32_ADC2, p);
    const touch = at(ESP32_TOUCH, p);
    return [
      ...(p >= 6 && p <= 11 ? ["used by the flash chip: leave it free"] : []), ...(p >= 34 ? ["no pull-up"] : []),
      ...(adc1 >= 0 ? [`analog input ADC1 channel ${adc1}`] : []), ...(adc2 >= 0 ? [`analog input ADC2 channel ${adc2} (not together with Wi-Fi)`] : []), ...(touch >= 0 ? [`touch ${touch}`] : []),
      ...only(p, { 25: "analog output DAC1", 26: "analog output DAC2", 21: "I²C SDA (Arduino)", 22: "I²C SCL (Arduino)", 18: "SPI SCK (VSPI)", 19: "SPI MISO (VSPI)", 23: "SPI MOSI (VSPI)", 1: "UART0 TX, the serial monitor", 3: "UART0 RX, the serial monitor", 17: "UART2 TX", 16: "UART2 RX", 14: "SPI SCK (HSPI)", 13: "SPI MOSI (HSPI)" }),
      ...only(p, { 5: "SPI CS (VSPI); read at start-up", 0: "read at start-up: low enters the loader (BOOT button)", 2: "read at start-up: leave it low or free for loading", 12: "SPI MISO (HSPI); read at start-up: keep it low", 15: "SPI CS (HSPI); read at start-up: low silences the boot messages" }),
    ];
  },
  esp32c3: (p) => [
    ...(p <= 4 ? [`analog input ADC1 channel ${p}`] : []), ...(p === 5 ? ["analog input ADC2 channel 0 (not reliable)"] : []),
    ...only(p, { 4: "SPI SCK (Arduino)", 5: "SPI MISO (Arduino)", 6: "SPI MOSI (Arduino)", 7: "SPI CS (Arduino)", 8: "I²C SDA (Arduino); RGB LED; read at start-up", 9: "I²C SCL (Arduino); BOOT button; read at start-up: low enters the loader", 18: "USB D−", 19: "USB D+", 20: "UART0 RX, the serial monitor", 21: "UART0 TX, the serial monitor", 2: "read at start-up: keep it high" }),
  ],
  esp32s3: (p) => [
    ...(p >= 1 && p <= 10 ? [`analog input ADC1 channel ${p - 1}`] : []), ...(p >= 11 && p <= 20 ? [`analog input ADC2 channel ${p - 11}`] : []), ...(p >= 1 && p <= 14 ? [`touch ${p}`] : []),
    ...(p >= 35 && p <= 37 ? ["used by the PSRAM of modules with 8 MB or more"] : []), ...(p >= 39 && p <= 42 ? ["JTAG"] : []),
    ...only(p, { 8: "I²C SDA (Arduino)", 9: "I²C SCL (Arduino)", 10: "SPI CS (Arduino)", 11: "SPI MOSI (Arduino)", 12: "SPI SCK (Arduino)", 13: "SPI MISO (Arduino)", 17: "UART1 TX", 18: "UART1 RX", 19: "USB D−", 20: "USB D+", 43: "UART0 TX, the serial monitor", 44: "UART0 RX, the serial monitor", 48: "RGB LED", 0: "BOOT button; read at start-up: low enters the loader", 3: "read at start-up", 45: "read at start-up: voltage of the flash", 46: "read at start-up" }),
  ],
  stm32f103: (p) => {
    const adc = p <= 7 ? p : p === 16 ? 8 : p === 17 ? 9 : -1;
    const tim = ({ 0: "TIM2 1", 1: "TIM2 2", 2: "TIM2 3", 3: "TIM2 4", 6: "TIM3 1", 7: "TIM3 2", 16: "TIM3 3", 17: "TIM3 4", 22: "TIM4 1", 23: "TIM4 2", 24: "TIM4 3", 25: "TIM4 4", 8: "TIM1 1", 9: "TIM1 2", 10: "TIM1 3", 11: "TIM1 4" } as Record<number, string>)[p];
    const tolerant = (p >= 8 && p <= 15) || (p >= 18 && p <= 31 && p !== 21);
    return [
      ...(adc >= 0 ? [`analog input ${adc}`] : []), ...(tim ? [`PWM (${tim.replace(" ", " channel ")})`] : []),
      ...only(p, { 11: "USB D−", 12: "USB D+", 15: "JTAG at start-up", 19: "JTAG at start-up", 20: "JTAG at start-up", 45: "on-board LED: low is on; weak", 46: "32 kHz crystal; weak", 47: "32 kHz crystal; weak" }),
      tolerant ? "takes 5 V" : "not above 3.3 V",
    ];
  },
  stm32f411: (p) => {
    const adc = p <= 7 ? p : p === 16 ? 8 : p === 17 ? 9 : -1;
    return [
      ...(adc >= 0 ? [`analog input ADC1 channel ${adc}`] : []),
      ...only(p, { 0: "KEY user button", 9: "USART1 TX", 10: "USART1 RX", 11: "USB OTG D−", 12: "USB OTG D+", 45: "on-board LED: low is on" }),
      "not above 3.3 V",
    ];
  },
  bcm2837: (p) => only(p, {
    0: "ID EEPROM of add-on boards: leave it free", 1: "ID EEPROM of add-on boards: leave it free", 4: "clock output", 12: "PWM0", 13: "PWM1", 18: "PWM0, audio clock (PCM)", 19: "PWM1, audio frame (PCM)", 20: "audio in (PCM)", 21: "audio out (PCM)",
    2: "has a pull-up of 1.8 kΩ", 3: "has a pull-up of 1.8 kΩ",
  }),
  atmega328p: (p) => [
    ...(p >= 8 && p <= 13 ? [`analog input ${p - 8}`] : p === 24 ? ["analog input 6"] : p === 25 ? ["analog input 7"] : []), ...only(p, { 19: "PWM", 21: "PWM", 22: "PWM", 1: "PWM", 2: "PWM", 3: "PWM" }), ...only(p, { 18: "interrupt 0", 19: "interrupt 1", 5: "on-board LED" }),
  ],
  attiny85: (p) => [
    ...only(p, { 0: "PWM (OC0A), USI SDA/MOSI", 1: "PWM (OC0B/OC1A), USI MISO", 2: "ADC1, INT0, USI SCL/SCK", 3: "ADC3", 4: "ADC2, PWM (OC1B)", 5: "ADC0, RESET" }),
  ],
  nrf52833: (p) => [
    ...only(p, {
      0: "on-board speaker", 2: "Edge Pin 0 (AIN0 / touch)", 3: "Edge Pin 1 (AIN1 / touch)", 4: "Edge Pin 2 (AIN2 / touch)",
      6: "UART TX (USB serial)", 14: "Button A (active-low)", 23: "Button B (active-low)", 26: "External I²C SCL (P19)",
      32: "External I²C SDA (P20)", 40: "UART RX (USB serial)",
    }),
    "not above 3.3 V",
  ],
  atmega2560: (p) => [
    ...(p >= 40 && p <= 47 ? [`analog input ${p - 40}`] : []), ...(p >= 72 && p <= 79 ? [`analog input ${p - 64}`] : []),
    ...([36, 37, 53, 35, 59, 60, 61, 62, 12, 13, 14, 15, 83, 84, 85].includes(p) ? ["PWM"] : []),
    ...only(p, { 36: "interrupt 0", 37: "interrupt 1", 24: "interrupt 2", 25: "interrupt 3", 26: "interrupt 4", 27: "interrupt 5", 15: "on-board LED" }),
  ],
};

/** What a header pin of a board is for; `raw` is the name without its number. */
export function boardPin(chip: string, raw: string, pad: number | undefined, rail: number | undefined): string {
  if (pad === undefined) {
    if (raw === "VIN" || raw === "VSYS" || rail !== undefined) return POWER[raw] ?? `${rail! / 1000} V.`;
    return `${POWER[raw] ?? "Not an I/O pin."}${raw === "NC" ? "" : " Not simulated."}`;
  }
  const c = CHIPS[chip];
  const roles: string[] = [];
  // Chips with a routing matrix put buses anywhere; theirs are in the table.
  if (c.family !== "esp") {
    for (const func of c.family === "bcm" ? [4] : c.family === "avr" ? [0] : [1, 2, 3]) {
      const b = c.bus(pad, func);
      if (!b) continue;
      const kind = { i2c: "I²C", spi: "SPI", uart: c.family === "stm32" ? "USART" : "UART" }[b.kind];
      // An AVR has one of each, but for the Mega's UARTs.
      const number = c.family === "avr" && (b.kind !== "uart" || chip === "atmega328p") ? "" : b.bus + (c.family === "stm32" ? 1 : 0);
      roles.push(`${kind}${number} ${SIGNAL[b.role]}${c.family === "avr" && b.kind === "uart" && b.bus === 0 ? ", also the USB port" : ""}`);
    }
  }
  roles.push(...(CHIP_ROLES[chip]?.(pad) ?? []));
  const name = c.pad(pad);
  const inputOnly = chip === "esp32" && pad >= 34;
  const volts = c.vcc === 5000 ? "5 V" : "3.3 V";
  return `${inputOnly ? "Input" : "Input and output"}${name === raw ? "" : ` ${name}`}, ${volts}${roles.length ? `: ${roles.join(" · ")}` : ""}.`;
}
