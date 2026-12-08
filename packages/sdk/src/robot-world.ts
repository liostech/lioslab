// Clean, TSX-First 3D Digital Twin Auto-Builder & AI World Prompt Generator for LiosLab.
// Zero DOM / Three.js dependencies — works identically in Browser, Node tests, and Auto-Graders.

import type { RobotScene } from "./robot.ts";
import { defaultRobotScene } from "./robot-tsx.ts";

/** Built-in bench part types that emit live RGBA pixel frames via BenchUpdate.pixels. */
export const DISPLAY_PART_TYPES: readonly string[] = [
  "ssd1306",
  "sh1106",
  "ili9341",
  "st7789",
  "neopixel-matrix",
  "max7219",
  "epaper",
];

export interface AutoBuildTwinResult {
  scene: RobotScene;
  label: string;
  summary: string;
}

/**
 * Inspect the user's 2D bench parts and generate a ready-to-run, customizable `lioslab/3d`
 * TSX scene with real hardware bindings & 3D physics.
 */
export function autoBuildRobotTwin(
  parts: readonly { id: string; type: string }[],
): AutoBuildTwinResult {
  const motors = parts.filter((p) => p.type === "motor");
  const servos = parts.filter((p) => p.type === "servo");
  const displays = parts.filter((p) => DISPLAY_PART_TYPES.includes(p.type));
  const sonars = parts.filter((p) => p.type === "hc-sr04" || p.type === "vl53l0x");
  const irs = parts.filter((p) => p.type === "obstacle");

  // 1. Desk Companion Robot: Display + Servo(s) (no drive motors)
  if (displays.length && servos.length >= 1 && motors.length === 0) {
    const disp = displays[0].id;
    const pan = servos[0].id;
    const tilt = servos[1]?.id ?? servos[0].id;
    const sonarTag = sonars[0]
      ? `\n            <HCSR04 bind=${JSON.stringify(sonars[0].id)} pos={[4.0, -2.5, 0]} scale={0.72} beam />`
      : "";
    const code = `import { Arena, Group, Box, Cylinder, ArduinoUno, SG90, HCSR04, OLED } from "lioslab/3d";

export default function DeskCompanionTwin() {
  return (
    <Arena floor="wood" size={[100, 100]} walls={false} gravity={-980} camera="orbit">
      <Cylinder id="base" pos={[0, 1.6, 0]} radius={8.2} height={3.2} color="#181d25" physics="static" />
      <ArduinoUno pos={[-13.5, 0.3, 0]} />
      <SG90 bind=${JSON.stringify(pan)} pos={[0, 4.6, 0]} axis="y" min={-85} max={85} spring={{ stiffness: 150, damping: 15 }}>
        <Cylinder pos={[0, 3.2, 0]} radius={2.2} height={5.2} color="#26303d" physics="none" />
        <SG90 bind=${JSON.stringify(tilt)} pos={[0, 6.4, 0]} axis="z" min={-35} max={40} spring={{ stiffness: 160, damping: 16 }}>
          <Group pos={[0.8, 3.2, 0]}>
            <Box pos={[0, 0, 0]} size={[7.6, 7.2, 11.4]} color="#222a36" physics="none" />
            <OLED bind=${JSON.stringify(disp)} pos={[4.0, 0.5, 0]} size={[8.6, 4.4]} />${sonarTag}
          </Group>
        </SG90>
      </SG90>
      <Box id="hand-block" pos={[26, 4.5, 0]} size={[7, 9, 7]} color="#f59e0b" physics="dynamic" mass={1} />
    </Arena>
  );
}
`;
    return {
      scene: { version: 1, title: "Desk Companion Robot", code, camera: "orbit" },
      label: "Desk Companion Robot",
      summary: `Mounted live ${disp} display + ${servos.length} servo joint(s)${sonars.length ? ` + ${sonars[0].id}` : ""}`,
    };
  }

  // 2. 4WD Mecanum Holonomic Rover (4+ DC motors)
  if (motors.length >= 4) {
    const [fl, fr, rl, rr] = motors.map((m) => m.id);
    const sonarLine = sonars[0] ? `\n        <HCSR04 bind=${JSON.stringify(sonars[0].id)} pos={[10.5, 8.2, 0]} beam />` : "";
    const oledLine = displays[0] ? `\n        <OLED bind=${JSON.stringify(displays[0].id)} pos={[-9.5, 9.5, 0]} rot={[0, 180, 0]} size={[7.4, 4.0]} />` : "";
    const code = `import { Arena, Rover, Box, Cylinder, ArduinoUno, L298N, BatteryPack, TTWheel, HCSR04, OLED } from "lioslab/3d";

export default function MecanumTwin() {
  return (
    <Arena floor="grid" size={[240, 180]} wallHeight={16} camera="orbit">
      <Rover id="mecanum" drive="mecanum" pos={[-45, 0]} fl=${JSON.stringify(fl)} fr=${JSON.stringify(fr)} rl=${JSON.stringify(rl)} rr=${JSON.stringify(rr)} length={22} width={18} wheelRadius={3.4}>
        <Box pos={[0, 4.2, 0]} size={[22, 0.7, 14]} color="#181d25" physics="none" />
        <Box pos={[0, 7.6, 0]} size={[18, 0.45, 12]} color="#222936" physics="none" />
        <ArduinoUno pos={[-1, 7.9, 0]} />
        <L298N pos={[-5, 4.6, 0]} scale={0.9} />
        <BatteryPack pos={[3, 4.6, 0]} scale={0.82} />
        <TTWheel bind=${JSON.stringify(fl)} pos={[6.5, 3.4, -8.5]} side="left" radius={3.4} color="#38bdf8" />
        <TTWheel bind=${JSON.stringify(fr)} pos={[6.5, 3.4, 8.5]} side="right" radius={3.4} color="#38bdf8" />
        <TTWheel bind=${JSON.stringify(rl)} pos={[-6.5, 3.4, -8.5]} side="left" radius={3.4} color="#38bdf8" />
        <TTWheel bind=${JSON.stringify(rr)} pos={[-6.5, 3.4, 8.5]} side="right" radius={3.4} color="#38bdf8" />${sonarLine}${oledLine}
      </Rover>
      <Box id="crate-1" pos={[24, 5, 18]} size={[10, 10, 10]} color="#f59e0b" physics="dynamic" mass={1.1} />
      <Cylinder id="pillar-1" pos={[45, 10, -28]} radius={9} height={20} color="#a855f7" physics="static" />
    </Arena>
  );
}
`;
    return {
      scene: { version: 1, title: "4WD Mecanum Bot", code, camera: "orbit" },
      label: "4WD Mecanum Bot",
      summary: `Bound 4 holonomic wheels (${fl}, ${fr}, ${rl}, ${rr})`,
    };
  }

  // 3. 2WD Differential Rover (2-3 DC motors)
  if (motors.length >= 2) {
    if (irs.length >= 2 && sonars.length >= 1) {
      return {
        scene: defaultRobotScene("sumo"),
        label: "Sumo Dohyo Bot",
        summary: `Sumo ring with ${motors[0].id}/${motors[1].id}, ${sonars[0].id} & ${irs.length} edge IRs`,
      };
    }
    if (irs.length >= 2) {
      return {
        scene: defaultRobotScene("line"),
        label: "Line Follower Rover",
        summary: `Track mat with ${motors[0].id}/${motors[1].id} & ${irs.length} IR sensors`,
      };
    }
    return {
      scene: defaultRobotScene("obstacle"),
      label: "2WD Obstacle Rover",
      summary: `Obstacle arena with ${motors[0].id}/${motors[1].id}${sonars.length ? ` + ${sonars[0].id}` : ""}`,
    };
  }

  // 4. Smart Conveyor Sorter (1 DC motor + 1 servo)
  if (motors.length === 1 && servos.length >= 1) {
    return {
      scene: defaultRobotScene("conveyor"),
      label: "Smart Conveyor Sorter",
      summary: `Belt driven by ${motors[0].id} + diverter ${servos[0].id}${sonars.length ? ` + ${sonars[0].id}` : ""}`,
    };
  }

  // 5. 4-DOF Robotic Arm (3+ servos)
  if (servos.length >= 3) {
    return {
      scene: defaultRobotScene("arm"),
      label: "4-DOF Robotic Arm",
      summary: `Bound ${servos.slice(0, 4).map((s) => s.id).join(", ")}`,
    };
  }

  // 6. Smart Parking Gate / Single Servo + Sonar
  if (servos.length >= 1) {
    return {
      scene: defaultRobotScene("parking-gate"),
      label: "Smart Parking Gate",
      summary: `Spring-damped ${servos[0].id} barrier${sonars.length ? ` + ${sonars[0].id}` : ""}`,
    };
  }

  return {
    scene: defaultRobotScene("obstacle"),
    label: "Obstacle Rover Arena",
    summary: "Starter TSX 3D arena — add motors, servos, sensors, or OLED on the 2D bench",
  };
}

export interface AiWorldPromptContext {
  board: string;
  parts: readonly { id: string; type: string }[];
  scene: RobotScene;
  sketchExcerpt?: string;
}

/**
 * Generate a copy-paste AI prompt (ChatGPT / Claude / Gemini) containing the user's exact
 * 2D bench parts & the `lioslab/3d` declarative TSX + physics API.
 */
export function buildAiWorldPrompt(ctx: AiWorldPromptContext): string {
  const partLines = ctx.parts.length
    ? ctx.parts.map((p) => `- \`${p.id}\` (${p.type})`).join("\n")
    : "- (no external parts wired yet)";
  const sketch = ctx.sketchExcerpt?.trim().slice(0, 1200);

  return [
    "You are designing a 3D Digital Twin & Physics Simulation scene for **LiosLab** (browser electronics + 3D robotics simulator).",
    "Return ONLY a single **TSX** module (`lioslab/3d`) that I can paste directly into **Customize -> TSX** (hot-reloads with real 3D rigid-body physics, spring-damped joints, conveyors, raycast sensors, live OLED screens, and zero Three.js boilerplate).",
    "",
    `### Current Circuit (Board: ${ctx.board})`,
    partLines,
    ...(sketch ? ["", "### Current Firmware Excerpt", "```cpp", sketch, "```"] : []),
    "",
    "### `lioslab/3d` Declarative TSX API (cm units, Y-up, +X forward)",
    "- **World**: `<Arena floor='grid'|'mat'|'wood'|'sumo' size={[w, d]} walls wallHeight={14} gravity={-980} camera='orbit'|'chase'|'top'|'fpv'>`",
    "- **Primitives & Physics**: `<Group pos rot>`, `<Box id pos rot size={[w,h,d]} color physics='static'|'dynamic'|'kinematic'|'zone'|'none' mass friction restitution pickup />`, `<Cylinder radius height ... />`, `<Sphere radius ... />`, `<Track preset='circuit'|'oval'|'figure8'|'slalom'|'custom' lineWidth={4.2} points={[[x,z],...]} closed smooth />`, `<Conveyor id pos size={[w,h,d]} speed={26} dir={[1,0]} bind='motor1' />`",
    "- **Real 3D Hardware (auto-bound to 2D bench parts)**:",
    "  - `<ArduinoUno pos rot scale />`, `<L298N pos rot scale />`, `<BatteryPack pos />`, `<Standoff pos height />`, `<JumperWire from={[x,y,z]} to={[x,y,z]} color />`",
    "  - `<SG90 id bind='servo1' pos rot axis='x'|'y'|'z' min={-90} max={90} spring={{ stiffness: 170, damping: 18 }}>{children}</SG90>`",
    "  - `<MotorJoint bind='motor1' pos axis='y'>{children}</MotorJoint>`, `<Gripper bind='servo_grip' pos radius={7.8} />`, `<TTWheel bind='motor1' pos side='left'|'right' radius={3.4} color='#22d3ee' />`",
    "  - `<Rover id pos={[x,z]} yaw={0} left='motor_l' right='motor_r' drive='diff'|'mecanum'>{children}</Rover>`",
    "  - `<HCSR04 bind='sonar1' pos rot beam />`, `<VL53L0X bind='tof1' pos rot beam />`, `<IRSensor bind='ir_l' pos rot />`, `<OLED bind='oled1' pos rot size={[8.6, 4.4]} />`, `<LCD bind='lcd1' pos rot size={[12, 4.4]} cols={16} rows={2} />`, `<LED bind='led1' pos color />`, `<RGBLed bind='rgb1' pos />`",
    "  - **Virtual 3D Camera (ESP32-CAM / OV2640)**: `<Camera id='esp_cam' bind='cam-ov2640' pos={[9.6, 8.8, 0]} rot={[0, 0, -28]} fov={70} width={160} height={120} fps={10} preview />` — renders live 3D POV frames, streams JPEG into the emulated OV2640 camera, and exposes RGBA pixels via `getCameraFrame('esp_cam')`!",
    "- **Custom Floating UI Panels & Drawing Tools**:",
    "  - `<Panel id='ui' title='Controls' pos='top-right'|'top-left'|'bottom-right'|'bottom-left'>`",
    "  - Controls inside `<Panel>`: `<Stat label value accent />`, `<Button label variant onClick />`, `<Select label value options onChange />`, `<Slider label value min max step unit onChange />`, `<Toggle label value onChange />`, `<DrawTool label active color simplify closed hint onToggle onStroke={(pts) => ...} />`, `<CameraPreview camera='esp_cam' label='ESP32-CAM' width={176} height={132} />`",
    "- **Hooks**:",
    "  - `const [val, setVal] = useState(initial);` (reactive state for `<Panel>`, `<Track>`, lap counters, etc.)",
    "  - `const hw = useHardware();` -> `hw.servo(id)`, `hw.motor(id)`, `hw.stepper(id)`, `hw.audio(id)` (`{ active, rms, hz, rate }`), `hw.led(id)`, `hw.rgb(id)`, `hw.pixel(id, i)`, `hw.signal(id, key)`, `hw.text(id, key)`, `hw.state(id)`, `hw.setSensor(id, key, val)`",
    "  - `useFrame(({ dt, time, hw, getRover, getCameraFrame, getBody, listBodies, setPos, setVel, applyImpulse, setRot, setColor, setScale, spawn, remove, raycast, every, log }) => { ... })`",
    "",
    "### What I want to build:",
    "<Describe your robot, smart home device, parking gate, conveyor, elevator, or physics game here>",
  ].join("\n");
}
