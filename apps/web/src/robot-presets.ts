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
// Works with BOTH the built-in 4-DOF Arm and the Custom ROS URDF Arm!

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

function armCircuitProject(presetKind: "arm" | "urdf"): Project {
  const robot = defaultRobotScene(presetKind);
  if (presetKind === "arm") {
    robot.bindings = {
      auto: true,
      baseServo: "servo_base",
      shoulderServo: "servo_sh",
      elbowServo: "servo_el",
      gripperServo: "servo_grip",
    };
  } else {
    robot.bindings = {
      auto: true,
      urdfJoints: {
        base_yaw: { partId: "servo_base" },
        shoulder_pitch: { partId: "servo_sh" },
        elbow_pitch: { partId: "servo_el" },
        gripper_slide: { partId: "servo_grip" },
      },
    };
  }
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
    robot,
  };
}

const obstacleScene = defaultRobotScene("obstacle");
obstacleScene.bindings = {
  auto: true,
  leftMotor: "motor_l",
  rightMotor: "motor_r",
  distance: "sonar1",
  led: "led1",
};

const lineScene = defaultRobotScene("line");
lineScene.bindings = {
  auto: true,
  leftMotor: "motor_l",
  rightMotor: "motor_r",
  irLeft: "ir_l",
  irRight: "ir_r",
};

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
    id: "arm-uno",
    name: "4-DOF Robot Arm (Uno + 4× Servo)",
    project: armCircuitProject("arm"),
    files: [{ name: MAIN, text: ARM_SKETCH }],
  },
  {
    id: "urdf-uno",
    name: "Custom URDF Robot Arm (Uno + ROS URDF)",
    project: armCircuitProject("urdf"),
    files: [{ name: MAIN, text: ARM_SKETCH }],
  },
];
