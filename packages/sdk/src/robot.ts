// Pure-TS 3D Robot Kinematics, Collision, Track Geometry, and Unified TSX Scene Types.
// Zero DOM / Three.js dependencies — runs identically in Browser, Node tests, and Auto-Graders.

export type RobotFloorStyle = "grid" | "mat" | "wood" | "sumo";
export type RobotTrackPreset = "none" | "circuit" | "oval" | "figure8" | "slalom" | "custom";
export type RobotCameraMode = "orbit" | "chase" | "top" | "fpv";
export type RobotDriveMode = "diff" | "mecanum";

export type RobotPresetKind =
  | "obstacle"
  | "line"
  | "maze"
  | "sumo"
  | "arm"
  | "desk"
  | "conveyor"
  | "parking-gate"
  | "mecanum"
  | "vision-cam"
  | "espcam-conveyor"
  | "blank";

/** Unified, TSX-only 3D simulation scene stored inside Project JSON. */
export interface RobotScene {
  version: 1;
  title?: string;
  /** Declarative `lioslab/3d` TSX module source (single source of truth for arena, hardware & physics). */
  code: string;
  camera?: RobotCameraMode;
  /** Embedded 3D model assets (`.glb`, `.gltf`, `.stl`, `.obj`) keyed by filename for `<Model src="..." />`. */
  assets?: Record<string, string>;
}

export interface RobotArena {
  /** Arena width along X in cm (default 180). */
  width: number;
  /** Arena depth along Z in cm (default 140). */
  depth: number;
  /** Perimeter wall height in cm (default 14). */
  wallHeight: number;
  /** Whether perimeter walls block robots, dynamic bodies & ultrasonic rays. */
  walls: boolean;
  /** Floor visual style. */
  floor: RobotFloorStyle;
}

export interface RobotChassis {
  color: string;
  length: number;
  width: number;
  wheelRadius: number;
  wheelBase: number;
  speedScale: number;
  startX: number;
  startZ: number;
  startYawDeg: number;
  baseHeight: number;
  link1: number;
  link2: number;
}

export interface RobotObstacle {
  id: string;
  shape: "box" | "cylinder";
  x: number;
  z: number;
  w: number;
  h: number;
  d: number;
  rotDeg?: number;
  color: string;
  pickup?: boolean;
  movable?: boolean;
  zone?: boolean;
}

export interface RobotTrack {
  preset: RobotTrackPreset;
  lineWidthCm: number;
  points?: [number, number][];
  /** Whether the track forms a closed loop (default: true). */
  closed?: boolean;
  /** Whether custom points use Catmull-Rom smoothing (default: true; false = sharp 90° corners). */
  smooth?: boolean;
}

export interface RoverPose {
  x: number;
  z: number;
  /** Heading in radians (0 = +X, +PI/2 = +Z). */
  yaw: number;
  /** Forward velocity in cm/s. */
  v: number;
  /** Lateral velocity in cm/s (non-zero for Mecanum strafing). */
  vy?: number;
  /** Yaw angular velocity in rad/s. */
  omega: number;
  /** Forward acceleration in cm/s^2. */
  accel: number;
  /** Cumulative wheel rotation in radians. */
  wheelLeftRad: number;
  wheelRightRad: number;
}

export interface ArmAngles {
  base: number;
  shoulder: number;
  elbow: number;
  gripper: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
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
      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const z =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      out.push([x, z]);
    }
  }
  return out;
}

/** Smooth open Catmull-Rom spline sampling (for non-looping start-to-finish tracks). */
function catmullOpen(ctrl: [number, number][], samplesPerSeg = 16): [number, number][] {
  const n = ctrl.length;
  if (n < 3) return ctrl.slice();
  const out: [number, number][] = [];
  for (let i = 0; i < n - 1; i++) {
    const p0 = ctrl[Math.max(0, i - 1)];
    const p1 = ctrl[i];
    const p2 = ctrl[i + 1];
    const p3 = ctrl[Math.min(n - 1, i + 2)];
    for (let s = 0; s < samplesPerSeg; s++) {
      const t = s / samplesPerSeg;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const z =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      out.push([x, z]);
    }
  }
  out.push(ctrl[n - 1]);
  return out;
}

/** Ramer-Douglas-Peucker polyline simplification for freehand drawn track strokes (in cm). */
export function simplifyTrackPoints(raw: readonly [number, number][], epsilon = 2.4): [number, number][] {
  if (raw.length <= 2) return raw.map(([x, z]) => [Math.round(x * 10) / 10, Math.round(z * 10) / 10]);
  const rdp = (pts: readonly [number, number][], epsSq: number): [number, number][] => {
    if (pts.length <= 2) return [pts[0], pts[pts.length - 1]];
    const first = pts[0];
    const last = pts[pts.length - 1];
    let maxD = -1;
    let maxIdx = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = distSqToSegment(pts[i][0], pts[i][1], first[0], first[1], last[0], last[1]);
      if (d > maxD) {
        maxD = d;
        maxIdx = i;
      }
    }
    if (maxD > epsSq) {
      const left = rdp(pts.slice(0, maxIdx + 1), epsSq);
      const right = rdp(pts.slice(maxIdx), epsSq);
      return [...left.slice(0, -1), ...right];
    }
    return [first, last];
  };
  return rdp(raw, epsilon * epsilon).map(([x, z]) => [Math.round(x * 10) / 10, Math.round(z * 10) / 10]);
}

/** Generate the sampled polyline (in cm) for any built-in or custom track. */
export function trackPolyline(track: RobotTrack, arena: RobotArena): [number, number][] {
  if (track.preset === "none") return [];
  const rx = arena.width * 0.36;
  const rz = arena.depth * 0.34;
  if (track.preset === "custom") {
    const pts = track.points ?? [];
    if (pts.length < 2) return [];
    if (track.smooth === false || pts.length < 3) return pts.slice();
    return track.closed === false ? catmullOpen(pts, 16) : catmullClosed(pts, 16);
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
export function isPointOnTrack(
  x: number,
  z: number,
  polyline: readonly [number, number][],
  lineWidthCm: number,
  closed = true,
): boolean {
  const n = polyline.length;
  if (n < 2) return false;
  const rSq = (lineWidthCm * 0.5) ** 2;
  const segCount = closed && n >= 3 ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    const a = polyline[i];
    const b = polyline[(i + 1) % n];
    if (distSqToSegment(x, z, a[0], a[1], b[0], b[1]) <= rSq) return true;
  }
  return false;
}

/** Returns true if world coordinate (x, z) lies on or outside the white Sumo Dohyo boundary ring. */
export function isPointOnSumoEdge(x: number, z: number, arena: RobotArena): boolean {
  const outerR = Math.min(arena.width, arena.depth) * 0.43;
  const innerR = outerR - 5.5;
  return Math.hypot(x, z) >= innerR;
}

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
    if (o.zone) continue;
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
      const rad = -((o.rotDeg ?? 0) * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rx = ox - o.x;
      const rz = oz - o.z;
      const lox = rx * cos - rz * sin;
      const loz = rx * sin + rz * cos;
      const ldx = dx * cos - dz * sin;
      const ldz = dx * sin + dz * cos;

      const hx = o.w * 0.5;
      const hz = o.d * 0.5;
      let tmin = 0;
      let tmax = best;
      if (Math.abs(ldx) < 1e-7) {
        if (lox < -hx || lox > hx) continue;
      } else {
        const inv = 1 / ldx;
        let t1 = (-hx - lox) * inv;
        let t2 = (hx - lox) * inv;
        if (t1 > t2) [t1, t2] = [t2, t1];
        tmin = Math.max(tmin, t1);
        tmax = Math.min(tmax, t2);
        if (tmin > tmax) continue;
      }
      if (Math.abs(ldz) < 1e-7) {
        if (loz < -hz || loz > hz) continue;
      } else {
        const inv = 1 / ldz;
        let t1 = (-hz - loz) * inv;
        let t2 = (hz - loz) * inv;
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

/** Cast a laser ray or 5-ray ultrasonic cone against walls & obstacles (cm). */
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
    vy: 0,
    omega: 0,
    accel: 0,
    wheelLeftRad: 0,
    wheelRightRad: 0,
  };
}

function resolveRoverCollisions(
  x: number,
  z: number,
  radius: number,
  arena: RobotArena,
  obstacles: readonly RobotObstacle[],
): { x: number; z: number } {
  const limObsX = arena.width * 0.5 - 4;
  const limObsZ = arena.depth * 0.5 - 4;

  for (const o of obstacles) {
    if (o.zone) continue;
    if (o.shape === "cylinder") {
      const dx = x - o.x;
      const dz = z - o.z;
      const dist = Math.hypot(dx, dz);
      const minD = radius + o.w * 0.5;
      if (dist < minD) {
        const nx = dist > 1e-5 ? dx / dist : 1;
        const nz = dist > 1e-5 ? dz / dist : 0;
        const overlap = minD - dist;
        if (o.movable) {
          o.x = clamp(o.x - nx * overlap * 0.72, -limObsX, limObsX);
          o.z = clamp(o.z - nz * overlap * 0.72, -limObsZ, limObsZ);
          x += nx * overlap * 0.28;
          z += nz * overlap * 0.28;
        } else {
          x = o.x + nx * minD;
          z = o.z + nz * minD;
        }
      }
    } else {
      const rad = -((o.rotDeg ?? 0) * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const rx = x - o.x;
      const rz = z - o.z;
      const lx = rx * cos - rz * sin;
      const lz = rx * sin + rz * cos;

      const hx = o.w * 0.5;
      const hz = o.d * 0.5;
      const cx = clamp(lx, -hx, hx);
      const cz = clamp(lz, -hz, hz);
      const dx = lx - cx;
      const dz = lz - cz;
      const dist = Math.hypot(dx, dz);
      if (dist < radius) {
        let nlx = 0;
        let nlz = 0;
        let overlap = radius - dist;
        if (dist > 1e-5) {
          nlx = dx / dist;
          nlz = dz / dist;
        } else {
          const penX = hx - Math.abs(lx);
          const penZ = hz - Math.abs(lz);
          if (penX < penZ) {
            nlx = lx >= 0 ? 1 : -1;
            overlap = penX + radius;
          } else {
            nlz = lz >= 0 ? 1 : -1;
            overlap = penZ + radius;
          }
        }
        const wnx = nlx * cos + nlz * sin;
        const wnz = -nlx * sin + nlz * cos;
        if (o.movable) {
          o.x = clamp(o.x - wnx * overlap * 0.72, -limObsX, limObsX);
          o.z = clamp(o.z - wnz * overlap * 0.72, -limObsZ, limObsZ);
          x += wnx * overlap * 0.28;
          z += wnz * overlap * 0.28;
        } else {
          x += wnx * overlap;
          z += wnz * overlap;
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
  return { x, z };
}

/** Advance differential-drive 2WD/4WD rover kinematics by `dtSec`, with collision & push physics. */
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
  const gearFactor = 0.11 * chassis.speedScale;
  const circ = 2 * Math.PI * chassis.wheelRadius;
  const vL = leftTps * circ * gearFactor;
  const vR = rightTps * circ * gearFactor;
  const v = 0.5 * (vL + vR);
  const omega = (vL - vR) / Math.max(4, chassis.wheelBase);
  const accel = (v - pose.v) / Math.max(0.005, dtSec);

  const midYaw = pose.yaw + omega * dtSec * 0.5;
  let yaw = pose.yaw + omega * dtSec;
  yaw = (((yaw + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;

  const radius = Math.max(chassis.length, chassis.width) * 0.48;
  const next = resolveRoverCollisions(
    pose.x + Math.cos(midYaw) * v * dtSec,
    pose.z + Math.sin(midYaw) * v * dtSec,
    radius,
    arena,
    obstacles,
  );

  const wheelLeftRad = pose.wheelLeftRad + (vL / Math.max(1, chassis.wheelRadius)) * dtSec;
  const wheelRightRad = pose.wheelRightRad + (vR / Math.max(1, chassis.wheelRadius)) * dtSec;

  return { x: next.x, z: next.z, yaw, v, vy: 0, omega, accel, wheelLeftRad, wheelRightRad };
}

/** Advance 4-wheel holonomic Mecanum kinematics (`fl, fr, rl, rr` in turns/sec). */
export function stepMecanumRover(
  pose: RoverPose,
  flTps: number,
  frTps: number,
  rlTps: number,
  rrTps: number,
  dtSec: number,
  chassis: RobotChassis,
  arena: RobotArena,
  obstacles: readonly RobotObstacle[],
): RoverPose {
  if (dtSec <= 0) return pose;
  const gearFactor = 0.11 * chassis.speedScale;
  const circ = 2 * Math.PI * chassis.wheelRadius;
  const vFL = flTps * circ * gearFactor;
  const vFR = frTps * circ * gearFactor;
  const vRL = rlTps * circ * gearFactor;
  const vRR = rrTps * circ * gearFactor;

  const vx = 0.25 * (vFL + vFR + vRL + vRR);
  const vy = 0.25 * (vFL - vFR - vRL + vRR);
  const geom = Math.max(6, (chassis.length + chassis.width) * 0.5);
  const omega = (0.25 * (vFL - vFR + vRL - vRR)) / geom;
  const accel = (vx - pose.v) / Math.max(0.005, dtSec);

  const midYaw = pose.yaw + omega * dtSec * 0.5;
  const c = Math.cos(midYaw);
  const s = Math.sin(midYaw);
  const wx = (c * vx - s * vy) * dtSec;
  const wz = (s * vx + c * vy) * dtSec;
  let yaw = pose.yaw + omega * dtSec;
  yaw = (((yaw + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;

  const radius = Math.max(chassis.length, chassis.width) * 0.48;
  const next = resolveRoverCollisions(pose.x + wx, pose.z + wz, radius, arena, obstacles);

  return {
    x: next.x,
    z: next.z,
    yaw,
    v: vx,
    vy,
    omega,
    accel,
    wheelLeftRad: pose.wheelLeftRad + (((vFL + vRL) * 0.5) / Math.max(1, chassis.wheelRadius)) * dtSec,
    wheelRightRad: pose.wheelRightRad + (((vFR + vRR) * 0.5) / Math.max(1, chassis.wheelRadius)) * dtSec,
  };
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

/** Forward kinematics helper for 4-DOF desktop robotic arms (in cm, Y up). */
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
