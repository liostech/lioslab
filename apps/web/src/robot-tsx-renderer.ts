// Three.js Runtime Mounter for Declarative `lioslab/3d` TSX Scenes.
// Turns a compiled TSX VNode tree into real PBR hardware meshes (`robot-models.ts`),
// connects them to `TsxPhysicsWorld` (gravity, collisions, conveyors, rovers, springs),
// and bridges live 2D bench actuators/sensors/OLED displays at 60 FPS.

import * as THREE from "three";
import {
  compileTsxScene,
  createCameraFrame,
  createHardwareApi,
  DISPLAY_PART_TYPES,
  initialRoverPose,
  parseTsxDegVec3,
  parseTsxVec3,
  stepSpring,
  TsxPhysicsWorld,
  type EvaluatedTsxScene,
  type RobotChassis,
  type RobotTrack,
  type SpringConfig,
  type SpringState,
  type TsxBodyState,
  type TsxCameraFrame,
  type TsxCameraSpec,
  type TsxFrameCallback,
  type TsxHardwareApi,
  type TsxHardwareHost,
  type TsxNode,
  type TsxPanelSpec,
  type TsxPhysicsMode,
  type TsxStateStore,
} from "@lioslab/sdk";
import {
  makeArduinoUno3D,
  makeBatteryPack3D,
  makeBrassStandoff3D,
  makeHCSR043D,
  makeIRModule3D,
  makeJumperWire3D,
  makeL298N3D,
  makeOLED3D,
  makeSG90Servo3D,
  makeTTWheelAssembly3D,
  makeVL53L0X3D,
} from "./robot-models.ts";

interface ServoBinding {
  pivot: THREE.Group;
  bind?: string;
  axis: "x" | "y" | "z";
  minRad: number;
  maxRad: number;
  invert: boolean;
  spring?: SpringConfig;
  state: SpringState;
}

interface MotorJointBinding {
  pivot: THREE.Group;
  bind?: string;
  axis: "x" | "y" | "z";
  invert: boolean;
  angle: number;
}

interface WheelBinding {
  spinGroup: THREE.Group;
  bind?: string;
  invert: boolean;
}

interface GripperBinding {
  id: string;
  bind?: string;
  invert: boolean;
  radius: number;
  tipObj: THREE.Object3D;
  clawL: THREE.Object3D;
  clawR: THREE.Object3D;
}

interface SensorBinding {
  kind: "hc-sr04" | "vl53l0x" | "ir";
  obj: THREE.Object3D;
  bind?: string;
  beam?: THREE.Mesh;
  beamMat?: THREE.MeshBasicMaterial;
  ledMat?: THREE.MeshStandardMaterial;
}

interface DisplayBinding {
  bind?: string;
  screenMat: THREE.MeshBasicMaterial;
}

interface LcdBinding {
  bind?: string;
  cols: number;
  rows: number;
  bg: string;
  fg: string;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  tex: THREE.CanvasTexture;
  lastKey: string;
}

interface LightBinding {
  kind: "led" | "rgb";
  bind?: string;
  mat: THREE.MeshStandardMaterial;
}

interface ConveyorVisualBinding {
  slats: THREE.Mesh[];
  length: number;
  speed: number;
  bind?: string;
  offset: number;
}

interface CameraBinding {
  id: string;
  bind?: string;
  fps: number;
  width: number;
  height: number;
  preview: boolean;
  housing: THREE.Group;
  camera: THREE.PerspectiveCamera;
  rt: THREE.WebGLRenderTarget;
  rawBuf: Uint8Array;
  flippedBuf: Uint8Array;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  imageData: ImageData;
  frame: TsxCameraFrame | null;
  lastCaptureAt: number;
  encoding: boolean;
}

export class TsxSceneRuntime {
  readonly root = new THREE.Group();
  readonly physics = new TsxPhysicsWorld();

  /** Fired whenever reactive `useState` updates declarative `<Panel>` overlays. */
  onPanelsChange: ((panels: TsxPanelSpec[]) => void) | null = null;
  /** Fired whenever reactive `useState` changes `<Track>` props (triggers lightweight floor texture refresh). */
  onTrackChange: ((track: RobotTrack) => void) | null = null;
  /** Fired whenever an asynchronous `<Model>` asset finishes loading so the viewport redraws. */
  onModelLoaded: (() => void) | null = null;

  private evaluated: EvaluatedTsxScene | null = null;
  private compiledEvaluate: ((hw: TsxHardwareApi, stateStore?: TsxStateStore) => EvaluatedTsxScene) | null = null;
  private stateStore: TsxStateStore = { values: [], onChange: () => { this.stateDirty = true; } };
  private stateDirty = false;
  private lastTrackJson = "";
  private hw: TsxHardwareApi | null = null;
  private hwHost: TsxHardwareHost | null = null;
  private sceneAssets: Record<string, string> = {};
  private mountGeneration = 0;
  private frameCallbacks: TsxFrameCallback[] = [];

  private bodyMeshes = new Map<string, THREE.Object3D>();
  private namedVisuals = new Map<string, THREE.Object3D>();
  private kinematicIds = new Set<string>();
  private roverGroups = new Map<string, THREE.Group>();
  private servos: ServoBinding[] = [];
  private motorJoints: MotorJointBinding[] = [];
  private wheels: WheelBinding[] = [];
  private grippers: GripperBinding[] = [];
  private sensors: SensorBinding[] = [];
  private displays: DisplayBinding[] = [];
  private lcds: LcdBinding[] = [];
  private lights: LightBinding[] = [];
  private conveyorVisuals: ConveyorVisualBinding[] = [];
  private cameras = new Map<string, CameraBinding>();
  private previewCanvases = new Map<string, Set<HTMLCanvasElement>>();
  private camSeq = 0;

  private displayTextures: Map<string, { tex: THREE.DataTexture; w: number; h: number }> | null = null;
  private autoBodySeq = 1;
  private tmpPos = new THREE.Vector3();
  private tmpQuat = new THREE.Quaternion();
  private tmpDir = new THREE.Vector3();
  private tmpEuler = new THREE.Euler(0, 0, 0, "YXZ");

  compileError = "";
  runtimeError = "";
  lastSonarCm = 400;
  lastTofMm = 2000;
  lastIrActive = false;

  constructor() {
    this.physics.onBodySpawned = (body) => {
      const mesh = this.createBodyMesh(body);
      this.root.add(mesh);
      this.bodyMeshes.set(body.id, mesh);
    };
    this.physics.onBodyRemoved = (id) => {
      const obj = this.bodyMeshes.get(id);
      if (obj) {
        obj.parent?.remove(obj);
        this.disposeObject3D(obj);
        this.bodyMeshes.delete(id);
      }
      this.kinematicIds.delete(id);
    };
  }

  get sceneInfo(): EvaluatedTsxScene | null {
    return this.evaluated;
  }

  getBodyMeshes(): IterableIterator<THREE.Object3D> {
    return this.bodyMeshes.values();
  }

  getBodyMesh(id: string): THREE.Object3D | undefined {
    return this.bodyMeshes.get(id);
  }

  /** Return the primary rover's live pose if the TSX scene mounts a `<Rover>`. */
  primaryRoverPose() {
    return [...this.physics.rovers.values()][0]?.pose ?? null;
  }

  getPanels(): TsxPanelSpec[] {
    return this.evaluated?.panels ?? [];
  }

  getCameraSpecs(): TsxCameraSpec[] {
    return this.evaluated?.cameras ?? [];
  }

  hasCameras(): boolean {
    return this.cameras.size > 0;
  }

  getCameraFrame(id?: string): TsxCameraFrame | null {
    const cam = id ? this.cameras.get(id) : [...this.cameras.values()][0];
    return cam?.frame ?? null;
  }

  /** Register a `<canvas>` element to receive live frames from `<Camera id={camId} />`. */
  registerCameraPreview(camId: string, canvas: HTMLCanvasElement): void {
    let set = this.previewCanvases.get(camId);
    if (!set) {
      set = new Set();
      this.previewCanvases.set(camId, set);
    }
    set.add(canvas);
    const cam = this.cameras.get(camId) ?? [...this.cameras.values()][0];
    if (cam && cam.frame) {
      const ctx = canvas.getContext("2d");
      if (ctx) ctx.drawImage(cam.canvas, 0, 0, canvas.width, canvas.height);
    }
  }

  clearCameraPreviews(): void {
    this.previewCanvases.clear();
  }

  /** Compile and mount a TSX scene source string into `this.root` + `this.physics`. */
  mount(
    source: string,
    hwHost: TsxHardwareHost,
    displayTextures: Map<string, { tex: THREE.DataTexture; w: number; h: number }>,
    assets?: Record<string, string>,
  ): { ok: true; evaluated: EvaluatedTsxScene } | { ok: false; error: string } {
    this.clear();
    this.hwHost = hwHost;
    this.displayTextures = displayTextures;
    this.sceneAssets = assets ? { ...assets } : {};
    this.hw = createHardwareApi(hwHost);
    this.compileError = "";
    this.runtimeError = "";
    this.stateStore = { values: [], onChange: () => { this.stateDirty = true; } };
    this.stateDirty = false;

    const compiled = compileTsxScene(source);
    if (!compiled.ok) {
      this.compileError = compiled.error;
      return { ok: false, error: compiled.error };
    }

    try {
      this.compiledEvaluate = compiled.evaluate;
      const evaluated = compiled.evaluate(this.hw, this.stateStore);
      this.evaluated = evaluated;
      this.frameCallbacks = evaluated.frameCallbacks;
      this.lastTrackJson = JSON.stringify(evaluated.track);
      this.physics.configure(evaluated.arena, evaluated.gravity, evaluated.track);
      this.mountNode(evaluated.root, this.root);
      this.syncDisplays();
      this.onPanelsChange?.(evaluated.panels);
      return { ok: true, evaluated };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.compileError = msg;
      return { ok: false, error: msg };
    }
  }

  /** Re-evaluate reactive `useState` changes (updates `<Panel>` UI & `<Track>` without resetting physics). */
  flushReactiveUpdate(): boolean {
    if (!this.stateDirty || !this.compiledEvaluate || !this.hw) return false;
    this.stateDirty = false;
    try {
      const next = this.compiledEvaluate(this.hw, this.stateStore);
      this.evaluated = next;
      this.frameCallbacks = next.frameCallbacks;
      const nextTrackJson = JSON.stringify(next.track);
      if (nextTrackJson !== this.lastTrackJson) {
        this.lastTrackJson = nextTrackJson;
        this.physics.configure(next.arena, next.gravity, next.track);
        this.onTrackChange?.(next.track);
      }
      this.onPanelsChange?.(next.panels);
      return true;
    } catch (err) {
      this.runtimeError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  /** Render any mounted `<Camera>` components into offscreen WebGL targets, update previews & stream JPEG + center RGB to ESP32-CAM. */
  captureCameras(
    renderer: THREE.WebGLRenderer,
    scene3d: THREE.Scene,
    nowMs: number,
    onJpeg?: (partId: string, jpeg: Uint8Array, centerRgb: [number, number, number]) => void,
  ): boolean {
    if (!this.cameras.size) return false;
    let capturedAny = false;
    const prevTarget = renderer.getRenderTarget();
    const prevAutoUpdate = renderer.shadowMap.autoUpdate;
    renderer.shadowMap.autoUpdate = false;

    for (const cb of this.cameras.values()) {
      const interval = 1000 / Math.max(1, cb.fps);
      if (nowMs - cb.lastCaptureAt < interval) continue;
      cb.lastCaptureAt = nowMs;

      cb.housing.visible = false;
      cb.camera.updateMatrixWorld(true);
      renderer.setRenderTarget(cb.rt);
      renderer.render(scene3d, cb.camera);
      renderer.readRenderTargetPixels(cb.rt, 0, 0, cb.width, cb.height, cb.rawBuf);
      cb.housing.visible = true;

      // Flip WebGL bottom-up pixels to standard top-down RGBA
      const rowBytes = cb.width * 4;
      for (let y = 0; y < cb.height; y++) {
        const srcOff = (cb.height - 1 - y) * rowBytes;
        cb.flippedBuf.set(cb.rawBuf.subarray(srcOff, srcOff + rowBytes), y * rowBytes);
      }
      cb.imageData.data.set(cb.flippedBuf);
      cb.ctx.putImageData(cb.imageData, 0, 0);
      const frame = createCameraFrame(cb.width, cb.height, new Uint8Array(cb.flippedBuf), nowMs);
      cb.frame = frame;
      capturedAny = true;

      // Blit to any live <CameraPreview> DOM canvases
      const targets = this.previewCanvases.get(cb.id);
      if (targets) {
        for (const el of targets) {
          const dctx = el.getContext("2d");
          if (dctx) dctx.drawImage(cb.canvas, 0, 0, el.width, el.height);
        }
      }

      // Compute average RGB in the center 5x5 inspection ROI for SCCB telemetry registers (0xD0..0xD2)
      let sr = 0, sg = 0, sb = 0, sc = 0;
      for (const nx of [0.42, 0.46, 0.5, 0.54, 0.58]) {
        for (const ny of [0.42, 0.46, 0.5, 0.54, 0.58]) {
          const [r, g, b] = frame.rgbAt(nx, ny);
          sr += r; sg += g; sb += b; sc++;
        }
      }
      const centerRgb: [number, number, number] = [Math.round(sr / sc), Math.round(sg / sc), Math.round(sb / sc)];

      // Stream JPEG + center RGB straight into bound ESP32-CAM / OV2640 hardware part
      if (cb.bind && onJpeg && !cb.encoding) {
        cb.encoding = true;
        const bindId = cb.bind;
        cb.canvas.toBlob(
          (blob) => {
            if (!blob) {
              cb.encoding = false;
              return;
            }
            void blob.arrayBuffer().then(
              (ab) => {
                cb.encoding = false;
                onJpeg(bindId, new Uint8Array(ab), centerRgb);
              },
              () => {
                cb.encoding = false;
              },
            );
          },
          "image/jpeg",
          0.72,
        );
      }
    }

    renderer.setRenderTarget(prevTarget);
    renderer.shadowMap.autoUpdate = prevAutoUpdate;
    return capturedAny;
  }

  reset(): void {
    this.runtimeError = "";
    this.physics.reset();
    for (const s of this.servos) {
      s.state.value = 0;
      s.state.velocity = 0;
    }
    for (const mj of this.motorJoints) mj.angle = 0;
    this.syncDynamicMeshes();
    this.syncRoverMeshes();
  }

  /** Attach an updated live 2D bench OLED/TFT texture to any `<OLED>` component in this TSX scene. */
  notifyDisplayTexture(partId: string, tex: THREE.DataTexture): void {
    const parts = this.hwHost?.getParts() ?? [];
    const firstDisplay = parts.find((p) => DISPLAY_PART_TYPES.includes(p.type))?.id;
    for (const d of this.displays) {
      const match = d.bind === partId || (!d.bind && firstDisplay === partId) || (d.bind && !parts.some((p) => p.id === d.bind) && firstDisplay === partId);
      if (match) {
        d.screenMat.map = tex;
        d.screenMat.color.set("#ffffff");
        d.screenMat.needsUpdate = true;
      }
    }
  }

  /** Step springs, kinematic bodies, 3D rigid-body physics, user `useFrame` hooks, and live sensors. */
  step(dtSec: number, running: boolean): void {
    if (!this.evaluated || !this.hw) return;
    const hw = this.hw;
    const dt = Math.max(0, Math.min(0.06, dtSec));

    // 1. Drive <SG90> spring-damped joints, <MotorJoint>, <TTWheel>, <LED>, <RGBLed>
    for (const s of this.servos) {
      const sv = hw.servo(s.bind);
      const norm = s.invert ? 1 - sv.norm : sv.norm;
      const target = s.minRad + norm * (s.maxRad - s.minRad);
      const val = dt > 0 ? stepSpring(s.state, target, dt, s.spring) : target;
      if (s.axis === "x") s.pivot.rotation.x = val;
      else if (s.axis === "y") s.pivot.rotation.y = val;
      else s.pivot.rotation.z = val;
    }

    for (const mj of this.motorJoints) {
      if (running && dt > 0) {
        const tps = (mj.invert ? -1 : 1) * hw.motor(mj.bind);
        mj.angle += tps * Math.PI * 2 * dt;
      }
      if (mj.axis === "x") mj.pivot.rotation.x = mj.angle;
      else if (mj.axis === "y") mj.pivot.rotation.y = mj.angle;
      else mj.pivot.rotation.z = mj.angle;
    }

    for (const w of this.wheels) {
      if (running && dt > 0) {
        const tps = (w.invert ? -1 : 1) * hw.motor(w.bind);
        w.spinGroup.rotation.z -= tps * Math.PI * 2 * dt;
      }
    }

    for (const lt of this.lights) {
      if (lt.kind === "led") {
        const v = hw.led(lt.bind);
        lt.mat.emissiveIntensity = 0.15 + v * 1.65;
      } else {
        const [r, g, b] = hw.rgb(lt.bind);
        lt.mat.emissive.setRGB(r, g, b);
        lt.mat.emissiveIntensity = Math.max(r, g, b) > 0.04 ? 1.6 : 0.12;
      }
    }

    // Animate conveyor belt slats at live motor speed
    if (running && dt > 0) {
      for (const cv of this.conveyorVisuals) {
        const rawMotor = cv.bind ? hw.motor(cv.bind) : 10;
        const scale = cv.bind ? Math.max(-2.4, Math.min(2.4, rawMotor / 10)) : 1;
        const v = cv.speed * scale;
        const span = cv.length - 4;
        const spacing = span / cv.slats.length;
        cv.offset = ((cv.offset + v * dt) % spacing + spacing) % spacing;
        for (let i = 0; i < cv.slats.length; i++) {
          cv.slats[i].position.x = -span * 0.5 + i * spacing + cv.offset;
        }
      }
    }

    // 2. Sync kinematic bodies (e.g. servo barrier bars / diverter paddles) & grippers into physics world
    if (this.kinematicIds.size > 0 || this.grippers.length > 0) {
      this.root.updateMatrixWorld(true);
      for (const id of this.kinematicIds) {
        const m = this.bodyMeshes.get(id);
        if (!m) continue;
        m.getWorldPosition(this.tmpPos);
        m.getWorldQuaternion(this.tmpQuat);
        this.tmpEuler.setFromQuaternion(this.tmpQuat, "YXZ");
        this.physics.syncKinematicWorldPos(id, this.tmpPos.x, this.tmpPos.y, this.tmpPos.z, this.tmpEuler.y, dt);
      }
      for (const gr of this.grippers) {
        const sv = hw.servo(gr.bind);
        const jawOpen = gr.invert ? 1 - sv.norm : sv.norm;
        const spread = 0.7 + jawOpen * 2.1;
        gr.clawL.position.z = -spread;
        gr.clawR.position.z = spread;
        gr.tipObj.getWorldPosition(this.tmpPos);
        this.physics.syncGripper(gr.id, this.tmpPos.x, this.tmpPos.y, this.tmpPos.z, jawOpen, gr.radius);
      }
    }

    // 3. Step 3D rigid-body physics (gravity, conveyors, rovers, wall & body collisions)
    if (dt > 0) {
      this.physics.step(dt, hw, running);
    }

    // Update live <LCD> backlit character screens
    this.updateLcds(hw);

    // 4. Execute user `useFrame(ctx)` callbacks safely
    if (running && dt > 0 && this.frameCallbacks.length > 0 && !this.runtimeError) {
      const ctx = this.physics.makeFrameContext(dt, hw, (id) => this.getCameraFrame(id), {
        setPos: (id, x, y, z) => {
          const obj = this.namedVisuals.get(id);
          if (!obj) return;
          if (Number.isFinite(x)) obj.position.x = x;
          if (Number.isFinite(y)) obj.position.y = y;
          if (Number.isFinite(z)) obj.position.z = z;
        },
        setRot: (id, rx, ry, rz) => {
          const obj = this.namedVisuals.get(id);
          if (!obj) return;
          if (Number.isFinite(rx)) obj.rotation.x = rx;
          if (Number.isFinite(ry)) obj.rotation.y = ry;
          if (Number.isFinite(rz)) obj.rotation.z = rz;
        },
        setColor: (id, color, emissiveIntensity) => {
          const target = this.bodyMeshes.get(id) ?? this.namedVisuals.get(id);
          if (!target) return;
          const applyMat = (mat: THREE.Material) => {
            const std = mat as THREE.MeshStandardMaterial;
            if (typeof color === "string" && std.color) std.color.set(color);
            if (typeof emissiveIntensity === "number" && std.emissive) {
              if (typeof color === "string") std.emissive.set(color);
              std.emissiveIntensity = emissiveIntensity;
            }
          };
          target.traverse((child) => {
            const mesh = child as THREE.Mesh;
            if (!mesh.isMesh || !mesh.material) return;
            if (Array.isArray(mesh.material)) mesh.material.forEach(applyMat);
            else applyMat(mesh.material);
          });
        },
        setScale: (id, sx, sy, sz) => {
          const target = this.bodyMeshes.get(id) ?? this.namedVisuals.get(id);
          if (!target) return;
          if (Number.isFinite(sx) && Number.isFinite(sy) && Number.isFinite(sz)) {
            target.scale.set(Math.max(0.01, sx), Math.max(0.01, sy), Math.max(0.01, sz));
          }
        },
      });
      for (const fn of this.frameCallbacks) {
        try {
          fn(ctx);
        } catch (err) {
          this.runtimeError = err instanceof Error ? err.message : String(err);
          break;
        }
      }
    }
    this.flushReactiveUpdate();

    // 5. Push updated physics transforms back into Three.js meshes & rovers
    this.syncDynamicMeshes();
    this.syncRoverMeshes();

    // 6. Evaluate world-space <HCSR04>, <VL53L0X>, and <IRSensor> against physics world
    this.updateSensors();
  }

  /** Allow interactive dragging of a dynamic/static body on the arena floor. */
  dragBodyTo(id: string, x: number, z: number): void {
    const b = this.physics.bodies.get(id);
    if (!b) return;
    b.x = x;
    b.z = z;
    b.vx = 0;
    b.vz = 0;
    const m = this.bodyMeshes.get(id);
    if (m && b.mode !== "kinematic") {
      m.position.set(b.x, b.y, b.z);
    }
  }

  /** Summary string for the bottom 3D telemetry HUD. */
  hudSummary(): string {
    if (this.compileError) return `TSX error: ${this.compileError}`;
    if (this.runtimeError) return `TSX runtime: ${this.runtimeError}`;
    const dyn = [...this.physics.bodies.values()].filter((b) => b.mode === "dynamic").length;
    const parts: string[] = [`TSX Physics`, `${dyn} dyn`, `${this.physics.bodies.size} bodies`];
    if (this.sensors.some((s) => s.kind === "hc-sr04")) parts.push(`Sonar ${this.lastSonarCm} cm`);
    if (this.sensors.some((s) => s.kind === "vl53l0x")) parts.push(`ToF ${this.lastTofMm} mm`);
    if (this.sensors.some((s) => s.kind === "ir")) parts.push(`IR ${this.lastIrActive ? "●" : "○"}`);
    if (this.physics.rovers.size) {
      const r = [...this.physics.rovers.values()][0];
      parts.push(`(${Math.round(r.pose.x)}, ${Math.round(r.pose.z)})`);
    }
    return parts.join("  |  ");
  }

  private disposeObject3D(root: THREE.Object3D): void {
    const seenGeo = new Set<THREE.BufferGeometry>();
    const seenMat = new Set<THREE.Material>();
    const ownedTex = new Set<THREE.Texture>(
      this.displayTextures ? [...this.displayTextures.values()].map((d) => d.tex) : [],
    );
    const disposeMat = (mat: THREE.Material) => {
      if (seenMat.has(mat)) return;
      seenMat.add(mat);
      const std = mat as THREE.MeshStandardMaterial;
      if (std.map && !ownedTex.has(std.map)) std.map.dispose();
      mat.dispose();
    };
    root.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (m.geometry && !seenGeo.has(m.geometry)) {
        seenGeo.add(m.geometry);
        m.geometry.dispose();
      }
      if (Array.isArray(m.material)) m.material.forEach(disposeMat);
      else if (m.material) disposeMat(m.material as THREE.Material);
    });
  }

  clear(): void {
    this.mountGeneration++;
    while (this.root.children.length) {
      const ch = this.root.children.pop()!;
      this.disposeObject3D(ch);
    }
    this.evaluated = null;
    this.compiledEvaluate = null;
    this.stateDirty = false;
    this.lastTrackJson = "";
    this.frameCallbacks = [];
    for (const cb of this.cameras.values()) cb.rt.dispose();
    this.cameras.clear();
    this.previewCanvases.clear();
    this.camSeq = 0;
    this.bodyMeshes.clear();
    this.namedVisuals.clear();
    this.kinematicIds.clear();
    this.roverGroups.clear();
    this.servos = [];
    this.motorJoints = [];
    this.wheels = [];
    this.grippers = [];
    this.sensors = [];
    this.displays = [];
    for (const lcd of this.lcds) lcd.tex.dispose();
    this.lcds = [];
    this.lights = [];
    this.conveyorVisuals = [];
    this.autoBodySeq = 1;
  }

  private createBodyMesh(b: TsxBodyState, roughness = 0.45, metalness = 0.14, opacity = 1): THREE.Mesh {
    const geo =
      b.shape === "cylinder"
        ? new THREE.CylinderGeometry(b.w * 0.5, b.w * 0.5, b.h, 28)
        : b.shape === "sphere"
        ? new THREE.SphereGeometry(b.w * 0.5, 22, 18)
        : new THREE.BoxGeometry(b.w, b.h, b.d);
    const isZone = b.mode === "zone";
    const mat = new THREE.MeshStandardMaterial({
      color: b.color,
      roughness: isZone ? 0.85 : roughness,
      metalness: isZone ? 0.05 : metalness,
      transparent: isZone || opacity < 0.99,
      opacity: isZone ? Math.min(opacity, 0.42) : opacity,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(b.x, b.y, b.z);
    mesh.rotation.set(b.rx, b.ry, b.rz);
    mesh.castShadow = !isZone;
    mesh.receiveShadow = true;
    mesh.userData.tsxBodyId = b.id;
    return mesh;
  }

  private applyTransform(obj: THREE.Object3D, props: Record<string, unknown>): void {
    const pos = parseTsxVec3(props.pos, [0, 0, 0]);
    const rot = parseTsxDegVec3(props.rot);
    obj.position.set(pos[0], pos[1], pos[2]);
    obj.rotation.set(rot[0], rot[1], rot[2]);
    if (typeof props.yaw === "number") obj.rotation.y = (-props.yaw * Math.PI) / 180;
    if (typeof props.scale === "number" && Number.isFinite(props.scale)) {
      obj.scale.setScalar(props.scale);
    } else if (Array.isArray(props.scale)) {
      const sc = parseTsxVec3(props.scale, [1, 1, 1]);
      obj.scale.set(sc[0], sc[1], sc[2]);
    }
  }

  private buildPrimitiveGeometry(
    type: "Box" | "RoundedBox" | "Cylinder" | "Cone" | "Sphere" | "Capsule" | "Torus" | "Plane" | "Extrude" | "Mesh",
    p: Record<string, unknown>,
  ): { geometry: THREE.BufferGeometry; size: [number, number, number]; colliderShape: "box" | "cylinder" | "sphere" } {
    if (type === "Box") {
      const sz = parseTsxVec3(p.size, [10, 10, 10]);
      const w = Math.max(0.1, sz[0]);
      const h = Math.max(0.1, sz[1]);
      const d = Math.max(0.1, sz[2]);
      return { geometry: new THREE.BoxGeometry(w, h, d), size: [w, h, d], colliderShape: "box" };
    }

    if (type === "RoundedBox") {
      const sz = parseTsxVec3(p.size, [10, 10, 10]);
      const w = Math.max(0.2, sz[0]);
      const h = Math.max(0.2, sz[1]);
      const d = Math.max(0.2, sz[2]);
      const minDim = Math.min(w, h, d);
      const r = Math.max(0.04, Math.min(Number(p.radius ?? minDim * 0.14) || minDim * 0.14, minDim * 0.45));
      const smoothness = Math.max(1, Math.min(8, Math.round(Number(p.smoothness ?? 3) || 3)));
      const bevel = Math.max(0.02, Math.min(r * 0.45, w * 0.2, h * 0.2, d * 0.35));
      const iw = Math.max(0.05, w - 2 * bevel);
      const ih = Math.max(0.05, h - 2 * bevel);
      const id = Math.max(0.02, d - 2 * bevel);
      const cr = Math.max(0.01, Math.min(r - bevel, iw * 0.48, ih * 0.48));
      const hw = iw * 0.5;
      const hh = ih * 0.5;
      const shape = new THREE.Shape();
      shape.moveTo(-hw + cr, -hh);
      shape.lineTo(hw - cr, -hh);
      shape.quadraticCurveTo(hw, -hh, hw, -hh + cr);
      shape.lineTo(hw, hh - cr);
      shape.quadraticCurveTo(hw, hh, hw - cr, hh);
      shape.lineTo(-hw + cr, hh);
      shape.quadraticCurveTo(-hw, hh, -hw, hh - cr);
      shape.lineTo(-hw, -hh + cr);
      shape.quadraticCurveTo(-hw, -hh, -hw + cr, -hh);
      const geo = new THREE.ExtrudeGeometry(shape, {
        depth: id,
        bevelEnabled: true,
        bevelThickness: bevel,
        bevelSize: bevel,
        bevelSegments: smoothness,
        curveSegments: Math.max(3, smoothness * 2),
      });
      geo.center();
      return { geometry: geo, size: [w, h, d], colliderShape: "box" };
    }

    if (type === "Cylinder") {
      const radius = Math.max(0.2, Number(p.radius ?? 5));
      const radiusTop = p.radiusTop !== undefined ? Math.max(0, Number(p.radiusTop)) : radius;
      const radiusBottom = p.radiusBottom !== undefined ? Math.max(0, Number(p.radiusBottom)) : radius;
      const height = Math.max(0.2, Number(p.height ?? 10));
      const segments = Math.max(6, Math.min(64, Math.round(Number(p.segments ?? 28) || 28)));
      const maxR = Math.max(radiusTop, radiusBottom, 0.2);
      return {
        geometry: new THREE.CylinderGeometry(radiusTop, radiusBottom, height, segments, 1, Boolean(p.openEnded)),
        size: [maxR * 2, height, maxR * 2],
        colliderShape: "cylinder",
      };
    }

    if (type === "Cone") {
      const radius = Math.max(0.2, Number(p.radius ?? 5));
      const height = Math.max(0.2, Number(p.height ?? 10));
      const segments = Math.max(3, Math.min(64, Math.round(Number(p.segments ?? 24) || 24)));
      return {
        geometry: new THREE.ConeGeometry(radius, height, segments, 1, Boolean(p.openEnded)),
        size: [radius * 2, height, radius * 2],
        colliderShape: "cylinder",
      };
    }

    if (type === "Sphere") {
      const radius = Math.max(0.2, Number(p.radius ?? 5));
      const segments = Math.max(8, Math.min(48, Math.round(Number(p.segments ?? 22) || 22)));
      return {
        geometry: new THREE.SphereGeometry(radius, segments, Math.max(6, Math.round(segments * 0.8))),
        size: [radius * 2, radius * 2, radius * 2],
        colliderShape: "sphere",
      };
    }

    if (type === "Capsule") {
      const radius = Math.max(0.2, Number(p.radius ?? 3));
      const length = Math.max(0.2, Number(p.length ?? p.height ?? 8));
      const capSegs = Math.max(4, Math.min(24, Math.round(Number(p.capSegments ?? 8) || 8)));
      const radSegs = Math.max(6, Math.min(48, Math.round(Number(p.radialSegments ?? 18) || 18)));
      return {
        geometry: new THREE.CapsuleGeometry(radius, length, capSegs, radSegs),
        size: [radius * 2, length + radius * 2, radius * 2],
        colliderShape: "cylinder",
      };
    }

    if (type === "Torus") {
      const radius = Math.max(0.4, Number(p.radius ?? 6));
      const tube = Math.max(0.1, Number(p.tube ?? 1.5));
      const radialSegments = Math.max(6, Math.min(32, Math.round(Number(p.radialSegments ?? 14) || 14)));
      const tubularSegments = Math.max(8, Math.min(96, Math.round(Number(p.tubularSegments ?? 32) || 32)));
      const arcDeg = Number(p.arc ?? 360);
      const arcRad = ((Number.isFinite(arcDeg) ? arcDeg : 360) * Math.PI) / 180;
      const outer = (radius + tube) * 2;
      return {
        geometry: new THREE.TorusGeometry(radius, tube, radialSegments, tubularSegments, arcRad),
        size: [outer, outer, tube * 2],
        colliderShape: "cylinder",
      };
    }

    if (type === "Plane") {
      const w = Math.max(0.2, Number((p.size as number[] | undefined)?.[0] ?? 40));
      const d = Math.max(0.2, Number((p.size as number[] | undefined)?.[1] ?? 40));
      return {
        geometry: new THREE.BoxGeometry(w, 0.25, d),
        size: [w, 0.25, d],
        colliderShape: "box",
      };
    }

    if (type === "Extrude") {
      const rawPts = Array.isArray(p.points) ? p.points : [];
      const pts: [number, number][] = [];
      for (const pt of rawPts) {
        if (Array.isArray(pt) && pt.length >= 2) {
          const x = Number(pt[0]);
          const y = Number(pt[1]);
          if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
        }
      }
      if (pts.length < 3) {
        return { geometry: new THREE.BoxGeometry(4, 4, 4), size: [4, 4, 4], colliderShape: "box" };
      }
      const shape = new THREE.Shape();
      shape.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) shape.lineTo(pts[i][0], pts[i][1]);
      shape.closePath();
      const depth = Math.max(0.1, Number(p.depth ?? 4));
      const bevel = Math.max(0, Number(p.bevel ?? 0.25));
      const geo = new THREE.ExtrudeGeometry(shape, {
        depth,
        bevelEnabled: bevel > 0.001,
        bevelThickness: bevel,
        bevelSize: bevel,
        bevelSegments: Math.max(1, Math.min(6, Math.round(Number(p.bevelSegments ?? 2) || 2))),
      });
      if (p.center !== false) geo.center();
      geo.computeBoundingBox();
      const bb = geo.boundingBox!;
      const sz: [number, number, number] = [
        Math.max(0.4, bb.max.x - bb.min.x),
        Math.max(0.2, bb.max.y - bb.min.y),
        Math.max(0.4, bb.max.z - bb.min.z),
      ];
      return { geometry: geo, size: sz, colliderShape: "box" };
    }

    // Custom vertex/index <Mesh vertices={[...]} indices={[...]} />
    const rawVerts = Array.isArray(p.vertices) ? p.vertices : [];
    const flatVerts: number[] = [];
    for (const v of rawVerts) {
      if (Array.isArray(v) && v.length >= 3) {
        flatVerts.push(Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0);
      } else if (typeof v === "number" && Number.isFinite(v)) {
        flatVerts.push(v);
      }
    }
    const vertCount = Math.floor(flatVerts.length / 3);
    if (vertCount < 3) {
      return { geometry: new THREE.BoxGeometry(4, 4, 4), size: [4, 4, 4], colliderShape: "box" };
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(flatVerts.slice(0, vertCount * 3), 3));
    if (Array.isArray(p.indices) && p.indices.length >= 3) {
      const idx: number[] = [];
      for (const i of p.indices) {
        const n = Math.floor(Number(i));
        if (n >= 0 && n < vertCount) idx.push(n);
      }
      if (idx.length >= 3) geo.setIndex(idx);
    }
    if (Array.isArray(p.normals) && p.normals.length >= vertCount * 3) {
      geo.setAttribute("normal", new THREE.Float32BufferAttribute(p.normals.slice(0, vertCount * 3).map(Number), 3));
    } else {
      geo.computeVertexNormals();
    }
    if (Array.isArray(p.uvs) && p.uvs.length >= vertCount * 2) {
      geo.setAttribute("uv", new THREE.Float32BufferAttribute(p.uvs.slice(0, vertCount * 2).map(Number), 2));
    }
    if (p.center === true) geo.center();
    geo.computeBoundingBox();
    const bb = geo.boundingBox!;
    const sz: [number, number, number] = [
      Math.max(0.4, bb.max.x - bb.min.x),
      Math.max(0.2, bb.max.y - bb.min.y),
      Math.max(0.4, bb.max.z - bb.min.z),
    ];
    return { geometry: geo, size: sz, colliderShape: "box" };
  }

  private resolveModelAsset(src: string): { raw: string; filename: string } | null {
    const trimmed = src.trim();
    if (!trimmed) return null;
    if (Object.hasOwn(this.sceneAssets, trimmed)) {
      return { raw: this.sceneAssets[trimmed], filename: trimmed };
    }
    const low = trimmed.toLowerCase();
    for (const [k, v] of Object.entries(this.sceneAssets)) {
      if (k.toLowerCase() === low || k.toLowerCase().endsWith("/" + low)) {
        return { raw: v, filename: k };
      }
    }
    if (/^(?:data:|https?:\/\/|blob:)/i.test(trimmed)) {
      return { raw: trimmed, filename: trimmed };
    }
    return null;
  }

  private decodeBase64ToArrayBuffer(b64: string): ArrayBuffer {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  private inferModelFormat(filename: string, raw: string, explicit?: unknown): "glb" | "gltf" | "stl" | "obj" {
    if (explicit === "glb" || explicit === "gltf" || explicit === "stl" || explicit === "obj") return explicit;
    const clean = filename.split(/[?#]/)[0].toLowerCase();
    if (clean.endsWith(".glb")) return "glb";
    if (clean.endsWith(".gltf")) return "gltf";
    if (clean.endsWith(".stl")) return "stl";
    if (clean.endsWith(".obj")) return "obj";
    if (/^data:model\/gltf-binary/i.test(raw)) return "glb";
    if (/^data:model\/gltf\+json/i.test(raw)) return "gltf";
    if (/^data:model\/stl/i.test(raw)) return "stl";
    if (/^data:.*obj/i.test(raw)) return "obj";
    if (raw.trimStart().startsWith("{")) return "gltf";
    if (/^\s*solid\s/i.test(raw)) return "stl";
    if (/^\s*(?:v|vn|vt|f|o|g)\s/m.test(raw)) return "obj";
    return "glb";
  }

  private async loadModelObject(raw: string, format: "glb" | "gltf" | "stl" | "obj", defaultMat: THREE.MeshStandardMaterial): Promise<THREE.Object3D> {
    const isUrl = /^(?:https?:\/\/|blob:)/i.test(raw);
    const dataMatch = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(raw);

    const getBuffer = async (): Promise<ArrayBuffer> => {
      if (dataMatch) {
        if (dataMatch[2]) return this.decodeBase64ToArrayBuffer(dataMatch[3]);
        return new TextEncoder().encode(decodeURIComponent(dataMatch[3])).buffer;
      }
      if (isUrl) {
        const res = await fetch(raw);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.arrayBuffer();
      }
      return new TextEncoder().encode(raw).buffer;
    };

    const getText = async (): Promise<string> => {
      if (dataMatch) {
        if (dataMatch[2]) return new TextDecoder().decode(this.decodeBase64ToArrayBuffer(dataMatch[3]));
        return decodeURIComponent(dataMatch[3]);
      }
      if (isUrl) {
        const res = await fetch(raw);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.text();
      }
      return raw;
    };

    if (format === "glb" || format === "gltf") {
      const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
      const loader = new GLTFLoader();
      const payload = format === "glb" ? await getBuffer() : await getText();
      return await new Promise<THREE.Object3D>((resolve, reject) => {
        loader.parse(
          payload,
          "",
          (gltf) => resolve(gltf.scene),
          (err) => reject(err instanceof Error ? err : new Error(String(err))),
        );
      });
    }

    if (format === "stl") {
      const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
      const loader = new STLLoader();
      const buf = await getBuffer();
      const geo = loader.parse(buf);
      geo.computeVertexNormals();
      return new THREE.Mesh(geo, defaultMat.clone());
    }

    const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
    const loader = new OBJLoader();
    const text = await getText();
    const obj = loader.parse(text);
    obj.traverse((ch) => {
      const m = ch as THREE.Mesh;
      if (m.isMesh) m.material = defaultMat.clone();
    });
    return obj;
  }

  private mountExternalModel(p: Record<string, unknown>, children: TsxNode[], parent: THREE.Object3D): void {
    const src = typeof p.src === "string" ? p.src.trim() : "";
    const id = typeof p.id === "string" && p.id.trim() ? p.id.trim() : `model-${this.autoBodySeq++}`;
    const mode: TsxPhysicsMode =
      p.physics === "none" || p.physics === "static" || p.physics === "dynamic" || p.physics === "kinematic" || p.physics === "zone"
        ? (p.physics as TsxPhysicsMode)
        : p.zone
        ? "zone"
        : p.movable || p.pickup
        ? "dynamic"
        : "none";

    const explicitSize = Array.isArray(p.size) ? parseTsxVec3(p.size, [10, 10, 10]) : null;
    const fallbackFit = Number(p.fit ?? 0) > 0 ? Number(p.fit) : 10;
    const initSize: [number, number, number] = explicitSize ?? [fallbackFit, fallbackFit, fallbackFit];
    const pos = parseTsxVec3(p.pos, [0, 0, 0]);
    const rot = parseTsxDegVec3(p.rot);

    const wrap = new THREE.Group();
    wrap.position.set(pos[0], pos[1], pos[2]);
    wrap.rotation.set(rot[0], rot[1], rot[2]);
    if (typeof p.yaw === "number") wrap.rotation.y = (-p.yaw * Math.PI) / 180;
    if (typeof p.scale === "number" && Number.isFinite(p.scale)) {
      wrap.scale.setScalar(p.scale);
    } else if (Array.isArray(p.scale)) {
      const sc = parseTsxVec3(p.scale, [1, 1, 1]);
      wrap.scale.set(sc[0], sc[1], sc[2]);
    }
    wrap.userData.tsxBodyId = id;

    // Subtle wireframe placeholder while async model loads
    const placeholder = new THREE.Mesh(
      new THREE.BoxGeometry(initSize[0] * 0.6, initSize[1] * 0.6, initSize[2] * 0.6),
      new THREE.MeshBasicMaterial({ color: "#38bdf8", wireframe: true, transparent: true, opacity: 0.4 }),
    );
    placeholder.userData.tsxBodyId = id;
    wrap.add(placeholder);

    let body: TsxBodyState | null = null;
    if (mode !== "none") {
      body = {
        id,
        shape: "box",
        mode,
        x: pos[0],
        y: pos[1],
        z: pos[2],
        vx: Array.isArray(p.vel) ? Number(p.vel[0]) || 0 : 0,
        vy: Array.isArray(p.vel) ? Number(p.vel[1]) || 0 : 0,
        vz: Array.isArray(p.vel) ? Number(p.vel[2]) || 0 : 0,
        rx: rot[0],
        ry: rot[1],
        rz: rot[2],
        w: Math.max(0.4, initSize[0]),
        h: Math.max(0.2, initSize[1]),
        d: Math.max(0.4, initSize[2]),
        color: typeof p.color === "string" ? p.color : "#cbd5e1",
        mass: Math.max(0.1, Number(p.mass ?? 1)),
        friction: Math.max(0, Math.min(20, Number(p.friction ?? 4.5))),
        restitution: Math.max(0, Math.min(0.95, Number(p.restitution ?? 0.22))),
        pickup: Boolean(p.pickup),
        held: false,
        prevX: pos[0],
        prevY: pos[1],
        prevZ: pos[2],
      };
      if (mode === "dynamic") this.root.add(wrap);
      else parent.add(wrap);
      this.physics.addBody(body, true);
      this.bodyMeshes.set(id, wrap);
      if (mode === "kinematic") this.kinematicIds.add(id);
    } else {
      parent.add(wrap);
      if (typeof p.id === "string" && p.id.trim()) this.namedVisuals.set(id, wrap);
    }

    for (const ch of children) this.mountNode(ch, wrap);

    const resolved = this.resolveModelAsset(src);
    if (!resolved) {
      placeholder.material = new THREE.MeshBasicMaterial({ color: "#ef4444", wireframe: true });
      this.physics.onLog?.(`Model not found: "${src || "(empty)"}" — import .glb/.stl/.obj in 3D Assets`);
      return;
    }

    const gen = this.mountGeneration;
    const format = this.inferModelFormat(resolved.filename, resolved.raw, p.format);
    const opacity = Number(p.opacity ?? 1);
    const overrideColor = typeof p.color === "string" ? p.color : undefined;
    const defaultMat = new THREE.MeshStandardMaterial({
      color: overrideColor ?? "#cbd5e1",
      roughness: Number(p.roughness ?? 0.42),
      metalness: Number(p.metalness ?? 0.22),
      transparent: opacity < 0.99,
      opacity,
    });

    void this.loadModelObject(resolved.raw, format, defaultMat)
      .then((loaded) => {
        defaultMat.dispose();
        if (gen !== this.mountGeneration) {
          this.disposeObject3D(loaded);
          return;
        }
        // Remove loading placeholder
        wrap.remove(placeholder);
        placeholder.geometry.dispose();
        (placeholder.material as THREE.Material).dispose();

        // Normalize centering, ground alignment, and optional `fit` bounding dimension
        const inner = new THREE.Group();
        inner.add(loaded);
        const box = new THREE.Box3().setFromObject(loaded);
        if (!box.isEmpty()) {
          const size = new THREE.Vector3();
          const center = new THREE.Vector3();
          box.getSize(size);
          box.getCenter(center);
          const fit = Number(p.fit ?? 0);
          let fitScale = 1;
          if (Number.isFinite(fit) && fit > 0) {
            const maxDim = Math.max(size.x, size.y, size.z, 1e-4);
            fitScale = fit / maxDim;
            loaded.scale.multiplyScalar(fitScale);
            box.setFromObject(loaded);
            box.getSize(size);
            box.getCenter(center);
          }
          if (p.ground === true) {
            loaded.position.x -= center.x;
            loaded.position.z -= center.z;
            loaded.position.y -= box.min.y;
          } else if (p.center !== false) {
            loaded.position.sub(center);
          }
          if (body && !explicitSize) {
            body.w = Math.max(0.4, size.x * wrap.scale.x);
            body.h = Math.max(0.2, size.y * wrap.scale.y);
            body.d = Math.max(0.4, size.z * wrap.scale.z);
          }
        }

        const applyOverride = (mat: THREE.Material) => {
          const std = mat as THREE.MeshStandardMaterial;
          if (overrideColor && std.color) std.color.set(overrideColor);
          if (p.roughness !== undefined && "roughness" in std) std.roughness = Number(p.roughness);
          if (p.metalness !== undefined && "metalness" in std) std.metalness = Number(p.metalness);
          if (opacity < 0.99) {
            std.transparent = true;
            std.opacity = opacity;
          }
        };
        inner.traverse((ch) => {
          ch.userData.tsxBodyId = id;
          const m = ch as THREE.Mesh;
          if (!m.isMesh) return;
          m.castShadow = mode !== "zone";
          m.receiveShadow = true;
          if (overrideColor || p.roughness !== undefined || p.metalness !== undefined || opacity < 0.99) {
            if (Array.isArray(m.material)) m.material.forEach(applyOverride);
            else if (m.material) applyOverride(m.material);
          }
        });
        wrap.add(inner);
        this.onModelLoaded?.();
      })
      .catch((err) => {
        defaultMat.dispose();
        if (gen !== this.mountGeneration) return;
        (placeholder.material as THREE.MeshBasicMaterial).color.set("#ef4444");
        this.physics.onLog?.(`Model "${src}" failed: ${err instanceof Error ? err.message : String(err)}`);
        this.onModelLoaded?.();
      });
  }

  private mountNode(node: TsxNode, parent: THREE.Object3D): void {
    const p = node.props;

    if (
      node.type === "Fragment" ||
      node.type === "Arena" ||
      node.type === "Track"
    ) {
      for (const ch of node.children) this.mountNode(ch, parent);
      return;
    }

    // Declarative UI Panel nodes are mounted as HTML overlays by Robot3DPanel, not Three.js meshes
    if (
      node.type === "Panel" ||
      node.type === "Stat" ||
      node.type === "Button" ||
      node.type === "Select" ||
      node.type === "Slider" ||
      node.type === "Toggle" ||
      node.type === "DrawTool" ||
      node.type === "CameraPreview"
    ) {
      return;
    }

    if (node.type === "Camera") {
      const id = typeof p.id === "string" && p.id ? p.id : `cam-${this.camSeq}`;
      this.camSeq++;
      const width = Math.max(32, Math.min(320, Math.round(Number(p.width ?? 160) || 160)));
      const height = Math.max(24, Math.min(240, Math.round(Number(p.height ?? 120) || 120)));
      const fov = Math.max(20, Math.min(120, Number(p.fov ?? 68) || 68));
      const fps = Math.max(1, Math.min(20, Number(p.fps ?? 8) || 8));
      const near = Math.max(0.2, Number(p.near ?? 0.8) || 0.8);
      const far = Math.max(20, Number(p.far ?? 320) || 320);

      const g = new THREE.Group();
      this.applyTransform(g, p);

      // Realistic OV2640 / ESP32-CAM 3D miniature lens assembly (+X forward)
      const housing = new THREE.Group();
      const pcb = new THREE.Mesh(
        new THREE.BoxGeometry(0.6, 2.2, 2.2),
        new THREE.MeshStandardMaterial({ color: "#111827", roughness: 0.45, metalness: 0.2 }),
      );
      const barrel = new THREE.Mesh(
        new THREE.CylinderGeometry(0.65, 0.72, 1.0, 20),
        new THREE.MeshStandardMaterial({ color: "#1f2937", roughness: 0.35, metalness: 0.65 }),
      );
      barrel.rotation.z = -Math.PI / 2;
      barrel.position.x = 0.75;
      const lens = new THREE.Mesh(
        new THREE.CylinderGeometry(0.45, 0.45, 0.14, 18),
        new THREE.MeshStandardMaterial({ color: "#0ea5e9", roughness: 0.08, metalness: 0.85, emissive: "#0284c7", emissiveIntensity: 0.35 }),
      );
      lens.rotation.z = -Math.PI / 2;
      lens.position.x = 1.24;
      const recLed = new THREE.Mesh(
        new THREE.SphereGeometry(0.16, 10, 8),
        new THREE.MeshStandardMaterial({ color: "#ef4444", emissive: "#ef4444", emissiveIntensity: 1.3 }),
      );
      recLed.position.set(0.32, 0.75, 0.75);
      housing.add(pcb, barrel, lens, recLed);
      g.add(housing);

      // PerspectiveCamera looking down local +X (Three.js camera looks along -Z, so rotate Y by -PI/2)
      const cam = new THREE.PerspectiveCamera(fov, width / height, near, far);
      cam.rotation.y = -Math.PI / 2;
      cam.position.x = 0.9;
      g.add(cam);
      parent.add(g);

      const rt = new THREE.WebGLRenderTarget(width, height, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: true,
      });
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d")!;
      const imageData = ctx.createImageData(width, height);
      this.cameras.set(id, {
        id,
        bind: typeof p.bind === "string" && p.bind ? p.bind : undefined,
        fps,
        width,
        height,
        preview: Boolean(p.preview),
        housing,
        camera: cam,
        rt,
        rawBuf: new Uint8Array(width * height * 4),
        flippedBuf: new Uint8Array(width * height * 4),
        canvas,
        ctx,
        imageData,
        frame: null,
        lastCaptureAt: -1e9,
        encoding: false,
      });
      for (const ch of node.children) this.mountNode(ch, g);
      return;
    }

    if (node.type === "Group") {
      const g = new THREE.Group();
      this.applyTransform(g, p);
      if (typeof p.id === "string" && p.id.trim()) {
        this.namedVisuals.set(p.id.trim(), g);
      }
      parent.add(g);
      for (const ch of node.children) this.mountNode(ch, g);
      return;
    }

    if (node.type === "Light") {
      const kind = String(p.kind ?? "point");
      const color = typeof p.color === "string" ? p.color : "#ffffff";
      const intensity = Number(p.intensity ?? 1.0);
      const pos = parseTsxVec3(p.pos, [0, 40, 0]);
      const light =
        kind === "ambient"
          ? new THREE.AmbientLight(color, intensity)
          : kind === "directional"
          ? new THREE.DirectionalLight(color, intensity)
          : new THREE.PointLight(color, intensity, Number(p.distance ?? 260));
      light.position.set(pos[0], pos[1], pos[2]);
      parent.add(light);
      return;
    }

    if (
      node.type === "Box" ||
      node.type === "RoundedBox" ||
      node.type === "Cylinder" ||
      node.type === "Cone" ||
      node.type === "Sphere" ||
      node.type === "Capsule" ||
      node.type === "Torus" ||
      node.type === "Plane" ||
      node.type === "Extrude" ||
      node.type === "Mesh"
    ) {
      const built = this.buildPrimitiveGeometry(node.type, p);
      const sz = built.size;
      const pos = parseTsxVec3(p.pos, [0, sz[1] * 0.5, 0]);
      const rot = parseTsxDegVec3(p.rot);
      const mode: TsxPhysicsMode =
        p.physics === "none" || p.physics === "static" || p.physics === "dynamic" || p.physics === "kinematic" || p.physics === "zone"
          ? (p.physics as TsxPhysicsMode)
          : p.zone
          ? "zone"
          : p.movable || p.pickup
          ? "dynamic"
          : "static";
      const id = typeof p.id === "string" && p.id.trim() ? p.id.trim() : `tsx-${this.autoBodySeq++}`;
      const color = typeof p.color === "string" ? p.color : "#38bdf8";

      const body: TsxBodyState = {
        id,
        shape: built.colliderShape,
        mode,
        x: pos[0],
        y: pos[1],
        z: pos[2],
        vx: Array.isArray(p.vel) ? Number(p.vel[0]) || 0 : 0,
        vy: Array.isArray(p.vel) ? Number(p.vel[1]) || 0 : 0,
        vz: Array.isArray(p.vel) ? Number(p.vel[2]) || 0 : 0,
        rx: rot[0],
        ry: rot[1],
        rz: rot[2],
        w: Math.max(0.4, sz[0]),
        h: Math.max(0.2, sz[1]),
        d: Math.max(0.4, sz[2]),
        color,
        mass: Math.max(0.1, Number(p.mass ?? 1)),
        friction: Math.max(0, Math.min(20, Number(p.friction ?? 4.5))),
        restitution: Math.max(0, Math.min(0.95, Number(p.restitution ?? 0.22))),
        pickup: Boolean(p.pickup),
        held: false,
        prevX: pos[0],
        prevY: pos[1],
        prevZ: pos[2],
      };

      const isZone = mode === "zone";
      const opacity = Number(p.opacity ?? 1);
      const mat = new THREE.MeshStandardMaterial({
        color,
        roughness: isZone ? 0.85 : Number(p.roughness ?? 0.45),
        metalness: isZone ? 0.05 : Number(p.metalness ?? 0.16),
        transparent: isZone || opacity < 0.99,
        opacity: isZone ? Math.min(opacity, 0.42) : opacity,
        ...(typeof p.emissive === "string" ? { emissive: p.emissive, emissiveIntensity: Number(p.emissiveIntensity ?? 1) } : {}),
        ...(p.wireframe ? { wireframe: true } : {}),
        ...(p.flatShading ? { flatShading: true } : {}),
        ...(p.doubleSide === true || (node.type === "Mesh" && p.doubleSide !== false) || node.type === "Plane"
          ? { side: THREE.DoubleSide }
          : {}),
      });
      const mesh = new THREE.Mesh(built.geometry, mat);
      mesh.position.set(body.x, body.y, body.z);
      mesh.rotation.set(body.rx, body.ry, body.rz);
      if (typeof p.yaw === "number") mesh.rotation.y = (-p.yaw * Math.PI) / 180;
      if (typeof p.scale === "number" && Number.isFinite(p.scale)) {
        mesh.scale.setScalar(p.scale);
      } else if (Array.isArray(p.scale)) {
        const sc = parseTsxVec3(p.scale, [1, 1, 1]);
        mesh.scale.set(sc[0], sc[1], sc[2]);
      }
      mesh.castShadow = !isZone;
      mesh.receiveShadow = true;
      mesh.userData.tsxBodyId = body.id;

      // Dynamic bodies live at root world space so rigid-body physics moves them freely!
      if (mode === "dynamic") {
        this.root.add(mesh);
        this.physics.addBody(body, true);
        this.bodyMeshes.set(id, mesh);
      } else {
        parent.add(mesh);
        if (mode !== "none") {
          this.physics.addBody(body, true);
          this.bodyMeshes.set(id, mesh);
          if (mode === "kinematic") this.kinematicIds.add(id);
        } else if (typeof p.id === "string" && p.id.trim()) {
          this.namedVisuals.set(id, mesh);
        }
      }
      for (const ch of node.children) this.mountNode(ch, mesh);
      return;
    }

    if (node.type === "Model") {
      this.mountExternalModel(p, node.children, parent);
      return;
    }

    if (node.type === "Conveyor") {
      const sz = parseTsxVec3(p.size, [100, 8, 22]);
      const pos = parseTsxVec3(p.pos, [0, sz[1] * 0.5, 0]);
      const id = typeof p.id === "string" && p.id.trim() ? p.id.trim() : `conveyor-${this.autoBodySeq++}`;
      const dir = Array.isArray(p.dir) ? [Number(p.dir[0]) || 0, Number(p.dir[1]) || 0] : [1, 0];
      const dLen = Math.hypot(dir[0], dir[1]) || 1;
      const g = new THREE.Group();
      g.position.set(pos[0], pos[1], pos[2]);

      // Industrial aluminum side rails + matte rubber belt top + steel end rollers
      const frameMat = new THREE.MeshStandardMaterial({ color: "#252c36", roughness: 0.45, metalness: 0.55 });
      const beltMat = new THREE.MeshStandardMaterial({ color: "#12151a", roughness: 0.88, metalness: 0.05 });
      const rollerMat = new THREE.MeshStandardMaterial({ color: "#cbd5e1", roughness: 0.28, metalness: 0.85 });
      const stripeMat = new THREE.MeshStandardMaterial({ color: "#4fd1a5", roughness: 0.4, metalness: 0.2 });

      const frame = new THREE.Mesh(new THREE.BoxGeometry(sz[0], sz[1] * 0.88, sz[2]), frameMat);
      frame.castShadow = true;
      frame.receiveShadow = true;
      const belt = new THREE.Mesh(new THREE.BoxGeometry(sz[0] - 2, sz[1] * 0.14, sz[2] - 2.4), beltMat);
      belt.position.y = sz[1] * 0.44;
      belt.receiveShadow = true;
      g.add(frame, belt);

      // Subtle chevron bars along belt + end rollers
      for (const side of [-1, 1]) {
        const roller = new THREE.Mesh(new THREE.CylinderGeometry(sz[1] * 0.36, sz[1] * 0.36, sz[2] + 0.6, 16), rollerMat);
        roller.rotation.x = Math.PI / 2;
        roller.position.set(side * (sz[0] * 0.5 - 1.2), sz[1] * 0.12, 0);
        g.add(roller);

        const rail = new THREE.Mesh(new THREE.BoxGeometry(sz[0], 0.5, 0.7), stripeMat);
        rail.position.set(0, sz[1] * 0.52, side * (sz[2] * 0.5 - 0.5));
        g.add(rail);
      }

      // Animated belt tread slats so conveyor belt motion is unmistakably visible!
      const slatMat = new THREE.MeshStandardMaterial({ color: "#2b323d", roughness: 0.72, metalness: 0.12 });
      const slatGeo = new THREE.BoxGeometry(0.9, 0.14, sz[2] - 3.0);
      const slatCount = Math.max(6, Math.min(18, Math.round(sz[0] / 8)));
      const slats: THREE.Mesh[] = [];
      const span = sz[0] - 4;
      const spacing = span / slatCount;
      for (let i = 0; i < slatCount; i++) {
        const slat = new THREE.Mesh(slatGeo, slatMat);
        slat.position.set(-span * 0.5 + i * spacing, sz[1] * 0.515, 0);
        g.add(slat);
        slats.push(slat);
      }
      this.conveyorVisuals.push({
        slats,
        length: sz[0],
        speed: Number(p.speed ?? 24),
        bind: typeof p.bind === "string" ? p.bind : undefined,
        offset: 0,
      });

      parent.add(g);
      this.physics.addConveyor({
        id,
        x: pos[0],
        y: pos[1],
        z: pos[2],
        w: sz[0],
        h: sz[1],
        d: sz[2],
        dirX: dir[0] / dLen,
        dirZ: dir[1] / dLen,
        speed: Number(p.speed ?? 24),
        bind: typeof p.bind === "string" ? p.bind : undefined,
      });
      return;
    }

    if (node.type === "Rover") {
      const id = typeof p.id === "string" && p.id.trim() ? p.id.trim() : `rover-${this.autoBodySeq++}`;
      const pos2 = Array.isArray(p.pos) ? [Number(p.pos[0]) || 0, Number(p.pos[1]) || 0] : [0, 0];
      const chassis: RobotChassis = {
        color: typeof p.color === "string" ? p.color : "#22d3ee",
        length: Math.max(8, Number(p.length ?? 19)),
        width: Math.max(8, Number(p.width ?? 15)),
        wheelRadius: Math.max(1.5, Number(p.wheelRadius ?? 3.4)),
        wheelBase: Math.max(6, Number(p.wheelBase ?? 14.5)),
        speedScale: Math.max(0.1, Number(p.speedScale ?? 1)),
        startX: pos2[0],
        startZ: pos2[1],
        startYawDeg: Number(p.yaw ?? 0),
        baseHeight: 9,
        link1: 16,
        link2: 14,
      };
      const pose = initialRoverPose(chassis);
      const drive: "diff" | "mecanum" = p.drive === "mecanum" ? "mecanum" : "diff";
      this.physics.addRover({
        id,
        pose,
        chassis,
        leftMotor: typeof p.left === "string" ? p.left : undefined,
        rightMotor: typeof p.right === "string" ? p.right : undefined,
        flMotor: typeof p.fl === "string" ? p.fl : undefined,
        frMotor: typeof p.fr === "string" ? p.fr : undefined,
        rlMotor: typeof p.rl === "string" ? p.rl : undefined,
        rrMotor: typeof p.rr === "string" ? p.rr : undefined,
        drive,
        leftInvert: Boolean(p.leftInvert),
        rightInvert: Boolean(p.rightInvert),
      });
      const g = new THREE.Group();
      g.position.set(pose.x, 0, pose.z);
      g.rotation.y = -pose.yaw;
      this.root.add(g);
      this.roverGroups.set(id, g);
      for (const ch of node.children) this.mountNode(ch, g);
      return;
    }

    if (node.type === "ArduinoUno") {
      const m = makeArduinoUno3D(Number(p.scale ?? 1));
      this.applyTransform(m, p);
      parent.add(m);
      return;
    }

    if (node.type === "L298N") {
      const m = makeL298N3D(Number(p.scale ?? 1));
      this.applyTransform(m, p);
      parent.add(m);
      return;
    }

    if (node.type === "BatteryPack") {
      const m = makeBatteryPack3D(Number(p.scale ?? 1));
      this.applyTransform(m, p);
      parent.add(m);
      return;
    }

    if (node.type === "Standoff") {
      const m = makeBrassStandoff3D(Number(p.height ?? 3.2));
      this.applyTransform(m, p);
      parent.add(m);
      return;
    }

    if (node.type === "JumperWire") {
      const from = parseTsxVec3(p.from, [0, 2, 0]);
      const to = parseTsxVec3(p.to, [4, 2, 0]);
      const color = typeof p.color === "string" ? p.color : "#f59e0b";
      const arch = Number(p.arch ?? 1.4);
      parent.add(makeJumperWire3D(new THREE.Vector3(...from), new THREE.Vector3(...to), color, arch));
      return;
    }

    if (node.type === "SG90") {
      const sc = Number(p.scale ?? 1);
      const wrap = new THREE.Group();
      this.applyTransform(wrap, p);
      const sg = makeSG90Servo3D(sc);
      wrap.add(sg.group);

      const pivot = new THREE.Group();
      wrap.add(pivot);
      parent.add(wrap);

      const axis: "x" | "y" | "z" = p.axis === "x" || p.axis === "z" ? p.axis : "y";
      const minRad = ((Number(p.min ?? -90)) * Math.PI) / 180;
      const maxRad = ((Number(p.max ?? 90)) * Math.PI) / 180;
      const spring = p.spring && typeof p.spring === "object" ? (p.spring as SpringConfig) : { stiffness: 170, damping: 18 };
      this.servos.push({
        pivot,
        bind: typeof p.bind === "string" ? p.bind : undefined,
        axis,
        minRad,
        maxRad,
        invert: Boolean(p.invert),
        spring,
        state: { value: (minRad + maxRad) * 0.5, velocity: 0 },
      });
      for (const ch of node.children) this.mountNode(ch, pivot);
      return;
    }

    if (node.type === "MotorJoint") {
      const wrap = new THREE.Group();
      this.applyTransform(wrap, p);
      const pivot = new THREE.Group();
      wrap.add(pivot);
      parent.add(wrap);
      const axis: "x" | "y" | "z" = p.axis === "x" || p.axis === "z" ? p.axis : "y";
      this.motorJoints.push({
        pivot,
        bind: typeof p.bind === "string" ? p.bind : undefined,
        axis,
        invert: Boolean(p.invert),
        angle: 0,
      });
      for (const ch of node.children) this.mountNode(ch, pivot);
      return;
    }

    if (node.type === "Gripper") {
      const id = typeof p.id === "string" && p.id.trim() ? p.id.trim() : `grip-${this.autoBodySeq++}`;
      const wrap = new THREE.Group();
      this.applyTransform(wrap, p);

      const darkMetal = new THREE.MeshStandardMaterial({ color: "#1a2029", roughness: 0.44, metalness: 0.56 });
      const silverMat = new THREE.MeshStandardMaterial({ color: "#d4dce6", roughness: 0.22, metalness: 0.88 });
      const rubberMat = new THREE.MeshStandardMaterial({ color: "#111317", roughness: 0.92, metalness: 0.04 });

      const wrist = new THREE.Mesh(new THREE.BoxGeometry(2.4, 2.2, 5.4), darkMetal);
      wrist.castShadow = true;
      wrap.add(wrist);

      const sg = makeSG90Servo3D(0.96);
      sg.group.position.set(0, 1.85, 0);
      wrap.add(sg.group);

      const makeFinger = (side: -1 | 1): THREE.Group => {
        const fg = new THREE.Group();
        const bar = new THREE.Mesh(new THREE.BoxGeometry(4.6, 1.25, 0.65), silverMat);
        bar.castShadow = true;
        const pad = new THREE.Mesh(new THREE.BoxGeometry(3.2, 1.15, 0.25), rubberMat);
        pad.position.set(0.6, 0, -side * 0.42);
        fg.add(bar, pad);
        return fg;
      };

      const clawL = makeFinger(-1);
      clawL.position.set(3.2, 0, -1.8);
      const clawR = makeFinger(1);
      clawR.position.set(3.2, 0, 1.8);
      const tipObj = new THREE.Object3D();
      tipObj.position.set(4.2, 0, 0);
      wrap.add(clawL, clawR, tipObj);
      parent.add(wrap);

      this.grippers.push({
        id,
        bind: typeof p.bind === "string" ? p.bind : undefined,
        invert: Boolean(p.invert),
        radius: Math.max(3, Number(p.radius ?? 8.0)),
        tipObj,
        clawL,
        clawR,
      });
      return;
    }

    if (node.type === "TTWheel") {
      const side: -1 | 1 = p.side === "left" ? -1 : 1;
      const radius = Math.max(1.5, Number(p.radius ?? 3.4));
      const color = typeof p.color === "string" ? p.color : "#22d3ee";
      const asm = makeTTWheelAssembly3D(radius, color, side);
      this.applyTransform(asm.group, p);
      parent.add(asm.group);
      this.wheels.push({
        spinGroup: asm.spinGroup,
        bind: typeof p.bind === "string" ? p.bind : undefined,
        invert: Boolean(p.invert),
      });
      return;
    }

    if (node.type === "HCSR04") {
      const sc = Number(p.scale ?? 1);
      const hcsr = makeHCSR043D(sc, p.beam !== false);
      this.applyTransform(hcsr.group, p);
      parent.add(hcsr.group);
      this.sensors.push({
        kind: "hc-sr04",
        obj: hcsr.group,
        bind: typeof p.bind === "string" ? p.bind : undefined,
        beam: hcsr.beam,
        beamMat: hcsr.beamMat,
      });
      return;
    }

    if (node.type === "VL53L0X") {
      const sc = Number(p.scale ?? 1);
      const tof = makeVL53L0X3D(sc);
      this.applyTransform(tof.group, p);
      parent.add(tof.group);
      this.sensors.push({
        kind: "vl53l0x",
        obj: tof.group,
        bind: typeof p.bind === "string" ? p.bind : undefined,
        beam: tof.beam,
        beamMat: tof.beamMat,
      });
      return;
    }

    if (node.type === "IRSensor") {
      const sc = Number(p.scale ?? 0.85);
      const ir = makeIRModule3D(sc);
      this.applyTransform(ir.group, p);
      parent.add(ir.group);
      this.sensors.push({
        kind: "ir",
        obj: ir.group,
        bind: typeof p.bind === "string" ? p.bind : undefined,
        ledMat: ir.ledMat,
      });
      return;
    }

    if (node.type === "OLED") {
      const sz = Array.isArray(p.size) ? [Number(p.size[0]) || 8.6, Number(p.size[1]) || 4.4] : [8.6, 4.4];
      const screenMat = new THREE.MeshBasicMaterial({ color: "#0c1f1a" });
      const oledRos = makeOLED3D(sz[0] / 100, sz[1] / 100, screenMat);
      // Convert ROS Z-up meters into Three.js Y-up cm (+X stays forward, +Z_ros -> +Y_three)
      oledRos.rotation.x = -Math.PI / 2;
      oledRos.scale.setScalar(100);
      const wrap = new THREE.Group();
      wrap.add(oledRos);
      this.applyTransform(wrap, p);
      parent.add(wrap);
      this.displays.push({
        bind: typeof p.bind === "string" ? p.bind : undefined,
        screenMat,
      });
      return;
    }

    if (node.type === "LCD") {
      const sz = Array.isArray(p.size) ? [Number(p.size[0]) || 12, Number(p.size[1]) || 4.4] : [12, 4.4];
      const cols = Math.max(8, Math.min(40, Math.round(Number(p.cols ?? 16) || 16)));
      const rows = Math.max(1, Math.min(4, Math.round(Number(p.rows ?? 2) || 2)));
      const bg = typeof p.bg === "string" ? p.bg : "#0c3b2e";
      const fg = typeof p.fg === "string" ? p.fg : "#86efac";
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = rows > 2 ? 160 : 96;
      const ctx = canvas.getContext("2d")!;
      const tex = new THREE.CanvasTexture(canvas);
      tex.colorSpace = THREE.SRGBColorSpace;
      const screenMat = new THREE.MeshBasicMaterial({ map: tex });

      const wrap = new THREE.Group();
      const bezel = new THREE.Mesh(
        new THREE.BoxGeometry(0.6, sz[1] + 1.0, sz[0] + 1.0),
        new THREE.MeshStandardMaterial({ color: "#151b26", roughness: 0.5, metalness: 0.25 }),
      );
      const face = new THREE.Mesh(new THREE.PlaneGeometry(sz[0], sz[1]), screenMat);
      face.rotation.y = Math.PI / 2;
      face.position.x = 0.34;
      wrap.add(bezel, face);
      this.applyTransform(wrap, p);
      parent.add(wrap);
      this.lcds.push({
        bind: typeof p.bind === "string" ? p.bind : undefined,
        cols,
        rows,
        bg,
        fg,
        canvas,
        ctx,
        tex,
        lastKey: "",
      });
      if (this.hw) this.updateLcds(this.hw);
      return;
    }

    if (node.type === "LED" || node.type === "RGBLed") {
      const color = typeof p.color === "string" ? p.color : "#22c55e";
      const mat = new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.25 });
      const wrap = new THREE.Group();
      const base = new THREE.Mesh(
        new THREE.CylinderGeometry(0.65, 0.72, 0.45, 14),
        new THREE.MeshStandardMaterial({ color: "#1c222b", roughness: 0.5, metalness: 0.4 }),
      );
      const dome = new THREE.Mesh(new THREE.SphereGeometry(0.55, 14, 14), mat);
      dome.position.y = 0.38;
      wrap.add(base, dome);
      this.applyTransform(wrap, p);
      parent.add(wrap);
      this.lights.push({
        kind: node.type === "RGBLed" ? "rgb" : "led",
        bind: typeof p.bind === "string" ? p.bind : undefined,
        mat,
      });
    }
  }

  private updateLcds(hw: TsxHardwareApi): void {
    if (!this.lcds.length) return;
    const parts = this.hwHost?.getParts() ?? [];
    const firstLcd = parts.find((p) => /lcd|tm1637|7seg|max7219/i.test(p.type))?.id;
    for (const lcd of this.lcds) {
      const pid = lcd.bind ?? firstLcd;
      const rawText = pid ? hw.text(pid, "text", "") : "";
      const lit = pid ? hw.signal(pid, "backlight", 1) > 0 : true;
      const key = `${lit ? 1 : 0}|${rawText}`;
      if (key === lcd.lastKey) continue;
      lcd.lastKey = key;

      const { ctx, canvas } = lcd;
      ctx.fillStyle = lit ? lcd.bg : "#0c1218";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = "rgba(255,255,255,0.12)";
      ctx.lineWidth = 3;
      ctx.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);

      const lines = rawText ? rawText.split("\n") : ["LCD READY"];
      const fontSize = Math.floor(Math.min((canvas.height - 18) / lcd.rows, (canvas.width - 20) / (lcd.cols * 0.62)));
      ctx.font = `600 ${Math.max(14, fontSize)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillStyle = lit ? lcd.fg : "rgba(148,163,184,0.35)";
      ctx.textBaseline = "top";
      const lineH = (canvas.height - 16) / lcd.rows;
      for (let r = 0; r < lcd.rows; r++) {
        const line = (lines[r] ?? "").slice(0, lcd.cols);
        ctx.fillText(line, 12, 10 + r * lineH);
      }
      lcd.tex.needsUpdate = true;
    }
  }

  private syncDisplays(): void {
    if (!this.displayTextures || !this.hwHost) return;
    const parts = this.hwHost.getParts();
    for (const d of this.displays) {
      const targetId =
        (d.bind && parts.some((p) => p.id === d.bind) ? d.bind : undefined) ??
        parts.find((p) => DISPLAY_PART_TYPES.includes(p.type))?.id;
      const entry = targetId ? this.displayTextures.get(targetId) : undefined;
      if (entry) {
        d.screenMat.map = entry.tex;
        d.screenMat.color.set("#ffffff");
        d.screenMat.needsUpdate = true;
      }
    }
  }

  private syncDynamicMeshes(): void {
    for (const [id, b] of this.physics.bodies) {
      if (b.mode !== "dynamic") continue;
      const m = this.bodyMeshes.get(id);
      if (m) {
        m.position.set(b.x, b.y, b.z);
        m.rotation.set(b.rx, b.ry, b.rz);
      }
    }
  }

  private syncRoverMeshes(): void {
    for (const [id, r] of this.physics.rovers) {
      const g = this.roverGroups.get(id);
      if (g) {
        g.position.set(r.pose.x, 0, r.pose.z);
        g.rotation.y = -r.pose.yaw;
      }
    }
  }

  private updateSensors(): void {
    if (!this.sensors.length || !this.hw || !this.hwHost) return;
    this.root.updateMatrixWorld(true);
    const parts = this.hwHost.getParts();
    const used = new Set<string>();

    const pickPart = (explicit: string | undefined, type: string): string | undefined => {
      if (explicit && parts.some((p) => p.id === explicit)) {
        used.add(explicit);
        return explicit;
      }
      const auto = parts.find((p) => p.type === type && !used.has(p.id))?.id;
      if (auto) used.add(auto);
      return auto;
    };

    for (const sv of this.sensors) {
      sv.obj.getWorldPosition(this.tmpPos);
      sv.obj.getWorldQuaternion(this.tmpQuat);
      this.tmpDir.set(1, 0, 0).applyQuaternion(this.tmpQuat).normalize();
      const yaw = Math.atan2(this.tmpDir.z, this.tmpDir.x);

      if (sv.kind === "hc-sr04") {
        const d = this.physics.raycast(this.tmpPos.x, this.tmpPos.z, yaw, 400, (12 * Math.PI) / 180, this.tmpPos.y);
        const cm = Math.max(2, Math.min(400, Math.round(d)));
        this.lastSonarCm = cm;
        const pid = pickPart(sv.bind, "hc-sr04");
        if (pid) this.hw.setSensor(pid, "cm", cm);
        if (sv.beam && sv.beamMat) {
          const len = Math.max(4, Math.min(90, cm));
          const rad = Math.tan((12 * Math.PI) / 180) * len;
          sv.beam.scale.set(len, rad, rad);
          sv.beamMat.color.set(cm < 18 ? "#ef4444" : cm < 35 ? "#f59e0b" : "#22d3ee");
          sv.beamMat.opacity = cm < 28 ? 0.3 : 0.14;
        }
      } else if (sv.kind === "vl53l0x") {
        const d = this.physics.raycast(this.tmpPos.x, this.tmpPos.z, yaw, 200, 0, this.tmpPos.y);
        const mm = Math.max(30, Math.min(2000, Math.round(d * 10)));
        this.lastTofMm = mm;
        const pid = pickPart(sv.bind, "vl53l0x");
        if (pid) this.hw.setSensor(pid, "mm", mm);
        if (sv.beam) {
          const len = Math.max(4, Math.min(90, mm / 10));
          sv.beam.scale.set(len, 0.8, 0.8);
        }
      } else if (sv.kind === "ir") {
        const hit = this.physics.sampleIr(this.tmpPos.x, this.tmpPos.z, yaw);
        this.lastIrActive = hit;
        const pid = pickPart(sv.bind, "obstacle");
        if (pid) this.hw.setSensor(pid, "near", hit ? 1 : 0);
        if (sv.ledMat) {
          sv.ledMat.color.set(hit ? "#22c55e" : "#334155");
          sv.ledMat.emissive.set(hit ? "#22c55e" : "#0f172a");
          sv.ledMat.emissiveIntensity = hit ? 1.8 : 0.1;
        }
      }
    }

    // Optional IMU / Compass telemetry for mounted <Rover>
    const primaryRover = this.primaryRoverPose();
    if (primaryRover) {
      const imu = parts.find((p) => p.type === "mpu6050");
      if (imu) {
        this.hw.setSensor(imu.id, "gz", Math.max(-250, Math.min(250, Math.round((primaryRover.omega * 180) / Math.PI))));
        this.hw.setSensor(imu.id, "ax", Math.max(-2, Math.min(2, Math.round((primaryRover.accel / 981) * 100) / 100)));
      }
      const compass = parts.find((p) => p.type === "hmc5883");
      if (compass) {
        const hdg = ((((primaryRover.yaw * 180) / Math.PI) % 360) + 360) % 360;
        this.hw.setSensor(compass.id, "heading", Math.round(hdg) % 360);
      }
    }
  }
}
