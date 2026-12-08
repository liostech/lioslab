// Declarative 3D TSX Scene Compiler, `lioslab/3d` Base Component Runtime,
// and Real 3D Rigid-Body + Spring-Damper + Conveyor Physics Engine.
// Zero external dependencies (pure TypeScript, no DOM/Three.js) — runs identically
// in Browser (sub-millisecond hot-reload), Node tests, and LMS Auto-Graders.

import {
  isPointOnSumoEdge,
  isPointOnTrack,
  stepMecanumRover,
  stepRover,
  trackPolyline,
  type RobotArena,
  type RobotCameraMode,
  type RobotChassis,
  type RobotFloorStyle,
  type RobotObstacle,
  type RobotPresetKind,
  type RobotScene,
  type RobotTrack,
  type RobotTrackPreset,
  type RoverPose,
} from "./robot.ts";

// ---------------------------------------------------------------------------
// 1. Declarative Scene VNode Types (`lioslab/3d` Base Primitives & Hardware)
// ---------------------------------------------------------------------------

export type Vec3 = [number, number, number];
export type Vec2 = [number, number];

export type TsxPhysicsMode = "none" | "static" | "dynamic" | "kinematic" | "zone";

export interface SpringConfig {
  /** Spring stiffness constant (default 160). */
  stiffness?: number;
  /** Spring damping constant (default 18). */
  damping?: number;
  /** Effective mass (default 1). */
  mass?: number;
}

export type TsxNodeType =
  | "Fragment"
  | "Arena"
  | "Group"
  | "Box"
  | "RoundedBox"
  | "Cylinder"
  | "Cone"
  | "Sphere"
  | "Capsule"
  | "Torus"
  | "Plane"
  | "Extrude"
  | "Mesh"
  | "Model"
  | "Track"
  | "Conveyor"
  | "Light"
  | "Rover"
  | "ArduinoUno"
  | "L298N"
  | "BatteryPack"
  | "Standoff"
  | "JumperWire"
  | "SG90"
  | "MotorJoint"
  | "Gripper"
  | "TTWheel"
  | "HCSR04"
  | "VL53L0X"
  | "IRSensor"
  | "OLED"
  | "LCD"
  | "LED"
  | "RGBLed"
  | "Camera"
  | "Panel"
  | "Stat"
  | "Button"
  | "Select"
  | "Slider"
  | "Toggle"
  | "DrawTool"
  | "CameraPreview";

export interface TsxCameraFrame {
  readonly width: number;
  readonly height: number;
  /** Tightly packed RGBA bytes (top-to-bottom, 4 bytes per pixel). */
  readonly pixels: Uint8Array;
  readonly timestamp: number;
  /** Normalized grayscale luminance `0..1` at normalized coords `nx, ny ∈ [0, 1]`. */
  lumaAt(nx: number, ny: number): number;
  /** RGB tuple `[0..255, 0..255, 0..255]` at normalized coords `nx, ny ∈ [0, 1]`. */
  rgbAt(nx: number, ny: number): [number, number, number];
  /**
   * Detect horizontal dark-line centroid along normalized row `rowNorm` (0 = top, 1 = bottom, default 0.72).
   * Returns `{ offset: -1..+1, coverage: 0..1 }` or `null` when no dark line pixels are seen.
   */
  lineCentroid(rowNorm?: number, darkThreshold?: number): { offset: number; coverage: number } | null;
}

export interface TsxRoverHandle {
  readonly id: string;
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly v: number;
  readonly omega: number;
  readonly startX: number;
  readonly startZ: number;
}

export interface TsxCameraSpec {
  id: string;
  bind?: string;
  fov: number;
  width: number;
  height: number;
  fps: number;
  near: number;
  far: number;
  preview: boolean;
}

export type TsxPanelPosition = "top-right" | "top-left" | "bottom-right" | "bottom-left";

export type TsxPanelControl =
  | { kind: "stat"; label: string; value: string; accent?: boolean }
  | { kind: "button"; label: string; variant?: "default" | "primary" | "danger"; onClick?: () => void }
  | { kind: "select"; label: string; value: string; options: { value: string; label: string }[]; onChange?: (v: string) => void }
  | { kind: "slider"; label: string; value: number; min: number; max: number; step: number; unit?: string; onChange?: (v: number) => void }
  | { kind: "toggle"; label: string; value: boolean; onChange?: (v: boolean) => void }
  | {
      kind: "draw-tool";
      id: string;
      label: string;
      active: boolean;
      color: string;
      simplify: number;
      closed?: boolean;
      hint?: string;
      onToggle?: (active: boolean) => void;
      onStroke?: (points: [number, number][]) => void;
    }
  | { kind: "camera-preview"; camera: string; label?: string; width: number; height: number };

export interface TsxPanelSpec {
  id: string;
  title: string;
  pos: TsxPanelPosition;
  controls: TsxPanelControl[];
}

export interface TsxStateStore {
  values: unknown[];
  onChange: () => void;
}

export interface TsxNode {
  type: TsxNodeType;
  props: Record<string, unknown>;
  children: TsxNode[];
}

export interface TsxBodyState {
  id: string;
  shape: "box" | "cylinder" | "sphere";
  mode: TsxPhysicsMode;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Euler rotation in radians (Y-up Three.js convention). */
  rx: number;
  ry: number;
  rz: number;
  /** Width (X), height (Y), depth (Z) in cm. For cylinder/sphere: w=d=2*radius. */
  w: number;
  h: number;
  d: number;
  color: string;
  mass: number;
  friction: number;
  restitution: number;
  pickup: boolean;
  held: boolean;
  /** True if spawned dynamically via `useFrame` rather than declared statically in JSX. */
  dynamicSpawn?: boolean;
  /** Previous world coordinates for kinematic sweep velocity estimation. */
  prevX: number;
  prevY: number;
  prevZ: number;
}

export interface TsxConveyorZone {
  id: string;
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  d: number;
  dirX: number;
  dirZ: number;
  /** Base speed in cm/s (used directly if `bind` is omitted or as multiplier per tps). */
  speed: number;
  bind?: string;
}

export interface TsxHardwareApi {
  /** Read servo angle: `{ deg, rad, norm }` (auto-binds first servo if `partId` omitted). */
  servo(partId?: string): { deg: number; rad: number; norm: number };
  /** Read DC motor speed in turns/sec (`tps`) (auto-binds first motor if `partId` omitted). */
  motor(partId?: string): number;
  /** Read stepper motor (`stepper`, `a4988`) angle in degrees & cumulative steps. */
  stepper(partId?: string): { angle: number; steps: number };
  /** Read audio output (`i2s-amp`, `speaker`, `buzzer`, `mic`): active flag, RMS level `0..100`, frequency `hz`, sample `rate`. */
  audio(partId?: string): { active: boolean; rms: number; hz: number; rate: number };
  /** Read LED brightness `0..1`. */
  led(partId?: string): number;
  /** Read RGB LED `[r, g, b]` in `0..1`. */
  rgb(partId?: string): [number, number, number];
  /** Read NeoPixel / WS2812 color hex (`#rrggbb`) at optional strip `index`. */
  pixel(partId?: string, index?: number): string;
  /** Read any live numeric bench state (`part.state(key, number)`). */
  signal(partId: string, key: string, fallback?: number): number;
  /** Read any live string or numeric bench state (LCD `line1`/`text`, 7-seg `text`, NeoPixel `led0`, LoRa/CAN `tx`/`rx`, SD `files`). */
  text(partId: string, key: string, fallback?: string): string;
  /** Read the complete live key-value state snapshot of any 2D bench part. */
  state(partId: string): Record<string, string | number>;
  /** Send live simulated sensor input (`part.control(key)`) back into any 2D bench part. */
  setSensor(partId: string, key: string, value: number): void;
  /** Read-only list of parts currently wired on the 2D bench. */
  readonly parts: readonly { id: string; type: string }[];
}

export interface TsxBodyHandle {
  readonly id: string;
  readonly shape: "box" | "cylinder" | "sphere";
  readonly mode: TsxPhysicsMode;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  rz: number;
  readonly w: number;
  readonly h: number;
  readonly d: number;
  readonly color: string;
  readonly held: boolean;
}

export interface TsxSpawnSpec {
  id?: string;
  shape?: "box" | "cylinder" | "sphere";
  pos?: Vec3;
  size?: Vec3;
  radius?: number;
  height?: number;
  color?: string;
  physics?: TsxPhysicsMode;
  mass?: number;
  friction?: number;
  restitution?: number;
  vel?: Vec3;
  pickup?: boolean;
}

export interface TsxFrameContext {
  readonly dt: number;
  readonly time: number;
  readonly hw: TsxHardwareApi;
  readonly arena: RobotArena;
  /** Get mutable physics body state by ID (null if missing). */
  getBody(id: string): TsxBodyHandle | null;
  /** List all physics bodies currently in the world. */
  listBodies(): TsxBodyHandle[];
  /** Read a Rover's live pose & velocity (defaults to the first rover if `id` is omitted). */
  getRover(id?: string): TsxRoverHandle | null;
  /** Read the most recent rendered RGBA frame from a `<Camera id="..." />` (null before first capture). */
  getCameraFrame(id?: string): TsxCameraFrame | null;
  /** Teleport a body to `(x, y, z)` in cm. */
  setPos(id: string, x: number, y: number, z: number): void;
  /** Set a body's linear velocity `(vx, vy, vz)` in cm/s. */
  setVel(id: string, vx: number, vy: number, vz: number): void;
  /** Apply an instantaneous velocity impulse `(dvx, dvy, dvz)` in cm/s. */
  applyImpulse(id: string, dvx: number, dvy: number, dvz: number): void;
  /** Set a body's Euler rotation `(rx, ry, rz)` in radians. */
  setRot(id: string, rx: number, ry: number, rz: number): void;
  /** Dynamically change a body's diffuse/emissive color (e.g. NeoPixel ring, VU meter bar, status lamp). */
  setColor(id: string, color: string, emissiveIntensity?: number): void;
  /** Dynamically scale a body's visual mesh (e.g. pulsing speaker cone or audio VU bar). */
  setScale(id: string, sx: number, sy: number, sz: number): void;
  /** Dynamically spawn a new rigid body (e.g., package on conveyor or falling cube). */
  spawn(spec: TsxSpawnSpec): string;
  /** Remove a body by ID. */
  remove(id: string): boolean;
  /** Cast a horizontal ray in cm against walls and collidable bodies in the TSX world. */
  raycast(x: number, z: number, yawRad: number, maxCm?: number, halfConeRad?: number): number;
  /** Returns true once every `intervalSec` seconds. */
  every(intervalSec: number, key?: string): boolean;
  /** Log a short debug message to the 3D HUD/console. */
  log(message: string): void;
}

export type TsxFrameCallback = (ctx: TsxFrameContext) => void;

export interface TsxHardwareHost {
  getParts(): readonly { id: string; type: string }[];
  readSignal(partId: string, key: string, fallback: number): number;
  readText?(partId: string, key: string, fallback: string): string;
  readState?(partId: string): Record<string, string | number> | undefined;
  writeSensor(partId: string, key: string, value: number): void;
}

export interface EvaluatedTsxScene {
  root: TsxNode;
  arena: RobotArena;
  gravity: number;
  camera: RobotCameraMode;
  track: RobotTrack;
  panels: TsxPanelSpec[];
  cameras: TsxCameraSpec[];
  frameCallbacks: TsxFrameCallback[];
}

export type TsxCompileResult =
  | { ok: true; js: string; evaluate: (hw: TsxHardwareApi, stateStore?: TsxStateStore) => EvaluatedTsxScene }
  | { ok: false; error: string };

// ---------------------------------------------------------------------------
// 2. Zero-Dependency Recursive-Descent TSX/JSX → JavaScript Transpiler
// ---------------------------------------------------------------------------

const EXPR_KEYWORD_BEFORE_JSX = new Set([
  "return",
  "case",
  "throw",
  "yield",
  "await",
  "default",
  "export",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "new",
  "else",
]);

const SHADOWED_GLOBALS = [
  "window",
  "document",
  "globalThis",
  "self",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "navigator",
  "location",
  "Worker",
  "SharedWorker",
  "importScripts",
  "process",
  "require",
  "Function",
] as const;

const COMPONENT_NAMES: readonly TsxNodeType[] = [
  "Fragment",
  "Arena",
  "Group",
  "Box",
  "RoundedBox",
  "Cylinder",
  "Cone",
  "Sphere",
  "Capsule",
  "Torus",
  "Plane",
  "Extrude",
  "Mesh",
  "Model",
  "Track",
  "Conveyor",
  "Light",
  "Rover",
  "ArduinoUno",
  "L298N",
  "BatteryPack",
  "Standoff",
  "JumperWire",
  "SG90",
  "MotorJoint",
  "Gripper",
  "TTWheel",
  "HCSR04",
  "VL53L0X",
  "IRSensor",
  "OLED",
  "LCD",
  "LED",
  "RGBLed",
  "Camera",
  "Panel",
  "Stat",
  "Button",
  "Select",
  "Slider",
  "Toggle",
  "DrawTool",
  "CameraPreview",
];

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Lightweight, zero-dependency TypeScript + JSX transpiler tailored for `lioslab/3d` scenes.
 * Handles:
 * - `import { ... } from "lioslab/3d"` (rewritten to injected runtime destructuring)
 * - `export default function ...` / `export default (...) => ...` / `export default <Arena>...</Arena>`
 * - `interface ... { ... }` and `type ... = ...;` stripping
 * - Parameter, variable, return type annotations & `as Type` assertions
 * - Full nested JSX elements, fragments `<>...</>`, spread props `{...p}`, boolean/string/expr props,
 *   and nested JSX inside `{expr}` (`.map(...)`, ternaries, `&&`, template literals).
 */
export function transpileTsx(source: string): { ok: true; js: string } | { ok: false; error: string } {
  const src = source.replace(/\r\n?/g, "\n");
  const len = src.length;
  let pos = 0;

  const peek = (off = 0) => src[pos + off] ?? "";
  const startsWith = (s: string) => src.startsWith(s, pos);

  const skipWsAndComments = (): string => {
    let out = "";
    while (pos < len) {
      const ch = src[pos];
      if (ch === " " || ch === "\t" || ch === "\n") {
        out += ch;
        pos++;
      } else if (ch === "/" && src[pos + 1] === "/") {
        while (pos < len && src[pos] !== "\n") pos++;
      } else if (ch === "/" && src[pos + 1] === "*") {
        pos += 2;
        while (pos < len && !(src[pos] === "*" && src[pos + 1] === "/")) pos++;
        if (pos < len) pos += 2;
        out += " ";
      } else {
        break;
      }
    }
    return out;
  };

  const readString = (quote: string): string => {
    const start = pos;
    pos++;
    while (pos < len) {
      const ch = src[pos];
      if (ch === "\\") {
        pos += 2;
      } else if (ch === quote) {
        pos++;
        return src.slice(start, pos);
      } else {
        pos++;
      }
    }
    throw new SyntaxError(`Unterminated string literal at offset ${start}`);
  };

  const readIdent = (): string => {
    const start = pos;
    while (pos < len && isIdentPart(src[pos])) pos++;
    return src.slice(start, pos);
  };

  const skipBalanced = (open: string, close: string): void => {
    let depth = 0;
    while (pos < len) {
      const ch = src[pos];
      if (ch === "'" || ch === '"') {
        readString(ch);
        continue;
      }
      if (ch === "`") {
        transformTemplate();
        continue;
      }
      if (ch === "/" && src[pos + 1] === "/") {
        while (pos < len && src[pos] !== "\n") pos++;
        continue;
      }
      if (ch === "/" && src[pos + 1] === "*") {
        pos += 2;
        while (pos < len && !(src[pos] === "*" && src[pos + 1] === "/")) pos++;
        if (pos < len) pos += 2;
        continue;
      }
      if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        pos++;
        if (depth <= 0) return;
        continue;
      }
      pos++;
    }
  };

  /** Skip a TypeScript type expression (after `:` or `as`) until a safe delimiter. */
  const skipTypeExpr = (stopChars: string): void => {
    let angle = 0;
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    while (pos < len) {
      skipWsAndComments();
      if (pos >= len) break;
      const ch = src[pos];
      if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
        if (stopChars.includes(ch)) break;
        if (ch === "=" && src[pos + 1] !== ">") break;
        if (ch === "\n") break;
      }
      if (ch === "'" || ch === '"') {
        readString(ch);
        continue;
      }
      if (ch === "<") angle++;
      else if (ch === ">") {
        if (angle > 0) angle--;
        else break;
      } else if (ch === "(") paren++;
      else if (ch === ")") {
        if (paren > 0) paren--;
        else break;
      } else if (ch === "{") brace++;
      else if (ch === "}") {
        if (brace > 0) brace--;
        else break;
      } else if (ch === "[") bracket++;
      else if (ch === "]") {
        if (bracket > 0) bracket--;
        else break;
      }
      pos++;
    }
  };

  const transformTemplate = (): string => {
    let out = "`";
    pos++; // consume opening `
    while (pos < len) {
      const ch = src[pos];
      if (ch === "\\") {
        out += src.slice(pos, pos + 2);
        pos += 2;
      } else if (ch === "`") {
        out += "`";
        pos++;
        return out;
      } else if (ch === "$" && src[pos + 1] === "{") {
        out += "${";
        pos += 2;
        out += transformCode("}");
        if (src[pos] === "}") {
          out += "}";
          pos++;
        }
      } else {
        out += ch;
        pos++;
      }
    }
    throw new SyntaxError("Unterminated template literal");
  };

  /** Look ahead to determine whether `<` begins a JSX tag/fragment. */
  const looksLikeJsxStart = (): boolean => {
    if (src[pos] !== "<") return false;
    const next = src[pos + 1] ?? "";
    if (next === ">") return true; // Fragment <>
    if (!isIdentStart(next)) return false;
    // Scan tag name + optional `.Member`
    let i = pos + 1;
    while (i < len && (isIdentPart(src[i]) || src[i] === "." || src[i] === "-")) i++;
    const after = src[i] ?? "";
    return after === ">" || after === "/" || after === " " || after === "\t" || after === "\n";
  };

  const parseJsxElement = (): string => {
    pos++; // consume '<'
    let tagName = "";
    let isFragment = false;
    if (src[pos] === ">") {
      isFragment = true;
      pos++; // consume '>'
    } else {
      const start = pos;
      while (pos < len && (isIdentPart(src[pos]) || src[pos] === "." || src[pos] === "-")) pos++;
      tagName = src.slice(start, pos);
    }

    const tagExpr = isFragment
      ? "__Fragment"
      : /^[a-z]/.test(tagName) && !tagName.includes(".")
      ? JSON.stringify(tagName)
      : tagName;

    const propParts: string[] = [];
    let selfClosing = false;

    if (!isFragment) {
      while (pos < len) {
        skipWsAndComments();
        if (startsWith("/>")) {
          selfClosing = true;
          pos += 2;
          break;
        }
        if (src[pos] === ">") {
          pos++;
          break;
        }
        if (src[pos] === "{") {
          pos++; // consume '{'
          skipWsAndComments();
          if (startsWith("...")) {
            pos += 3;
            const spreadExpr = transformCode("}").trim();
            if (src[pos] === "}") pos++;
            if (spreadExpr) propParts.push(`...(${spreadExpr})`);
          } else {
            // Skip stray comment block inside tag attributes
            transformCode("}");
            if (src[pos] === "}") pos++;
          }
          continue;
        }
        if (!isIdentStart(src[pos])) {
          throw new SyntaxError(`Unexpected character '${src[pos]}' inside <${tagName}> at offset ${pos}`);
        }
        const attrStart = pos;
        while (pos < len && (isIdentPart(src[pos]) || src[pos] === "-")) pos++;
        const attrName = src.slice(attrStart, pos);
        skipWsAndComments();
        if (src[pos] === "=") {
          pos++;
          skipWsAndComments();
          if (src[pos] === '"' || src[pos] === "'") {
            const strVal = readString(src[pos]);
            propParts.push(`${JSON.stringify(attrName)}: ${strVal}`);
          } else if (src[pos] === "{") {
            pos++;
            const exprVal = transformCode("}").trim();
            if (src[pos] === "}") pos++;
            propParts.push(`${JSON.stringify(attrName)}: (${exprVal || "undefined"})`);
          } else {
            throw new SyntaxError(`Expected string or {expr} for prop '${attrName}' on <${tagName}>`);
          }
        } else {
          propParts.push(`${JSON.stringify(attrName)}: true`);
        }
      }
    }

    const propsExpr = propParts.length ? `{ ${propParts.join(", ")} }` : "null";
    if (selfClosing) return `__jsx(${tagExpr}, ${propsExpr})`;

    // Parse JSX children until matching closing tag
    const children: string[] = [];
    let textBuf = "";
    const flushText = () => {
      if (!textBuf) return;
      const cleaned = textBuf.replace(/\n[ \t]*/g, " ").trim();
      if (cleaned) children.push(JSON.stringify(cleaned));
      textBuf = "";
    };

    while (pos < len) {
      if (startsWith("</")) {
        flushText();
        pos += 2;
        skipWsAndComments();
        let closeTag = "";
        if (src[pos] !== ">") {
          const cs = pos;
          while (pos < len && (isIdentPart(src[pos]) || src[pos] === "." || src[pos] === "-")) pos++;
          closeTag = src.slice(cs, pos);
          skipWsAndComments();
        }
        if (src[pos] !== ">") {
          throw new SyntaxError(`Expected '>' to close </${closeTag}> at offset ${pos}`);
        }
        pos++;
        if (!isFragment && closeTag !== tagName) {
          throw new SyntaxError(`Mismatched closing tag </${closeTag}>; expected </${tagName}>`);
        }
        break;
      }
      if (src[pos] === "<" && looksLikeJsxStart()) {
        flushText();
        children.push(parseJsxElement());
        continue;
      }
      if (src[pos] === "{") {
        flushText();
        pos++;
        const expr = transformCode("}").trim();
        if (src[pos] === "}") pos++;
        if (expr) children.push(`(${expr})`);
        continue;
      }
      textBuf += src[pos++];
    }

    return children.length
      ? `__jsx(${tagExpr}, ${propsExpr}, ${children.join(", ")})`
      : `__jsx(${tagExpr}, ${propsExpr})`;
  };

  /** Check if `(` at current `pos` starts an arrow function parameter list `( ... ) [ : Ret ] =>`. */
  const isArrowParamList = (): boolean => {
    const save = pos;
    let depth = 0;
    while (pos < len) {
      const ch = src[pos];
      if (ch === "'" || ch === '"') {
        readString(ch);
        continue;
      }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        pos++;
        if (depth === 0) break;
        continue;
      }
      pos++;
    }
    if (depth !== 0) {
      pos = save;
      return false;
    }
    skipWsAndComments();
    if (startsWith("=>")) {
      pos = save;
      return true;
    }
    if (src[pos] === ":") {
      pos++;
      skipTypeExpr("{=;");
      skipWsAndComments();
      const ok = startsWith("=>");
      pos = save;
      return ok;
    }
    pos = save;
    return false;
  };

  /** Transform JS/TS + JSX code until `stopChar` (e.g. `}` or empty for EOF). */
  const transformCode = (stopChar: string): string => {
    let out = "";
    let braceDepth = 0;
    let parenDepth = 0;
    let lastTokKind: "expr" | "op" | "keyword" | "none" = "none";
    let lastWord = "";
    let varDeclPending = false;
    let expectFuncParams = false;
    const paramParenStack: { isParams: boolean; baseBrace: number }[] = [];

    while (pos < len) {
      const ws = skipWsAndComments();
      if (ws) out += ws;
      if (pos >= len) break;

      const ch = src[pos];
      if (stopChar && ch === stopChar && braceDepth === 0 && parenDepth === 0) break;

      // Strings & templates
      if (ch === "'" || ch === '"') {
        out += readString(ch);
        lastTokKind = "expr";
        lastWord = "";
        varDeclPending = false;
        continue;
      }
      if (ch === "`") {
        out += transformTemplate();
        lastTokKind = "expr";
        lastWord = "";
        varDeclPending = false;
        continue;
      }

      // JSX element or fragment
      if (ch === "<" && (lastTokKind !== "expr") && looksLikeJsxStart()) {
        out += parseJsxElement();
        lastTokKind = "expr";
        lastWord = "";
        continue;
      }

      // Identifiers & keywords (imports, exports, TS type/interface stripping, `as Type`)
      if (isIdentStart(ch)) {
        const word = readIdent();

        // `import { ... } from "lioslab/3d";`
        if (word === "import" && braceDepth === 0) {
          skipWsAndComments();
          if (src[pos] === "{") {
            const specStart = pos + 1;
            skipBalanced("{", "}");
            const specRaw = src.slice(specStart, pos - 1);
            skipWsAndComments();
            if (startsWith("from")) {
              pos += 4;
              skipWsAndComments();
              if (src[pos] === '"' || src[pos] === "'") readString(src[pos]);
              skipWsAndComments();
              if (src[pos] === ";") pos++;
            }
            const cleanSpec = specRaw
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s && !s.startsWith("type "))
              .map((s) => s.replace(/\s+as\s+/, ": "))
              .join(", ");
            if (cleanSpec) out += `const { ${cleanSpec} } = __lioslab3d;\n`;
            lastTokKind = "op";
            lastWord = "";
            continue;
          }
          // `import type ...` or default import: skip line cleanly
          while (pos < len && src[pos] !== ";" && src[pos] !== "\n") pos++;
          if (src[pos] === ";") pos++;
          lastTokKind = "op";
          continue;
        }

        // `export default ...` or `export ...`
        if (word === "export" && braceDepth === 0) {
          skipWsAndComments();
          if (startsWith("default") && !isIdentPart(src[pos + 7] ?? "")) {
            pos += 7;
            out += "var __defaultExport = ";
            lastTokKind = "op";
            lastWord = "default";
            continue;
          }
          // Strip bare `export `
          lastTokKind = "op";
          lastWord = "export";
          continue;
        }

        // Strip `interface Name { ... }`
        if (word === "interface" && lastTokKind !== "expr") {
          skipWsAndComments();
          readIdent();
          skipWsAndComments();
          if (src[pos] === "<") skipBalanced("<", ">");
          skipWsAndComments();
          if (startsWith("extends")) {
            pos += 7;
            while (pos < len && src[pos] !== "{") pos++;
          }
          if (src[pos] === "{") skipBalanced("{", "}");
          lastTokKind = "op";
          continue;
        }

        // Strip `type Name = ...;`
        if (word === "type" && lastTokKind !== "expr") {
          const save = pos;
          skipWsAndComments();
          if (isIdentStart(src[pos] ?? "")) {
            readIdent();
            skipWsAndComments();
            if (src[pos] === "<") skipBalanced("<", ">");
            skipWsAndComments();
            if (src[pos] === "=") {
              pos++;
              skipTypeExpr(";");
              if (src[pos] === ";") pos++;
              lastTokKind = "op";
              continue;
            }
          }
          pos = save;
        }

        // Strip `as Type` assertions
        if (word === "as" && lastTokKind === "expr") {
          skipTypeExpr(",;)}]\n");
          lastTokKind = "expr";
          continue;
        }

        out += word;
        if (word === "const" || word === "let" || word === "var") {
          varDeclPending = true;
          lastTokKind = "keyword";
        } else if (word === "function") {
          expectFuncParams = true;
          lastTokKind = "keyword";
        } else if (EXPR_KEYWORD_BEFORE_JSX.has(word)) {
          lastTokKind = "keyword";
        } else {
          lastTokKind = "expr";
        }
        lastWord = word;
        continue;
      }

      // Numbers
      if (/[0-9]/.test(ch)) {
        const start = pos;
        while (pos < len && /[0-9a-fA-FxXoObB._eE]/.test(src[pos])) pos++;
        out += src.slice(start, pos);
        lastTokKind = "expr";
        lastWord = "";
        continue;
      }

      // TypeScript type annotations on `const x: Type = ...` or `(a: Type, b?: Type): Ret =>`
      const topParen = paramParenStack[paramParenStack.length - 1];
      const inTopParams = Boolean(topParen?.isParams && braceDepth === topParen.baseBrace);
      if (ch === "?" && src[pos + 1] === ":" && inTopParams) {
        pos += 2;
        skipTypeExpr(",)=;");
        continue;
      }
      if (ch === ":" && (varDeclPending || inTopParams)) {
        pos++;
        skipTypeExpr(",)=;");
        varDeclPending = false;
        continue;
      }

      // Track parens / braces / return type annotations
      if (ch === "(") {
        parenDepth++;
        const isParams = expectFuncParams || isArrowParamList();
        expectFuncParams = false;
        paramParenStack.push({ isParams, baseBrace: braceDepth });
        out += ch;
        pos++;
        lastTokKind = "op";
        continue;
      }
      if (ch === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
        paramParenStack.pop();
        out += ch;
        pos++;
        // Optional return type `: ReturnType` before `{` or `=>`
        const save = pos;
        skipWsAndComments();
        if (src[pos] === ":") {
          pos++;
          skipTypeExpr("{=");
          skipWsAndComments();
          if (src[pos] === "{" || startsWith("=>")) {
            // Consumed return type cleanly!
          } else {
            pos = save;
          }
        } else {
          pos = save;
        }
        lastTokKind = "expr";
        continue;
      }
      if (ch === "{") {
        braceDepth++;
        out += ch;
        pos++;
        lastTokKind = "op";
        varDeclPending = false;
        continue;
      }
      if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        out += ch;
        pos++;
        lastTokKind = "expr";
        continue;
      }
      if (ch === "]") {
        out += ch;
        pos++;
        lastTokKind = "expr";
        continue;
      }
      if (ch === "=" && src[pos + 1] === ">") {
        out += "=>";
        pos += 2;
        lastTokKind = "op";
        varDeclPending = false;
        continue;
      }
      if (ch === "=" || ch === "," || ch === ";") {
        varDeclPending = false;
      }

      out += ch;
      pos++;
      lastTokKind = "op";
      void lastWord;
    }

    return out;
  };

  try {
    const js = transformCode("");
    return { ok: true, js };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// 3. Sandboxed TSX Evaluation & `lioslab/3d` Context Runtime
// ---------------------------------------------------------------------------

function flattenChildren(raw: unknown[], out: TsxNode[]): void {
  for (const item of raw) {
    if (item == null || typeof item === "boolean" || typeof item === "string" || typeof item === "number") continue;
    if (Array.isArray(item)) {
      flattenChildren(item, out);
    } else if (typeof item === "object" && "type" in (item as TsxNode)) {
      const node = item as TsxNode;
      if (node.type === "Fragment") flattenChildren(node.children, out);
      else out.push(node);
    }
  }
}

function createJsxFactory() {
  return function __jsx(
    type: string | ((props: Record<string, unknown>) => TsxNode | TsxNode[] | null),
    props: Record<string, unknown> | null,
    ...rawChildren: unknown[]
  ): TsxNode {
    const children: TsxNode[] = [];
    flattenChildren(rawChildren, children);
    if (typeof type === "function") {
      const rendered = type({ ...(props ?? {}), children });
      if (!rendered) return { type: "Fragment", props: {}, children: [] };
      if (Array.isArray(rendered)) {
        const flat: TsxNode[] = [];
        flattenChildren(rendered, flat);
        return { type: "Fragment", props: {}, children: flat };
      }
      return rendered;
    }
    return {
      type: type as TsxNodeType,
      props: props ?? {},
      children,
    };
  };
}

function extractArenaConfig(root: TsxNode): {
  arena: RobotArena;
  gravity: number;
  camera: RobotCameraMode;
  track: RobotTrack;
  panels: TsxPanelSpec[];
  cameras: TsxCameraSpec[];
} {
  let arena: RobotArena = { width: 180, depth: 140, wallHeight: 14, walls: true, floor: "grid" };
  let gravity = -980;
  let camera: RobotCameraMode = "orbit";
  let track: RobotTrack = { preset: "none", lineWidthCm: 3.8 };
  const panels: TsxPanelSpec[] = [];
  const cameras: TsxCameraSpec[] = [];
  let panelSeq = 0;
  let drawSeq = 0;
  let camSeq = 0;

  const parsePanelControl = (c: TsxNode): TsxPanelControl | null => {
    const p = c.props;
    if (c.type === "Stat") {
      return {
        kind: "stat",
        label: String(p.label ?? ""),
        value: String(p.value ?? ""),
        accent: Boolean(p.accent),
      };
    }
    if (c.type === "Button") {
      const variant = p.variant === "primary" || p.variant === "danger" ? p.variant : "default";
      return {
        kind: "button",
        label: String(p.label ?? "Action"),
        variant,
        onClick: typeof p.onClick === "function" ? (p.onClick as () => void) : undefined,
      };
    }
    if (c.type === "Select") {
      const rawOpts = Array.isArray(p.options) ? p.options : [];
      const options = rawOpts.map((o) =>
        typeof o === "object" && o !== null && "value" in o
          ? { value: String((o as { value: unknown }).value), label: String((o as { label?: unknown; value: unknown }).label ?? (o as { value: unknown }).value) }
          : { value: String(o), label: String(o) },
      );
      return {
        kind: "select",
        label: String(p.label ?? "Select"),
        value: String(p.value ?? options[0]?.value ?? ""),
        options,
        onChange: typeof p.onChange === "function" ? (p.onChange as (v: string) => void) : undefined,
      };
    }
    if (c.type === "Slider") {
      return {
        kind: "slider",
        label: String(p.label ?? "Value"),
        value: Number(p.value ?? 0),
        min: Number(p.min ?? 0),
        max: Number(p.max ?? 100),
        step: Number(p.step ?? 1) || 1,
        unit: typeof p.unit === "string" ? p.unit : undefined,
        onChange: typeof p.onChange === "function" ? (p.onChange as (v: number) => void) : undefined,
      };
    }
    if (c.type === "Toggle") {
      return {
        kind: "toggle",
        label: String(p.label ?? "Toggle"),
        value: Boolean(p.value),
        onChange: typeof p.onChange === "function" ? (p.onChange as (v: boolean) => void) : undefined,
      };
    }
    if (c.type === "DrawTool") {
      return {
        kind: "draw-tool",
        id: typeof p.id === "string" && p.id ? p.id : `draw-${drawSeq++}`,
        label: String(p.label ?? "Draw"),
        active: Boolean(p.active),
        color: typeof p.color === "string" ? p.color : "#10b981",
        simplify: Math.max(0.5, Number(p.simplify ?? 2.5) || 2.5),
        closed: typeof p.closed === "boolean" ? p.closed : undefined,
        hint: typeof p.hint === "string" ? p.hint : "Drag on 3D floor to draw",
        onToggle: typeof p.onToggle === "function" ? (p.onToggle as (active: boolean) => void) : undefined,
        onStroke: typeof p.onStroke === "function" ? (p.onStroke as (points: [number, number][]) => void) : undefined,
      };
    }
    if (c.type === "CameraPreview") {
      return {
        kind: "camera-preview",
        camera: String(p.camera ?? "cam-0"),
        label: typeof p.label === "string" ? p.label : undefined,
        width: Math.max(80, Math.min(320, Number(p.width ?? 168) || 168)),
        height: Math.max(60, Math.min(240, Number(p.height ?? 126) || 126)),
      };
    }
    return null;
  };

  const visit = (n: TsxNode) => {
    if (n.type === "Arena") {
      const p = n.props;
      const sz = Array.isArray(p.size) ? p.size : [p.width ?? 180, p.depth ?? 140];
      const floor = (["grid", "mat", "wood", "sumo"] as const).includes(p.floor as RobotFloorStyle)
        ? (p.floor as RobotFloorStyle)
        : "grid";
      arena = {
        width: Math.max(40, Math.min(600, Number(sz[0]) || 180)),
        depth: Math.max(40, Math.min(600, Number(sz[1]) || 140)),
        wallHeight: p.walls === false ? 0 : Math.max(0, Math.min(80, Number(p.wallHeight ?? 14))),
        walls: p.walls !== false,
        floor,
      };
      if (typeof p.gravity === "number" && Number.isFinite(p.gravity)) gravity = p.gravity;
      if (p.camera === "orbit" || p.camera === "chase" || p.camera === "top" || p.camera === "fpv") {
        camera = p.camera;
      }
    } else if (n.type === "Track") {
      const p = n.props;
      const preset = (["none", "circuit", "oval", "figure8", "slalom", "custom"] as const).includes(
        p.preset as RobotTrackPreset,
      )
        ? (p.preset as RobotTrackPreset)
        : "oval";
      track = {
        preset,
        lineWidthCm: Math.max(1.5, Math.min(12, Number(p.lineWidth ?? 3.8))),
        ...(Array.isArray(p.points) ? { points: p.points as [number, number][] } : {}),
        ...(p.closed === false ? { closed: false } : {}),
        ...(p.smooth === false ? { smooth: false } : {}),
      };
    } else if (n.type === "Camera") {
      const p = n.props;
      const id = typeof p.id === "string" && p.id ? p.id : `cam-${camSeq}`;
      camSeq++;
      cameras.push({
        id,
        bind: typeof p.bind === "string" && p.bind ? p.bind : undefined,
        fov: Math.max(20, Math.min(120, Number(p.fov ?? 68) || 68)),
        width: Math.max(32, Math.min(320, Math.round(Number(p.width ?? 160) || 160))),
        height: Math.max(24, Math.min(240, Math.round(Number(p.height ?? 120) || 120))),
        fps: Math.max(1, Math.min(20, Number(p.fps ?? 8) || 8)),
        near: Math.max(0.2, Number(p.near ?? 0.8) || 0.8),
        far: Math.max(20, Number(p.far ?? 320) || 320),
        preview: Boolean(p.preview),
      });
    } else if (n.type === "Panel") {
      const p = n.props;
      const pos: TsxPanelPosition =
        p.pos === "top-left" || p.pos === "bottom-right" || p.pos === "bottom-left" ? p.pos : "top-right";
      const controls: TsxPanelControl[] = [];
      const collect = (children: TsxNode[]) => {
        for (const ch of children) {
          if (ch.type === "Fragment" || ch.type === "Group") collect(ch.children);
          else {
            const parsed = parsePanelControl(ch);
            if (parsed) controls.push(parsed);
          }
        }
      };
      collect(n.children);
      panels.push({
        id: typeof p.id === "string" && p.id ? p.id : `panel-${panelSeq++}`,
        title: String(p.title ?? "Controls"),
        pos,
        controls,
      });
      return;
    }
    for (const c of n.children) visit(c);
  };
  visit(root);
  return { arena, gravity, camera, track, panels, cameras };
}

/** Build a `TsxCameraFrame` helper wrapper around RGBA pixels (top-to-bottom). */
export function createCameraFrame(width: number, height: number, pixels: Uint8Array, timestamp: number): TsxCameraFrame {
  const clampIdx = (n: number, max: number) => Math.max(0, Math.min(max - 1, Math.floor(n * max)));
  const rgbAt = (nx: number, ny: number): [number, number, number] => {
    const x = clampIdx(nx, width);
    const y = clampIdx(ny, height);
    const i = (y * width + x) * 4;
    return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0];
  };
  const lumaAt = (nx: number, ny: number): number => {
    const [r, g, b] = rgbAt(nx, ny);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  };
  const lineCentroid = (rowNorm = 0.72, darkThreshold = 0.35): { offset: number; coverage: number } | null => {
    const y = clampIdx(rowNorm, height);
    let sumX = 0;
    let count = 0;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const lum = (0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]) / 255;
      if (lum < darkThreshold) {
        sumX += x;
        count++;
      }
    }
    if (count === 0) return null;
    const avgX = sumX / count;
    return {
      offset: (avgX / Math.max(1, width - 1)) * 2 - 1,
      coverage: count / Math.max(1, width),
    };
  };
  return { width, height, pixels, timestamp, lumaAt, rgbAt, lineCentroid };
}

/**
 * Compile a declarative `scene.tsx` module into a safe, hot-reloadable scene evaluator.
 */
export function compileTsxScene(source: string): TsxCompileResult {
  const trimmed = source.trim();
  if (!trimmed) return { ok: false, error: "TSX scene source is empty." };
  if (trimmed.length > 64_000) return { ok: false, error: "TSX scene exceeds 64 KB limit." };

  const transpiled = transpileTsx(trimmed);
  if (!transpiled.ok) return transpiled;

  try {
    const wrapped = `"use strict";\nvar __defaultExport;\n${transpiled.js}\nreturn typeof __defaultExport !== "undefined" ? __defaultExport : (typeof Scene === "function" ? Scene : null);`;
    const factory = new Function("__jsx", "__Fragment", "__lioslab3d", ...SHADOWED_GLOBALS, wrapped);
    const jsxFn = createJsxFactory();

    const evaluate = (hw: TsxHardwareApi, stateStore?: TsxStateStore): EvaluatedTsxScene => {
      const frameCallbacks: TsxFrameCallback[] = [];
      const store = stateStore ?? { values: [], onChange: () => {} };
      let hookIdx = 0;
      const useState = <T,>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
        const idx = hookIdx++;
        if (idx >= store.values.length) {
          store.values[idx] = typeof initial === "function" ? (initial as () => T)() : initial;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          const prev = store.values[idx] as T;
          const resolved = typeof next === "function" ? (next as (p: T) => T)(prev) : next;
          if (!Object.is(prev, resolved)) {
            store.values[idx] = resolved;
            store.onChange();
          }
        };
        return [store.values[idx] as T, setState];
      };
      const runtimeApi: Record<string, unknown> = {
        useState,
        useHardware: () => hw,
        useFrame: (fn: TsxFrameCallback) => {
          if (typeof fn === "function") frameCallbacks.push(fn);
        },
        degToRad: (d: number) => (d * Math.PI) / 180,
        radToDeg: (r: number) => (r * 180) / Math.PI,
        clamp: (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v)),
        lerp: (a: number, b: number, t: number) => a + (b - a) * t,
      };
      for (const name of COMPONENT_NAMES) runtimeApi[name] = name;

      const exported = factory(jsxFn, "Fragment", runtimeApi, ...SHADOWED_GLOBALS.map(() => undefined)) as
        | ((props?: Record<string, unknown>) => TsxNode)
        | TsxNode
        | null;

      let root: TsxNode | null = null;
      if (typeof exported === "function") {
        root = exported({});
      } else if (exported && typeof exported === "object" && "type" in exported) {
        root = exported;
      }
      if (!root) {
        throw new Error("TSX scene must export a default component function or JSX element (e.g. `export default function Scene() { return <Arena>...</Arena>; }`).");
      }
      const cfg = extractArenaConfig(root);
      return { root, ...cfg, frameCallbacks };
    };

    // Dry-run validation with a dummy hardware stub so syntax/reference errors surface immediately on compile!
    const dummyHw: TsxHardwareApi = {
      servo: () => ({ deg: 90, rad: 0, norm: 0.5 }),
      motor: () => 0,
      stepper: () => ({ angle: 0, steps: 0 }),
      audio: () => ({ active: false, rms: 0, hz: 0, rate: 0 }),
      led: () => 0,
      rgb: () => [0, 0, 0],
      pixel: () => "#000000",
      signal: (_id, _k, fb = 0) => fb,
      text: (_id, _k, fb = "") => fb,
      state: () => ({}),
      setSensor: () => {},
      parts: [],
    };
    evaluate(dummyHw);

    return { ok: true, js: transpiled.js, evaluate };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Build a live `TsxHardwareApi` bound to any bench host (Browser WebGL or Node test harness). */
export function createHardwareApi(host: TsxHardwareHost): TsxHardwareApi {
  const hintIndex = (name: string): number => {
    const low = name.toLowerCase();
    const numMatch = low.match(/(\d+)$/);
    if (numMatch) return Math.max(0, Number(numMatch[1]) - 1);
    if (/(^|_)(r|right|tilt|sh|shoulder|fr)$/.test(low)) return 1;
    if (/(^|_)(el|elbow|rl)$/.test(low)) return 2;
    if (/(^|_)(grip|gripper|claw|rr)$/.test(low)) return 3;
    return 0;
  };

  const resolveId = (explicit: string | undefined, matchTypes: readonly string[]): string | undefined => {
    const parts = host.getParts();
    if (explicit && parts.some((p) => p.id === explicit)) return explicit;
    const matching = parts.filter((p) => matchTypes.includes(p.type));
    if (!matching.length) return explicit;
    if (!explicit) return matching[0].id;
    const idx = hintIndex(explicit);
    return matching[idx]?.id ?? matching[matching.length - 1]?.id;
  };

  return {
    get parts() {
      return host.getParts();
    },
    servo(partId?: string) {
      const id = resolveId(partId, ["servo"]);
      const deg = id ? host.readSignal(id, "angle", 90) : 90;
      const clamped = Math.max(0, Math.min(180, deg));
      return { deg: clamped, rad: ((clamped - 90) * Math.PI) / 180, norm: clamped / 180 };
    },
    motor(partId?: string) {
      const id = resolveId(partId, ["motor"]);
      return id ? host.readSignal(id, "speed", 0) : 0;
    },
    stepper(partId?: string) {
      const id = resolveId(partId, ["stepper", "a4988"]);
      if (!id) return { angle: 0, steps: 0 };
      return { angle: host.readSignal(id, "angle", 0), steps: host.readSignal(id, "steps", 0) };
    },
    audio(partId?: string) {
      const id = resolveId(partId, ["max98357a", "i2s-amp", "speaker", "buzzer", "piezo", "mic"]);
      if (!id) return { active: false, rms: 0, hz: 0, rate: 0 };
      const rms = host.readSignal(id, "rms", 0);
      const hz = host.readSignal(id, "hz", 0);
      const active = host.readSignal(id, "active", 0) > 0 || rms > 0 || hz > 0;
      const rate = host.readSignal(id, "rate", 0);
      return { active, rms, hz, rate };
    },
    led(partId?: string) {
      const id = resolveId(partId, ["led"]);
      if (!id) return 0;
      const b = host.readSignal(id, "bright", -1);
      if (b >= 0) return b;
      const b2 = host.readSignal(id, "brightness", -1);
      return b2 >= 0 ? b2 : host.readSignal(id, "on", 0);
    },
    rgb(partId?: string) {
      const id = resolveId(partId, ["rgb-led", "neopixel"]);
      if (!id) return [0, 0, 0];
      return [
        host.readSignal(id, "r", 0),
        host.readSignal(id, "g", 0),
        host.readSignal(id, "b", 0),
      ];
    },
    pixel(partId?: string, index?: number) {
      const id = resolveId(partId, ["neopixel", "ws2812-strip", "ws2812-ring", "ws2812-matrix"]);
      if (!id) return "#000000";
      const key = typeof index === "number" ? `led${Math.max(0, Math.floor(index))}` : "color";
      const hex = host.readText ? host.readText(id, key, "") : "";
      if (hex) return hex;
      return host.readText ? host.readText(id, "led0", "#000000") : "#000000";
    },
    signal(partId: string, key: string, fallback = 0) {
      return host.readSignal(partId, key, fallback);
    },
    text(partId: string, key: string, fallback = "") {
      if (host.readText) return host.readText(partId, key, fallback);
      const n = host.readSignal(partId, key, NaN);
      return Number.isFinite(n) ? String(n) : fallback;
    },
    state(partId: string) {
      return host.readState ? { ...(host.readState(partId) ?? {}) } : {};
    },
    setSensor(partId: string, key: string, value: number) {
      if (partId && key && Number.isFinite(value)) host.writeSensor(partId, key, value);
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Real 3D Rigid-Body + Spring-Damper + Conveyor + Rover Physics Engine
// ---------------------------------------------------------------------------

export interface SpringState {
  value: number;
  velocity: number;
}

/** 2nd-order spring-damper integrator (Motion-style physical inertia for servos & joints). */
export function stepSpring(
  state: SpringState,
  target: number,
  dt: number,
  cfg?: SpringConfig,
): number {
  const k = cfg?.stiffness ?? 170;
  const c = cfg?.damping ?? 18;
  const m = Math.max(0.1, cfg?.mass ?? 1);
  const subSteps = Math.max(1, Math.min(6, Math.ceil(dt / 0.01)));
  const h = dt / subSteps;
  for (let i = 0; i < subSteps; i++) {
    const force = -k * (state.value - target) - c * state.velocity;
    state.velocity += (force / m) * h;
    state.value += state.velocity * h;
  }
  if (Math.abs(state.value - target) < 1e-4 && Math.abs(state.velocity) < 1e-3) {
    state.value = target;
    state.velocity = 0;
  }
  return state.value;
}

function asVec3(v: unknown, fb: Vec3): Vec3 {
  if (Array.isArray(v) && v.length >= 3) {
    return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
  }
  return [...fb];
}

function asDegVec3(v: unknown): Vec3 {
  if (Array.isArray(v) && v.length >= 3) {
    return [
      ((Number(v[0]) || 0) * Math.PI) / 180,
      ((Number(v[1]) || 0) * Math.PI) / 180,
      ((Number(v[2]) || 0) * Math.PI) / 180,
    ];
  }
  return [0, 0, 0];
}

export interface TsxRoverSim {
  id: string;
  pose: RoverPose;
  chassis: RobotChassis;
  leftMotor?: string;
  rightMotor?: string;
  flMotor?: string;
  frMotor?: string;
  rlMotor?: string;
  rrMotor?: string;
  drive: "diff" | "mecanum";
  leftInvert: boolean;
  rightInvert: boolean;
}

const MAX_TSX_BODIES = 96;

/**
 * Pure-TS 3D Rigid-Body Physics World for TSX scenes:
 * - Gravity (`arena.gravity`), floor restitution bounce, and surface friction
 * - Dynamic ↔ Floor, Dynamic ↔ Perimeter Walls, Dynamic ↔ Static, Dynamic ↔ Dynamic,
 *   Kinematic Sweep (e.g. rotating SG90 paddle/gate) ↔ Dynamic, and Rover ↔ Dynamic collisions
 * - Motorized `<Conveyor>` surface velocity transport
 * - World-space raycasting against walls & every solid body (rotated boxes, cylinders, spheres)
 */
export class TsxPhysicsWorld {
  arena: RobotArena = { width: 180, depth: 140, wallHeight: 14, walls: true, floor: "grid" };
  gravity = -980;
  track: RobotTrack = { preset: "none", lineWidthCm: 3.8 };
  polyline: [number, number][] = [];

  readonly bodies = new Map<string, TsxBodyState>();
  readonly conveyors: TsxConveyorZone[] = [];
  readonly rovers = new Map<string, TsxRoverSim>();
  private timers = new Map<string, number>();
  private elapsed = 0;
  private spawnSeq = 1;
  private initialSnapshots = new Map<string, TsxBodyState>();
  private initialRovers = new Map<string, RoverPose>();
  private gripperHold = new Map<string, string>();
  private logs: string[] = [];
  private dynBodiesBuf: TsxBodyState[] = [];
  private collidableBuf: TsxBodyState[] = [];

  onBodySpawned?: (body: TsxBodyState) => void;
  onBodyRemoved?: (id: string) => void;
  onLog?: (msg: string) => void;

  get time(): number {
    return this.elapsed;
  }

  get recentLogs(): readonly string[] {
    return this.logs;
  }

  configure(arena: RobotArena, gravity: number, track: RobotTrack): void {
    this.arena = { ...arena };
    this.gravity = gravity;
    this.track = { ...track };
    this.polyline = track.preset !== "none" ? trackPolyline(track, arena) : [];
    this.bodies.clear();
    this.conveyors.length = 0;
    this.rovers.clear();
    this.initialSnapshots.clear();
    this.initialRovers.clear();
    this.gripperHold.clear();
    this.timers.clear();
    this.elapsed = 0;
    this.spawnSeq = 1;
    this.logs = [];
  }

  addBody(body: TsxBodyState, recordInitial = true): void {
    this.bodies.set(body.id, body);
    if (recordInitial) this.initialSnapshots.set(body.id, { ...body });
  }

  addConveyor(zone: TsxConveyorZone): void {
    this.conveyors.push(zone);
  }

  addRover(rover: TsxRoverSim): void {
    this.rovers.set(rover.id, rover);
    this.initialRovers.set(rover.id, { ...rover.pose });
  }

  reset(): void {
    this.elapsed = 0;
    this.timers.clear();
    this.gripperHold.clear();
    this.logs = [];
    // Remove dynamic runtime spawns and restore static initial snapshots
    for (const [id, b] of [...this.bodies.entries()]) {
      if (b.dynamicSpawn) {
        this.bodies.delete(id);
        this.onBodyRemoved?.(id);
      }
    }
    for (const [id, snap] of this.initialSnapshots) {
      this.bodies.set(id, { ...snap });
    }
    for (const [id, pose] of this.initialRovers) {
      const r = this.rovers.get(id);
      if (r) r.pose = { ...pose };
    }
  }

  /** Update a kinematic body's world position (e.g. a box mounted inside an `<SG90>` servo). */
  syncKinematicWorldPos(id: string, x: number, y: number, z: number, ry: number, dt: number): void {
    const b = this.bodies.get(id);
    if (!b || b.mode !== "kinematic") return;
    if (dt > 1e-4) {
      b.vx = (x - b.x) / dt;
      b.vy = (y - b.y) / dt;
      b.vz = (z - b.z) / dt;
    } else {
      b.vx = 0;
      b.vy = 0;
      b.vz = 0;
    }
    b.prevX = b.x;
    b.prevY = b.y;
    b.prevZ = b.z;
    b.x = x;
    b.y = y;
    b.z = z;
    b.ry = ry;
  }

  /** Physically grab, carry, or release `pickup` dynamic bodies from a `<Gripper>` end-effector. */
  syncGripper(gripperId: string, x: number, y: number, z: number, jawOpen: number, grabRadius = 7.8): void {
    const closed = jawOpen < 0.42;
    const heldId = this.gripperHold.get(gripperId);
    if (heldId) {
      const b = this.bodies.get(heldId);
      if (!b) {
        this.gripperHold.delete(gripperId);
        return;
      }
      if (!closed) {
        b.held = false;
        b.vx = 0;
        b.vy = 0;
        b.vz = 0;
        this.gripperHold.delete(gripperId);
      } else {
        b.x = x;
        b.y = Math.max(b.h * 0.5, y - 0.8);
        b.z = z;
        b.vx = 0;
        b.vy = 0;
        b.vz = 0;
      }
      return;
    }

    if (!closed) return;
    let best: TsxBodyState | null = null;
    let bestDist = grabRadius;
    for (const b of this.bodies.values()) {
      if (!b.pickup || b.held) continue;
      const d = Math.hypot(b.x - x, b.y - y, b.z - z);
      if (d < bestDist) {
        bestDist = d;
        best = b;
      }
    }
    if (best) {
      best.held = true;
      best.vx = 0;
      best.vy = 0;
      best.vz = 0;
      this.gripperHold.set(gripperId, best.id);
    }
  }

  /** Build a `TsxFrameContext` for `useFrame` callbacks. */
  makeFrameContext(
    dt: number,
    hw: TsxHardwareApi,
    getCameraFrame?: (id?: string) => TsxCameraFrame | null,
    visualHooks?: {
      setPos?: (id: string, x: number, y: number, z: number) => void;
      setRot?: (id: string, rx: number, ry: number, rz: number) => void;
      setColor?: (id: string, color: string, emissiveIntensity?: number) => void;
      setScale?: (id: string, sx: number, sy: number, sz: number) => void;
    },
  ): TsxFrameContext {
    return {
      dt,
      time: this.elapsed,
      hw,
      arena: this.arena,
      getBody: (id) => this.bodies.get(id) ?? null,
      listBodies: () => [...this.bodies.values()],
      getRover: (id) => {
        const r = id ? this.rovers.get(id) : [...this.rovers.values()][0];
        if (!r) return null;
        return {
          id: r.id,
          x: r.pose.x,
          z: r.pose.z,
          yaw: r.pose.yaw,
          v: r.pose.v,
          omega: r.pose.omega,
          startX: r.chassis.startX,
          startZ: r.chassis.startZ,
        };
      },
      getCameraFrame: (id) => (getCameraFrame ? getCameraFrame(id) : null),
      setPos: (id, x, y, z) => {
        const b = this.bodies.get(id);
        if (b) {
          if (Number.isFinite(x)) b.x = x;
          if (Number.isFinite(y)) b.y = y;
          if (Number.isFinite(z)) b.z = z;
        }
        visualHooks?.setPos?.(id, x, y, z);
      },
      setVel: (id, vx, vy, vz) => {
        const b = this.bodies.get(id);
        if (!b) return;
        if (Number.isFinite(vx)) b.vx = vx;
        if (Number.isFinite(vy)) b.vy = vy;
        if (Number.isFinite(vz)) b.vz = vz;
      },
      applyImpulse: (id, dvx, dvy, dvz) => {
        const b = this.bodies.get(id);
        if (!b) return;
        if (Number.isFinite(dvx)) b.vx += dvx;
        if (Number.isFinite(dvy)) b.vy += dvy;
        if (Number.isFinite(dvz)) b.vz += dvz;
      },
      setRot: (id, rx, ry, rz) => {
        const b = this.bodies.get(id);
        if (b) {
          if (Number.isFinite(rx)) b.rx = rx;
          if (Number.isFinite(ry)) b.ry = ry;
          if (Number.isFinite(rz)) b.rz = rz;
        }
        visualHooks?.setRot?.(id, rx, ry, rz);
      },
      setColor: (id, color, emissiveIntensity) => {
        const b = this.bodies.get(id);
        if (b && typeof color === "string") b.color = color;
        visualHooks?.setColor?.(id, color, emissiveIntensity);
      },
      setScale: (id, sx, sy, sz) => {
        visualHooks?.setScale?.(id, sx, sy, sz);
      },
      spawn: (spec) => this.spawnDynamic(spec),
      remove: (id) => this.removeBody(id),
      raycast: (x, z, yawRad, maxCm = 400, halfConeRad = 0) => this.raycast(x, z, yawRad, maxCm, halfConeRad),
      every: (intervalSec, key = "default") => {
        const iv = Math.max(0.05, Number.isFinite(intervalSec) ? intervalSec : 1);
        const nextAt = this.timers.get(key) ?? 0;
        if (this.elapsed >= nextAt) {
          this.timers.set(key, this.elapsed + iv);
          return true;
        }
        return false;
      },
      log: (message) => {
        const line = String(message).slice(0, 160);
        this.logs.push(line);
        if (this.logs.length > 24) this.logs.shift();
        this.onLog?.(line);
      },
    };
  }

  spawnDynamic(spec: TsxSpawnSpec): string {
    if (this.bodies.size >= MAX_TSX_BODIES) return "";
    let id = typeof spec.id === "string" && spec.id.trim() ? spec.id.trim().slice(0, 48) : `body-${this.spawnSeq++}`;
    while (this.bodies.has(id)) id = `body-${this.spawnSeq++}`;

    const shape = spec.shape === "cylinder" || spec.shape === "sphere" ? spec.shape : "box";
    const r = Math.max(0.8, Number(spec.radius ?? 4));
    const sz = spec.size ? asVec3(spec.size, [8, 8, 8]) : [r * 2, Number(spec.height ?? r * 2), r * 2];
    const p = spec.pos ? asVec3(spec.pos, [0, sz[1] * 0.5, 0]) : [0, sz[1] * 0.5, 0];
    const v = spec.vel ? asVec3(spec.vel, [0, 0, 0]) : [0, 0, 0];
    const body: TsxBodyState = {
      id,
      shape,
      mode: spec.physics ?? "dynamic",
      x: p[0],
      y: p[1],
      z: p[2],
      vx: v[0],
      vy: v[1],
      vz: v[2],
      rx: 0,
      ry: 0,
      rz: 0,
      w: Math.max(1, sz[0]),
      h: Math.max(0.4, sz[1]),
      d: Math.max(1, sz[2]),
      color: typeof spec.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(spec.color) ? spec.color : "#f59e0b",
      mass: Math.max(0.1, Number(spec.mass ?? 1)),
      friction: Math.max(0, Math.min(20, Number(spec.friction ?? 4.5))),
      restitution: Math.max(0, Math.min(0.95, Number(spec.restitution ?? 0.25))),
      pickup: Boolean(spec.pickup),
      held: false,
      dynamicSpawn: true,
      prevX: p[0],
      prevY: p[1],
      prevZ: p[2],
    };
    this.bodies.set(id, body);
    this.onBodySpawned?.(body);
    return id;
  }

  removeBody(id: string): boolean {
    if (!this.bodies.delete(id)) return false;
    this.onBodyRemoved?.(id);
    return true;
  }

  /** Step rigid-body gravity, conveyor transport, collisions, and embedded `<Rover>` physics. */
  step(dtSec: number, hw: TsxHardwareApi, running: boolean): void {
    const dt = Math.max(0, Math.min(0.06, Number.isFinite(dtSec) ? dtSec : 0));
    if (dt <= 0) return;
    this.elapsed += dt;

    // 1. Step any <Rover> rigs against all static + dynamic obstacles
    if (running && this.rovers.size > 0) {
      const obsList: RobotObstacle[] = [];
      for (const b of this.bodies.values()) {
        if (b.mode === "none" || b.mode === "zone" || b.held) continue;
        obsList.push({
          id: b.id,
          shape: b.shape === "box" ? "box" : "cylinder",
          x: b.x,
          z: b.z,
          w: b.w,
          h: b.h,
          d: b.d,
          rotDeg: (-b.ry * 180) / Math.PI,
          color: b.color,
          movable: b.mode === "dynamic",
        });
      }
      const steps = Math.max(1, Math.min(6, Math.ceil(dt / 0.016)));
      const subDt = dt / steps;
      for (const rover of this.rovers.values()) {
        for (let i = 0; i < steps; i++) {
          if (rover.drive === "mecanum") {
            const fl = hw.motor(rover.flMotor);
            const fr = hw.motor(rover.frMotor);
            const rl = hw.motor(rover.rlMotor);
            const rr = hw.motor(rover.rrMotor);
            rover.pose = stepMecanumRover(rover.pose, fl, fr, rl, rr, subDt, rover.chassis, this.arena, obsList);
          } else {
            let l = hw.motor(rover.leftMotor);
            let r = hw.motor(rover.rightMotor);
            if (rover.leftInvert) l = -l;
            if (rover.rightInvert) r = -r;
            rover.pose = stepRover(rover.pose, l, r, subDt, rover.chassis, this.arena, obsList);
          }
        }
      }
      // Write back any dynamic bodies pushed by the rover + impart momentum velocity!
      for (const o of obsList) {
        if (!o.movable) continue;
        const b = this.bodies.get(o.id);
        if (!b) continue;
        const dx = o.x - b.x;
        const dz = o.z - b.z;
        if (Math.abs(dx) > 1e-4 || Math.abs(dz) > 1e-4) {
          b.x = o.x;
          b.z = o.z;
          b.vx += (dx / dt) * 0.45;
          b.vz += (dz / dt) * 0.45;
        }
      }
    }

    // 2. Substep 3D rigid-body physics for crisp stability
    const subSteps = Math.max(1, Math.min(6, Math.ceil(dt / 0.012)));
    const h = dt / subSteps;
    const halfW = this.arena.width * 0.5;
    const halfD = this.arena.depth * 0.5;
    const dynBodies = this.dynBodiesBuf;
    const collidables = this.collidableBuf;
    dynBodies.length = 0;
    collidables.length = 0;
    for (const b of this.bodies.values()) {
      if (b.mode === "none" || b.mode === "zone" || b.held) continue;
      collidables.push(b);
      if (b.mode === "dynamic") dynBodies.push(b);
    }
    const airDrag = Math.exp(-0.25 * h);
    const latDecay = Math.exp(-2.2 * h);
    const beltBlend = Math.min(1, 10 * h);

    for (let s = 0; s < subSteps; s++) {
      // 2a. Gravity, conveyor belts, integration, floor & perimeter wall bounds
      for (let di = 0; di < dynBodies.length; di++) {
        const b = dynBodies[di];
        if (b.held) continue;

        // Gravity
        b.vy += this.gravity * h;

        // Integrate position
        b.x += b.vx * h;
        b.y += b.vy * h;
        b.z += b.vz * h;

        const halfH = b.h * 0.5;
        const radX = b.w * 0.5;
        const radZ = b.d * 0.5;
        let grounded = false;

        // Check support on conveyor belts & side-wall collision with conveyor frame
        let onActiveConveyor = false;
        for (let ci = 0; ci < this.conveyors.length; ci++) {
          const cv = this.conveyors[ci];
          const topY = cv.y + cv.h * 0.5;
          const withinX = Math.abs(b.x - cv.x) <= cv.w * 0.5 + radX * 0.35;
          const withinZ = Math.abs(b.z - cv.z) <= cv.d * 0.5 + radZ * 0.35;
          if (withinX && withinZ && b.y - halfH <= topY + 0.5 && b.y - halfH >= topY - 2.4) {
            b.y = topY + halfH;
            if (b.vy < 0) b.vy = Math.abs(b.vy) > 45 ? -b.vy * b.restitution : 0;
            grounded = true;
            onActiveConveyor = true;
            // Realistic motorized conveyor traction: 10 tps (~9V L298N) = 1.0x cv.speed
            const rawMotor = cv.bind ? hw.motor(cv.bind) : 10;
            const motorScale = cv.bind ? Math.max(-2.4, Math.min(2.4, rawMotor / 10)) : 1;
            const beltSpd = running ? cv.speed * motorScale : 0;
            // Decompose velocity into along-belt (strong traction) & cross-belt (gentle lateral friction so diverters slide boxes cleanly!)
            const vAlong = b.vx * cv.dirX + b.vz * cv.dirZ;
            const latX = -cv.dirZ;
            const latZ = cv.dirX;
            const vLat = b.vx * latX + b.vz * latZ;
            const nextAlong = vAlong + (beltSpd - vAlong) * beltBlend;
            const nextLat = vLat * latDecay;
            b.vx = cv.dirX * nextAlong + latX * nextLat;
            b.vz = cv.dirZ * nextAlong + latZ * nextLat;
          } else if (b.y - halfH < topY - 2.4) {
            // Keep fallen packages beside the conveyor frame instead of clipping into it
            const penX = cv.w * 0.5 + radX - Math.abs(b.x - cv.x);
            const penZ = cv.d * 0.5 + radZ - Math.abs(b.z - cv.z);
            if (penX > 0 && penZ > 0) {
              if (penZ <= penX) {
                const sgn = b.z >= cv.z ? 1 : -1;
                b.z += sgn * penZ;
                if (b.vz * sgn < 0) b.vz = -b.vz * b.restitution;
              } else {
                const sgn = b.x >= cv.x ? 1 : -1;
                b.x += sgn * penX;
                if (b.vx * sgn < 0) b.vx = -b.vx * b.restitution;
              }
            }
          }
        }

        // Floor contact (y = 0)
        if (b.y - halfH <= 0) {
          b.y = halfH;
          if (b.vy < 0) {
            b.vy = Math.abs(b.vy) > 40 ? -b.vy * b.restitution : 0;
          }
          grounded = true;
        }

        // Horizontal surface friction when grounded off-belt (or light air drag)
        if (!onActiveConveyor) {
          const drag = grounded ? Math.exp(-b.friction * h) : airDrag;
          b.vx *= drag;
          b.vz *= drag;
          if (Math.abs(b.vx) < 0.05) b.vx = 0;
          if (Math.abs(b.vz) < 0.05) b.vz = 0;
        }

        // Perimeter walls
        if (this.arena.walls && this.arena.wallHeight > 0) {
          if (b.x - radX < -halfW) {
            b.x = -halfW + radX;
            if (b.vx < 0) b.vx = -b.vx * b.restitution;
          } else if (b.x + radX > halfW) {
            b.x = halfW - radX;
            if (b.vx > 0) b.vx = -b.vx * b.restitution;
          }
          if (b.z - radZ < -halfD) {
            b.z = -halfD + radZ;
            if (b.vz < 0) b.vz = -b.vz * b.restitution;
          } else if (b.z + radZ > halfD) {
            b.z = halfD - radZ;
            if (b.vz > 0) b.vz = -b.vz * b.restitution;
          }
        }
      }

      // 2b. Pairwise 3D collisions: check only pairs with at least one dynamic body (skips O(S²) static×static!)
      const nCol = collidables.length;
      for (let i = 0; i < nCol; i++) {
        const a = collidables[i];
        const aDyn = a.mode === "dynamic";
        for (let j = i + 1; j < nCol; j++) {
          const b = collidables[j];
          if (!aDyn && b.mode !== "dynamic") continue;
          this.resolvePair(a, b);
        }
      }
    }
  }

  private resolvePair(a: TsxBodyState, b: TsxBodyState): void {
    // Vertical overlap check first
    const dy = b.y - a.y;
    const sumH = (a.h + b.h) * 0.5;
    const penY = sumH - Math.abs(dy);
    if (penY <= 0) return;

    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const ahx = a.w * 0.5;
    const ahz = a.d * 0.5;
    const bhx = b.w * 0.5;
    const bhz = b.d * 0.5;

    let minPen = penY;
    let nx = 0;
    let ny = dy >= 0 ? 1 : -1;
    let nz = 0;

    // Fast path: axis-aligned AABB check when both bodies have ry === 0 (zero trig, zero allocations!)
    if (a.ry === 0 && b.ry === 0) {
      const penX = ahx + bhx - Math.abs(dx);
      if (penX <= 0) return;
      const penZ = ahz + bhz - Math.abs(dz);
      if (penZ <= 0) return;
      if (penX < minPen) {
        minPen = penX;
        nx = dx >= 0 ? 1 : -1;
        ny = 0;
        nz = 0;
      }
      if (penZ < minPen) {
        minPen = penZ;
        nx = 0;
        ny = 0;
        nz = dz >= 0 ? 1 : -1;
      }
    } else {
      // Broadphase bounding-radius reject before computing sin/cos for rotated OBBs
      const maxR = Math.max(ahx, ahz) + Math.max(bhx, bhz);
      const bound = maxR * 1.42;
      if (Math.abs(dx) > bound || Math.abs(dz) > bound) return;

      // Unrolled zero-allocation 2D OBB SAT in XZ plane (exact normals for angled paddles & walls)
      const cosA = Math.cos(a.ry);
      const sinA = Math.sin(a.ry);
      const ax1x = cosA, ax1z = -sinA;
      const ax2x = sinA, ax2z = cosA;
      const cosB = Math.cos(b.ry);
      const sinB = Math.sin(b.ry);
      const bx1x = cosB, bx1z = -sinB;
      const bx2x = sinB, bx2z = cosB;

      // Axis 1: A's local +X
      let rA = ahx;
      let rB = bhx * Math.abs(bx1x * ax1x + bx1z * ax1z) + bhz * Math.abs(bx2x * ax1x + bx2z * ax1z);
      let dist = dx * ax1x + dz * ax1z;
      let pen = rA + rB - Math.abs(dist);
      if (pen <= 0) return;
      if (pen < minPen) {
        minPen = pen;
        const sgn = dist >= 0 ? 1 : -1;
        nx = ax1x * sgn; ny = 0; nz = ax1z * sgn;
      }

      // Axis 2: A's local +Z
      rA = ahz;
      rB = bhx * Math.abs(bx1x * ax2x + bx1z * ax2z) + bhz * Math.abs(bx2x * ax2x + bx2z * ax2z);
      dist = dx * ax2x + dz * ax2z;
      pen = rA + rB - Math.abs(dist);
      if (pen <= 0) return;
      if (pen < minPen) {
        minPen = pen;
        const sgn = dist >= 0 ? 1 : -1;
        nx = ax2x * sgn; ny = 0; nz = ax2z * sgn;
      }

      // Axis 3: B's local +X
      rA = ahx * Math.abs(ax1x * bx1x + ax1z * bx1z) + ahz * Math.abs(ax2x * bx1x + ax2z * bx1z);
      rB = bhx;
      dist = dx * bx1x + dz * bx1z;
      pen = rA + rB - Math.abs(dist);
      if (pen <= 0) return;
      if (pen < minPen) {
        minPen = pen;
        const sgn = dist >= 0 ? 1 : -1;
        nx = bx1x * sgn; ny = 0; nz = bx1z * sgn;
      }

      // Axis 4: B's local +Z
      rA = ahx * Math.abs(ax1x * bx2x + ax1z * bx2z) + ahz * Math.abs(ax2x * bx2x + ax2z * bx2z);
      rB = bhz;
      dist = dx * bx2x + dz * bx2z;
      pen = rA + rB - Math.abs(dist);
      if (pen <= 0) return;
      if (pen < minPen) {
        minPen = pen;
        const sgn = dist >= 0 ? 1 : -1;
        nx = bx2x * sgn; ny = 0; nz = bx2z * sgn;
      }
    }
    const pen = minPen;

    const invA = a.mode === "dynamic" ? 1 / a.mass : 0;
    const invB = b.mode === "dynamic" ? 1 / b.mass : 0;
    const invSum = invA + invB;
    if (invSum <= 0) return;

    // Positional correction
    const corr = pen / invSum;
    a.x -= nx * corr * invA;
    a.y -= ny * corr * invA;
    a.z -= nz * corr * invA;
    b.x += nx * corr * invB;
    b.y += ny * corr * invB;
    b.z += nz * corr * invB;

    // Relative velocity along normal (including kinematic sweep velocity!)
    const rvx = b.vx - a.vx;
    const rvy = b.vy - a.vy;
    const rvz = b.vz - a.vz;
    const velAlongN = rvx * nx + rvy * ny + rvz * nz;
    if (velAlongN > 0) return;

    const e = Math.min(a.restitution, b.restitution);
    const jImp = (-(1 + e) * velAlongN) / invSum;
    a.vx -= nx * jImp * invA;
    a.vy -= ny * jImp * invA;
    a.vz -= nz * jImp * invA;
    b.vx += nx * jImp * invB;
    b.vy += ny * jImp * invB;
    b.vz += nz * jImp * invB;

    // Kinematic impulse boost when a servo paddle / barrier actively hits a dynamic object
    if (a.mode === "kinematic" && b.mode === "dynamic") {
      b.vx += a.vx * 0.35;
      b.vz += a.vz * 0.35;
    } else if (b.mode === "kinematic" && a.mode === "dynamic") {
      a.vx += b.vx * 0.35;
      a.vz += b.vz * 0.35;
    }
  }

  /** Cast a horizontal ray (or 3-ray ultrasonic cone) against walls and collidable TSX bodies at optional elevation `rayY`. */
  raycast(x: number, z: number, yawRad: number, maxCm = 400, halfConeRad = 0, rayY?: number): number {
    const rays = halfConeRad > 0 ? [yawRad, yawRad - halfConeRad * 0.7, yawRad + halfConeRad * 0.7] : [yawRad];
    let best = maxCm;
    const halfW = this.arena.width * 0.5;
    const halfD = this.arena.depth * 0.5;

    for (const ang of rays) {
      const dx = Math.cos(ang);
      const dz = Math.sin(ang);

      // Arena walls
      if (this.arena.walls && this.arena.wallHeight > 0) {
        if (Math.abs(dx) > 1e-6) {
          const tx1 = (-halfW - x) / dx;
          const tx2 = (halfW - x) / dx;
          if (tx1 > 0.2 && tx1 < best) best = tx1;
          if (tx2 > 0.2 && tx2 < best) best = tx2;
        }
        if (Math.abs(dz) > 1e-6) {
          const tz1 = (-halfD - z) / dz;
          const tz2 = (halfD - z) / dz;
          if (tz1 > 0.2 && tz1 < best) best = tz1;
          if (tz2 > 0.2 && tz2 < best) best = tz2;
        }
      }

      // All collidable TSX bodies intersecting `rayY` (when specified)
      for (const b of this.bodies.values()) {
        if (b.mode === "none" || b.mode === "zone" || b.held) continue;
        if (rayY !== undefined && (rayY < b.y - b.h * 0.5 - 2.0 || rayY > b.y + b.h * 0.5 + 2.0)) continue;
        if (b.shape === "cylinder" || b.shape === "sphere") {
          const r = b.w * 0.5;
          const fx = x - b.x;
          const fz = z - b.z;
          const proj = -(fx * dx + fz * dz);
          if (proj < 0) continue;
          const d2 = fx * fx + fz * fz - proj * proj;
          if (d2 >= r * r) continue;
          const tHit = proj - Math.sqrt(r * r - d2);
          if (tHit > 0.2 && tHit < best) best = tHit;
        } else {
          // Oriented box slab test in body's XZ frame
          const cos = Math.cos(-b.ry);
          const sin = Math.sin(-b.ry);
          const rx = x - b.x;
          const rz = z - b.z;
          const lx = rx * cos - rz * sin;
          const lz = rx * sin + rz * cos;
          const ldx = dx * cos - dz * sin;
          const ldz = dx * sin + dz * cos;
          const hx = b.w * 0.5;
          const hz = b.d * 0.5;
          let tmin = 0.2;
          let tmax = best;
          if (Math.abs(ldx) < 1e-6) {
            if (lx < -hx || lx > hx) continue;
          } else {
            let t1 = (-hx - lx) / ldx;
            let t2 = (hx - lx) / ldx;
            if (t1 > t2) [t1, t2] = [t2, t1];
            tmin = Math.max(tmin, t1);
            tmax = Math.min(tmax, t2);
          }
          if (Math.abs(ldz) < 1e-6) {
            if (lz < -hz || lz > hz) continue;
          } else {
            let t1 = (-hz - lz) / ldz;
            let t2 = (hz - lz) / ldz;
            if (t1 > t2) [t1, t2] = [t2, t1];
            tmin = Math.max(tmin, t1);
            tmax = Math.min(tmax, t2);
          }
          if (tmax >= tmin && tmin < best) best = tmin;
        }
      }
    }
    return best;
  }

  /** Evaluate an IR reflectance sensor at world `(x, z)` aiming along `yawRad`. */
  sampleIr(x: number, z: number, yawRad: number): boolean {
    if (this.arena.floor === "sumo") return isPointOnSumoEdge(x, z, this.arena);
    if (this.polyline.length >= 2) return isPointOnTrack(x, z, this.polyline, this.track.lineWidthCm, this.track.closed !== false);
    return this.raycast(x, z, yawRad, 22, 0) < 16;
  }
}

/**
 * Patch or insert a `<Track ... />` element inside a `scene.tsx` source string,
 * optionally snapping the first `<Rover>` start pose onto the track's start point.
 */
export function patchTrackInTsxCode(
  code: string,
  track: {
    preset: RobotTrackPreset;
    lineWidth?: number;
    points?: [number, number][];
    closed?: boolean;
    smooth?: boolean;
  },
  snapRover?: { x: number; z: number; yawDeg: number },
): string {
  const lw = Math.round(Math.max(1.5, Math.min(12, track.lineWidth ?? 4.2)) * 10) / 10;
  const attrs: string[] = [`preset="${track.preset}"`, `lineWidth={${lw}}`];
  if (track.closed === false) attrs.push("closed={false}");
  if (track.smooth === false) attrs.push("smooth={false}");

  let tag: string;
  if (track.preset === "custom" && track.points && track.points.length >= 2) {
    const chunks: string[] = [];
    for (let i = 0; i < track.points.length; i += 5) {
      const slice = track.points
        .slice(i, i + 5)
        .map(([x, z]) => `[${Math.round(x * 10) / 10}, ${Math.round(z * 10) / 10}]`)
        .join(", ");
      chunks.push(`          ${slice},`);
    }
    tag = `<Track\n        ${attrs.join(" ")}\n        points={[\n${chunks.join("\n")}\n        ]}\n      />`;
  } else {
    tag = `<Track ${attrs.join(" ")} />`;
  }

  let out = code;
  if (/<Track\b[\s\S]*?\/>/.test(out)) {
    out = out.replace(/<Track\b[\s\S]*?\/>/, tag);
  } else {
    // Ensure Track is imported from "lioslab/3d"
    const importRe = /(import\s*\{)([^}]*)(\}\s*from\s*["']lioslab\/3d["'])/;
    if (importRe.test(out)) {
      out = out.replace(importRe, (full, pre: string, body: string, post: string) =>
        /\bTrack\b/.test(body) ? full : `${pre}${body.trimEnd()}, Track ${post}`,
      );
    }
    // Insert right after the opening <Arena ...> tag
    if (/<Arena\b[^>]*>/.test(out)) {
      out = out.replace(/(<Arena\b[^>]*>)/, `$1\n      ${tag}`);
    }
  }

  if (snapRover) {
    const rx = Math.round(snapRover.x * 10) / 10;
    const rz = Math.round(snapRover.z * 10) / 10;
    const ry = Math.round(snapRover.yawDeg);
    out = out.replace(/<Rover\b([^>]*)>/, (full, inner: string) => {
      let next = inner;
      if (/\bpos=\{[^}]*\}/.test(next)) next = next.replace(/\bpos=\{[^}]*\}/, `pos={[${rx}, ${rz}]}`);
      else next = ` pos={[${rx}, ${rz}]}${next}`;
      if (/\byaw=\{[^}]*\}/.test(next)) next = next.replace(/\byaw=\{[^}]*\}/, `yaw={${ry}}`);
      else next = `${next} yaw={${ry}}`;
      return `<Rover${next}>`;
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// 5. Built-in Unified TSX Scene Presets (`defaultRobotScene`, `normalizeRobotScene`)
// ---------------------------------------------------------------------------

export interface TsxSceneTemplate {
  id: RobotPresetKind;
  label: string;
  description: string;
  code: string;
}

const ROVER_HARDWARE_DECK = (color: string, extraFront: string) => `        {/* Double-deck carbon chassis + 4 hexagonal brass standoffs */}
        <Box pos={[0, 4.05, 0]} size={[19, 0.55, 11.8]} color="#181d25" physics="none" />
        <Box pos={[9.65, 4.1, 0]} size={[0.85, 0.85, 12.2]} color="${color}" physics="none" />
        <Box pos={[-0.5, 7.6, 0]} size={[16, 0.4, 10.6]} color="#222936" physics="none" />
        <Standoff pos={[-6.4, 5.9, -4.1]} height={3.15} />
        <Standoff pos={[-6.4, 5.9, 4.1]} height={3.15} />
        <Standoff pos={[5.4, 5.9, -4.1]} height={3.15} />
        <Standoff pos={[5.4, 5.9, 4.1]} height={3.15} />

        {/* Real 3D Electronics wired to the 2D bench */}
        <ArduinoUno pos={[-1.4, 7.85, 0]} />
        <L298N pos={[-4.3, 4.35, 0]} scale={0.92} />
        <BatteryPack pos={[2.0, 4.35, 0]} scale={0.82} />
        <JumperWire from={[-0.8, 8.6, -2.3]} to={[-3.8, 5.3, -1.2]} color="#ef4444" />
        <JumperWire from={[0.4, 8.6, -2.3]} to={[-3.2, 5.3, 0.8]} color="#f59e0b" />
        <JumperWire from={[1.4, 8.6, -2.3]} to={[7.2, 8.5, -0.4]} color="#22d3ee" />

        {/* Yellow TT Gearmotors + 12-lug treaded rubber wheels */}
        <TTWheel bind="motor_l" pos={[2.6, 3.4, -7.2]} side="left" radius={3.4} color="${color}" />
        <TTWheel bind="motor_r" pos={[2.6, 3.4, 7.2]} side="right" radius={3.4} color="${color}" />
${extraFront}`;

export const TSX_SCENE_TEMPLATES: readonly TsxSceneTemplate[] = [
  {
    id: "obstacle",
    label: "Obstacle-Avoiding Rover",
    description: "2WD rover with Arduino Uno, L298N, yellow TT wheels, HC-SR04 sonar & pushable crates.",
    code: `import {
  Arena, Rover, Box, Cylinder, ArduinoUno, L298N, BatteryPack,
  Standoff, TTWheel, HCSR04, LED, JumperWire
} from "lioslab/3d";

export default function ObstacleArena() {
  return (
    <Arena floor="grid" size={[240, 180]} wallHeight={18} camera="orbit">
      <Rover id="rover" pos={[-65, 10]} yaw={0} left="motor_l" right="motor_r" length={19} width={15} wheelRadius={3.4} wheelBase={14}>
${ROVER_HARDWARE_DECK("#22d3ee", `        <HCSR04 bind="sonar1" pos={[7.6, 9.2, 0]} beam />
        <LED bind="led1" pos={[9.7, 4.5, -4.2]} color="#fef08a" />
        <LED bind="led1" pos={[9.7, 4.5, 4.2]} color="#fef08a" />`)}
      </Rover>

      {/* Static obstacles & pushable dynamic crates */}
      <Box id="box-1" pos={[5, 9, 10]} size={[22, 18, 22]} color="#f97316" physics="static" />
      <Cylinder id="cyl-1" pos={[55, 10, -38]} radius={10} height={20} color="#3b82f6" physics="static" />
      <Box id="box-2" pos={[-18, 8, -48]} size={[30, 16, 14]} color="#a855f7" physics="static" />
      <Cylinder id="cyl-2" pos={[48, 9, 45]} radius={9} height={18} color="#10b981" physics="static" />
      <Box id="crate-1" pos={[-22, 5, 34]} size={[10, 10, 10]} color="#f59e0b" physics="dynamic" mass={1.1} />
    </Arena>
  );
}
`,
  },
  {
    id: "line",
    label: "Line Follower Track",
    description: "Interactive Track & Lap Studio panel (DrawTool, preset/width/loop controls, live lap counter) + 3x IR sensors.",
    code: `import {
  Arena, Track, Rover, Box, ArduinoUno, L298N, BatteryPack,
  Standoff, TTWheel, IRSensor, JumperWire,
  Panel, Stat, Select, Slider, Toggle, DrawTool, Button,
  useState, useFrame
} from "lioslab/3d";

const TARGET_LAPS = 3;

export default function LineFollowerArena() {
  const [preset, setPreset] = useState("circuit");
  const [points, setPoints] = useState([]);
  const [lineWidth, setLineWidth] = useState(4.2);
  const [closed, setClosed] = useState(true);
  const [smooth, setSmooth] = useState(true);
  const [drawing, setDrawing] = useState(false);

  // Explicit lap counter defined right here in scene.tsx!
  const [laps, setLaps] = useState(0);
  const [lapClock, setLapClock] = useState(0);
  const [bestSec, setBestSec] = useState(null);
  const [leftStart, setLeftStart] = useState(false);

  useFrame(({ dt, every, getRover }) => {
    const r = getRover("rover");
    if (!r) return;
    if (!every(0.15, "lap-tick")) return;
    const nextClock = lapClock + Math.max(dt, 0.15);
    setLapClock(nextClock);
    const dStart = Math.hypot(r.x - r.startX, r.z - r.startZ);
    if (dStart > 35 && !leftStart) setLeftStart(true);
    if (leftStart && dStart < 14 && nextClock > 2.5) {
      setLaps(laps + 1);
      if (bestSec === null || nextClock < bestSec) setBestSec(nextClock);
      setLapClock(0);
      setLeftStart(false);
    }
  });

  return (
    <Arena floor="mat" size={[260, 190]} walls={false} camera="orbit">
      <Track
        preset={preset}
        lineWidth={lineWidth}
        points={points}
        closed={closed}
        smooth={smooth}
      />

      <Rover id="rover" pos={[0, -58]} yaw={0} left="motor_l" right="motor_r" length={19} width={15} wheelRadius={3.4} wheelBase={14} speedScale={0.85}>
${ROVER_HARDWARE_DECK("#f59e0b", `        {/* Under-nose FC-51 IR reflectance modules with live trigger LEDs */}
        <IRSensor bind="ir_l" pos={[9.8, 1.2, -2.8]} />
        <IRSensor bind="ir_c" pos={[9.8, 1.2, 0]} />
        <IRSensor bind="ir_r" pos={[9.8, 1.2, 2.8]} />`)}
      </Rover>

      {/* Custom UI Panel declared directly in scene.tsx using lioslab/3d API */}
      <Panel id="track-studio" title="Track & Lap Studio" pos="top-right">
        <Stat label="Circuit Lap" value={laps >= TARGET_LAPS ? "DONE (" + laps + "/" + TARGET_LAPS + ")" : (laps + 1) + " / " + TARGET_LAPS} accent={laps >= TARGET_LAPS} />
        <Stat label="Lap Time" value={lapClock.toFixed(1) + " s"} />
        <Stat label="Best Lap" value={bestSec !== null ? bestSec.toFixed(1) + " s" : "—"} />
        <Select
          label="Track"
          value={preset}
          options={["circuit", "oval", "figure8", "slalom", "custom"]}
          onChange={(v) => setPreset(v)}
        />
        <Slider label="Tape" value={lineWidth} min={2} max={8} step={0.2} unit="cm" onChange={setLineWidth} />
        <Toggle label="Closed Loop" value={closed} onChange={setClosed} />
        <Toggle label="Smooth Curve" value={smooth} onChange={setSmooth} />
        <DrawTool
          label="Draw Track"
          active={drawing}
          closed={closed}
          simplify={smooth ? 2.5 : 3.2}
          color="#10b981"
          hint="Drag on the white mat to draw your own track"
          onToggle={setDrawing}
          onStroke={(pts) => {
            setPoints(pts);
            setPreset("custom");
            setDrawing(false);
          }}
        />
        <Button
          label="Reset Laps"
          onClick={() => {
            setLaps(0);
            setLapClock(0);
            setBestSec(null);
            setLeftStart(false);
          }}
        />
      </Panel>
    </Arena>
  );
}
`,
  },
  {
    id: "vision-cam",
    label: "ESP32-CAM Vision Line Follower",
    description: "Virtual 3D Camera mounted on rover nose streaming live rendered JPEG to ESP32-CAM / OV2640 + live pixel vision HUD.",
    code: `import {
  Arena, Track, Rover, Box, ArduinoUno, L298N, BatteryPack,
  Standoff, TTWheel, IRSensor, JumperWire, Camera,
  Panel, Stat, DrawTool, CameraPreview,
  useState, useFrame
} from "lioslab/3d";

export default function EspCamVisionRover() {
  const [preset, setPreset] = useState("circuit");
  const [points, setPoints] = useState([]);
  const [drawing, setDrawing] = useState(false);
  const [visionStatus, setVisionStatus] = useState("Waiting for frame…");

  useFrame(({ every, getCameraFrame }) => {
    if (!every(0.15, "cam-vision")) return;
    const frame = getCameraFrame("esp_cam");
    if (!frame) return;
    // Sample dark tape centroid at 74% down the camera image
    const hit = frame.lineCentroid(0.74, 0.38);
    if (!hit) {
      setVisionStatus("Line lost");
    } else {
      const pct = Math.round(hit.offset * 100);
      const dir = pct < -12 ? "LEFT" : pct > 12 ? "RIGHT" : "CENTER";
      setVisionStatus(dir + " (" + (pct >= 0 ? "+" : "") + pct + "%)");
    }
  });

  return (
    <Arena floor="mat" size={[260, 190]} walls={false} camera="orbit">
      <Track preset={preset} lineWidth={4.5} points={points} />

      <Rover id="rover" pos={[0, -58]} yaw={0} left="motor_l" right="motor_r" length={19} width={15} wheelRadius={3.4} wheelBase={14} speedScale={0.85}>
${ROVER_HARDWARE_DECK("#38bdf8", `        {/* Virtual 3D OV2640 / ESP32-CAM tilted -28° down at the track; streams live JPEG to bind="cam-ov2640" */}
        <Camera id="esp_cam" bind="cam-ov2640" pos={[9.6, 8.8, 0]} rot={[0, 0, -28]} fov={70} width={160} height={120} fps={10} />
        <IRSensor bind="ir_l" pos={[9.8, 1.2, -2.8]} />
        <IRSensor bind="ir_c" pos={[9.8, 1.2, 0]} />
        <IRSensor bind="ir_r" pos={[9.8, 1.2, 2.8]} />`)}
      </Rover>

      <Panel id="cam-hud" title="ESP32-CAM Vision" pos="top-right">
        <CameraPreview camera="esp_cam" label="OV2640 Live Frame (160×120)" width={176} height={132} />
        <Stat label="Line Centroid" value={visionStatus} accent />
        <DrawTool
          label="Draw Track"
          active={drawing}
          color="#38bdf8"
          hint="Drag on mat to draw a custom track for the camera"
          onToggle={setDrawing}
          onStroke={(pts) => {
            setPoints(pts);
            setPreset("custom");
            setDrawing(false);
          }}
        />
      </Panel>
    </Arena>
  );
}
`,
  },
  {
    id: "sumo",
    label: "Sumo Dohyo Ring",
    description: "Circular black Sumo ring with white tawara edge sensors, ultrasonic target lock & pushable opponents.",
    code: `import {
  Arena, Rover, Box, Cylinder, ArduinoUno, L298N, BatteryPack,
  Standoff, TTWheel, HCSR04, IRSensor, JumperWire
} from "lioslab/3d";

export default function SumoDohyo() {
  return (
    <Arena floor="sumo" size={[200, 200]} walls={false} camera="orbit">
      <Rover id="sumo-bot" pos={[-40, 0]} yaw={0} left="motor_l" right="motor_r" length={19} width={15} wheelRadius={3.4} wheelBase={14}>
${ROVER_HARDWARE_DECK("#f43f5e", `        <HCSR04 bind="sonar1" pos={[7.6, 9.2, 0]} beam />
        <IRSensor bind="ir_l" pos={[9.8, 1.2, -3.0]} />
        <IRSensor bind="ir_r" pos={[9.8, 1.2, 3.0]} />`)}
      </Rover>

      {/* Pushable opponent bots with real rigid-body momentum */}
      <Cylinder id="opponent-1" pos={[32, 7, 6]} radius={10} height={14} color="#f59e0b" physics="dynamic" mass={1.5} friction={3.5} />
      <Cylinder id="puck-1" pos={[10, 5, -28]} radius={7} height={10} color="#38bdf8" physics="dynamic" mass={0.9} friction={3.0} />
    </Arena>
  );
}
`,
  },
  {
    id: "maze",
    label: "Micromouse Maze",
    description: "Labyrinth corridor walls, green escape goal zone & ultrasonic wall-following rover.",
    code: `import {
  Arena, Rover, Box, ArduinoUno, L298N, BatteryPack,
  Standoff, TTWheel, HCSR04, JumperWire
} from "lioslab/3d";

export default function MicromouseMaze() {
  return (
    <Arena floor="grid" size={[240, 200]} wallHeight={16} camera="orbit">
      <Rover id="mouse" pos={[-88, -68]} yaw={0} left="motor_l" right="motor_r" length={16} width={13} wheelRadius={3.2} wheelBase={12} speedScale={0.95}>
${ROVER_HARDWARE_DECK("#10b981", `        <HCSR04 bind="sonar1" pos={[7.6, 9.2, 0]} beam />`)}
      </Rover>

      {/* Labyrinth walls */}
      <Box id="w1" pos={[-56, 8, -22]} size={[5, 16, 108]} color="#334155" physics="static" />
      <Box id="w2" pos={[-4, 8, 26]} size={[5, 16, 110]} color="#334155" physics="static" />
      <Box id="w3" pos={[50, 8, -26]} size={[5, 16, 108]} color="#334155" physics="static" />
      <Box id="w4" pos={[-30, 8, 32]} size={[52, 16, 5]} color="#475569" physics="static" />
      <Box id="w5" pos={[24, 8, -24]} size={[52, 16, 5]} color="#475569" physics="static" />
      <Box id="w6" pos={[82, 8, 22]} size={[58, 16, 5]} color="#475569" physics="static" />

      {/* Finish zone */}
      <Box id="goal" pos={[86, 0.25, 66]} size={[34, 0.5, 34]} color="#22c55e" physics="zone" />
    </Arena>
  );
}
`,
  },
  {
    id: "arm",
    label: "4-DOF Pick-and-Place Arm",
    description: "Desktop 4-DOF arm built from 4 real SG90 servos, spring joints, physical Gripper & pickup cubes.",
    code: `import {
  Arena, Group, Box, Cylinder, ArduinoUno, SG90, Gripper, JumperWire, Standoff
} from "lioslab/3d";

export default function FourDofArm() {
  return (
    <Arena floor="wood" size={[96, 96]} walls={false} gravity={-980} camera="orbit">
      {/* Weighted desktop pedestal + side Arduino Uno controller */}
      <Cylinder id="base" pos={[0, 1.1, 0]} radius={9.2} height={2.2} color="#1a2029" physics="static" />
      <Box id="mcu-tray" pos={[-14, 0.3, 0]} size={[8.4, 0.6, 6.8]} color="#1a2029" physics="static" />
      <ArduinoUno pos={[-14, 0.62, 0]} />
      <JumperWire from={[-12.5, 1.4, -2.3]} to={[-7.5, 1.6, -1.2]} color="#f59e0b" arch={2.0} />
      <JumperWire from={[-11.8, 1.4, -2.3]} to={[-7.5, 1.6, 0.0]} color="#ef4444" arch={2.2} />
      <JumperWire from={[-11.1, 1.4, -2.3]} to={[-7.5, 1.6, 1.2]} color="#22d3ee" arch={2.0} />

      {/* Base Yaw SG90 -> Shoulder SG90 -> Elbow SG90 -> Physical Gripper */}
      <SG90 id="j-base" bind="servo_base" pos={[0, 2.6, 0]} axis="y" min={-90} max={90} spring={{ stiffness: 160, damping: 18 }}>
        <Cylinder pos={[0, 3.2, 0]} radius={3.6} height={6.4} color="#232a36" physics="none" />
        <SG90 id="j-shoulder" bind="servo_sh" pos={[0, 6.6, 0]} axis="z" min={0} max={165} spring={{ stiffness: 150, damping: 18 }}>
          <Box pos={[8, 0, -1.5]} size={[16, 2.0, 0.65]} color="#232a36" physics="none" />
          <Box pos={[8, 0, 1.5]} size={[16, 2.0, 0.65]} color="#232a36" physics="none" />
          <Box pos={[8, 0, 0]} size={[11, 0.8, 2.4]} color="#38bdf8" physics="none" />
          <SG90 id="j-elbow" bind="servo_el" pos={[16, 0, 0]} axis="z" min={-90} max={90} spring={{ stiffness: 160, damping: 18 }}>
            <Box pos={[7, 0, -1.0]} size={[14, 1.65, 0.55]} color="#38bdf8" physics="none" />
            <Box pos={[7, 0, 1.0]} size={[14, 1.65, 0.55]} color="#38bdf8" physics="none" />
            <Gripper id="claw" bind="servo_grip" pos={[14.5, 0, 0]} radius={8.5} />
          </SG90>
        </SG90>
      </SG90>

      {/* Pickup dynamic cubes (fall with gravity when released!) & drop zone */}
      <Box id="cube-1" pos={[18, 2.1, 12]} size={[4.2, 4.2, 4.2]} color="#ef4444" physics="dynamic" pickup mass={0.5} />
      <Box id="cube-2" pos={[21, 2.1, -4]} size={[4.2, 4.2, 4.2]} color="#22c55e" physics="dynamic" pickup mass={0.5} />
      <Box id="cube-3" pos={[14, 2.1, -15]} size={[4.2, 4.2, 4.2]} color="#f59e0b" physics="dynamic" pickup mass={0.5} />
      <Box id="drop-zone" pos={[-16, 0.2, 14]} size={[14, 0.4, 14]} color="#38bdf8" physics="zone" />
    </Arena>
  );
}
`,
  },
  {
    id: "desk",
    label: "Desk Companion (OLED)",
    description: "Pan-tilt SG90 companion robot with live OLED face, HC-SR04 & interactive physics blocks.",
    code: `import {
  Arena, Group, Box, Cylinder, ArduinoUno, SG90, HCSR04, OLED, RGBLed,
  useFrame
} from "lioslab/3d";

export default function DeskCompanion() {
  useFrame(({ every, getBody, applyImpulse }) => {
    if (every(3.2, "hop")) {
      const b = getBody("fidget-cube");
      if (b && b.y < 5) applyImpulse("fidget-cube", 0, 140, 0);
    }
  });

  return (
    <Arena floor="wood" size={[100, 100]} walls={false} gravity={-980} camera="orbit">
      <Cylinder id="base" pos={[0, 1.6, 0]} radius={8.2} height={3.2} color="#181d25" physics="static" />
      <ArduinoUno pos={[-13.5, 0.3, 0]} />
      <RGBLed bind="rgb1" pos={[0, 3.6, 6.2]} />

      <SG90 bind="servo_pan" pos={[0, 4.6, 0]} axis="y" min={-85} max={85} spring={{ stiffness: 150, damping: 15 }}>
        <Cylinder pos={[0, 3.2, 0]} radius={2.2} height={5.2} color="#26303d" physics="none" />
        <SG90 bind="servo_tilt" pos={[0, 6.4, 0]} axis="z" min={-35} max={40} spring={{ stiffness: 160, damping: 16 }}>
          <Group pos={[0.8, 3.2, 0]}>
            <Box pos={[0, 0, 0]} size={[7.6, 7.2, 11.4]} color="#222a36" physics="none" />
            <OLED bind="oled1" pos={[4.0, 0.5, 0]} size={[8.6, 4.4]} />
            <HCSR04 bind="sonar1" pos={[4.0, -2.5, 0]} scale={0.72} beam />
          </Group>
        </SG90>
      </SG90>

      <Box id="hand-block" pos={[26, 4.5, 0]} size={[7, 9, 7]} color="#f59e0b" physics="dynamic" mass={1} />
      <Box id="fidget-cube" pos={[18, 12, 18]} size={[5, 5, 5]} color="#4fd1a5" physics="dynamic" mass={0.6} restitution={0.45} />
    </Arena>
  );
}
`,
  },
  {
    id: "conveyor",
    label: "Smart Conveyor Sorter",
    description: "HC-SR04 size-based sorting: LARGE crates (~6 cm) divert to Green Bin, SMALL crates (~11 cm) pass straight to Blue Bin.",
    code: `import {
  Arena, Box, Conveyor, ArduinoUno, L298N, SG90, HCSR04, OLED,
  useFrame
} from "lioslab/3d";

export default function ConveyorSorter() {
  useFrame(({ every, spawn, remove, listBodies }) => {
    const pkgs = listBodies().filter((b) => b.id.startsWith("pkg-"));
    // Keep up to 9 packages visible (including landed ones in the bins), recycling the oldest
    if (pkgs.length > 8) {
      const oldest = pkgs.find((b) => b.y < 6 || b.x > 64 || b.z < -22);
      if (oldest) remove(oldest.id);
    }
    if (every(2.8, "drop") && pkgs.length < 9) {
      // LARGE crates (13.5 cm wide -> sonar ~6 cm) divert to Green Bin;
      // SMALL crates (4.5 cm wide -> sonar ~11 cm) pass straight to Blue Bin.
      const isLarge = Math.random() < 0.5;
      const c = isLarge
        ? (Math.random() < 0.5 ? "#10b981" : "#22c55e")
        : (Math.random() < 0.5 ? "#38bdf8" : "#60a5fa");
      spawn({
        id: (isLarge ? "pkg-lg-" : "pkg-sm-") + Math.floor(Math.random() * 9999),
        shape: "box",
        pos: [-50, isLarge ? 13.5 : 11.2, 0],
        size: isLarge ? [10, 9.5, 13.5] : [5.5, 5.0, 4.5],
        color: c,
        physics: "dynamic",
        mass: isLarge ? 1.2 : 0.5,
        friction: 3.2,
        restitution: 0.12,
      });
    }
  });

  return (
    <Arena floor="grid" size={[175, 120]} wallHeight={10} gravity={-980} camera="orbit">
      {/* Motorized Conveyor Belt (10 tps DC motor = 26 cm/s) */}
      <Conveyor id="belt" pos={[0, 4, 0]} size={[116, 8, 22]} speed={26} dir={[1, 0]} bind="motor1" />

      {/* Control console beside the belt with Arduino Uno, L298N & OLED */}
      <Box id="console" pos={[-34, 3, 24]} size={[24, 6, 14]} color="#181d25" physics="static" />
      <ArduinoUno pos={[-38, 6.2, 24]} />
      <L298N pos={[-27, 6.2, 24]} />
      <OLED bind="oled1" pos={[-10, 11, 20]} rot={[0, -90, 0]} size={[10, 5.2]} />

      {/* HC-SR04 mounted at belt height aiming across (-Z) at x=0: LARGE ~6 cm, SMALL ~11 cm, empty ~73 cm */}
      <Box id="sensor-post" pos={[0, 7, 16]} size={[4, 14, 4]} color="#334155" physics="static" />
      <HCSR04 bind="sonar1" pos={[0, 10.2, 13.0]} rot={[0, 90, 0]} beam />

      {/* SG90 Diverter Gate: servo 10° = parked flat along +Z rail (-86°); servo 150° = diagonal ramp (-36°) pushing LARGE crates into Sort Bin */}
      <Box id="div-post" pos={[14, 7, 15]} size={[4.5, 14, 4.5]} color="#334155" physics="static" />
      <SG90
        id="diverter"
        bind="servo1"
        pos={[14, 11.0, 11.8]}
        axis="y"
        min={-90}
        max={-28}
        spring={{ stiffness: 220, damping: 18 }}
      >
        <Box id="paddle" pos={[0, 0, -13]} size={[2.0, 5.5, 26]} color="#4fd1a5" physics="kinematic" />
      </SG90>

      {/* Sorting destination bins (green = LARGE Diverted Sort Bin, blue = SMALL Straight Pass Bin) */}
      <Box id="bin-sorted" pos={[28, 0.2, -28]} size={[30, 0.4, 24]} color="#10b981" physics="zone" />
      <Box id="bin-straight" pos={[70, 0.2, 0]} size={[22, 0.4, 26]} color="#38bdf8" physics="zone" />

      {/* Starter LARGE package */}
      <Box id="pkg-lg-1" pos={[-48, 13.5, 0]} size={[10, 9.5, 13.5]} color="#10b981" physics="dynamic" mass={1.2} friction={3.2} />
    </Arena>
  );
}
`,
  },
  {
    id: "espcam-conveyor",
    label: "ESP32-CAM Color Sorter Conveyor",
    description: "Overhead ESP32-CAM (OV2640) reading live 3D crate colors (RED/GREEN/BLUE) + live Camera Vision Panel & dual-gate diverters.",
    code: `import {
  Arena, Box, Conveyor, Light, L298N, SG90, Camera,
  Panel, CameraPreview, Stat, Toggle, Button,
  useState, useFrame
} from "lioslab/3d";

const PALETTE = {
  red: "#ef4444",
  green: "#22c55e",
  blue: "#3b82f6",
};

export default function EspCamColorConveyor() {
  const [autoDrop, setAutoDrop] = useState(true);
  const [manualColor, setManualColor] = useState("");
  const [detected, setDetected] = useState("Scanning…");
  const [rgbText, setRgbText] = useState("—");
  const [redCount, setRedCount] = useState(0);
  const [greenCount, setGreenCount] = useState(0);
  const [blueCount, setBlueCount] = useState(0);
  const [lastSeen, setLastSeen] = useState("");

  useFrame(({ every, spawn, remove, listBodies, getCameraFrame }) => {
    const pkgs = listBodies().filter((b) => b.id.startsWith("crate-"));
    if (pkgs.length > 9) {
      const oldest = pkgs.find((b) => b.y < 6 || b.x > 74 || b.z < -22);
      if (oldest) remove(oldest.id);
    }

    const dropCrate = (kind) => {
      spawn({
        id: "crate-" + kind + "-" + Math.floor(Math.random() * 9999),
        shape: "box",
        pos: [-62, 12.2, 0],
        size: [9, 7, 9],
        color: PALETTE[kind],
        physics: "dynamic",
        mass: 0.9,
        friction: 3.2,
        restitution: 0.12,
      });
    };

    if (manualColor) {
      dropCrate(manualColor);
      setManualColor("");
    } else if (autoDrop && every(3.2, "drop-crate") && pkgs.length < 10) {
      const kinds = ["red", "green", "blue"];
      dropCrate(kinds[Math.floor(Math.random() * kinds.length)]);
    }

    // Live color classification readout from the rendered 3D OV2640 camera frame
    if (every(0.15, "cam-ui")) {
      const frame = getCameraFrame("esp_cam");
      if (!frame) return;
      let sr = 0, sg = 0, sb = 0, sc = 0;
      for (const nx of [0.44, 0.5, 0.56]) {
        for (const ny of [0.44, 0.5, 0.56]) {
          const [r, g, b] = frame.rgbAt(nx, ny);
          sr += r; sg += g; sb += b; sc++;
        }
      }
      const r = Math.round(sr / sc);
      const g = Math.round(sg / sc);
      const b = Math.round(sb / sc);
      setRgbText("rgb(" + r + ", " + g + ", " + b + ")");

      let col = "";
      if (r >= 75 && r > g + 28 && r > b + 28) col = "RED";
      else if (g >= 70 && g > r + 22 && g > b + 18) col = "GREEN";
      else if (b >= 75 && b > r + 25 && b > g + 15) col = "BLUE";

      if (col) {
        setDetected(col + (col === "RED" ? " → Gate 1" : col === "GREEN" ? " → Gate 2" : " → Pass"));
        if (col !== lastSeen) {
          if (col === "RED") setRedCount(redCount + 1);
          else if (col === "GREEN") setGreenCount(greenCount + 1);
          else if (col === "BLUE") setBlueCount(blueCount + 1);
          setLastSeen(col);
        }
      } else {
        setDetected("Scanning…");
        if (lastSeen) setLastSeen("");
      }
    }
  });

  return (
    <Arena floor="grid" size={[210, 130]} wallHeight={10} gravity={-980} camera="orbit">
      {/* Motorized Conveyor Belt */}
      <Conveyor id="belt" pos={[0, 4, 0]} size={[144, 8, 22]} speed={24} dir={[1, 0]} bind="motor1" />

      {/* Overhead ESP32-CAM Inspection Gantry at x = -24 */}
      <Box id="cam-post-l" pos={[-24, 14, 14]} size={[3, 28, 3]} color="#334155" physics="static" />
      <Box id="cam-post-r" pos={[-24, 14, -14]} size={[3, 28, 3]} color="#334155" physics="static" />
      <Box id="cam-arch" pos={[-24, 27.5, 0]} size={[4, 2.5, 31]} color="#1e293b" physics="static" />
      <Light kind="point" pos={[-24, 22, 2]} color="#ffffff" intensity={3.2} />
      <Camera id="esp_cam" bind="cam-ov2640" pos={[-24, 25.5, 0]} rot={[0, 0, -90]} fov={46} width={160} height={120} fps={10} />

      {/* Control console with L298N driver */}
      <Box id="console" pos={[-46, 3, 24]} size={[22, 6, 14]} color="#181d25" physics="static" />
      <L298N pos={[-46, 6.2, 24]} />

      {/* Gate 1: RED Diverter (servo1 -> IO13) */}
      <Box id="div-post-1" pos={[6, 7, 15]} size={[4.5, 14, 4.5]} color="#334155" physics="static" />
      <SG90 id="diverter-red" bind="servo1" pos={[6, 11.0, 11.8]} axis="y" min={-90} max={-28} spring={{ stiffness: 220, damping: 18 }}>
        <Box id="paddle-red" pos={[0, 0, -13]} size={[2.0, 5.5, 26]} color="#ef4444" physics="kinematic" />
      </SG90>

      {/* Gate 2: GREEN Diverter (servo2 -> IO16) */}
      <Box id="div-post-2" pos={[40, 7, 15]} size={[4.5, 14, 4.5]} color="#334155" physics="static" />
      <SG90 id="diverter-green" bind="servo2" pos={[40, 11.0, 11.8]} axis="y" min={-90} max={-28} spring={{ stiffness: 220, damping: 18 }}>
        <Box id="paddle-green" pos={[0, 0, -13]} size={[2.0, 5.5, 26]} color="#22c55e" physics="kinematic" />
      </SG90>

      {/* Color-coded destination bins */}
      <Box id="bin-red" pos={[18, 0.2, -30]} size={[28, 0.4, 24]} color="#ef4444" physics="zone" />
      <Box id="bin-green" pos={[52, 0.2, -30]} size={[28, 0.4, 24]} color="#22c55e" physics="zone" />
      <Box id="bin-blue" pos={[84, 0.2, 0]} size={[24, 0.4, 26]} color="#3b82f6" physics="zone" />

      {/* Starter RED crate */}
      <Box id="crate-red-1" pos={[-60, 12.2, 0]} size={[9, 7, 9]} color="#ef4444" physics="dynamic" mass={0.9} friction={3.2} />

      {/* Live ESP32-CAM Camera Result & Control Panel */}
      <Panel id="cam-result" title="ESP32-CAM Vision" pos="top-right">
        <CameraPreview camera="esp_cam" label="OV2640 Live Frame (160×120)" width={184} height={138} />
        <Stat label="Detected" value={detected} accent={detected !== "Scanning…"} />
        <Stat label="Center RGB" value={rgbText} />
        <Stat label="Sorted" value={"R:" + redCount + "  G:" + greenCount + "  B:" + blueCount} />
        <Toggle label="Auto Drop" value={autoDrop} onChange={setAutoDrop} />
        <Button label="+ Drop Red" variant="danger" onClick={() => setManualColor("red")} />
        <Button label="+ Drop Green" variant="primary" onClick={() => setManualColor("green")} />
        <Button label="+ Drop Blue" onClick={() => setManualColor("blue")} />
      </Panel>
    </Arena>
  );
}
`,
  },
  {
    id: "parking-gate",
    label: "Smart Parking Gate",
    description: "SG90 spring-damped barrier, HC-SR04 car detector, live OLED sign & rolling physics car.",
    code: `import {
  Arena, Box, ArduinoUno, SG90, HCSR04, OLED, LED,
  useHardware, useFrame
} from "lioslab/3d";

export default function SmartParkingGate() {
  const hw = useHardware();

  useFrame(({ dt, getBody, setPos, setVel }) => {
    const car = getBody("car");
    if (!car) return;
    const gateOpen = hw.servo("servo1").deg > 65;
    if (car.x < -14 || gateOpen) {
      setVel("car", Math.min(34, car.vx + 42 * dt), car.vy, 0);
    } else if (car.x >= -14 && car.x < 4) {
      setVel("car", car.vx * 0.82, car.vy, 0);
    }
    if (car.x > 64) {
      setPos("car", -64, 4.2, 0);
      setVel("car", 18, 0, 0);
    }
  });

  return (
    <Arena floor="grid" size={[160, 110]} wallHeight={12} camera="orbit">
      <Box id="lane" pos={[0, 0.15, 0]} size={[148, 0.3, 24]} color="#1e293b" physics="zone" />
      <Box id="booth" pos={[-4, 5, 22]} size={[18, 10, 14]} color="#1f2937" physics="static" />
      <ArduinoUno pos={[-4, 10.2, 22]} />
      <OLED bind="oled1" pos={[-4, 15, 14.5]} rot={[0, -90, 0]} size={[10, 5.2]} />
      <LED bind="led1" pos={[3, 11.2, 16]} color="#22c55e" />

      <Box id="post" pos={[0, 7, 13.5]} size={[4.5, 14, 4.5]} color="#334155" physics="static" />
      <SG90 id="gate-servo" bind="servo1" pos={[0, 12.2, 11.2]} axis="x" min={0} max={90} spring={{ stiffness: 160, damping: 16 }}>
        <Box id="gate-bar" pos={[0, 0, -13]} size={[1.4, 1.4, 26]} color="#ef4444" physics="kinematic" />
      </SG90>

      <HCSR04 bind="sonar1" pos={[-3.2, 5.5, 13.5]} rot={[0, 180, 0]} beam />
      <Box id="car" pos={[-58, 4.2, 0]} size={[16, 8, 10]} color="#38bdf8" physics="dynamic" mass={2} friction={1.5} />
    </Arena>
  );
}
`,
  },
  {
    id: "mecanum",
    label: "4WD Mecanum Holonomic",
    description: "4-wheel omnidirectional Mecanum rover with sideways strafing & dynamic crates.",
    code: `import {
  Arena, Rover, Box, Cylinder, ArduinoUno, L298N, BatteryPack,
  TTWheel, HCSR04, OLED
} from "lioslab/3d";

export default function MecanumArena() {
  return (
    <Arena floor="grid" size={[240, 180]} wallHeight={16} camera="orbit">
      <Rover id="mecanum" drive="mecanum" pos={[-50, 0]} fl="motor1" fr="motor2" rl="motor3" rr="motor4" length={22} width={18} wheelRadius={3.4}>
        <Box pos={[0, 4.2, 0]} size={[22, 0.7, 14]} color="#181d25" physics="none" />
        <Box pos={[0, 7.6, 0]} size={[18, 0.45, 12]} color="#222936" physics="none" />
        <ArduinoUno pos={[-1, 7.9, 0]} />
        <L298N pos={[-5, 4.6, 0]} scale={0.9} />
        <BatteryPack pos={[3, 4.6, 0]} scale={0.82} />
        <TTWheel bind="motor1" pos={[6.5, 3.4, -8.5]} side="left" radius={3.4} color="#38bdf8" />
        <TTWheel bind="motor2" pos={[6.5, 3.4, 8.5]} side="right" radius={3.4} color="#38bdf8" />
        <TTWheel bind="motor3" pos={[-6.5, 3.4, -8.5]} side="left" radius={3.4} color="#38bdf8" />
        <TTWheel bind="motor4" pos={[-6.5, 3.4, 8.5]} side="right" radius={3.4} color="#38bdf8" />
        <HCSR04 bind="sonar1" pos={[10.5, 8.2, 0]} beam />
        <OLED bind="oled1" pos={[-9.5, 9.5, 0]} rot={[0, 180, 0]} size={[7.4, 4.0]} />
      </Rover>

      <Box id="crate-1" pos={[18, 5, 22]} size={[10, 10, 10]} color="#f59e0b" physics="dynamic" mass={1.1} />
      <Box id="crate-2" pos={[32, 5, -18]} size={[10, 10, 10]} color="#10b981" physics="dynamic" mass={1.1} />
      <Cylinder id="pillar-1" pos={[62, 10, 0]} radius={9} height={20} color="#a855f7" physics="static" />
    </Arena>
  );
}
`,
  },
  {
    id: "blank",
    label: "Blank TSX Sandbox",
    description: "Minimal physics sandbox ready for your custom TSX scene.",
    code: `import { Arena, Box, ArduinoUno } from "lioslab/3d";

export default function Sandbox() {
  return (
    <Arena floor="grid" size={[180, 140]} wallHeight={14} gravity={-980} camera="orbit">
      <ArduinoUno pos={[0, 0.5, 0]} />
      <Box id="crate-1" pos={[24, 14, 0]} size={[8, 8, 8]} color="#4fd1a5" physics="dynamic" mass={1} restitution={0.35} />
    </Arena>
  );
}
`,
  },
];

export const DEFAULT_TSX_SCENE_CODE = TSX_SCENE_TEMPLATES[0].code;

/** Create a clean TSX-based `RobotScene` from any built-in preset ID. */
export function defaultRobotScene(preset: RobotPresetKind = "obstacle"): RobotScene {
  const tpl = TSX_SCENE_TEMPLATES.find((t) => t.id === preset) ?? TSX_SCENE_TEMPLATES[0];
  return {
    version: 1,
    title: tpl.label,
    code: tpl.code,
    camera: "orbit",
  };
}

/** Validate and normalize any saved `RobotScene` JSON into the unified TSX-only schema (with legacy migration). */
export function normalizeRobotScene(raw: unknown): RobotScene | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const camera: RobotCameraMode | undefined =
    r.camera === "orbit" || r.camera === "chase" || r.camera === "top" || r.camera === "fpv" ? r.camera : undefined;
  const title = typeof r.title === "string" && r.title.trim() ? r.title.trim().slice(0, 80) : undefined;

  // Optional embedded 3D model assets (`.glb`, `.gltf`, `.stl`, `.obj`)
  let assets: Record<string, string> | undefined;
  if (r.assets && typeof r.assets === "object" && !Array.isArray(r.assets)) {
    const clean: Record<string, string> = {};
    let totalChars = 0;
    let count = 0;
    for (const [k, v] of Object.entries(r.assets as Record<string, unknown>)) {
      if (count >= 16) break;
      if (typeof v !== "string" || !v) continue;
      const key = k.trim();
      if (!/^[A-Za-z0-9._-][A-Za-z0-9._/-]{0,79}$/.test(key) || key.includes("..")) continue;
      if (totalChars + v.length > 4_000_000) continue;
      clean[key] = v;
      totalChars += v.length;
      count++;
    }
    if (count > 0) assets = clean;
  }

  // Primary TSX field `code` (or migrate previous `tsxCode`)
  const rawCode =
    typeof r.code === "string" && r.code.trim()
      ? r.code
      : typeof r.tsxCode === "string" && r.tsxCode.trim()
      ? r.tsxCode
      : "";
  if (rawCode) {
    return {
      version: 1,
      ...(title ? { title } : {}),
      code: rawCode.slice(0, 64_000),
      ...(camera ? { camera } : {}),
      ...(assets ? { assets } : {}),
    };
  }

  // Graceful migration for legacy pre-TSX saved projects
  const legacyFloor = (r.arena as Record<string, unknown> | undefined)?.floor;
  const legacyTrack = (r.track as Record<string, unknown> | undefined)?.preset;
  const preset: RobotPresetKind =
    r.kind === "arm"
      ? "arm"
      : legacyFloor === "sumo"
      ? "sumo"
      : legacyTrack && legacyTrack !== "none"
      ? "line"
      : "obstacle";
  const migrated = defaultRobotScene(preset);
  return {
    ...migrated,
    ...(title ? { title } : {}),
    ...(camera ? { camera } : {}),
  };
}

export { asVec3 as parseTsxVec3, asDegVec3 as parseTsxDegVec3 };
