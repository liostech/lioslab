// Declarative 3D robot simulation model, kinematics, raycasting, track geometry, and ROS URDF parser.
// Pure TypeScript (no DOM / Three.js) so it runs in Node tests and persists in Project JSON.

export type RobotKind = "rover" | "arm" | "urdf";
export type RobotFloorStyle = "grid" | "mat" | "wood";
export type RobotTrackPreset = "none" | "circuit" | "oval" | "figure8" | "slalom" | "custom";
export type RobotCameraMode = "orbit" | "chase" | "top" | "fpv";

export interface RobotArena {
  /** Arena width along X in cm (default 240). */
  width: number;
  /** Arena depth along Z in cm (default 180). */
  depth: number;
  /** Perimeter wall height in cm (default 18). */
  wallHeight: number;
  /** Whether perimeter walls are enabled (blocks robot & ultrasonic rays). */
  walls: boolean;
  /** Floor visual style. */
  floor: RobotFloorStyle;
}

export interface RobotChassis {
  /** Primary accent hex color for the robot body. */
  color: string;
  /** Rover length in cm (default 19). */
  length: number;
  /** Rover width in cm (default 15). */
  width: number;
  /** Rover wheel radius in cm (default 3.4). */
  wheelRadius: number;
  /** Distance between left and right wheels in cm (default 14). */
  wheelBase: number;
  /** Linear speed multiplier so PWM speeds feel lively (default 1.0). */
  speedScale: number;
  /** Starting X position in cm (0 = center of arena). */
  startX: number;
  /** Starting Z position in cm (0 = center of arena). */
  startZ: number;
  /** Starting heading in degrees (0 = +X, 90 = +Z). */
  startYawDeg: number;
  /** 4-DOF arm base pedestal height in cm (default 9). */
  baseHeight: number;
  /** 4-DOF arm lower link length in cm (default 16). */
  link1: number;
  /** 4-DOF arm forearm link length in cm (default 14). */
  link2: number;
}

export interface RobotObstacle {
  id: string;
  shape: "box" | "cylinder";
  /** Center X in cm. */
  x: number;
  /** Center Z in cm. */
  z: number;
  /** Width (or diameter for cylinder) in cm. */
  w: number;
  /** Height in cm. */
  h: number;
  /** Depth in cm (ignored for cylinder). */
  d: number;
  /** Hex color. */
  color: string;
  /** If true, the robot arm gripper can pick up & move this object. */
  pickup?: boolean;
}

export interface RobotTrack {
  preset: RobotTrackPreset;
  /** Black tape width in cm (default 3.8). */
  lineWidthCm: number;
  /** Custom closed-loop control points [[x, z], ...] in cm when preset === "custom". */
  points?: [number, number][];
}

export interface UrdfJointBinding {
  /** Bench part ID (servo, motor, stepper, a4988). Empty/undefined = auto or unbound. */
  partId?: string;
  /** Invert direction of joint motion. */
  invert?: boolean;
}

export interface RobotBindings {
  /** Auto-bind empty slots from bench parts when true (default true). */
  auto?: boolean;
  // Rover actuators
  leftMotor?: string;
  rightMotor?: string;
  leftInvert?: boolean;
  rightInvert?: boolean;
  // Shared / Rover sensors
  distance?: string;
  tof?: string;
  turretServo?: string;
  irLeft?: string;
  irCenter?: string;
  irRight?: string;
  imu?: string;
  compass?: string;
  led?: string;
  rgbLed?: string;
  // Built-in Arm actuators (up to 4-DOF servos)
  baseServo?: string;
  shoulderServo?: string;
  elbowServo?: string;
  gripperServo?: string;
  baseInvert?: boolean;
  shoulderInvert?: boolean;
  elbowInvert?: boolean;
  gripperInvert?: boolean;
  // Custom URDF joint name -> bench part binding
  urdfJoints?: Record<string, UrdfJointBinding>;
}

export interface RobotScene {
  version: 1;
  kind: RobotKind;
  title?: string;
  arena: RobotArena;
  chassis: RobotChassis;
  obstacles: RobotObstacle[];
  track: RobotTrack;
  bindings: RobotBindings;
  camera: RobotCameraMode;
  /** Raw ROS URDF XML when kind === "urdf". */
  urdf?: string;
  /** Visual scale multiplier from URDF meters to scene cm (default 100). */
  urdfScale?: number;
}

export interface RoverPose {
  x: number;
  z: number;
  /** Heading in radians (0 = +X, +PI/2 = +Z). */
  yaw: number;
  /** Forward velocity in cm/s. */
  v: number;
  /** Yaw angular velocity in rad/s. */
  omega: number;
  /** Forward acceleration in cm/s^2. */
  accel: number;
  /** Cumulative wheel rotation in radians (for 3D wheel animation). */
  wheelLeftRad: number;
  wheelRightRad: number;
}

export interface ArmAngles {
  base: number;
  shoulder: number;
  elbow: number;
  gripper: number;
}

export type RobotPresetKind = "obstacle" | "line" | "arm" | "urdf" | "blank";

// ---- Pure-TS ROS URDF Data Model & Parser ----

export type UrdfJointType = "revolute" | "continuous" | "prismatic" | "fixed" | "floating" | "planar";

export type UrdfGeometry =
  | { kind: "box"; size: [number, number, number] }
  | { kind: "cylinder"; radius: number; length: number }
  | { kind: "sphere"; radius: number }
  | { kind: "mesh"; filename: string; scale: [number, number, number] };

export interface UrdfVisual {
  originXyz: [number, number, number];
  originRpy: [number, number, number];
  geometry: UrdfGeometry;
  color?: [number, number, number, number];
  materialName?: string;
}

export interface UrdfLink {
  name: string;
  visuals: UrdfVisual[];
}

export interface UrdfJoint {
  name: string;
  type: UrdfJointType;
  parent: string;
  child: string;
  originXyz: [number, number, number];
  originRpy: [number, number, number];
  axis: [number, number, number];
  lower: number;
  upper: number;
}

export interface ParsedUrdf {
  name: string;
  rootLink: string;
  links: Record<string, UrdfLink>;
  joints: UrdfJoint[];
  materials: Record<string, [number, number, number, number]>;
  errors: string[];
}

/** Clean ROS-standard 4-DOF desktop robotic arm URDF starter (dimensions in meters, Z-up). */
export const SAMPLE_URDF_ARM = `<?xml version="1.0"?>
<robot name="lioslab_arm_4dof">
  <material name="dark"><color rgba="0.14 0.17 0.23 1"/></material>
  <material name="accent"><color rgba="0.22 0.74 0.97 1"/></material>
  <material name="servo"><color rgba="0.15 0.39 0.92 1"/></material>
  <material name="silver"><color rgba="0.80 0.84 0.88 1"/></material>

  <link name="base_link">
    <visual>
      <origin xyz="0 0 0.015" rpy="0 0 0"/>
      <geometry><cylinder radius="0.085" length="0.03"/></geometry>
      <material name="dark"/>
    </visual>
  </link>

  <link name="turret_link">
    <visual>
      <origin xyz="0 0 0.035" rpy="0 0 0"/>
      <geometry><cylinder radius="0.052" length="0.07"/></geometry>
      <material name="accent"/>
    </visual>
  </link>

  <joint name="base_yaw" type="revolute">
    <parent link="base_link"/>
    <child link="turret_link"/>
    <origin xyz="0 0 0.03" rpy="0 0 0"/>
    <axis xyz="0 0 1"/>
    <limit lower="-1.5708" upper="1.5708"/>
  </joint>

  <link name="upper_arm">
    <visual>
      <origin xyz="0 0 0" rpy="1.5708 0 0"/>
      <geometry><cylinder radius="0.024" length="0.052"/></geometry>
      <material name="servo"/>
    </visual>
    <visual>
      <origin xyz="0 0 0.08" rpy="0 0 0"/>
      <geometry><box size="0.026 0.038 0.16"/></geometry>
      <material name="dark"/>
    </visual>
  </link>

  <joint name="shoulder_pitch" type="revolute">
    <parent link="turret_link"/>
    <child link="upper_arm"/>
    <origin xyz="0 0 0.07" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="-1.35" upper="1.35"/>
  </joint>

  <link name="forearm">
    <visual>
      <origin xyz="0 0 0" rpy="1.5708 0 0"/>
      <geometry><cylinder radius="0.020" length="0.044"/></geometry>
      <material name="servo"/>
    </visual>
    <visual>
      <origin xyz="0.07 0 0" rpy="0 0 0"/>
      <geometry><box size="0.14 0.026 0.022"/></geometry>
      <material name="accent"/>
    </visual>
  </link>

  <joint name="elbow_pitch" type="revolute">
    <parent link="upper_arm"/>
    <child link="forearm"/>
    <origin xyz="0 0 0.16" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="-1.5708" upper="1.5708"/>
  </joint>

  <link name="wrist_link">
    <visual>
      <origin xyz="0.01 0 0" rpy="0 0 0"/>
      <geometry><box size="0.024 0.056 0.024"/></geometry>
      <material name="dark"/>
    </visual>
  </link>

  <joint name="wrist_fixed" type="fixed">
    <parent link="forearm"/>
    <child link="wrist_link"/>
    <origin xyz="0.14 0 0" rpy="0 0 0"/>
  </joint>

  <link name="finger_left">
    <visual>
      <origin xyz="0.032 0.012 0" rpy="0 0 0"/>
      <geometry><box size="0.048 0.008 0.014"/></geometry>
      <material name="silver"/>
    </visual>
  </link>

  <joint name="gripper_slide" type="prismatic">
    <parent link="wrist_link"/>
    <child link="finger_left"/>
    <origin xyz="0.01 0 0" rpy="0 0 0"/>
    <axis xyz="0 1 0"/>
    <limit lower="0.0" upper="0.022"/>
  </joint>
</robot>
`;

interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

function parseXmlMinimal(xml: string): XmlNode | null {
  const clean = xml
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "");
  const tagRe = /<\s*(\/)?\s*([A-Za-z_][\w:.-]*)([^>]*?)(\/)?\s*>/g;
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(clean)) !== null) {
    const [, closing, tag, attrText, selfClose] = m;
    if (closing) {
      if (stack.length && stack[stack.length - 1].tag === tag) stack.pop();
      continue;
    }
    const attrs: Record<string, string> = {};
    let am: RegExpExecArray | null;
    attrRe.lastIndex = 0;
    while ((am = attrRe.exec(attrText)) !== null) {
      attrs[am[1]] = am[2] ?? am[3] ?? "";
    }
    const node: XmlNode = { tag, attrs, children: [] };
    if (stack.length) stack[stack.length - 1].children.push(node);
    else if (!root) root = node;
    if (!selfClose) stack.push(node);
  }
  return root;
}

function vec3(raw: string | undefined, def: [number, number, number]): [number, number, number] {
  if (!raw) return [...def];
  const p = raw.trim().split(/\s+/).map(Number);
  return p.length >= 3 && p.every(Number.isFinite) ? [p[0], p[1], p[2]] : [...def];
}

function vec4(raw: string | undefined): [number, number, number, number] | undefined {
  if (!raw) return undefined;
  const p = raw.trim().split(/\s+/).map(Number);
  if (p.length >= 3 && p.every(Number.isFinite)) {
    return [clamp(p[0], 0, 1), clamp(p[1], 0, 1), clamp(p[2], 0, 1), p.length >= 4 ? clamp(p[3], 0, 1) : 1];
  }
  return undefined;
}

/** Parse standard ROS URDF XML into links, visuals, materials, and joints. */
export function parseUrdf(xml: string): ParsedUrdf {
  const errors: string[] = [];
  const root = parseXmlMinimal(xml);
  if (!root || root.tag !== "robot") {
    return { name: "invalid", rootLink: "", links: {}, joints: [], materials: {}, errors: ["Missing <robot> root element"] };
  }

  const materials: Record<string, [number, number, number, number]> = {};
  for (const ch of root.children) {
    if (ch.tag === "material" && ch.attrs.name) {
      const col = ch.children.find((x) => x.tag === "color");
      const rgba = vec4(col?.attrs.rgba);
      if (rgba) materials[ch.attrs.name] = rgba;
    }
  }

  const links: Record<string, UrdfLink> = {};
  for (const ch of root.children) {
    if (ch.tag !== "link" || !ch.attrs.name) continue;
    const visuals: UrdfVisual[] = [];
    for (const v of ch.children) {
      if (v.tag !== "visual") continue;
      const orig = v.children.find((x) => x.tag === "origin");
      const geoNode = v.children.find((x) => x.tag === "geometry");
      const shape = geoNode?.children[0];
      let geometry: UrdfGeometry | null = null;
      if (shape?.tag === "box") {
        geometry = { kind: "box", size: vec3(shape.attrs.size, [0.05, 0.05, 0.05]) };
      } else if (shape?.tag === "cylinder") {
        const radius = Number(shape.attrs.radius);
        const length = Number(shape.attrs.length);
        geometry = { kind: "cylinder", radius: Number.isFinite(radius) && radius > 0 ? radius : 0.03, length: Number.isFinite(length) && length > 0 ? length : 0.05 };
      } else if (shape?.tag === "sphere") {
        const radius = Number(shape.attrs.radius);
        geometry = { kind: "sphere", radius: Number.isFinite(radius) && radius > 0 ? radius : 0.03 };
      } else if (shape?.tag === "mesh" && shape.attrs.filename) {
        geometry = { kind: "mesh", filename: shape.attrs.filename, scale: vec3(shape.attrs.scale, [1, 1, 1]) };
      }
      if (!geometry) continue;
      const matNode = v.children.find((x) => x.tag === "material");
      const matColor = vec4(matNode?.children.find((x) => x.tag === "color")?.attrs.rgba);
      const matName = matNode?.attrs.name;
      visuals.push({
        originXyz: vec3(orig?.attrs.xyz, [0, 0, 0]),
        originRpy: vec3(orig?.attrs.rpy, [0, 0, 0]),
        geometry,
        ...(matName ? { materialName: matName } : {}),
        ...(matColor ? { color: matColor } : matName && materials[matName] ? { color: materials[matName] } : {}),
      });
    }
    links[ch.attrs.name] = { name: ch.attrs.name, visuals };
  }

  const joints: UrdfJoint[] = [];
  const childLinks = new Set<string>();
  for (const ch of root.children) {
    if (ch.tag !== "joint" || !ch.attrs.name) continue;
    const rawType = ch.attrs.type;
    const type: UrdfJointType =
      rawType === "revolute" || rawType === "continuous" || rawType === "prismatic" || rawType === "fixed" || rawType === "floating" || rawType === "planar"
        ? rawType
        : "fixed";
    const parent = ch.children.find((x) => x.tag === "parent")?.attrs.link ?? "";
    const child = ch.children.find((x) => x.tag === "child")?.attrs.link ?? "";
    if (!parent || !child) {
      errors.push(`Joint "${ch.attrs.name}" missing parent or child link`);
      continue;
    }
    const orig = ch.children.find((x) => x.tag === "origin");
    const axisNode = ch.children.find((x) => x.tag === "axis");
    const limNode = ch.children.find((x) => x.tag === "limit");
    const lowerRaw = Number(limNode?.attrs.lower);
    const upperRaw = Number(limNode?.attrs.upper);
    const lower = Number.isFinite(lowerRaw) ? lowerRaw : type === "prismatic" ? 0 : -Math.PI / 2;
    const upper = Number.isFinite(upperRaw) ? upperRaw : type === "prismatic" ? 0.05 : Math.PI / 2;
    childLinks.add(child);
    joints.push({
      name: ch.attrs.name,
      type,
      parent,
      child,
      originXyz: vec3(orig?.attrs.xyz, [0, 0, 0]),
      originRpy: vec3(orig?.attrs.rpy, [0, 0, 0]),
      axis: vec3(axisNode?.attrs.xyz, [0, 0, 1]),
      lower,
      upper,
    });
  }

  const linkNames = Object.keys(links);
  if (!linkNames.length) errors.push("URDF defines no <link> elements");
  const rootLink = linkNames.find((n) => !childLinks.has(n)) ?? linkNames[0] ?? "";

  return {
    name: root.attrs.name || "urdf_robot",
    rootLink,
    links,
    joints,
    materials,
    errors,
  };
}

const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const num = (v: unknown, fallback: number, lo: number, hi: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? clamp(n, lo, hi) : fallback;
};
const hex = (v: unknown, fallback: string): string => (typeof v === "string" && HEX_RE.test(v.trim()) ? v.trim() : fallback);
const strId = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, 64) : undefined);

/** Built-in customizable starter worlds. */
export function defaultRobotScene(preset: RobotPresetKind = "obstacle"): RobotScene {
  const baseChassis: RobotChassis = {
    color: "#22d3ee",
    length: 19,
    width: 15,
    wheelRadius: 3.4,
    wheelBase: 14,
    speedScale: 1.0,
    startX: -55,
    startZ: 15,
    startYawDeg: 0,
    baseHeight: 9,
    link1: 16,
    link2: 14,
  };

  if (preset === "line") {
    return {
      version: 1,
      kind: "rover",
      title: "Line Follower Track",
      arena: { width: 250, depth: 170, wallHeight: 8, walls: false, floor: "mat" },
      chassis: { ...baseChassis, color: "#f59e0b", startX: 0, startZ: -52, startYawDeg: 0, speedScale: 0.72 },
      obstacles: [],
      track: { preset: "circuit", lineWidthCm: 4.2 },
      bindings: { auto: true },
      camera: "orbit",
    };
  }

  if (preset === "arm") {
    return {
      version: 1,
      kind: "arm",
      title: "4-DOF Robotic Arm Workbench",
      arena: { width: 90, depth: 90, wallHeight: 0, walls: false, floor: "wood" },
      chassis: { ...baseChassis, color: "#38bdf8", startX: 0, startZ: 0, startYawDeg: 0, baseHeight: 9, link1: 16, link2: 14 },
      obstacles: [
        { id: "cube-1", shape: "box", x: 18, z: 12, w: 4.2, h: 4.2, d: 4.2, color: "#ef4444", pickup: true },
        { id: "cube-2", shape: "box", x: 21, z: -4, w: 4.2, h: 4.2, d: 4.2, color: "#22c55e", pickup: true },
        { id: "cube-3", shape: "box", x: 14, z: -15, w: 4.2, h: 4.2, d: 4.2, color: "#f59e0b", pickup: true },
      ],
      track: { preset: "none", lineWidthCm: 3.8 },
      bindings: { auto: true },
      camera: "orbit",
    };
  }

  if (preset === "urdf") {
    return {
      version: 1,
      kind: "urdf",
      title: "Custom URDF Robot",
      arena: { width: 90, depth: 90, wallHeight: 0, walls: false, floor: "wood" },
      chassis: { ...baseChassis, color: "#38bdf8", startX: 0, startZ: 0, startYawDeg: 0 },
      obstacles: [],
      track: { preset: "none", lineWidthCm: 3.8 },
      bindings: { auto: true },
      camera: "orbit",
      urdf: SAMPLE_URDF_ARM,
      urdfScale: 100,
    };
  }

  if (preset === "blank") {
    return {
      version: 1,
      kind: "rover",
      title: "Custom Robot Arena",
      arena: { width: 240, depth: 180, wallHeight: 16, walls: true, floor: "grid" },
      chassis: { ...baseChassis, startX: 0, startZ: 0, startYawDeg: 0 },
      obstacles: [],
      track: { preset: "none", lineWidthCm: 4.0 },
      bindings: { auto: true },
      camera: "orbit",
    };
  }

  // Default: "obstacle"
  return {
    version: 1,
    kind: "rover",
    title: "Obstacle-Avoiding Arena",
    arena: { width: 240, depth: 180, wallHeight: 18, walls: true, floor: "grid" },
    chassis: { ...baseChassis, color: "#22d3ee", startX: -65, startZ: 10, startYawDeg: 0, speedScale: 1.0 },
    obstacles: [
      { id: "box-1", shape: "box", x: 5, z: 10, w: 22, h: 18, d: 22, color: "#f97316" },
      { id: "cyl-1", shape: "cylinder", x: 55, z: -38, w: 20, h: 20, d: 20, color: "#3b82f6" },
      { id: "box-2", shape: "box", x: -18, z: -48, w: 30, h: 16, d: 14, color: "#a855f7" },
      { id: "cyl-2", shape: "cylinder", x: 48, z: 45, w: 18, h: 18, d: 18, color: "#10b981" },
      { id: "box-3", shape: "box", x: -58, z: -34, w: 18, h: 16, d: 18, color: "#ef4444" },
    ],
    track: { preset: "none", lineWidthCm: 3.8 },
    bindings: { auto: true },
    camera: "orbit",
  };
}

/** Validate and normalize an arbitrary JSON object into a safe RobotScene, or null if invalid. */
export function normalizeRobotScene(raw: unknown): RobotScene | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const kind: RobotKind = r.kind === "arm" ? "arm" : r.kind === "urdf" ? "urdf" : "rover";
  const base = defaultRobotScene(kind === "arm" ? "arm" : kind === "urdf" ? "urdf" : "obstacle");

  const ra = (r.arena && typeof r.arena === "object" ? r.arena : {}) as Record<string, unknown>;
  const floor: RobotFloorStyle = ra.floor === "mat" || ra.floor === "wood" || ra.floor === "grid" ? ra.floor : base.arena.floor;
  const arena: RobotArena = {
    width: num(ra.width, base.arena.width, 40, 800),
    depth: num(ra.depth, base.arena.depth, 40, 800),
    wallHeight: num(ra.wallHeight, base.arena.wallHeight, 0, 80),
    walls: typeof ra.walls === "boolean" ? ra.walls : base.arena.walls,
    floor,
  };

  const rc = (r.chassis && typeof r.chassis === "object" ? r.chassis : {}) as Record<string, unknown>;
  const chassis: RobotChassis = {
    color: hex(rc.color, base.chassis.color),
    length: num(rc.length, base.chassis.length, 8, 50),
    width: num(rc.width, base.chassis.width, 8, 45),
    wheelRadius: num(rc.wheelRadius, base.chassis.wheelRadius, 1.5, 12),
    wheelBase: num(rc.wheelBase, base.chassis.wheelBase, 6, 45),
    speedScale: num(rc.speedScale, base.chassis.speedScale, 0.1, 5),
    startX: num(rc.startX, base.chassis.startX, -arena.width / 2 + 5, arena.width / 2 - 5),
    startZ: num(rc.startZ, base.chassis.startZ, -arena.depth / 2 + 5, arena.depth / 2 - 5),
    startYawDeg: num(rc.startYawDeg, base.chassis.startYawDeg, -360, 360),
    baseHeight: num(rc.baseHeight, base.chassis.baseHeight, 4, 25),
    link1: num(rc.link1, base.chassis.link1, 6, 35),
    link2: num(rc.link2, base.chassis.link2, 6, 35),
  };

  const obstacles: RobotObstacle[] = [];
  if (Array.isArray(r.obstacles)) {
    const seen = new Set<string>();
    for (let i = 0; i < Math.min(r.obstacles.length, 64); i++) {
      const o = r.obstacles[i] as Record<string, unknown> | null;
      if (!o || typeof o !== "object") continue;
      let id = strId(o.id) ?? `obs-${i + 1}`;
      while (seen.has(id)) id = `${id}-${i + 1}`;
      seen.add(id);
      const shape: "box" | "cylinder" = o.shape === "cylinder" ? "cylinder" : "box";
      obstacles.push({
        id,
        shape,
        x: num(o.x, 0, -arena.width / 2, arena.width / 2),
        z: num(o.z, 0, -arena.depth / 2, arena.depth / 2),
        w: num(o.w, 16, 2, 160),
        h: num(o.h, 16, 2, 80),
        d: num(o.d, shape === "cylinder" ? num(o.w, 16, 2, 160) : 16, 2, 160),
        color: hex(o.color, "#f97316"),
        ...(o.pickup ? { pickup: true } : {}),
      });
    }
  } else {
    obstacles.push(...base.obstacles.map((o) => ({ ...o })));
  }

  const rt = (r.track && typeof r.track === "object" ? r.track : {}) as Record<string, unknown>;
  const preset: RobotTrackPreset =
    rt.preset === "none" || rt.preset === "circuit" || rt.preset === "oval" || rt.preset === "figure8" || rt.preset === "slalom" || rt.preset === "custom"
      ? rt.preset
      : base.track.preset;
  let points: [number, number][] | undefined;
  if (Array.isArray(rt.points)) {
    const pts: [number, number][] = [];
    for (const p of rt.points.slice(0, 128)) {
      if (Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))) {
        pts.push([clamp(Number(p[0]), -arena.width / 2, arena.width / 2), clamp(Number(p[1]), -arena.depth / 2, arena.depth / 2)]);
      }
    }
    if (pts.length >= 2) points = pts;
  }
  const track: RobotTrack = {
    preset,
    lineWidthCm: num(rt.lineWidthCm, base.track.lineWidthCm, 1.5, 16),
    ...(points ? { points } : {}),
  };

  const rb = (r.bindings && typeof r.bindings === "object" ? r.bindings : {}) as Record<string, unknown>;
  let urdfJoints: Record<string, UrdfJointBinding> | undefined;
  if (rb.urdfJoints && typeof rb.urdfJoints === "object" && !Array.isArray(rb.urdfJoints)) {
    const cleaned: Record<string, UrdfJointBinding> = {};
    for (const [k, v] of Object.entries(rb.urdfJoints as Record<string, unknown>).slice(0, 48)) {
      if (!v || typeof v !== "object") continue;
      const jb = v as Record<string, unknown>;
      const pid = strId(jb.partId);
      if (pid || jb.invert) cleaned[k.slice(0, 64)] = { ...(pid ? { partId: pid } : {}), ...(jb.invert ? { invert: true } : {}) };
    }
    if (Object.keys(cleaned).length) urdfJoints = cleaned;
  }

  const bindings: RobotBindings = {
    auto: typeof rb.auto === "boolean" ? rb.auto : true,
    ...(strId(rb.leftMotor) ? { leftMotor: strId(rb.leftMotor) } : {}),
    ...(strId(rb.rightMotor) ? { rightMotor: strId(rb.rightMotor) } : {}),
    ...(rb.leftInvert ? { leftInvert: true } : {}),
    ...(rb.rightInvert ? { rightInvert: true } : {}),
    ...(strId(rb.distance) ? { distance: strId(rb.distance) } : {}),
    ...(strId(rb.tof) ? { tof: strId(rb.tof) } : {}),
    ...(strId(rb.turretServo) ? { turretServo: strId(rb.turretServo) } : {}),
    ...(strId(rb.irLeft) ? { irLeft: strId(rb.irLeft) } : {}),
    ...(strId(rb.irCenter) ? { irCenter: strId(rb.irCenter) } : {}),
    ...(strId(rb.irRight) ? { irRight: strId(rb.irRight) } : {}),
    ...(strId(rb.imu) ? { imu: strId(rb.imu) } : {}),
    ...(strId(rb.compass) ? { compass: strId(rb.compass) } : {}),
    ...(strId(rb.led) ? { led: strId(rb.led) } : {}),
    ...(strId(rb.rgbLed) ? { rgbLed: strId(rb.rgbLed) } : {}),
    ...(strId(rb.baseServo) ? { baseServo: strId(rb.baseServo) } : {}),
    ...(strId(rb.shoulderServo) ? { shoulderServo: strId(rb.shoulderServo) } : {}),
    ...(strId(rb.elbowServo) ? { elbowServo: strId(rb.elbowServo) } : {}),
    ...(strId(rb.gripperServo) ? { gripperServo: strId(rb.gripperServo) } : {}),
    ...(rb.baseInvert ? { baseInvert: true } : {}),
    ...(rb.shoulderInvert ? { shoulderInvert: true } : {}),
    ...(rb.elbowInvert ? { elbowInvert: true } : {}),
    ...(rb.gripperInvert ? { gripperInvert: true } : {}),
    ...(urdfJoints ? { urdfJoints } : {}),
  };

  const camera: RobotCameraMode =
    r.camera === "orbit" || r.camera === "chase" || r.camera === "top" || r.camera === "fpv" ? r.camera : "orbit";
  const title = typeof r.title === "string" && r.title.trim() ? r.title.trim().slice(0, 80) : undefined;
  const urdf = typeof r.urdf === "string" && r.urdf.trim() ? r.urdf.slice(0, 200_000) : kind === "urdf" ? SAMPLE_URDF_ARM : undefined;
  const urdfScale = kind === "urdf" || r.urdfScale !== undefined ? num(r.urdfScale, 100, 1, 1000) : undefined;

  return {
    version: 1,
    kind,
    ...(title ? { title } : {}),
    arena,
    chassis,
    obstacles,
    track,
    bindings,
    camera,
    ...(urdf ? { urdf } : {}),
    ...(urdfScale !== undefined ? { urdfScale } : {}),
  };
}

/** Resolve active bindings by merging explicit bindings with auto-detected bench parts. */
export function resolveRobotBindings(
  parts: readonly { id: string; type: string; x?: number; y?: number }[],
  scene: RobotScene,
  urdfJointsList?: readonly UrdfJoint[],
): RobotBindings {
  const present = new Set(parts.map((p) => p.id));
  const keep = (id?: string): string | undefined => (id && present.has(id) ? id : undefined);

  const urdfMap: Record<string, UrdfJointBinding> = {};
  if (scene.bindings.urdfJoints) {
    for (const [jName, jb] of Object.entries(scene.bindings.urdfJoints)) {
      const pid = keep(jb.partId);
      if (pid || jb.invert) urdfMap[jName] = { ...(pid ? { partId: pid } : {}), ...(jb.invert ? { invert: true } : {}) };
    }
  }

  const b: RobotBindings = {
    ...scene.bindings,
    leftMotor: keep(scene.bindings.leftMotor),
    rightMotor: keep(scene.bindings.rightMotor),
    distance: keep(scene.bindings.distance),
    tof: keep(scene.bindings.tof),
    turretServo: keep(scene.bindings.turretServo),
    irLeft: keep(scene.bindings.irLeft),
    irCenter: keep(scene.bindings.irCenter),
    irRight: keep(scene.bindings.irRight),
    imu: keep(scene.bindings.imu),
    compass: keep(scene.bindings.compass),
    led: keep(scene.bindings.led),
    rgbLed: keep(scene.bindings.rgbLed),
    baseServo: keep(scene.bindings.baseServo),
    shoulderServo: keep(scene.bindings.shoulderServo),
    elbowServo: keep(scene.bindings.elbowServo),
    gripperServo: keep(scene.bindings.gripperServo),
    urdfJoints: urdfMap,
  };

  if (scene.bindings.auto === false) return b;

  const byType = (type: string) => parts.filter((p) => p.type === type);
  const motors = byType("motor");
  const servos = byType("servo");
  const steppers = [...byType("stepper"), ...byType("a4988")];
  const sonars = byType("hc-sr04");
  const tofs = byType("vl53l0x");
  const irs = byType("obstacle");
  const imus = byType("mpu6050");
  const compasses = byType("hmc5883");
  const leds = byType("led");
  const rgbs = byType("rgb-led");

  if (!b.leftMotor && motors[0]) b.leftMotor = motors[0].id;
  if (!b.rightMotor && motors[1]) b.rightMotor = motors[1].id;
  if (!b.distance && sonars[0]) b.distance = sonars[0].id;
  if (!b.tof && tofs[0]) b.tof = tofs[0].id;
  if (!b.imu && imus[0]) b.imu = imus[0].id;
  if (!b.compass && compasses[0]) b.compass = compasses[0].id;
  if (!b.led && leds[0]) b.led = leds[0].id;
  if (!b.rgbLed && rgbs[0]) b.rgbLed = rgbs[0].id;

  if (scene.kind === "rover") {
    if (!b.turretServo && servos[0]) b.turretServo = servos[0].id;
    if (irs.length === 1) {
      if (!b.irCenter && !b.irLeft && !b.irRight) b.irCenter = irs[0].id;
    } else if (irs.length === 2) {
      if (!b.irLeft) b.irLeft = irs[0].id;
      if (!b.irRight) b.irRight = irs[1].id;
    } else if (irs.length >= 3) {
      if (!b.irLeft) b.irLeft = irs[0].id;
      if (!b.irCenter) b.irCenter = irs[1].id;
      if (!b.irRight) b.irRight = irs[2].id;
    }
  } else if (scene.kind === "arm") {
    if (!b.baseServo && servos[0]) b.baseServo = servos[0].id;
    if (!b.shoulderServo && servos[1]) b.shoulderServo = servos[1].id;
    if (!b.elbowServo && servos[2]) b.elbowServo = servos[2].id;
    if (!b.gripperServo && servos[3]) b.gripperServo = servos[3].id;
  } else if (scene.kind === "urdf" && urdfJointsList?.length) {
    const used = new Set(Object.values(urdfMap).map((x) => x.partId).filter(Boolean) as string[]);
    const posPool = [...servos, ...steppers].filter((p) => !used.has(p.id));
    const velPool = [...motors, ...servos, ...steppers].filter((p) => !used.has(p.id));
    for (const j of urdfJointsList) {
      if (j.type === "fixed") continue;
      if (urdfMap[j.name]?.partId) continue;
      const pick = j.type === "continuous" ? velPool.shift() : posPool.shift();
      if (pick) {
        used.add(pick.id);
        urdfMap[j.name] = { ...urdfMap[j.name], partId: pick.id };
      }
    }
  }

  return b;
}

/** Smooth closed Catmull-Rom spline sampling for line-follower tracks. */
function catmullClosed(ctrl: [number, number][], samplesPerSeg = 18): [number, number][] {
  const n = ctrl.length;
  if (n < 3) return ctrl.slice();
  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const p0 = ctrl[(i - 1 + n) % n];
    const p1 = ctrl[i];
    const p2 = ctrl[(i + 1) % n];
    const p3 = ctrl[(i + 2) % n];
    for (let s = 0; s < samplesPerSeg; s++) {
      const t = s / samplesPerSeg;
      const t2 = t * t;
      const t3 = t2 * t;
      const x = 0.5 * ((2 * p1[0]) + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const z = 0.5 * ((2 * p1[1]) + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      out.push([x, z]);
    }
  }
  return out;
}

/** Generate the sampled closed polyline (in cm) for any built-in or custom track. */
export function trackPolyline(track: RobotTrack, arena: RobotArena): [number, number][] {
  if (track.preset === "none") return [];
  const rx = arena.width * 0.36;
  const rz = arena.depth * 0.34;
  if (track.preset === "custom") {
    const pts = track.points ?? [];
    if (pts.length < 2) return [];
    return pts.length >= 3 ? catmullClosed(pts, 16) : pts.slice();
  }
  if (track.preset === "oval") {
    const out: [number, number][] = [];
    const steps = 120;
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      out.push([Math.cos(a) * rx, Math.sin(a) * rz]);
    }
    return out;
  }
  if (track.preset === "figure8") {
    const out: [number, number][] = [];
    const steps = 160;
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      out.push([Math.sin(a) * rx, Math.sin(2 * a) * rz * 0.85]);
    }
    return out;
  }
  if (track.preset === "slalom") {
    const ctrl: [number, number][] = [
      [-rx * 0.85, -rz * 0.78],
      [0, -rz * 0.82],
      [rx * 0.85, -rz * 0.78],
      [rx * 0.92, -rz * 0.1],
      [rx * 0.45, rz * 0.15],
      [rx * 0.85, rz * 0.75],
      [0, rz * 0.52],
      [-rx * 0.45, rz * 0.82],
      [-rx * 0.92, rz * 0.35],
      [-rx * 0.55, -rz * 0.12],
    ];
    return catmullClosed(ctrl, 16);
  }
  // Default "circuit": smooth studio S-curve race loop (starts flat at top z = -52 for easy alignment).
  const ctrl: [number, number][] = [
    [-rx * 0.45, -rz * 0.9],
    [0, -rz * 0.9],
    [rx * 0.52, -rz * 0.9],
    [rx * 0.92, -rz * 0.52],
    [rx * 0.88, rz * 0.1],
    [rx * 0.5, rz * 0.36],
    [rx * 0.72, rz * 0.82],
    [rx * 0.12, rz * 0.9],
    [-rx * 0.35, rz * 0.55],
    [-rx * 0.82, rz * 0.8],
    [-rx * 0.94, rz * 0.12],
    [-rx * 0.88, -rz * 0.55],
  ];
  return catmullClosed(ctrl, 16);
}

/** Squared distance from point (px, pz) to segment (ax, az)-(bx, bz). */
function distSqToSegment(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-9) return (px - ax) ** 2 + (pz - az) ** 2;
  const t = clamp(((px - ax) * dx + (pz - az) * dz) / lenSq, 0, 1);
  const cx = ax + t * dx;
  const cz = az + t * dz;
  return (px - cx) ** 2 + (pz - cz) ** 2;
}

/** Returns true if world coordinate (x, z) lies on the black track tape. */
export function isPointOnTrack(x: number, z: number, polyline: readonly [number, number][], lineWidthCm: number): boolean {
  const n = polyline.length;
  if (n < 2) return false;
  const rSq = (lineWidthCm * 0.5) ** 2;
  const segCount = n >= 3 ? n : 1;
  for (let i = 0; i < segCount; i++) {
    const a = polyline[i];
    const b = polyline[(i + 1) % n];
    if (distSqToSegment(x, z, a[0], a[1], b[0], b[1]) <= rSq) return true;
  }
  return false;
}

/** Single 2D ray intersection distance against arena perimeter walls + all obstacles. */
function castSingleRay(
  ox: number,
  oz: number,
  dx: number,
  dz: number,
  maxDist: number,
  arena: RobotArena,
  obstacles: readonly RobotObstacle[],
): number {
  let best = maxDist;

  if (arena.walls) {
    const hx = arena.width / 2;
    const hz = arena.depth / 2;
    if (Math.abs(dx) > 1e-6) {
      const tx = ((dx > 0 ? hx : -hx) - ox) / dx;
      if (tx > 0 && tx < best) best = tx;
    }
    if (Math.abs(dz) > 1e-6) {
      const tz = ((dz > 0 ? hz : -hz) - oz) / dz;
      if (tz > 0 && tz < best) best = tz;
    }
  }

  for (const o of obstacles) {
    if (o.shape === "cylinder") {
      const r = o.w * 0.5;
      const fx = ox - o.x;
      const fz = oz - o.z;
      const b = 2 * (fx * dx + fz * dz);
      const c = fx * fx + fz * fz - r * r;
      const disc = b * b - 4 * c;
      if (disc >= 0) {
        const t = (-b - Math.sqrt(disc)) * 0.5;
        if (t > 0 && t < best) best = t;
      }
    } else {
      const minX = o.x - o.w * 0.5;
      const maxX = o.x + o.w * 0.5;
      const minZ = o.z - o.d * 0.5;
      const maxZ = o.z + o.d * 0.5;
      let tmin = 0;
      let tmax = best;
      if (Math.abs(dx) < 1e-7) {
        if (ox < minX || ox > maxX) continue;
      } else {
        const inv = 1 / dx;
        let t1 = (minX - ox) * inv;
        let t2 = (maxX - ox) * inv;
        if (t1 > t2) [t1, t2] = [t2, t1];
        tmin = Math.max(tmin, t1);
        tmax = Math.min(tmax, t2);
        if (tmin > tmax) continue;
      }
      if (Math.abs(dz) < 1e-7) {
        if (oz < minZ || oz > maxZ) continue;
      } else {
        const inv = 1 / dz;
        let t1 = (minZ - oz) * inv;
        let t2 = (maxZ - oz) * inv;
        if (t1 > t2) [t1, t2] = [t2, t1];
        tmin = Math.max(tmin, t1);
        tmax = Math.min(tmax, t2);
        if (tmin > tmax) continue;
      }
      if (tmin > 0 && tmin < best) best = tmin;
    }
  }

  return best;
}

/**
 * Cast a single laser ray (`coneHalfRad = 0`) or a 5-ray ultrasonic cone (`coneHalfRad > 0`)
 * from `(ox, oz)` along `yawRad`, returning shortest hit distance in cm.
 */
export function raycastArena(
  ox: number,
  oz: number,
  yawRad: number,
  maxDistCm: number,
  arena: RobotArena,
  obstacles: readonly RobotObstacle[],
  coneHalfRad = 0,
): number {
  if (coneHalfRad <= 0) {
    return castSingleRay(ox, oz, Math.cos(yawRad), Math.sin(yawRad), maxDistCm, arena, obstacles);
  }
  let best = maxDistCm;
  for (const frac of [-1, -0.5, 0, 0.5, 1]) {
    const a = yawRad + frac * coneHalfRad;
    const d = castSingleRay(ox, oz, Math.cos(a), Math.sin(a), best, arena, obstacles);
    if (d < best) best = d;
  }
  return best;
}

/** Initial rover pose from chassis config. */
export function initialRoverPose(chassis: RobotChassis): RoverPose {
  return {
    x: chassis.startX,
    z: chassis.startZ,
    yaw: (chassis.startYawDeg * Math.PI) / 180,
    v: 0,
    omega: 0,
    accel: 0,
    wheelLeftRad: 0,
    wheelRightRad: 0,
  };
}

/**
 * Advance differential-drive 2WD rover kinematics by `dtSec`, with smooth circle-vs-AABB/cylinder/wall collision.
 * `leftTps` and `rightTps` are motor speeds in turns per second (from SDK `motor` part state `speed`).
 */
export function stepRover(
  pose: RoverPose,
  leftTps: number,
  rightTps: number,
  dtSec: number,
  chassis: RobotChassis,
  arena: RobotArena,
  obstacles: readonly RobotObstacle[],
): RoverPose {
  if (dtSec <= 0) return pose;
  // Geared TT-motor reduction (~1:48) so 9V L298N (~15 tps) drives at a realistic ~35 cm/s.
  const gearFactor = 0.11 * chassis.speedScale;
  const circ = 2 * Math.PI * chassis.wheelRadius;
  const vL = leftTps * circ * gearFactor;
  const vR = rightTps * circ * gearFactor;
  const v = 0.5 * (vL + vR);
  const omega = (vL - vR) / Math.max(4, chassis.wheelBase);
  const accel = (v - pose.v) / Math.max(0.005, dtSec);

  const midYaw = pose.yaw + omega * dtSec * 0.5;
  let x = pose.x + Math.cos(midYaw) * v * dtSec;
  let z = pose.z + Math.sin(midYaw) * v * dtSec;
  let yaw = pose.yaw + omega * dtSec;
  yaw = ((yaw + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;

  const radius = Math.max(chassis.length, chassis.width) * 0.48;

  for (const o of obstacles) {
    if (o.shape === "cylinder") {
      const dx = x - o.x;
      const dz = z - o.z;
      const dist = Math.hypot(dx, dz);
      const minD = radius + o.w * 0.5;
      if (dist < minD) {
        const nx = dist > 1e-5 ? dx / dist : 1;
        const nz = dist > 1e-5 ? dz / dist : 0;
        x = o.x + nx * minD;
        z = o.z + nz * minD;
      }
    } else {
      const hx = o.w * 0.5;
      const hz = o.d * 0.5;
      const cx = clamp(x, o.x - hx, o.x + hx);
      const cz = clamp(z, o.z - hz, o.z + hz);
      const dx = x - cx;
      const dz = z - cz;
      const dist = Math.hypot(dx, dz);
      if (dist < radius) {
        if (dist > 1e-5) {
          x = cx + (dx / dist) * radius;
          z = cz + (dz / dist) * radius;
        } else {
          const penX = hx - Math.abs(x - o.x);
          const penZ = hz - Math.abs(z - o.z);
          if (penX < penZ) x = o.x + (x >= o.x ? hx + radius : -(hx + radius));
          else z = o.z + (z >= o.z ? hz + radius : -(hz + radius));
        }
      }
    }
  }

  const limX = arena.width * 0.5 - radius;
  const limZ = arena.depth * 0.5 - radius;
  if (arena.walls) {
    x = clamp(x, -limX, limX);
    z = clamp(z, -limZ, limZ);
  } else {
    x = clamp(x, -arena.width * 0.5 + 2, arena.width * 0.5 - 2);
    z = clamp(z, -arena.depth * 0.5 + 2, arena.depth * 0.5 - 2);
  }

  const wheelLeftRad = pose.wheelLeftRad + (vL / Math.max(1, chassis.wheelRadius)) * dtSec;
  const wheelRightRad = pose.wheelRightRad + (vR / Math.max(1, chassis.wheelRadius)) * dtSec;

  return { x, z, yaw, v, omega, accel, wheelLeftRad, wheelRightRad };
}

/** World coordinates of a rover-mounted sensor at local (forwardCm, rightCm). */
export function roverSensorWorld(pose: RoverPose, forwardCm: number, rightCm: number): { x: number; z: number } {
  const c = Math.cos(pose.yaw);
  const s = Math.sin(pose.yaw);
  return {
    x: pose.x + c * forwardCm - s * rightCm,
    z: pose.z + s * forwardCm + c * rightCm,
  };
}

/** Forward kinematics for the 4-DOF desktop robot arm (in cm, Y up). */
export function armEndEffectorPos(
  angles: ArmAngles,
  chassis: Pick<RobotChassis, "baseHeight" | "link1" | "link2">,
): { x: number; y: number; z: number; jawOpen: number } {
  const yaw = ((90 - angles.base) * Math.PI) / 180;
  const sh = (clamp(angles.shoulder, 0, 180) * Math.PI) / 180;
  const elRel = ((clamp(angles.elbow, 0, 180) - 90) * Math.PI) / 180;
  const a1 = sh;
  const a2 = sh + elRel;
  const r = Math.cos(a1) * chassis.link1 + Math.cos(a2) * (chassis.link2 + 4.5);
  const y = Math.max(1.5, chassis.baseHeight + Math.sin(a1) * chassis.link1 + Math.sin(a2) * (chassis.link2 + 4.5));
  return {
    x: Math.cos(yaw) * r,
    y,
    z: Math.sin(yaw) * r,
    jawOpen: clamp(angles.gripper / 180, 0, 1),
  };
}
