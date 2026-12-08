// Built-in 1-click 3D Robotics presets: complete circuits, Arduino firmware, and 3D RobotScene configs.

import { defaultRobotScene, type Project } from "@lioslab/sdk";
import { MAIN, type SourceFile } from "./files.ts";

export interface RobotPreset {
  id: string;
  name: string;
  project: Project;
  files: SourceFile[];
}

const OBSTACLE_SKETCH = `// 3D Obstacle-Avoiding 2WD Rover (Arduino Uno + L298N + HC-SR04)
// Closed-loop: L298N drives the 3D rover wheels, and the 3D arena walls & boxes
// feed live echo pulses back into the HC-SR04 ultrasonic sensor!

const int ENA = 5;   // Left motor PWM
const int IN1 = 7;
const int IN2 = 8;
const int IN3 = 9;
const int IN4 = 10;
const int ENB = 6;   // Right motor PWM

const int TRIG = 11;
const int ECHO = 12;
const int HEADLIGHT = 13;

long readDistanceCm() {
  digitalWrite(TRIG, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG, LOW);
  unsigned long dur = pulseIn(ECHO, HIGH, 26000);
  if (dur == 0) return 400;
  return (long)(dur / 58);
}

void setMotors(int leftSpeed, int rightSpeed) {
  digitalWrite(IN1, leftSpeed >= 0 ? HIGH : LOW);
  digitalWrite(IN2, leftSpeed >= 0 ? LOW : HIGH);
  analogWrite(ENA, constrain(abs(leftSpeed), 0, 255));

  digitalWrite(IN3, rightSpeed >= 0 ? HIGH : LOW);
  digitalWrite(IN4, rightSpeed >= 0 ? LOW : HIGH);
  analogWrite(ENB, constrain(abs(rightSpeed), 0, 255));
}

int turnDir = 1;

void setup() {
  pinMode(ENA, OUTPUT); pinMode(ENB, OUTPUT);
  pinMode(IN1, OUTPUT); pinMode(IN2, OUTPUT);
  pinMode(IN3, OUTPUT); pinMode(IN4, OUTPUT);
  pinMode(TRIG, OUTPUT); pinMode(ECHO, INPUT);
  pinMode(HEADLIGHT, OUTPUT);
  Serial.begin(115200);
  Serial.println("3D Obstacle-Avoiding Rover ready!");
}

void loop() {
  long cm = readDistanceCm();
  Serial.print("Sonar: ");
  Serial.print(cm);
  Serial.println(" cm");

  if (cm < 28) {
    // Obstacle ahead! Flash headlight, back up slightly, then pivot away.
    digitalWrite(HEADLIGHT, HIGH);
    setMotors(-170, -170);
    delay(260);
    setMotors(185 * turnDir, -185 * turnDir);
    delay(420);
    turnDir = -turnDir;
  } else {
    digitalWrite(HEADLIGHT, LOW);
    setMotors(210, 210);
    delay(60);
  }
}
`;

const LINE_FOLLOWER_SKETCH = `// 3D 2WD Line Follower Robot (Arduino Uno + L298N + 2x IR Sensors)
// Closed-loop: IR sensors underneath the 3D rover read the black track line
// (OUT goes LOW when over the black tape) and steer the two DC motors.

const int ENA = 5;   // Left motor PWM
const int IN1 = 7;
const int IN2 = 8;
const int IN3 = 9;
const int IN4 = 10;
const int ENB = 6;   // Right motor PWM

const int IR_LEFT = 2;
const int IR_RIGHT = 3;

void setMotors(int leftSpeed, int rightSpeed) {
  digitalWrite(IN1, leftSpeed >= 0 ? HIGH : LOW);
  digitalWrite(IN2, leftSpeed >= 0 ? LOW : HIGH);
  analogWrite(ENA, constrain(abs(leftSpeed), 0, 255));

  digitalWrite(IN3, rightSpeed >= 0 ? HIGH : LOW);
  digitalWrite(IN4, rightSpeed >= 0 ? LOW : HIGH);
  analogWrite(ENB, constrain(abs(rightSpeed), 0, 255));
}

int lastTurn = 0;

void setup() {
  pinMode(ENA, OUTPUT); pinMode(ENB, OUTPUT);
  pinMode(IN1, OUTPUT); pinMode(IN2, OUTPUT);
  pinMode(IN3, OUTPUT); pinMode(IN4, OUTPUT);
  pinMode(IR_LEFT, INPUT);
  pinMode(IR_RIGHT, INPUT);
  Serial.begin(115200);
  Serial.println("3D Line Follower ready!");
}

void loop() {
  // IR module drives OUT LOW when detecting the dark line
  bool onLeft  = (digitalRead(IR_LEFT)  == LOW);
  bool onRight = (digitalRead(IR_RIGHT) == LOW);

  if (onLeft && !onRight) {
    // Line shifted left -> turn left
    setMotors(45, 195);
    lastTurn = -1;
  } else if (onRight && !onLeft) {
    // Line shifted right -> turn right
    setMotors(195, 45);
    lastTurn = 1;
  } else if (onLeft && onRight) {
    // Centered straight over the line
    setMotors(190, 190);
  } else {
    // Both white: gently steer back toward last seen side
    if (lastTurn < 0) setMotors(-40, 175);
    else if (lastTurn > 0) setMotors(175, -40);
    else setMotors(165, 165);
  }
  delay(20);
}
`;

const ARM_SKETCH = `// 3D 4-DOF Robotic Arm Pick & Place (Arduino Uno + 4x SG90 Servos)
// Drives Base (D3), Shoulder (D5), Elbow (D6), and Gripper (D9).
// Drives the 4-DOF Pick-and-Place TSX Robotic Arm!

#include <Servo.h>

Servo sBase, sShoulder, sElbow, sGripper;

int curBase = 90, curSh = 75, curEl = 75, curGrip = 140;

void moveSmooth(int b, int sh, int el, int gr, int stepDelayMs = 14) {
  for (int i = 0; i < 60; i++) {
    bool moved = false;
    if (curBase != b) { curBase += (curBase < b ? 2 : -2); if (abs(curBase - b) < 2) curBase = b; moved = true; }
    if (curSh != sh)  { curSh   += (curSh   < sh ? 2 : -2); if (abs(curSh   - sh) < 2) curSh   = sh; moved = true; }
    if (curEl != el)  { curEl   += (curEl   < el ? 2 : -2); if (abs(curEl   - el) < 2) curEl   = el; moved = true; }
    if (curGrip != gr){ curGrip += (curGrip < gr ? 3 : -3); if (abs(curGrip - gr) < 3) curGrip = gr; moved = true; }
    sBase.write(curBase);
    sShoulder.write(curSh);
    sElbow.write(curEl);
    sGripper.write(curGrip);
    if (!moved) break;
    delay(stepDelayMs);
  }
}

void setup() {
  sBase.attach(3);
  sShoulder.attach(5);
  sElbow.attach(6);
  sGripper.attach(9);
  Serial.begin(115200);
  Serial.println("3D 4-DOF Robot Arm ready!");
  moveSmooth(90, 75, 75, 145, 8);
}

void loop() {
  // 1. Swing above red cube (x=18, z=12) and open gripper
  Serial.println("Approach cube-1");
  moveSmooth(56, 55, 55, 150);
  // 2. Dip down to cube and close gripper to grab it
  moveSmooth(56, 30, 32, 150);
  Serial.println("Grab cube-1");
  moveSmooth(56, 30, 32, 30);
  delay(220);
  // 3. Lift and carry across workbench
  moveSmooth(56, 75, 65, 30);
  Serial.println("Carry to drop zone");
  moveSmooth(132, 75, 65, 30);
  moveSmooth(132, 30, 32, 30);
  // 4. Release cube and return to home
  Serial.println("Release cube-1");
  moveSmooth(132, 30, 32, 150);
  delay(220);
  moveSmooth(132, 75, 70, 150);

  // 5. Carry cube back so the demo loops cleanly
  moveSmooth(132, 30, 32, 30);
  moveSmooth(132, 75, 65, 30);
  moveSmooth(56, 75, 65, 30);
  moveSmooth(56, 30, 32, 30);
  moveSmooth(56, 30, 32, 150);
  moveSmooth(90, 75, 75, 150);
  delay(350);
}
`;

const SUMO_SKETCH = `// 3D Autonomous Sumo Bot (Arduino Uno + L298N + HC-SR04 + 2x Edge IR)
// Closed-loop Hybrid Physics:
// - HC-SR04 detects the pushable opponent block ahead and charges at full speed!
// - Left & Right IR sensors watch the white Dohyo ring edge (OUT == LOW on white border)
//   so the robot reverses before falling out of the ring.

const int ENA = 5;   // Left motor PWM
const int IN1 = 7;
const int IN2 = 8;
const int IN3 = 9;
const int IN4 = 10;
const int ENB = 6;   // Right motor PWM

const int TRIG = 11;
const int ECHO = 12;
const int IR_LEFT = 2;
const int IR_RIGHT = 3;

long readDistanceCm() {
  digitalWrite(TRIG, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG, LOW);
  unsigned long dur = pulseIn(ECHO, HIGH, 20000);
  if (dur == 0) return 400;
  return (long)(dur / 58);
}

void setMotors(int leftSpeed, int rightSpeed) {
  digitalWrite(IN1, leftSpeed >= 0 ? HIGH : LOW);
  digitalWrite(IN2, leftSpeed >= 0 ? LOW : HIGH);
  analogWrite(ENA, constrain(abs(leftSpeed), 0, 255));

  digitalWrite(IN3, rightSpeed >= 0 ? HIGH : LOW);
  digitalWrite(IN4, rightSpeed >= 0 ? LOW : HIGH);
  analogWrite(ENB, constrain(abs(rightSpeed), 0, 255));
}

void setup() {
  pinMode(ENA, OUTPUT); pinMode(ENB, OUTPUT);
  pinMode(IN1, OUTPUT); pinMode(IN2, OUTPUT);
  pinMode(IN3, OUTPUT); pinMode(IN4, OUTPUT);
  pinMode(TRIG, OUTPUT); pinMode(ECHO, INPUT);
  pinMode(IR_LEFT, INPUT);
  pinMode(IR_RIGHT, INPUT);
  Serial.begin(115200);
  Serial.println("3D Sumo Bot ready - Fight!");
}

void loop() {
  bool edgeL = (digitalRead(IR_LEFT) == LOW);
  bool edgeR = (digitalRead(IR_RIGHT) == LOW);

  if (edgeL || edgeR) {
    // White ring border detected! Back up and spin back toward center.
    Serial.println("Edge detected! Backing up...");
    setMotors(-220, -220);
    delay(260);
    if (edgeL) setMotors(210, -210);
    else setMotors(-210, 210);
    delay(320);
    return;
  }

  long cm = readDistanceCm();
  if (cm < 65) {
    // Opponent locked! Charge full power to push it out of the Dohyo ring.
    Serial.print("CHARGE! Target at ");
    Serial.print(cm);
    Serial.println(" cm");
    setMotors(255, 255);
    delay(45);
  } else {
    // Search spin to locate opponent
    setMotors(145, -145);
    delay(35);
  }
}
`;

const MAZE_SKETCH = `// 3D Micromouse Maze Explorer (Arduino Uno + L298N + HC-SR04)
// Navigates through the 3D Micromouse Maze toward the green Goal Zone.

const int ENA = 5;   // Left motor PWM
const int IN1 = 7;
const int IN2 = 8;
const int IN3 = 9;
const int IN4 = 10;
const int ENB = 6;   // Right motor PWM

const int TRIG = 11;
const int ECHO = 12;

long readDistanceCm() {
  digitalWrite(TRIG, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG, LOW);
  unsigned long dur = pulseIn(ECHO, HIGH, 24000);
  if (dur == 0) return 400;
  return (long)(dur / 58);
}

void setMotors(int leftSpeed, int rightSpeed) {
  digitalWrite(IN1, leftSpeed >= 0 ? HIGH : LOW);
  digitalWrite(IN2, leftSpeed >= 0 ? LOW : HIGH);
  analogWrite(ENA, constrain(abs(leftSpeed), 0, 255));

  digitalWrite(IN3, rightSpeed >= 0 ? HIGH : LOW);
  digitalWrite(IN4, rightSpeed >= 0 ? LOW : HIGH);
  analogWrite(ENB, constrain(abs(rightSpeed), 0, 255));
}

int preferRight = 1;

void setup() {
  pinMode(ENA, OUTPUT); pinMode(ENB, OUTPUT);
  pinMode(IN1, OUTPUT); pinMode(IN2, OUTPUT);
  pinMode(IN3, OUTPUT); pinMode(IN4, OUTPUT);
  pinMode(TRIG, OUTPUT); pinMode(ECHO, INPUT);
  Serial.begin(115200);
  Serial.println("3D Maze Explorer ready!");
}

void loop() {
  long cm = readDistanceCm();
  if (cm < 24) {
    // Wall ahead -> step back slightly and pivot 90 degrees
    setMotors(-150, -150);
    delay(160);
    setMotors(180 * preferRight, -180 * preferRight);
    delay(340);
    long afterCm = readDistanceCm();
    if (afterCm < 24) {
      // Blocked that way too -> flip turn direction
      preferRight = -preferRight;
      setMotors(185 * preferRight, -185 * preferRight);
      delay(620);
    }
  } else {
    setMotors(195, 195);
    delay(50);
  }
}
`;

const DESK_ROBOT_SKETCH = `// 3D Desk Companion Robot (Arduino Uno + Live OLED Face + 2x Servo + HC-SR04)
// The 128x64 SSD1306 OLED framebuffer on the 2D bench projects LIVE onto the
// 3D Desk Robot's head! Drag the orange block closer to trigger excited eyes.

#include <Wire.h>
#include <Servo.h>

const uint8_t OLED_ADDR = 0x3C;
const int TRIG = 11;
const int ECHO = 12;

Servo sPan, sTilt;

void oledCmd(uint8_t c) {
  Wire.beginTransmission(OLED_ADDR);
  Wire.write(0x00);
  Wire.write(c);
  Wire.endTransmission();
}

void oledInit() {
  const uint8_t initSeq[] = {
    0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40,
    0x8D, 0x14, 0x20, 0x00, 0xA1, 0xC8, 0xDA, 0x12,
    0x81, 0xCF, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0xAF
  };
  for (uint8_t i = 0; i < sizeof(initSeq); i++) oledCmd(initSeq[i]);
}

// Render expressive eyes + smile directly to the 128x64 OLED pages (0..7)
void drawFace(int gazeX, bool blink, bool excited) {
  oledCmd(0x21); oledCmd(0); oledCmd(127);
  oledCmd(0x22); oledCmd(0); oledCmd(7);

  int lx = 34 + gazeX;
  int rx = 94 + gazeX;
  for (int page = 0; page < 8; page++) {
    for (int col = 0; col < 128; col += 16) {
      Wire.beginTransmission(OLED_ADDR);
      Wire.write(0x40);
      for (int dx = 0; dx < 16; dx++) {
        int x = col + dx;
        uint8_t b = 0;
        bool inLeft = (x >= lx - 14 && x <= lx + 14);
        bool inRight = (x >= rx - 14 && x <= rx + 14);
        if (inLeft || inRight) {
          if (blink) {
            if (page == 3) b = 0x18;
          } else if (excited) {
            if (page == 1) b = 0xFC;
            else if (page == 2 || page == 3) b = 0xFF;
            else if (page == 4) b = 0x3F;
          } else {
            if (page == 2) b = 0xFC;
            else if (page == 3) b = 0xFF;
            else if (page == 4) b = 0x1F;
          }
        }
        // Subtle smile arc on page 6
        if (page == 6 && x >= 46 + gazeX / 2 && x <= 82 + gazeX / 2) {
          int d = abs(x - (64 + gazeX / 2));
          if (excited) b |= (d < 14 ? 0x3C : 0x18);
          else b |= (d > 12 ? 0x06 : 0x18);
        }
        Wire.write(b);
      }
      Wire.endTransmission();
    }
  }
}

long readDistanceCm() {
  digitalWrite(TRIG, LOW); delayMicroseconds(2);
  digitalWrite(TRIG, HIGH); delayMicroseconds(10);
  digitalWrite(TRIG, LOW);
  unsigned long dur = pulseIn(ECHO, HIGH, 20000);
  return dur == 0 ? 400 : (long)(dur / 58);
}

void setup() {
  Wire.begin();
  Wire.setClock(400000);
  oledInit();
  sPan.attach(3);
  sTilt.attach(5);
  pinMode(TRIG, OUTPUT);
  pinMode(ECHO, INPUT);
  Serial.begin(115200);
  Serial.println("3D Desk Companion Robot ready!");
  sPan.write(90);
  sTilt.write(90);
  drawFace(0, false, false);
}

int stepIdx = 0;

void loop() {
  long cm = readDistanceCm();
  if (cm < 28) {
    // Object / hand near -> perk up & show excited face!
    sPan.write(90);
    sTilt.write(112);
    drawFace(0, false, true);
    delay(320);
  } else {
    const int pans[]  = { 90, 58, 90, 122, 90 };
    const int tilts[] = { 90, 96, 84, 96,  90 };
    const int gazes[] = {  0, -8,  0,   8,  0 };
    int i = stepIdx % 5;
    sPan.write(pans[i]);
    sTilt.write(tilts[i]);
    drawFace(gazes[i], false, false);
    delay(460);
    if (i == 0 || i == 2) {
      drawFace(gazes[i], true, false);
      delay(120);
      drawFace(gazes[i], false, false);
    }
    stepIdx++;
  }
}
`;

const CONVEYOR_SKETCH = `// 3D Smart Conveyor Sorter (Arduino Uno + L298N + DC Motor + SG90 Servo + HC-SR04)
// Real size-based sorting using HC-SR04 ultrasonic width measurement:
// - Empty belt reads ~73 cm
// - LARGE crate (13.5 cm wide) sits closer to the sensor -> reads ~6 cm (< 9 cm) => DIVERT to Green Bin
// - SMALL crate (4.5 cm wide) sits further from the sensor -> reads ~11 cm (9..17 cm) => PASS to Blue Bin

#include <Servo.h>

const int ENA = 5;
const int IN1 = 7;
const int IN2 = 8;
const int TRIG = 11;
const int ECHO = 12;

const int DETECT_THRESHOLD_CM = 18;
const int LARGE_THRESHOLD_CM = 9;

Servo diverter;
int pkgCount = 0;
int largeCount = 0;
int smallCount = 0;
bool wasNear = false;

long readDistanceCm() {
  digitalWrite(TRIG, LOW); delayMicroseconds(2);
  digitalWrite(TRIG, HIGH); delayMicroseconds(10);
  digitalWrite(TRIG, LOW);
  unsigned long dur = pulseIn(ECHO, HIGH, 18000);
  return dur == 0 ? 400 : (long)(dur / 58);
}

void setup() {
  pinMode(ENA, OUTPUT); pinMode(IN1, OUTPUT); pinMode(IN2, OUTPUT);
  pinMode(TRIG, OUTPUT); pinMode(ECHO, INPUT);
  diverter.attach(9);
  diverter.write(10); // Parked flat along side rail (belt wide open)
  Serial.begin(115200);
  Serial.println("3D Smart Conveyor Sorter ready! (LARGE < 9cm -> Green Bin | SMALL >= 9cm -> Blue Bin)");
  // Start belt motor steadily
  digitalWrite(IN1, HIGH);
  digitalWrite(IN2, LOW);
  analogWrite(ENA, 200);
}

void loop() {
  long cm = readDistanceCm();
  bool near = (cm < DETECT_THRESHOLD_CM);
  if (near && !wasNear) {
    // Wait briefly so package face is squarely aligned in front of HC-SR04, take minimum reading
    delay(35);
    long d1 = readDistanceCm();
    delay(15);
    long d2 = readDistanceCm();
    long dist = min(cm, min(d1, d2));

    pkgCount++;
    Serial.print("Package #");
    Serial.print(pkgCount);
    Serial.print(" (");
    Serial.print(dist);
    if (dist < LARGE_THRESHOLD_CM) {
      largeCount++;
      Serial.print(" cm -> LARGE #");
      Serial.print(largeCount);
      Serial.println(") => DIVERT to Green Bin");
      diverter.write(150);  // Swing diagonally across belt
      delay(1250);          // Hold while LARGE crate glides off into Green Bin
      diverter.write(10);   // Park open for next package
      wasNear = false;      // Crate has already cleared the sensor during divert
      return;
    } else {
      smallCount++;
      Serial.print(" cm -> SMALL #");
      Serial.print(smallCount);
      Serial.println(") => PASS straight to Blue Bin");
    }
  }
  wasNear = near;
  delay(35);
}
`;

function roverL298nBaseParts(): Project["parts"] {
  return [
    { id: "driver", type: "l298n", x: 390, y: 260, props: {} },
    { id: "supply1", type: "supply", x: 250, y: 370, props: {} },
    { id: "motor_l", type: "motor", x: 240, y: 210, props: {} },
    { id: "motor_r", type: "motor", x: 600, y: 210, props: {} },
  ];
}

function roverL298nBaseWires(): Project["wires"] {
  return [
    // Motor supply (9V) & common ground
    { from: "supply1.+", to: "driver.VS", color: "#e53935" },
    { from: "supply1.-", to: "driver.GND", color: "#222" },
    { from: "board.GND", to: "driver.GND", color: "#222" },
    // L298N control pins from Arduino Uno
    { from: "board.D5", to: "driver.ENA", color: "#fb8c00" },
    { from: "board.D7", to: "driver.IN1", color: "#fdd835" },
    { from: "board.D8", to: "driver.IN2", color: "#43a047" },
    { from: "board.D9", to: "driver.IN3", color: "#1e88e5" },
    { from: "board.D10", to: "driver.IN4", color: "#8e24aa" },
    { from: "board.D6", to: "driver.ENB", color: "#00acc1" },
    // Left & Right DC Motors
    { from: "driver.OUT1", to: "motor_l.+", color: "#ff7043" },
    { from: "driver.OUT2", to: "motor_l.-", color: "#546e7a" },
    { from: "driver.OUT3", to: "motor_r.+", color: "#26a69a" },
    { from: "driver.OUT4", to: "motor_r.-", color: "#546e7a" },
  ];
}

function armCircuitProject(): Project {
  return {
    version: 1,
    board: "uno",
    boardPos: { x: 80, y: 120 },
    parts: [
      { id: "supply1", type: "supply", x: 160, y: 380, props: {} },
      { id: "servo_base", type: "servo", x: 460, y: 30, props: {} },
      { id: "servo_sh", type: "servo", x: 460, y: 120, props: {} },
      { id: "servo_el", type: "servo", x: 460, y: 210, props: {} },
      { id: "servo_grip", type: "servo", x: 460, y: 300, props: {} },
    ],
    wires: [
      { from: "supply1.-", to: "board.GND", color: "#222" },
      // Power rails to all 4 servos
      { from: "supply1.+", to: "servo_base.V+", color: "#e53935" },
      { from: "supply1.+", to: "servo_sh.V+", color: "#e53935" },
      { from: "supply1.+", to: "servo_el.V+", color: "#e53935" },
      { from: "supply1.+", to: "servo_grip.V+", color: "#e53935" },
      { from: "supply1.-", to: "servo_base.GND", color: "#222" },
      { from: "supply1.-", to: "servo_sh.GND", color: "#222" },
      { from: "supply1.-", to: "servo_el.GND", color: "#222" },
      { from: "supply1.-", to: "servo_grip.GND", color: "#222" },
      // PWM control signals
      { from: "board.D3", to: "servo_base.PWM", color: "#fb8c00" },
      { from: "board.D5", to: "servo_sh.PWM", color: "#fdd835" },
      { from: "board.D6", to: "servo_el.PWM", color: "#43a047" },
      { from: "board.D9", to: "servo_grip.PWM", color: "#1e88e5" },
    ],
    customParts: [],
    robot: defaultRobotScene("arm"),
  };
}

const obstacleScene = defaultRobotScene("obstacle");
const lineScene = defaultRobotScene("line");
const sumoScene = defaultRobotScene("sumo");
const mazeScene = defaultRobotScene("maze");
const deskScene = defaultRobotScene("desk");
const ESP32CAM_CONVEYOR_PY = `# 3D ESP32-CAM Color-Sorting Conveyor (ESP32-CAM OV2640 + L298N + DC Motor + 2x SG90)
# Reads live center-ROI RGB directly from the 3D <Camera bind="cam-ov2640" /> via OV2640 SCCB I2C (0x30):
# - RED   -> Gate 1 (IO13 / servo1) diverts to Red Bin
# - GREEN -> Gate 2 (IO16 / servo2) diverts to Green Bin
# - BLUE  -> Both gates stay open, passes straight to Blue Bin

import time
from machine import Pin, PWM, I2C

# L298N conveyor belt motor driver
ena = Pin(12, Pin.OUT, value=1)
in1 = Pin(14, Pin.OUT, value=1)
in2 = Pin(15, Pin.OUT, value=0)

# Onboard AI-Thinker Flash LED
flash = Pin(4, Pin.OUT, value=0)

# Two SG90 diverter gates (50 Hz PWM, 544..2400 us)
servo_red = PWM(Pin(13), freq=50)
servo_green = PWM(Pin(16), freq=50)

def set_servo(pwm, deg):
    us = 544 + (deg / 180.0) * (2400 - 544)
    pwm.duty_u16(int(us * 65535 / 20000))

set_servo(servo_red, 10)    # Gate 1 parked open
set_servo(servo_green, 10)  # Gate 2 parked open

# OV2640 onboard SCCB I2C bus (SDA=IO26, SCL=IO27, addr=0x30)
i2c = I2C(0, scl=Pin(27), sda=Pin(26), freq=100000)
OV2640 = 0x30
i2c.writeto_mem(OV2640, 0xFF, b"\\x01")
pid = (i2c.readfrom_mem(OV2640, 0x0A, 1)[0] << 8) | i2c.readfrom_mem(OV2640, 0x0B, 1)[0]
i2c.writeto_mem(OV2640, 0xFF, b"\\x00")
print("ESP32-CAM Color Sorter ready! OV2640 PID:", hex(pid))

def classify(r, g, b):
    if r >= 75 and r > g + 28 and r > b + 28:
        return "RED"
    if g >= 70 and g > r + 22 and g > b + 18:
        return "GREEN"
    if b >= 75 and b > r + 25 and b > g + 15:
        return "BLUE"
    return "NONE"

# Non-blocking diverter schedule so multiple crates on the belt never conflict
red_windows = []
green_windows = []
seeing = False
count = 0
flash_until = 0

while True:
    now = time.ticks_ms()
    try:
        r, g, b, seq = i2c.readfrom_mem(OV2640, 0xD0, 4)
    except Exception:
        r = g = b = 0

    color = classify(r, g, b)
    if color != "NONE" and not seeing:
        seeing = True
        count += 1
        flash.value(1)
        flash_until = time.ticks_add(now, 140)
        if color == "RED":
            print("Crate #%d | RGB(%d,%d,%d) -> RED   => DIVERT Gate 1 (Red Bin)" % (count, r, g, b))
            red_windows.append((time.ticks_add(now, 250), time.ticks_add(now, 2200)))
        elif color == "GREEN":
            print("Crate #%d | RGB(%d,%d,%d) -> GREEN => DIVERT Gate 2 (Green Bin)" % (count, r, g, b))
            green_windows.append((time.ticks_add(now, 1650), time.ticks_add(now, 3850)))
        else:
            print("Crate #%d | RGB(%d,%d,%d) -> BLUE  => PASS straight (Blue Bin)" % (count, r, g, b))
    elif color == "NONE":
        seeing = False

    if flash.value() and time.ticks_diff(now, flash_until) >= 0:
        flash.value(0)

    # Update Gate 1 (RED)
    red_windows = [w for w in red_windows if time.ticks_diff(w[1], now) > 0]
    gate1_active = any(time.ticks_diff(now, w[0]) >= 0 for w in red_windows)
    set_servo(servo_red, 150 if gate1_active else 10)

    # Update Gate 2 (GREEN)
    green_windows = [w for w in green_windows if time.ticks_diff(w[1], now) > 0]
    gate2_active = any(time.ticks_diff(now, w[0]) >= 0 for w in green_windows)
    set_servo(servo_green, 150 if gate2_active else 10)

    time.sleep_ms(40)
`;

const conveyorScene = defaultRobotScene("conveyor");
const espcamConveyorScene = defaultRobotScene("espcam-conveyor");

export const ROBOT_PRESETS: RobotPreset[] = [
  {
    id: "obstacle-uno",
    name: "Obstacle-Avoiding Rover (Uno + L298N + HC-SR04)",
    project: {
      version: 1,
      board: "uno",
      boardPos: { x: 310, y: 20 },
      parts: [
        ...roverL298nBaseParts(),
        { id: "sonar1", type: "hc-sr04", x: 640, y: 40, props: {} },
        { id: "led1", type: "led", x: 140, y: 60, props: { color: "yellow" } },
        { id: "r1", type: "resistor", x: 190, y: 120, props: { ohms: 220 } },
      ],
      wires: [
        ...roverL298nBaseWires(),
        // Ultrasonic sensor
        { from: "board.5V", to: "sonar1.VCC", color: "#e53935" },
        { from: "board.GND", to: "sonar1.GND", color: "#222" },
        { from: "board.D11", to: "sonar1.TRIG", color: "#00acc1" },
        { from: "board.D12", to: "sonar1.ECHO", color: "#fdd835" },
        // Headlight status LED on D13
        { from: "board.D13", to: "r1.1", color: "#fdd835" },
        { from: "r1.2", to: "led1.A", color: "#fdd835" },
        { from: "led1.K", to: "board.GND", color: "#222" },
      ],
      customParts: [],
      robot: obstacleScene,
    },
    files: [{ name: MAIN, text: OBSTACLE_SKETCH }],
  },
  {
    id: "line-uno",
    name: "2WD Line Follower (Uno + L298N + 2× IR)",
    project: {
      version: 1,
      board: "uno",
      boardPos: { x: 310, y: 20 },
      parts: [
        ...roverL298nBaseParts(),
        { id: "ir_l", type: "obstacle", x: 140, y: 20, props: {} },
        { id: "ir_r", type: "obstacle", x: 650, y: 20, props: {} },
      ],
      wires: [
        ...roverL298nBaseWires(),
        // Left & Right IR line sensors
        { from: "board.5V", to: "ir_l.VCC", color: "#e53935" },
        { from: "board.GND", to: "ir_l.GND", color: "#222" },
        { from: "board.D2", to: "ir_l.OUT", color: "#22c55e" },
        { from: "board.5V", to: "ir_r.VCC", color: "#e53935" },
        { from: "board.GND", to: "ir_r.GND", color: "#222" },
        { from: "board.D3", to: "ir_r.OUT", color: "#38bdf8" },
      ],
      customParts: [],
      robot: lineScene,
    },
    files: [{ name: MAIN, text: LINE_FOLLOWER_SKETCH }],
  },
  {
    id: "sumo-uno",
    name: "Sumo Bot Dohyo (Uno + L298N + HC-SR04 + 2× Edge IR)",
    project: {
      version: 1,
      board: "uno",
      boardPos: { x: 310, y: 20 },
      parts: [
        ...roverL298nBaseParts(),
        { id: "sonar1", type: "hc-sr04", x: 640, y: 110, props: {} },
        { id: "ir_l", type: "obstacle", x: 140, y: 20, props: {} },
        { id: "ir_r", type: "obstacle", x: 650, y: 20, props: {} },
      ],
      wires: [
        ...roverL298nBaseWires(),
        // Ultrasonic opponent finder
        { from: "board.5V", to: "sonar1.VCC", color: "#e53935" },
        { from: "board.GND", to: "sonar1.GND", color: "#222" },
        { from: "board.D11", to: "sonar1.TRIG", color: "#00acc1" },
        { from: "board.D12", to: "sonar1.ECHO", color: "#fdd835" },
        // Left & Right Dohyo edge IR sensors
        { from: "board.5V", to: "ir_l.VCC", color: "#e53935" },
        { from: "board.GND", to: "ir_l.GND", color: "#222" },
        { from: "board.D2", to: "ir_l.OUT", color: "#22c55e" },
        { from: "board.5V", to: "ir_r.VCC", color: "#e53935" },
        { from: "board.GND", to: "ir_r.GND", color: "#222" },
        { from: "board.D3", to: "ir_r.OUT", color: "#38bdf8" },
      ],
      customParts: [],
      robot: sumoScene,
    },
    files: [{ name: MAIN, text: SUMO_SKETCH }],
  },
  {
    id: "maze-uno",
    name: "Micromouse Maze Explorer (Uno + L298N + HC-SR04)",
    project: {
      version: 1,
      board: "uno",
      boardPos: { x: 310, y: 20 },
      parts: [
        ...roverL298nBaseParts(),
        { id: "sonar1", type: "hc-sr04", x: 640, y: 40, props: {} },
      ],
      wires: [
        ...roverL298nBaseWires(),
        { from: "board.5V", to: "sonar1.VCC", color: "#e53935" },
        { from: "board.GND", to: "sonar1.GND", color: "#222" },
        { from: "board.D11", to: "sonar1.TRIG", color: "#00acc1" },
        { from: "board.D12", to: "sonar1.ECHO", color: "#fdd835" },
      ],
      customParts: [],
      robot: mazeScene,
    },
    files: [{ name: MAIN, text: MAZE_SKETCH }],
  },
  {
    id: "desk-uno",
    name: "Desk Companion Robot (Uno + Live 3D OLED + 2× Servo)",
    project: {
      version: 1,
      board: "uno",
      boardPos: { x: 100, y: 120 },
      parts: [
        { id: "oled1", type: "ssd1306", x: 460, y: 30, props: { address: "0x3C" } },
        { id: "sonar1", type: "hc-sr04", x: 460, y: 170, props: {} },
        { id: "supply1", type: "supply", x: 170, y: 370, props: {} },
        { id: "servo_pan", type: "servo", x: 460, y: 270, props: {} },
        { id: "servo_tilt", type: "servo", x: 460, y: 360, props: {} },
      ],
      wires: [
        // I2C OLED display (A4=SDA, A5=SCL)
        { from: "board.5V", to: "oled1.VCC", color: "#e53935" },
        { from: "board.GND", to: "oled1.GND", color: "#222" },
        { from: "board.A5", to: "oled1.SCL", color: "#38bdf8" },
        { from: "board.A4", to: "oled1.SDA", color: "#4fd1a5" },
        // Ultrasonic proximity sensor
        { from: "board.5V", to: "sonar1.VCC", color: "#e53935" },
        { from: "board.GND", to: "sonar1.GND", color: "#222" },
        { from: "board.D11", to: "sonar1.TRIG", color: "#00acc1" },
        { from: "board.D12", to: "sonar1.ECHO", color: "#fdd835" },
        // Servo power & PWM
        { from: "supply1.-", to: "board.GND", color: "#222" },
        { from: "supply1.+", to: "servo_pan.V+", color: "#e53935" },
        { from: "supply1.-", to: "servo_pan.GND", color: "#222" },
        { from: "supply1.+", to: "servo_tilt.V+", color: "#e53935" },
        { from: "supply1.-", to: "servo_tilt.GND", color: "#222" },
        { from: "board.D3", to: "servo_pan.PWM", color: "#fb8c00" },
        { from: "board.D5", to: "servo_tilt.PWM", color: "#a855f7" },
      ],
      customParts: [],
      robot: deskScene,
    },
    files: [{ name: MAIN, text: DESK_ROBOT_SKETCH }],
  },
  {
    id: "conveyor-uno",
    name: "Smart Conveyor Sorter (Uno + Motor + Servo + TSX Physics)",
    project: {
      version: 1,
      board: "uno",
      boardPos: { x: 100, y: 40 },
      parts: [
        { id: "driver", type: "l298n", x: 350, y: 240, props: {} },
        { id: "supply1", type: "supply", x: 180, y: 340, props: {} },
        { id: "motor1", type: "motor", x: 180, y: 210, props: {} },
        { id: "servo1", type: "servo", x: 560, y: 230, props: {} },
        { id: "sonar1", type: "hc-sr04", x: 560, y: 60, props: {} },
      ],
      wires: [
        { from: "supply1.+", to: "driver.VS", color: "#e53935" },
        { from: "supply1.-", to: "driver.GND", color: "#222" },
        { from: "board.GND", to: "driver.GND", color: "#222" },
        { from: "board.D5", to: "driver.ENA", color: "#fb8c00" },
        { from: "board.D7", to: "driver.IN1", color: "#fdd835" },
        { from: "board.D8", to: "driver.IN2", color: "#43a047" },
        { from: "driver.OUT1", to: "motor1.+", color: "#ff7043" },
        { from: "driver.OUT2", to: "motor1.-", color: "#546e7a" },
        { from: "supply1.+", to: "servo1.V+", color: "#e53935" },
        { from: "supply1.-", to: "servo1.GND", color: "#222" },
        { from: "board.D9", to: "servo1.PWM", color: "#1e88e5" },
        { from: "board.5V", to: "sonar1.VCC", color: "#e53935" },
        { from: "board.GND", to: "sonar1.GND", color: "#222" },
        { from: "board.D11", to: "sonar1.TRIG", color: "#00acc1" },
        { from: "board.D12", to: "sonar1.ECHO", color: "#fdd835" },
      ],
      customParts: [],
      robot: conveyorScene,
    },
    files: [{ name: MAIN, text: CONVEYOR_SKETCH }],
  },
  {
    id: "espcam-conveyor",
    name: "ESP32-CAM Color Conveyor (OV2640 Vision + 2× Servo)",
    project: {
      version: 1,
      board: "esp32cam",
      boardPos: { x: 80, y: 40 },
      parts: [
        { id: "driver", type: "l298n", x: 340, y: 230, props: {} },
        { id: "supply1", type: "supply", x: 160, y: 340, props: {} },
        { id: "motor1", type: "motor", x: 160, y: 220, props: {} },
        { id: "servo1", type: "servo", x: 560, y: 80, props: {} },
        { id: "servo2", type: "servo", x: 560, y: 220, props: {} },
      ],
      wires: [
        { from: "supply1.+", to: "driver.VS", color: "#e53935" },
        { from: "supply1.-", to: "driver.GND", color: "#222" },
        { from: "board.GND", to: "driver.GND", color: "#222" },
        { from: "board.IO12", to: "driver.ENA", color: "#fb8c00" },
        { from: "board.IO14", to: "driver.IN1", color: "#fdd835" },
        { from: "board.IO15", to: "driver.IN2", color: "#43a047" },
        { from: "driver.OUT1", to: "motor1.+", color: "#ff7043" },
        { from: "driver.OUT2", to: "motor1.-", color: "#546e7a" },
        { from: "board.5V", to: "servo1.V+", color: "#e53935" },
        { from: "board.GND", to: "servo1.GND", color: "#222" },
        { from: "board.IO13", to: "servo1.PWM", color: "#ef4444" },
        { from: "board.5V", to: "servo2.V+", color: "#e53935" },
        { from: "board.GND", to: "servo2.GND", color: "#222" },
        { from: "board.IO16", to: "servo2.PWM", color: "#22c55e" },
      ],
      customParts: [],
      robot: espcamConveyorScene,
    },
    files: [{ name: "main.py", text: ESP32CAM_CONVEYOR_PY }],
  },
  {
    id: "arm-uno",
    name: "4-DOF Robot Arm (Uno + 4× Servo)",
    project: armCircuitProject(),
    files: [{ name: MAIN, text: ARM_SKETCH }],
  },
];
