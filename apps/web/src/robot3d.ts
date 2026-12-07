// Interactive, customizable 3D Robot Simulation Engine & Customizer UI (Three.js).
// Lazy-loaded only when the user opens the 3D Robot view or loads a 3D Robotics example.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import {
  armEndEffectorPos,
  defaultRobotScene,
  initialRoverPose,
  isPointOnTrack,
  normalizeRobotScene,
  parseUrdf,
  raycastArena,
  resolveRobotBindings,
  roverSensorWorld,
  SAMPLE_URDF_ARM,
  stepRover,
  trackPolyline,
  type ArmAngles,
  type BenchUpdate,
  type ParsedUrdf,
  type PartInstance,
  type RobotBindings,
  type RobotCameraMode,
  type RobotFloorStyle,
  type RobotKind,
  type RobotObstacle,
  type RobotPresetKind,
  type RobotScene,
  type RobotTrackPreset,
  type RoverPose,
  type UrdfJoint,
} from "@lioslab/sdk";
import { t } from "./lang.ts";
import { h } from "./svg.ts";

export interface Robot3DCallbacks {
  getScene: () => RobotScene;
  setScene: (scene: RobotScene) => void;
  getParts: () => readonly PartInstance[];
  isRunning: () => boolean;
  onSensor: (partId: string, key: string, value: number) => void;
  onLayoutChange?: (mode: "split" | "full") => void;
  onClose?: () => void;
}

type ToolMode = "select" | "add-box" | "add-cyl" | "add-cube" | "draw-track";
type CustomTab = "scene" | "devices" | "urdf" | "json";

interface UrdfJointHandle {
  joint: UrdfJoint;
  pivot: THREE.Group;
  axis: THREE.Vector3;
  value: number;
}

interface UrdfRig {
  root: THREE.Group;
  parsed: ParsedUrdf;
  joints: Map<string, UrdfJointHandle>;
}

const SAMPLE_URDF_PANTILT = `<?xml version="1.0"?>
<robot name="pan_tilt_turret">
  <material name="base"><color rgba="0.16 0.20 0.27 1"/></material>
  <material name="accent"><color rgba="0.96 0.62 0.04 1"/></material>
  <material name="sensor"><color rgba="0.11 0.30 0.85 1"/></material>
  <link name="base_link">
    <visual><origin xyz="0 0 0.02"/><geometry><cylinder radius="0.06" length="0.04"/></geometry><material name="base"/></visual>
  </link>
  <link name="pan_link">
    <visual><origin xyz="0 0 0.04"/><geometry><box size="0.05 0.05 0.08"/></geometry><material name="accent"/></visual>
  </link>
  <joint name="pan_joint" type="revolute">
    <parent link="base_link"/><child link="pan_link"/>
    <origin xyz="0 0 0.04"/><axis xyz="0 0 1"/><limit lower="-1.5708" upper="1.5708"/>
  </joint>
  <link name="tilt_head">
    <visual><origin xyz="0.025 0 0"/><geometry><box size="0.05 0.09 0.04"/></geometry><material name="sensor"/></visual>
    <visual><origin xyz="0.055 -0.022 0" rpy="0 1.5708 0"/><geometry><cylinder radius="0.012" length="0.02"/></geometry><material name="accent"/></visual>
    <visual><origin xyz="0.055 0.022 0" rpy="0 1.5708 0"/><geometry><cylinder radius="0.012" length="0.02"/></geometry><material name="accent"/></visual>
  </link>
  <joint name="tilt_joint" type="revolute">
    <parent link="pan_link"/><child link="tilt_head"/>
    <origin xyz="0 0 0.08"/><axis xyz="0 1 0"/><limit lower="-1.0" upper="1.0"/>
  </joint>
</robot>
`;

const SWATCHES = ["#22d3ee", "#f59e0b", "#38bdf8", "#10b981", "#f43f5e", "#a855f7", "#eab308"];
const OBSTACLE_COLORS = ["#f97316", "#3b82f6", "#a855f7", "#10b981", "#ef4444", "#eab308"];

interface RoverRig {
  root: THREE.Group;
  wheelL: THREE.Group;
  wheelR: THREE.Group;
  turret: THREE.Group;
  sonarBeam: THREE.Mesh;
  sonarMat: THREE.MeshBasicMaterial;
  headlightL: THREE.MeshStandardMaterial;
  headlightR: THREE.MeshStandardMaterial;
  rgbBarMat: THREE.MeshStandardMaterial;
  irDotL: THREE.MeshBasicMaterial;
  irDotC: THREE.MeshBasicMaterial;
  irDotR: THREE.MeshBasicMaterial;
}

interface ArmRig {
  root: THREE.Group;
  yawGroup: THREE.Group;
  shoulderPivot: THREE.Group;
  elbowPivot: THREE.Group;
  clawL: THREE.Mesh;
  clawR: THREE.Mesh;
  statusMat: THREE.MeshStandardMaterial;
  reachRing: THREE.LineLoop;
}

interface PickupState {
  id: string;
  x: number;
  y: number;
  z: number;
  held: boolean;
}

export class Robot3DPanel {
  readonly el: HTMLElement;
  private readonly cb: Robot3DCallbacks;

  // UI elements
  private readonly viewportHost: HTMLElement;
  private readonly hudEl: HTMLElement;
  private readonly drawerEl: HTMLElement;
  private readonly drawerBody: HTMLElement;
  private readonly modeHintEl: HTMLElement;
  private readonly layoutBtn: HTMLButtonElement;
  private readonly customBtn: HTMLButtonElement;
  private readonly camSelect: HTMLSelectElement;
  private readonly presetSelect: HTMLSelectElement;
  private readonly toolBarEl: HTMLElement;
  private toolButtons = new Map<ToolMode, HTMLButtonElement>();
  private tabButtons = new Map<CustomTab, HTMLButtonElement>();

  // Three.js scene objects
  private renderer: THREE.WebGLRenderer | null = null;
  private scene3d = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(46, 1.5, 0.5, 1600);
  private controls: OrbitControls | null = null;
  private worldGroup = new THREE.Group();
  private obstacleMeshes = new Map<string, THREE.Mesh>();
  private floorPlane: THREE.Mesh | null = null;
  private trackPreviewLine: THREE.Line | null = null;
  private trailLine: THREE.Line | null = null;
  private trailPoints: THREE.Vector3[] = [];
  private roverRig: RoverRig | null = null;
  private armRig: ArmRig | null = null;
  private urdfRig: UrdfRig | null = null;
  private urdfManual = new Map<string, number>();
  private urdfDraft = "";
  private urdfError = "";
  private stlLoader = new STLLoader();
  private resizeObs: ResizeObserver | null = null;

  // Simulation state
  private currentScene: RobotScene;
  private activeBindings: RobotBindings = {};
  private partStates = new Map<string, Record<string, string | number>>();
  private lastSent = new Map<string, number>();
  private pose: RoverPose;
  private armAngles: ArmAngles = { base: 90, shoulder: 65, elbow: 70, gripper: 120 };
  private pickups = new Map<string, PickupState>();
  private polyline: [number, number][] = [];
  private lastUltrasonicCm = 400;
  private lastTofMm = 2000;
  private lastIr = { l: false, c: false, r: false };
  private lastWallMs = 0;
  private lastSimTimeMs: number | null = null;
  private rafId = 0;
  private disposed = false;
  private layoutMode: "split" | "full" = "split";
  private drawerOpen = false;
  private activeTab: CustomTab = "scene";
  private toolMode: ToolMode = "select";
  private selectedObsId: string | null = null;
  private draggingObsId: string | null = null;
  private drawPoints: [number, number][] = [];
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private jsonDraft = "";
  private jsonError = "";
  private lastHudAt = 0;
  private lastDeviceRefreshAt = 0;

  constructor(cb: Robot3DCallbacks) {
    this.cb = cb;
    this.currentScene = cb.getScene();
    this.pose = initialRoverPose(this.currentScene.chassis);

    this.presetSelect = h("select", {
      className: "r3d-select",
      "aria-label": t("3D World"),
      onchange: () => {
        const val = this.presetSelect.value as RobotPresetKind;
        if (!val) return;
        const next = defaultRobotScene(val);
        this.commitScene(next, true);
        this.presetSelect.value = "";
      },
    },
      h("option", { value: "" }, t("Templates…")),
      h("option", { value: "obstacle" }, t("Obstacle Arena")),
      h("option", { value: "line" }, t("Line Follower Track")),
      h("option", { value: "arm" }, t("4-DOF Robot Arm")),
      h("option", { value: "urdf" }, t("Custom URDF Robot")),
      h("option", { value: "blank" }, t("Blank Custom Arena")),
    ) as HTMLSelectElement;

    this.camSelect = h("select", {
      className: "r3d-select",
      "aria-label": t("Camera"),
      onchange: () => {
        const cam = this.camSelect.value as RobotCameraMode;
        this.commitScene({ ...this.currentScene, camera: cam }, false);
        this.applyCameraPreset(cam);
      },
    },
      h("option", { value: "orbit" }, t("Orbit")),
      h("option", { value: "chase" }, t("Chase")),
      h("option", { value: "top" }, t("Top-Down")),
      h("option", { value: "fpv" }, t("First-Person")),
    ) as HTMLSelectElement;
    this.camSelect.value = this.currentScene.camera;

    this.layoutBtn = h("button", {
      type: "button",
      className: "r3d-btn",
      title: t("Toggle Split / Full 3D view"),
      onclick: () => this.toggleLayout(),
    }, t("Full 3D")) as HTMLButtonElement;

    this.customBtn = h("button", {
      type: "button",
      className: "r3d-btn",
      title: t("Customize 3D world, devices & JSON"),
      "aria-pressed": "false",
      onclick: () => this.toggleDrawer(),
    }, t("Customize")) as HTMLButtonElement;

    const resetBtn = h("button", {
      type: "button",
      className: "r3d-btn",
      title: t("Reset robot position & objects"),
      onclick: () => this.resetPose(),
    }, t("Reset"));

    const closeBtn = h("button", {
      type: "button",
      className: "r3d-btn r3d-close",
      title: t("Close 3D Robot view"),
      "aria-label": t("Close"),
      onclick: () => this.cb.onClose?.(),
    }, "×");

    const topBar = h("div", { className: "r3d-bar" },
      h("div", { className: "r3d-bar-group" },
        h("span", { className: "r3d-title" }, "3D Robot"),
        this.presetSelect,
        this.camSelect,
      ),
      h("div", { className: "r3d-bar-group" },
        resetBtn,
        this.customBtn,
        this.layoutBtn,
        closeBtn,
      ),
    );

    const makeToolBtn = (mode: ToolMode, label: string, tip: string) => {
      const b = h("button", {
        type: "button",
        className: "r3d-tool-btn",
        title: tip,
        "aria-pressed": String(mode === this.toolMode),
        onclick: () => this.setToolMode(mode),
      }, label) as HTMLButtonElement;
      this.toolButtons.set(mode, b);
      return b;
    };

    this.toolBarEl = h("div", { className: "r3d-tools" },
      makeToolBtn("select", t("Move"), t("Orbit camera, or click & drag obstacles on the floor")),
      makeToolBtn("add-box", t("+ Box"), t("Click floor to place a box obstacle")),
      makeToolBtn("add-cyl", t("+ Pillar"), t("Click floor to place a cylinder obstacle")),
      makeToolBtn("add-cube", t("+ Cube"), t("Click floor to place a grab-able cube")),
      makeToolBtn("draw-track", t("Draw Line"), t("Click points on the floor to draw a custom line track")),
    );

    this.modeHintEl = h("div", { className: "r3d-mode-hint", hidden: true });
    this.hudEl = h("div", { className: "r3d-hud mono" });

    const tabRow = h("div", { className: "r3d-tabs", role: "tablist" },
      ...([["scene", t("Scene")], ["devices", t("Devices")], ["urdf", "URDF"], ["json", "JSON"]] as [CustomTab, string][]).map(([id, label]) => {
        const b = h("button", {
          type: "button",
          role: "tab",
          "aria-selected": String(id === this.activeTab),
          onclick: () => {
            this.activeTab = id;
            this.syncDrawerTabs();
            this.renderDrawer();
          },
        }, label) as HTMLButtonElement;
        this.tabButtons.set(id, b);
        return b;
      }),
    );
    this.drawerBody = h("div", { className: "r3d-drawer-body" });
    this.drawerEl = h("aside", { className: "r3d-drawer", hidden: true }, tabRow, this.drawerBody);

    this.viewportHost = h("div", { className: "r3d-viewport" }, this.toolBarEl, this.modeHintEl, this.hudEl);
    this.el = h("section", { className: "r3d-panel", "aria-label": t("3D Robot Simulation") },
      topBar,
      h("div", { className: "r3d-body" }, this.viewportHost, this.drawerEl),
    );

    this.initThree();
    this.rebuildWorld(true);
    this.startLoop();
  }

  private initThree(): void {
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.domElement.className = "r3d-canvas";
    this.viewportHost.prepend(renderer.domElement);
    this.renderer = renderer;

    this.scene3d.background = new THREE.Color("#0c1017");
    this.scene3d.fog = new THREE.Fog("#0c1017", 360, 760);

    // Balanced studio lighting
    const hemi = new THREE.HemisphereLight("#d8e8ff", "#1e2430", 0.95);
    this.scene3d.add(hemi);

    const key = new THREE.DirectionalLight("#ffffff", 1.35);
    key.position.set(110, 190, 95);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.near = 20;
    key.shadow.camera.far = 520;
    const d = 170;
    key.shadow.camera.left = -d;
    key.shadow.camera.right = d;
    key.shadow.camera.top = d;
    key.shadow.camera.bottom = -d;
    key.shadow.bias = -0.0005;
    this.scene3d.add(key);

    const rim = new THREE.DirectionalLight("#38bdf8", 0.45);
    rim.position.set(-130, 80, -110);
    this.scene3d.add(rim);

    this.scene3d.add(this.worldGroup);

    const controls = new OrbitControls(this.camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI * 0.485;
    controls.minDistance = 18;
    controls.maxDistance = 420;
    this.controls = controls;

    this.bindPointerInteraction(renderer.domElement);

    const ro = new ResizeObserver(() => this.resize());
    ro.observe(this.viewportHost);
    this.resizeObs = ro;
    this.resize();
  }

  private bindPointerInteraction(canvas: HTMLCanvasElement): void {
    const getFloorPoint = (ev: PointerEvent): THREE.Vector3 | null => {
      const rect = canvas.getBoundingClientRect();
      this.pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      this.pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      this.raycaster.setFromCamera(this.pointer, this.camera);
      const hit = new THREE.Vector3();
      return this.raycaster.ray.intersectPlane(this.groundPlane, hit) ? hit : null;
    };

    const pickObstacle = (ev: PointerEvent): string | null => {
      const rect = canvas.getBoundingClientRect();
      this.pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      this.pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      this.raycaster.setFromCamera(this.pointer, this.camera);
      const meshes = [...this.obstacleMeshes.values()];
      const hits = this.raycaster.intersectObjects(meshes, false);
      if (!hits.length) return null;
      return (hits[0].object.userData.obstacleId as string | undefined) ?? null;
    };

    canvas.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      if (this.toolMode === "select") {
        const hitId = pickObstacle(ev);
        if (hitId) {
          this.selectedObsId = hitId;
          this.draggingObsId = hitId;
          if (this.controls) this.controls.enabled = false;
          canvas.setPointerCapture(ev.pointerId);
          this.highlightSelectedObstacle();
          if (this.drawerOpen && this.activeTab === "scene") this.renderDrawer();
        } else if (this.selectedObsId) {
          this.selectedObsId = null;
          this.highlightSelectedObstacle();
        }
        return;
      }

      const pt = getFloorPoint(ev);
      if (!pt) return;
      const hx = this.currentScene.arena.width * 0.5 - 6;
      const hz = this.currentScene.arena.depth * 0.5 - 6;
      const x = Math.round(Math.max(-hx, Math.min(hx, pt.x)));
      const z = Math.round(Math.max(-hz, Math.min(hz, pt.z)));

      if (this.toolMode === "draw-track") {
        this.drawPoints.push([x, z]);
        this.updateTrackPreview();
        this.updateModeHint();
        if (this.drawPoints.length >= 3) {
          const next: RobotScene = {
            ...this.currentScene,
            arena: { ...this.currentScene.arena, floor: "mat" },
            track: { ...this.currentScene.track, preset: "custom", points: this.drawPoints.map((p) => [p[0], p[1]]) },
          };
          this.commitScene(next, false);
        }
        return;
      }

      const idx = this.currentScene.obstacles.length + 1;
      const color = OBSTACLE_COLORS[(idx - 1) % OBSTACLE_COLORS.length];
      let obs: RobotObstacle;
      if (this.toolMode === "add-cube") {
        obs = { id: `cube-${Date.now().toString(36).slice(-3)}`, shape: "box", x, z, w: 4.5, h: 4.5, d: 4.5, color, pickup: true };
      } else if (this.toolMode === "add-cyl") {
        obs = { id: `cyl-${Date.now().toString(36).slice(-3)}`, shape: "cylinder", x, z, w: 18, h: 18, d: 18, color };
      } else {
        obs = { id: `box-${Date.now().toString(36).slice(-3)}`, shape: "box", x, z, w: 20, h: 16, d: 20, color };
      }
      this.selectedObsId = obs.id;
      this.commitScene({ ...this.currentScene, obstacles: [...this.currentScene.obstacles, obs] }, false);
    });

    canvas.addEventListener("pointermove", (ev) => {
      if (!this.draggingObsId) return;
      const pt = getFloorPoint(ev);
      if (!pt) return;
      const obs = this.currentScene.obstacles.find((o) => o.id === this.draggingObsId);
      if (!obs) return;
      const hx = this.currentScene.arena.width * 0.5 - obs.w * 0.5;
      const hz = this.currentScene.arena.depth * 0.5 - obs.d * 0.5;
      obs.x = Math.round(Math.max(-hx, Math.min(hx, pt.x)) * 2) / 2;
      obs.z = Math.round(Math.max(-hz, Math.min(hz, pt.z)) * 2) / 2;
      const mesh = this.obstacleMeshes.get(obs.id);
      if (mesh) mesh.position.set(obs.x, obs.h * 0.5, obs.z);
      const pk = this.pickups.get(obs.id);
      if (pk) {
        pk.x = obs.x;
        pk.z = obs.z;
        pk.y = obs.h * 0.5;
        pk.held = false;
      }
    });

    const endDrag = () => {
      if (!this.draggingObsId) return;
      this.draggingObsId = null;
      if (this.controls) this.controls.enabled = true;
      this.commitScene({ ...this.currentScene, obstacles: this.currentScene.obstacles.map((o) => ({ ...o })) }, false);
    };
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
  }

  private setToolMode(mode: ToolMode): void {
    this.toolMode = mode;
    if (mode !== "draw-track") {
      this.drawPoints = [];
      this.clearTrackPreview();
    } else if (this.currentScene.track.preset === "custom" && this.currentScene.track.points?.length) {
      this.drawPoints = this.currentScene.track.points.map((p) => [p[0], p[1]]);
      this.updateTrackPreview();
    }
    for (const [k, b] of this.toolButtons) b.setAttribute("aria-pressed", String(k === mode));
    this.viewportHost.dataset.tool = mode;
    this.updateModeHint();
  }

  private updateModeHint(): void {
    if (this.toolMode === "select") {
      this.modeHintEl.hidden = true;
      return;
    }
    this.modeHintEl.hidden = false;
    if (this.toolMode === "draw-track") {
      this.modeHintEl.replaceChildren(
        h("span", {}, t("Click floor to add track waypoints ({0} pts)", this.drawPoints.length)),
        h("button", { type: "button", className: "r3d-mini-btn", onclick: () => { this.drawPoints.pop(); this.updateTrackPreview(); this.updateModeHint(); } }, t("Undo")),
        h("button", { type: "button", className: "r3d-mini-btn", onclick: () => { this.drawPoints = []; this.clearTrackPreview(); this.updateModeHint(); } }, t("Clear")),
        h("button", { type: "button", className: "r3d-mini-btn primary", onclick: () => this.setToolMode("select") }, t("Done")),
      );
      return;
    }
    const what = this.toolMode === "add-box" ? t("box") : this.toolMode === "add-cyl" ? t("pillar") : t("pickup cube");
    this.modeHintEl.replaceChildren(
      h("span", {}, t("Click anywhere on the arena floor to place a {0}", what)),
      h("button", { type: "button", className: "r3d-mini-btn primary", onclick: () => this.setToolMode("select") }, t("Done")),
    );
  }

  private toggleLayout(): void {
    this.layoutMode = this.layoutMode === "split" ? "full" : "split";
    this.layoutBtn.textContent = this.layoutMode === "full" ? t("Split") : t("Full 3D");
    this.cb.onLayoutChange?.(this.layoutMode);
    requestAnimationFrame(() => this.resize());
  }

  setLayout(mode: "split" | "full"): void {
    this.layoutMode = mode;
    this.layoutBtn.textContent = mode === "full" ? t("Split") : t("Full 3D");
    this.cb.onLayoutChange?.(mode);
    requestAnimationFrame(() => this.resize());
  }

  private toggleDrawer(force?: boolean): void {
    this.drawerOpen = force ?? !this.drawerOpen;
    this.drawerEl.hidden = !this.drawerOpen;
    this.customBtn.setAttribute("aria-pressed", String(this.drawerOpen));
    if (this.drawerOpen) {
      this.jsonDraft = JSON.stringify(this.currentScene, null, 2);
      this.jsonError = "";
      this.urdfDraft = this.currentScene.urdf || SAMPLE_URDF_ARM;
      this.urdfError = "";
      this.syncDrawerTabs();
      this.renderDrawer();
    }
    requestAnimationFrame(() => this.resize());
  }

  private syncDrawerTabs(): void {
    for (const [id, b] of this.tabButtons) b.setAttribute("aria-selected", String(id === this.activeTab));
  }

  /** External entry point when the user loads a new project/preset or edits robot JSON. */
  syncFromProject(resetPose = false): void {
    const next = this.cb.getScene();
    const kindChanged = next.kind !== this.currentScene.kind;
    this.currentScene = next;
    this.camSelect.value = next.camera;
    this.rebuildWorld(resetPose || kindChanged);
    if (this.drawerOpen) {
      if (this.activeTab !== "json") this.jsonDraft = JSON.stringify(this.currentScene, null, 2);
      this.renderDrawer();
    }
  }

  /** Apply a custom RobotScene programmatically (also exposed on window.lioslab.robot3d). */
  setCustomScene(raw: unknown, resetPose = true): boolean {
    const norm = normalizeRobotScene(raw);
    if (!norm) return false;
    this.commitScene(norm, resetPose);
    return true;
  }

  getScene(): RobotScene {
    return structuredClone(this.currentScene);
  }

  private commitScene(next: RobotScene, resetPose: boolean): void {
    const norm = normalizeRobotScene(next) ?? next;
    this.currentScene = norm;
    this.camSelect.value = norm.camera;
    this.cb.setScene(norm);
    this.rebuildWorld(resetPose);
    if (this.drawerOpen) {
      this.jsonDraft = JSON.stringify(norm, null, 2);
      this.jsonError = "";
      if (norm.urdf) this.urdfDraft = norm.urdf;
      this.renderDrawer();
    }
  }

  /** Reset rover pose, arm pickup cubes, and trail without changing circuit or scene layout. */
  resetPose(): void {
    this.pose = initialRoverPose(this.currentScene.chassis);
    this.armAngles = { base: 90, shoulder: 65, elbow: 70, gripper: 120 };
    this.trailPoints = [];
    this.updateTrailGeometry();
    this.pickups.clear();
    for (const o of this.currentScene.obstacles) {
      if (o.pickup) this.pickups.set(o.id, { id: o.id, x: o.x, y: o.h * 0.5, z: o.z, held: false });
      const mesh = this.obstacleMeshes.get(o.id);
      if (mesh) mesh.position.set(o.x, o.h * 0.5, o.z);
    }
    this.lastSent.clear();
    this.lastSimTimeMs = null;
    this.syncRigTransforms();
    this.pushSensorsToCircuit(true);
  }

  /** Receive live bench updates (motor speed, servo angles, LEDs) from the simulation worker. */
  applyBench(u: BenchUpdate): void {
    for (const [id, st] of Object.entries(u.shown)) {
      const prev = this.partStates.get(id);
      if (prev) Object.assign(prev, st);
      else this.partStates.set(id, { ...st });
    }
  }

  /** Receive simulation time advance in milliseconds so robot speed matches virtual clock (1%, 100%, 4x). */
  syncSimTime(simTimeMs: number): void {
    if (this.lastSimTimeMs !== null && simTimeMs < this.lastSimTimeMs - 5) {
      // Simulation was restarted/reset!
      this.resetPose();
    }
    this.lastSimTimeMs = simTimeMs;
  }

  /** Clear cached part states when circuit is rebuilt. */
  clearLive(): void {
    this.partStates.clear();
    this.lastSent.clear();
    this.activeBindings = resolveRobotBindings(this.cb.getParts(), this.currentScene, this.urdfRig?.parsed.joints);
    if (this.drawerOpen && this.activeTab === "devices") this.renderDrawer();
  }

  private resize(): void {
    if (!this.renderer) return;
    const w = Math.max(200, this.viewportHost.clientWidth);
    const ht = Math.max(160, this.viewportHost.clientHeight);
    this.camera.aspect = w / ht;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, ht, false);
  }

  private clearGroup(g: THREE.Group): void {
    while (g.children.length) {
      const child = g.children.pop()!;
      child.traverse((obj) => {
        const m = obj as THREE.Mesh;
        m.geometry?.dispose();
        if (Array.isArray(m.material)) m.material.forEach((mat) => mat.dispose());
        else (m.material as THREE.Material | undefined)?.dispose();
      });
    }
  }

  private rebuildWorld(resetPose: boolean): void {
    this.clearGroup(this.worldGroup);
    this.obstacleMeshes.clear();
    this.roverRig = null;
    this.armRig = null;
    this.urdfRig = null;
    this.floorPlane = null;
    this.trailLine = null;
    this.trackPreviewLine = null;

    const s = this.currentScene;
    const parsedUrdf = s.kind === "urdf" ? parseUrdf(s.urdf || SAMPLE_URDF_ARM) : null;
    this.activeBindings = resolveRobotBindings(this.cb.getParts(), s, parsedUrdf?.joints);
    this.polyline = s.kind === "rover" ? trackPolyline(s.track, s.arena) : [];

    // Background tone adapts subtly to arena floor style
    const bgHex = s.arena.floor === "mat" ? "#131922" : s.arena.floor === "wood" ? "#12151c" : "#0b1018";
    this.scene3d.background = new THREE.Color(bgHex);
    this.scene3d.fog = new THREE.Fog(bgHex, Math.max(260, s.arena.width * 1.4), Math.max(580, s.arena.width * 3.2));

    // Floor mesh with procedural high-res CanvasTexture
    const floorTex = this.createFloorTexture(s);
    const floorGeo = new THREE.PlaneGeometry(s.arena.width, s.arena.depth);
    const floorMat = new THREE.MeshStandardMaterial({
      map: floorTex,
      roughness: s.arena.floor === "mat" ? 0.85 : 0.72,
      metalness: s.arena.floor === "grid" ? 0.12 : 0.04,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.worldGroup.add(floor);
    this.floorPlane = floor;

    // Subtle platform plinth beneath floor
    const plinth = new THREE.Mesh(
      new THREE.BoxGeometry(s.arena.width + 4, 3, s.arena.depth + 4),
      new THREE.MeshStandardMaterial({ color: "#151b26", roughness: 0.85, metalness: 0.2 }),
    );
    plinth.position.y = -1.55;
    plinth.receiveShadow = true;
    this.worldGroup.add(plinth);

    // Perimeter walls
    if (s.arena.walls && s.arena.wallHeight > 0) {
      const wh = s.arena.wallHeight;
      const tWall = 3.2;
      const wallMat = new THREE.MeshStandardMaterial({ color: "#222b3a", roughness: 0.65, metalness: 0.25 });
      const stripeMat = new THREE.MeshStandardMaterial({ color: "#f59e0b", roughness: 0.45, metalness: 0.1 });
      const defs: [number, number, number, number][] = [
        [0, -s.arena.depth / 2 - tWall / 2, s.arena.width + tWall * 2, tWall],
        [0, s.arena.depth / 2 + tWall / 2, s.arena.width + tWall * 2, tWall],
        [-s.arena.width / 2 - tWall / 2, 0, tWall, s.arena.depth],
        [s.arena.width / 2 + tWall / 2, 0, tWall, s.arena.depth],
      ];
      for (const [wx, wz, ww, wd] of defs) {
        const wMesh = new THREE.Mesh(new THREE.BoxGeometry(ww, wh, wd), wallMat.clone());
        wMesh.position.set(wx, wh / 2, wz);
        wMesh.castShadow = true;
        wMesh.receiveShadow = true;
        this.worldGroup.add(wMesh);

        const cap = new THREE.Mesh(new THREE.BoxGeometry(ww, 1.1, wd), stripeMat.clone());
        cap.position.set(wx, wh + 0.55, wz);
        this.worldGroup.add(cap);
      }
    }

    // Obstacles & pickup cubes
    this.pickups.clear();
    for (const o of s.obstacles) {
      const geo = o.shape === "cylinder"
        ? new THREE.CylinderGeometry(o.w * 0.5, o.w * 0.5, o.h, 28)
        : new THREE.BoxGeometry(o.w, o.h, o.d);
      const mat = new THREE.MeshStandardMaterial({
        color: o.color,
        roughness: o.pickup ? 0.32 : 0.45,
        metalness: o.pickup ? 0.18 : 0.12,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(o.x, o.h * 0.5, o.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.obstacleId = o.id;
      this.worldGroup.add(mesh);
      this.obstacleMeshes.set(o.id, mesh);
      if (o.pickup) {
        this.pickups.set(o.id, { id: o.id, x: o.x, y: o.h * 0.5, z: o.z, held: false });
      }
    }
    this.highlightSelectedObstacle();

    // Build robot rig
    if (s.kind === "urdf" && parsedUrdf) {
      this.urdfRig = this.buildUrdfRig(parsedUrdf, s.urdfScale ?? 100);
      this.worldGroup.add(this.urdfRig.root);
    } else if (s.kind === "arm") {
      this.armRig = this.buildArmRig(s);
      this.worldGroup.add(this.armRig.root);
    } else {
      this.roverRig = this.buildRoverRig(s);
      this.worldGroup.add(this.roverRig.root);

      // Motion trail line
      const trailGeo = new THREE.BufferGeometry();
      const trailMat = new THREE.LineBasicMaterial({ color: s.chassis.color, transparent: true, opacity: 0.65 });
      const trail = new THREE.Line(trailGeo, trailMat);
      trail.frustumCulled = false;
      this.worldGroup.add(trail);
      this.trailLine = trail;
    }

    if (resetPose) {
      this.pose = initialRoverPose(s.chassis);
      this.trailPoints = [];
      this.applyCameraPreset(s.camera);
    }
    this.syncRigTransforms();
    this.pushSensorsToCircuit(true);
    this.updateTrackPreview();

    // Show/hide Draw Line tool depending on kind
    const drawBtn = this.toolButtons.get("draw-track");
    if (drawBtn) drawBtn.hidden = s.kind !== "rover";
  }

  private createFloorTexture(s: RobotScene): THREE.CanvasTexture {
    const texW = 1024;
    const texH = Math.max(512, Math.round(texW * (s.arena.depth / s.arena.width)));
    const canvas = document.createElement("canvas");
    canvas.width = texW;
    canvas.height = texH;
    const ctx = canvas.getContext("2d")!;

    if (s.arena.floor === "mat") {
      ctx.fillStyle = "#f1f5f9";
      ctx.fillRect(0, 0, texW, texH);
      // Subtle lab calibration grid on white mat
      ctx.strokeStyle = "rgba(15, 23, 42, 0.08)";
      ctx.lineWidth = 1;
      const pxPerCmX = texW / s.arena.width;
      const pxPerCmZ = texH / s.arena.depth;
      for (let x = -s.arena.width / 2; x <= s.arena.width / 2; x += 20) {
        const px = (x + s.arena.width / 2) * pxPerCmX;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, texH);
        ctx.stroke();
      }
      for (let z = -s.arena.depth / 2; z <= s.arena.depth / 2; z += 20) {
        const pz = (z + s.arena.depth / 2) * pxPerCmZ;
        ctx.beginPath();
        ctx.moveTo(0, pz);
        ctx.lineTo(texW, pz);
        ctx.stroke();
      }
      // Subtle outer border
      ctx.strokeStyle = "rgba(15, 23, 42, 0.2)";
      ctx.lineWidth = 6;
      ctx.strokeRect(8, 8, texW - 16, texH - 16);
    } else if (s.arena.floor === "wood") {
      ctx.fillStyle = "#1e232e";
      ctx.fillRect(0, 0, texW, texH);
      // Radial reach circles for desktop robotic arm
      const cx = texW / 2;
      const cy = texH / 2;
      const pxPerCm = texW / s.arena.width;
      ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
      ctx.lineWidth = 1.5;
      for (let r = 10; r <= 40; r += 10) {
        ctx.beginPath();
        ctx.arc(cx, cy, r * pxPerCm, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.strokeStyle = "rgba(56, 189, 248, 0.16)";
      ctx.beginPath();
      ctx.moveTo(0, cy);
      ctx.lineTo(texW, cy);
      ctx.moveTo(cx, 0);
      ctx.lineTo(cx, texH);
      ctx.stroke();
    } else {
      // Dark engineering lab grid
      ctx.fillStyle = "#111824";
      ctx.fillRect(0, 0, texW, texH);
      const pxPerCmX = texW / s.arena.width;
      const pxPerCmZ = texH / s.arena.depth;
      for (let x = -Math.floor(s.arena.width / 20) * 10; x <= s.arena.width / 2; x += 10) {
        const major = x % 50 === 0;
        ctx.strokeStyle = major ? "rgba(56, 189, 248, 0.22)" : "rgba(148, 163, 184, 0.08)";
        ctx.lineWidth = major ? 2 : 1;
        const px = (x + s.arena.width / 2) * pxPerCmX;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, texH);
        ctx.stroke();
      }
      for (let z = -Math.floor(s.arena.depth / 20) * 10; z <= s.arena.depth / 2; z += 10) {
        const major = z % 50 === 0;
        ctx.strokeStyle = major ? "rgba(56, 189, 248, 0.22)" : "rgba(148, 163, 184, 0.08)";
        ctx.lineWidth = major ? 2 : 1;
        const pz = (z + s.arena.depth / 2) * pxPerCmZ;
        ctx.beginPath();
        ctx.moveTo(0, pz);
        ctx.lineTo(texW, pz);
        ctx.stroke();
      }
    }

    // Draw line-follower track directly onto floor texture!
    if (this.polyline.length >= 2) {
      const pxPerCmX = texW / s.arena.width;
      const pxPerCmZ = texH / s.arena.depth;
      const toPx = (x: number, z: number): [number, number] => [
        (x + s.arena.width / 2) * pxPerCmX,
        (z + s.arena.depth / 2) * pxPerCmZ,
      ];
      ctx.save();
      ctx.strokeStyle = s.arena.floor === "mat" ? "#0f172a" : "#f8fafc";
      ctx.lineWidth = s.track.lineWidthCm * ((pxPerCmX + pxPerCmZ) * 0.5);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      const [sx, sz] = toPx(this.polyline[0][0], this.polyline[0][1]);
      ctx.moveTo(sx, sz);
      for (let i = 1; i < this.polyline.length; i++) {
        const [px, pz] = toPx(this.polyline[i][0], this.polyline[i][1]);
        ctx.lineTo(px, pz);
      }
      if (this.polyline.length >= 3) ctx.closePath();
      ctx.stroke();

      // Start/finish subtle accent tick
      ctx.fillStyle = "#f59e0b";
      const [fx, fz] = toPx(s.chassis.startX, s.chassis.startZ);
      ctx.beginPath();
      ctx.arc(fx, fz, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.anisotropy = 8;
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private buildRoverRig(s: RobotScene): RoverRig {
    const c = s.chassis;
    const root = new THREE.Group();

    const darkMetal = new THREE.MeshStandardMaterial({ color: "#1c222d", roughness: 0.55, metalness: 0.45 });
    const accentMat = new THREE.MeshStandardMaterial({ color: c.color, roughness: 0.35, metalness: 0.3 });
    const pcbMat = new THREE.MeshStandardMaterial({ color: "#0b6b72", roughness: 0.5, metalness: 0.15 });
    const redPcbMat = new THREE.MeshStandardMaterial({ color: "#b91c1c", roughness: 0.5, metalness: 0.2 });
    const silverMat = new THREE.MeshStandardMaterial({ color: "#cbd5e1", roughness: 0.25, metalness: 0.85 });

    // Lower deck chassis
    const bodyY = c.wheelRadius + 0.8;
    const lowerDeck = new THREE.Mesh(new THREE.BoxGeometry(c.length, 1.4, c.width * 0.84), darkMetal);
    lowerDeck.position.set(0, bodyY, 0);
    lowerDeck.castShadow = true;
    lowerDeck.receiveShadow = true;
    root.add(lowerDeck);

    // Tapered anodized top plate
    const topDeck = new THREE.Mesh(new THREE.BoxGeometry(c.length * 0.86, 0.8, c.width * 0.72), accentMat);
    topDeck.position.set(-0.4, bodyY + 2.8, 0);
    topDeck.castShadow = true;
    root.add(topDeck);

    // 4 Brass standoffs between decks
    const brassMat = new THREE.MeshStandardMaterial({ color: "#eab308", roughness: 0.3, metalness: 0.8 });
    for (const sx of [-c.length * 0.34, c.length * 0.32]) {
      for (const sz of [-c.width * 0.28, c.width * 0.28]) {
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 2.2, 8), brassMat);
        post.position.set(sx, bodyY + 1.6, sz);
        root.add(post);
      }
    }

    // Miniature MCU board on top deck
    const mcu = new THREE.Mesh(new THREE.BoxGeometry(6.8, 0.45, 5.2), pcbMat);
    mcu.position.set(-1.5, bodyY + 3.45, 0);
    root.add(mcu);
    const usb = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.9, 1.4), silverMat);
    usb.position.set(-4.6, bodyY + 3.85, 0);
    root.add(usb);

    // Miniature red L298N motor driver heatsink on lower deck
    const drv = new THREE.Mesh(new THREE.BoxGeometry(3.8, 1.6, 3.8), redPcbMat);
    drv.position.set(-1.5, bodyY + 1.4, 0);
    root.add(drv);

    // Rear caster ball
    const caster = new THREE.Mesh(new THREE.SphereGeometry(Math.min(1.5, c.wheelRadius * 0.45), 14, 14), silverMat);
    caster.position.set(-c.length * 0.38, Math.min(1.5, c.wheelRadius * 0.45), 0);
    root.add(caster);

    // Spoked rubber wheels (Left at -Z, Right at +Z; forward is +X)
    const makeWheel = (): THREE.Group => {
      const wg = new THREE.Group();
      const tire = new THREE.Mesh(
        new THREE.CylinderGeometry(c.wheelRadius, c.wheelRadius, 2.2, 24),
        new THREE.MeshStandardMaterial({ color: "#15181e", roughness: 0.9, metalness: 0.05 }),
      );
      tire.rotation.x = Math.PI / 2;
      tire.castShadow = true;
      wg.add(tire);

      const rim = new THREE.Mesh(new THREE.CylinderGeometry(c.wheelRadius * 0.62, c.wheelRadius * 0.62, 2.35, 16), accentMat);
      rim.rotation.x = Math.PI / 2;
      wg.add(rim);

      // Visible spoke bar so rotation is crystal clear!
      const spoke = new THREE.Mesh(new THREE.BoxGeometry(c.wheelRadius * 1.45, 0.65, 2.48), silverMat);
      wg.add(spoke);
      const spoke2 = new THREE.Mesh(new THREE.BoxGeometry(0.65, c.wheelRadius * 1.45, 2.48), silverMat);
      wg.add(spoke2);
      return wg;
    };

    const wheelL = makeWheel();
    wheelL.position.set(c.length * 0.14, c.wheelRadius, -c.wheelBase * 0.5);
    root.add(wheelL);

    const wheelR = makeWheel();
    wheelR.position.set(c.length * 0.14, c.wheelRadius, c.wheelBase * 0.5);
    root.add(wheelR);

    // Front HC-SR04 Ultrasonic turret (rotates if turretServo is bound)
    const turret = new THREE.Group();
    turret.position.set(c.length * 0.44, bodyY + 2.4, 0);
    const sonarPcb = new THREE.Mesh(new THREE.BoxGeometry(0.9, 2.4, 5.2), new THREE.MeshStandardMaterial({ color: "#1d4ed8", roughness: 0.45 }));
    turret.add(sonarPcb);
    for (const ez of [-1.45, 1.45]) {
      const eye = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 0.95, 1.3, 18), silverMat);
      eye.rotation.z = Math.PI / 2;
      eye.position.set(0.8, 0, ez);
      turret.add(eye);
      const meshInner = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 0.7, 1.38, 14), darkMetal);
      meshInner.rotation.z = Math.PI / 2;
      meshInner.position.set(0.84, 0, ez);
      turret.add(meshInner);
    }

    // Live translucent sonar cone along +X
    const coneGeo = new THREE.ConeGeometry(1, 1, 20, 1, true);
    coneGeo.translate(0, -0.5, 0);
    coneGeo.rotateZ(Math.PI / 2); // Tip at origin, flares toward +X
    const sonarMat = new THREE.MeshBasicMaterial({
      color: "#22d3ee",
      transparent: true,
      opacity: 0.18,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const sonarBeam = new THREE.Mesh(coneGeo, sonarMat);
    sonarBeam.position.set(1.4, 0, 0);
    turret.add(sonarBeam);
    root.add(turret);

    // Front LED headlights
    const headlightL = new THREE.MeshStandardMaterial({ color: "#ffffff", emissive: "#ffffff", emissiveIntensity: 0.25 });
    const headlightR = new THREE.MeshStandardMaterial({ color: "#ffffff", emissive: "#ffffff", emissiveIntensity: 0.25 });
    for (const [sz, mat] of [[-c.width * 0.28, headlightL], [c.width * 0.28, headlightR]] as [number, THREE.MeshStandardMaterial][]) {
      const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.65, 12, 12), mat);
      lamp.position.set(c.length * 0.5, bodyY + 0.3, sz);
      root.add(lamp);
    }

    // Rear RGB status bar
    const rgbBarMat = new THREE.MeshStandardMaterial({ color: "#334155", emissive: "#000000", emissiveIntensity: 0 });
    const rgbBar = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.85, c.width * 0.56), rgbBarMat);
    rgbBar.position.set(-c.length * 0.49, bodyY + 2.8, 0);
    root.add(rgbBar);

    // Under-nose IR line sensor bar (Left / Center / Right glowing indicators)
    const irBar = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.5, c.width * 0.62), darkMetal);
    irBar.position.set(c.length * 0.5, 1.3, 0);
    root.add(irBar);
    const makeIrDot = (z: number) => {
      const mat = new THREE.MeshBasicMaterial({ color: "#ef4444" });
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.55, 10, 10), mat);
      dot.position.set(c.length * 0.53, 1.1, z);
      root.add(dot);
      return mat;
    };
    const irDotL = makeIrDot(-2.8);
    const irDotC = makeIrDot(0);
    const irDotR = makeIrDot(2.8);

    return { root, wheelL, wheelR, turret, sonarBeam, sonarMat, headlightL, headlightR, rgbBarMat, irDotL, irDotC, irDotR };
  }

  private buildArmRig(s: RobotScene): ArmRig {
    const c = s.chassis;
    const root = new THREE.Group();
    const darkMetal = new THREE.MeshStandardMaterial({ color: "#1e2532", roughness: 0.5, metalness: 0.55 });
    const accentMat = new THREE.MeshStandardMaterial({ color: c.color, roughness: 0.35, metalness: 0.35 });
    const servoBlue = new THREE.MeshStandardMaterial({ color: "#2563eb", roughness: 0.45, metalness: 0.2 });
    const silverMat = new THREE.MeshStandardMaterial({ color: "#cbd5e1", roughness: 0.25, metalness: 0.85 });

    // Weighted desktop base
    const plinth = new THREE.Mesh(new THREE.CylinderGeometry(8.5, 9.5, 2.2, 32), darkMetal);
    plinth.position.y = 1.1;
    plinth.castShadow = true;
    plinth.receiveShadow = true;
    root.add(plinth);

    const statusMat = new THREE.MeshStandardMaterial({ color: c.color, emissive: c.color, emissiveIntensity: 0.5 });
    const ring = new THREE.Mesh(new THREE.TorusGeometry(8.2, 0.35, 10, 36), statusMat);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 2.25;
    root.add(ring);

    // Reach boundary indicator on floor
    const maxR = c.link1 + c.link2 + 4;
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i < 64; i++) {
      const a = (i / 64) * Math.PI * 2;
      pts.push(new THREE.Vector3(Math.cos(a) * maxR, 0.15, Math.sin(a) * maxR));
    }
    const reachRing = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineBasicMaterial({ color: c.color, transparent: true, opacity: 0.3 }),
    );
    root.add(reachRing);

    // Yaw turret
    const yawGroup = new THREE.Group();
    yawGroup.position.y = 2.2;
    root.add(yawGroup);

    const colH = Math.max(3, c.baseHeight - 2.2);
    const turretCol = new THREE.Mesh(new THREE.CylinderGeometry(5.2, 5.8, colH, 24), accentMat);
    turretCol.position.y = colH / 2;
    turretCol.castShadow = true;
    yawGroup.add(turretCol);

    // Shoulder pivot at y = baseHeight
    const shoulderPivot = new THREE.Group();
    shoulderPivot.position.y = colH;
    yawGroup.add(shoulderPivot);

    const shJoint = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.4, 5.2, 20), servoBlue);
    shJoint.rotation.x = Math.PI / 2;
    shoulderPivot.add(shJoint);

    // Lower arm twin beams along +X (length = link1)
    for (const zOff of [-1.8, 1.8]) {
      const beam = new THREE.Mesh(new THREE.BoxGeometry(c.link1, 2.4, 0.9), darkMetal);
      beam.position.set(c.link1 / 2, 0, zOff);
      beam.castShadow = true;
      shoulderPivot.add(beam);
    }
    const brace1 = new THREE.Mesh(new THREE.BoxGeometry(c.link1 * 0.6, 1.2, 3.0), accentMat);
    brace1.position.set(c.link1 * 0.5, 0, 0);
    shoulderPivot.add(brace1);

    // Elbow pivot at end of link1
    const elbowPivot = new THREE.Group();
    elbowPivot.position.set(c.link1, 0, 0);
    shoulderPivot.add(elbowPivot);

    const elJoint = new THREE.Mesh(new THREE.CylinderGeometry(2.0, 2.0, 4.6, 20), servoBlue);
    elJoint.rotation.x = Math.PI / 2;
    elbowPivot.add(elJoint);

    // Forearm link along +X (length = link2)
    const forearm = new THREE.Mesh(new THREE.BoxGeometry(c.link2, 2.0, 2.4), accentMat);
    forearm.position.set(c.link2 / 2, 0, 0);
    forearm.castShadow = true;
    elbowPivot.add(forearm);

    // Wrist & parallel gripper
    const wrist = new THREE.Mesh(new THREE.BoxGeometry(2.2, 2.4, 5.2), darkMetal);
    wrist.position.set(c.link2 + 1.0, 0, 0);
    elbowPivot.add(wrist);

    const clawGeo = new THREE.BoxGeometry(4.6, 1.3, 0.8);
    const clawL = new THREE.Mesh(clawGeo, silverMat);
    clawL.position.set(c.link2 + 4.0, 0, -1.8);
    clawL.castShadow = true;
    elbowPivot.add(clawL);

    const clawR = new THREE.Mesh(clawGeo, silverMat);
    clawR.position.set(c.link2 + 4.0, 0, 1.8);
    clawR.castShadow = true;
    elbowPivot.add(clawR);

    return { root, yawGroup, shoulderPivot, elbowPivot, clawL, clawR, statusMat, reachRing };
  }

  /** Build a live articulated Three.js kinematic tree from a parsed ROS URDF XML. */
  private buildUrdfRig(parsed: ParsedUrdf, scale: number): UrdfRig {
    const root = new THREE.Group();
    // ROS URDF is Z-up right-handed; rotate -90° around X so Z-up maps to Three.js Y-up!
    const rosRoot = new THREE.Group();
    rosRoot.rotation.x = -Math.PI / 2;
    rosRoot.scale.setScalar(scale);
    root.add(rosRoot);

    const jointsMap = new Map<string, UrdfJointHandle>();
    const childrenByParent = new Map<string, UrdfJoint[]>();
    for (const j of parsed.joints) {
      const list = childrenByParent.get(j.parent) ?? [];
      list.push(j);
      childrenByParent.set(j.parent, list);
    }

    const applyRpy = (obj: THREE.Object3D, rpy: [number, number, number]) => {
      obj.rotation.order = "ZYX";
      obj.rotation.set(rpy[0], rpy[1], rpy[2]);
    };

    const makeLinkGroup = (linkName: string, depth: number): THREE.Group => {
      const lg = new THREE.Group();
      lg.name = linkName;
      if (depth > 32) return lg;
      const link = parsed.links[linkName];
      if (link) {
        for (const vis of link.visuals) {
          const vg = new THREE.Group();
          vg.position.set(vis.originXyz[0], vis.originXyz[1], vis.originXyz[2]);
          applyRpy(vg, vis.originRpy);

          const c = vis.color ?? [0.65, 0.72, 0.82, 1];
          const mat = new THREE.MeshStandardMaterial({
            color: new THREE.Color(c[0], c[1], c[2]),
            opacity: c[3],
            transparent: c[3] < 0.99,
            roughness: 0.42,
            metalness: 0.25,
          });

          const g = vis.geometry;
          if (g.kind === "box") {
            const m = new THREE.Mesh(new THREE.BoxGeometry(g.size[0], g.size[1], g.size[2]), mat);
            m.castShadow = true;
            m.receiveShadow = true;
            vg.add(m);
          } else if (g.kind === "cylinder") {
            const geo = new THREE.CylinderGeometry(g.radius, g.radius, g.length, 24);
            geo.rotateX(Math.PI / 2);
            const m = new THREE.Mesh(geo, mat);
            m.castShadow = true;
            m.receiveShadow = true;
            vg.add(m);
          } else if (g.kind === "sphere") {
            const m = new THREE.Mesh(new THREE.SphereGeometry(g.radius, 20, 20), mat);
            m.castShadow = true;
            m.receiveShadow = true;
            vg.add(m);
          } else if (g.kind === "mesh") {
            const url = g.filename;
            if (/^(https?:|data:|\/)/i.test(url) && /\.stl(\?|$)/i.test(url)) {
              this.stlLoader.load(
                url,
                (geo) => {
                  if (this.disposed) {
                    geo.dispose();
                    return;
                  }
                  geo.computeVertexNormals();
                  const m = new THREE.Mesh(geo, mat);
                  m.scale.set(g.scale[0], g.scale[1], g.scale[2]);
                  m.castShadow = true;
                  m.receiveShadow = true;
                  vg.add(m);
                },
                undefined,
                () => {
                  const fb = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, 0.05), mat);
                  vg.add(fb);
                },
              );
            } else {
              const fb = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.05, 0.05), mat);
              fb.castShadow = true;
              vg.add(fb);
            }
          }
          lg.add(vg);
        }
      }

      for (const j of childrenByParent.get(linkName) ?? []) {
        const originGroup = new THREE.Group();
        originGroup.position.set(j.originXyz[0], j.originXyz[1], j.originXyz[2]);
        applyRpy(originGroup, j.originRpy);

        const pivot = new THREE.Group();
        pivot.name = `joint:${j.name}`;
        originGroup.add(pivot);

        const axisVec = new THREE.Vector3(j.axis[0], j.axis[1], j.axis[2]);
        if (axisVec.lengthSq() < 1e-6) axisVec.set(0, 0, 1);
        else axisVec.normalize();

        if (j.type !== "fixed") {
          jointsMap.set(j.name, { joint: j, pivot, axis: axisVec, value: 0 });
        }

        pivot.add(makeLinkGroup(j.child, depth + 1));
        lg.add(originGroup);
      }
      return lg;
    };

    if (parsed.rootLink) {
      rosRoot.add(makeLinkGroup(parsed.rootLink, 0));
    }
    return { root, parsed, joints: jointsMap };
  }

  private highlightSelectedObstacle(): void {
    for (const [id, mesh] of this.obstacleMeshes) {
      const mat = mesh.material as THREE.MeshStandardMaterial;
      if (id === this.selectedObsId) {
        mat.emissive.set("#ffffff");
        mat.emissiveIntensity = 0.25;
      } else {
        mat.emissive.set("#000000");
        mat.emissiveIntensity = 0;
      }
    }
  }

  private clearTrackPreview(): void {
    if (this.trackPreviewLine) {
      this.worldGroup.remove(this.trackPreviewLine);
      this.trackPreviewLine.geometry.dispose();
      (this.trackPreviewLine.material as THREE.Material).dispose();
      this.trackPreviewLine = null;
    }
  }

  private updateTrackPreview(): void {
    this.clearTrackPreview();
    if (this.toolMode !== "draw-track" || this.drawPoints.length < 2) return;
    const pts = this.drawPoints.map(([x, z]) => new THREE.Vector3(x, 0.6, z));
    if (pts.length >= 3) pts.push(pts[0].clone());
    const geo = new THREE.BufferGeometry().setFromPoints(pts);
    const mat = new THREE.LineBasicMaterial({ color: "#f59e0b" });
    this.trackPreviewLine = new THREE.Line(geo, mat);
    this.worldGroup.add(this.trackPreviewLine);
  }

  private applyCameraPreset(mode: RobotCameraMode): void {
    if (!this.controls) return;
    const s = this.currentScene;
    if (s.kind === "arm" || s.kind === "urdf") {
      if (mode === "top") {
        this.camera.position.set(0, 78, 12);
        this.controls.target.set(6, 8, 0);
      } else {
        this.camera.position.set(42, 34, 42);
        this.controls.target.set(6, 12, 0);
      }
      this.controls.update();
      return;
    }
    const span = Math.max(s.arena.width, s.arena.depth);
    if (mode === "top") {
      this.camera.position.set(0, span * 1.12, 8);
      this.controls.target.set(0, 0, 0);
    } else if (mode === "orbit") {
      this.camera.position.set(0, span * 0.56, span * 0.62);
      this.controls.target.set(0, 0, 0);
    }
    this.controls.update();
  }

  private readNum(partId: string | undefined, key: string, fallback = 0): number {
    if (!partId) return fallback;
    const v = this.partStates.get(partId)?.[key];
    return typeof v === "number" && Number.isFinite(v) ? v : fallback;
  }

  private stepSimulation(dtSec: number): void {
    const s = this.currentScene;
    const b = this.activeBindings;
    const running = this.cb.isRunning();

    if (s.kind === "rover") {
      let lTps = this.readNum(b.leftMotor, "speed", 0);
      let rTps = this.readNum(b.rightMotor, "speed", 0);
      if (b.leftInvert) lTps = -lTps;
      if (b.rightInvert) rTps = -rTps;
      if (!running) {
        lTps = 0;
        rTps = 0;
      }

      if (dtSec > 0 && running) {
        // Substep for tight line-follower accuracy & crisp collisions
        const steps = Math.max(1, Math.min(8, Math.ceil(dtSec / 0.016)));
        const subDt = dtSec / steps;
        for (let i = 0; i < steps; i++) {
          this.pose = stepRover(this.pose, lTps, rTps, subDt, s.chassis, s.arena, s.obstacles);
        }
        // Record trail point when moved >= 2 cm
        const last = this.trailPoints[this.trailPoints.length - 1];
        if (!last || Math.hypot(this.pose.x - last.x, this.pose.z - last.z) >= 2.2) {
          this.trailPoints.push(new THREE.Vector3(this.pose.x, 0.35, this.pose.z));
          if (this.trailPoints.length > 420) this.trailPoints.shift();
          this.updateTrailGeometry();
        }
      }
      this.pushSensorsToCircuit(false);
    } else if (s.kind === "urdf" && this.urdfRig) {
      const partsById = new Map(this.cb.getParts().map((p) => [p.id, p]));
      const jMap = b.urdfJoints ?? {};
      for (const [jName, handle] of this.urdfRig.joints) {
        const bind = jMap[jName];
        const part = bind?.partId ? partsById.get(bind.partId) : undefined;
        const j = handle.joint;
        const sign = bind?.invert ? -1 : 1;
        if (part) {
          if (part.type === "servo") {
            const deg = this.readNum(part.id, "angle", 90);
            const norm = bind?.invert ? 1 - deg / 180 : deg / 180;
            handle.value = j.lower + norm * (j.upper - j.lower);
          } else if (part.type === "motor") {
            const tps = running ? this.readNum(part.id, "speed", 0) : 0;
            handle.value += sign * tps * Math.PI * 2 * dtSec;
          } else if (part.type === "stepper" || part.type === "a4988") {
            const deg = this.readNum(part.id, "angle", 0);
            handle.value = sign * ((deg * Math.PI) / 180);
          }
        } else if (this.urdfManual.has(jName)) {
          handle.value = this.urdfManual.get(jName)!;
        }
        if (j.type === "prismatic") {
          const clamped = Math.max(j.lower, Math.min(j.upper, handle.value));
          handle.pivot.position.set(handle.axis.x * clamped, handle.axis.y * clamped, handle.axis.z * clamped);
          handle.pivot.quaternion.identity();
        } else {
          handle.pivot.position.set(0, 0, 0);
          handle.pivot.quaternion.setFromAxisAngle(handle.axis, handle.value);
        }
      }
    } else {
      // 4-DOF Robotic Arm: smooth servo tracking + physical pickup cube grabbing
      const readServo = (id: string | undefined, inv: boolean | undefined, fallback: number) => {
        if (!id) return fallback;
        const a = this.readNum(id, "angle", fallback);
        return inv ? 180 - a : a;
      };
      this.armAngles = {
        base: readServo(b.baseServo, b.baseInvert, 90),
        shoulder: readServo(b.shoulderServo, b.shoulderInvert, 65),
        elbow: readServo(b.elbowServo, b.elbowInvert, 70),
        gripper: readServo(b.gripperServo, b.gripperInvert, 120),
      };

      const eff = armEndEffectorPos(this.armAngles, s.chassis);
      const gripperClosed = eff.jawOpen < 0.38;
      let holdingAny = false;
      for (const pk of this.pickups.values()) if (pk.held) holdingAny = true;

      for (const pk of this.pickups.values()) {
        const obs = s.obstacles.find((o) => o.id === pk.id);
        const halfH = (obs?.h ?? 4.2) * 0.5;
        if (pk.held) {
          if (!gripperClosed) {
            pk.held = false;
            pk.y = halfH;
          } else {
            pk.x = eff.x;
            pk.y = Math.max(halfH, eff.y - 1.2);
            pk.z = eff.z;
          }
        } else if (gripperClosed && !holdingAny) {
          const d = Math.hypot(eff.x - pk.x, eff.y - pk.y, eff.z - pk.z);
          if (d < 7.2) {
            pk.held = true;
            holdingAny = true;
          }
        }
        const mesh = this.obstacleMeshes.get(pk.id);
        if (mesh) mesh.position.set(pk.x, pk.y, pk.z);
      }

      if (b.distance) {
        // Report distance from end-effector to nearest pickup cube
        let minD = 80;
        for (const pk of this.pickups.values()) {
          if (pk.held) {
            minD = 2;
            break;
          }
          const d = Math.hypot(eff.x - pk.x, eff.y - pk.y, eff.z - pk.z);
          if (d < minD) minD = d;
        }
        this.lastUltrasonicCm = Math.round(minD);
        this.emitSensor(b.distance, "cm", Math.max(2, Math.min(400, this.lastUltrasonicCm)), 1);
      }
    }

    this.syncRigTransforms();
  }

  private emitSensor(partId: string, key: string, value: number, eps: number, force = false): void {
    const k = `${partId}.${key}`;
    const prev = this.lastSent.get(k);
    if (!force && prev !== undefined && Math.abs(prev - value) < eps) return;
    this.lastSent.set(k, value);
    this.cb.onSensor(partId, key, value);
  }

  private pushSensorsToCircuit(force: boolean): void {
    const s = this.currentScene;
    if (s.kind !== "rover") return;
    const b = this.activeBindings;

    // Optional panning turret servo offset (90° = straight ahead)
    const turretDeg = b.turretServo ? this.readNum(b.turretServo, "angle", 90) - 90 : 0;
    const sensorYaw = this.pose.yaw + (turretDeg * Math.PI) / 180;
    const front = roverSensorWorld(this.pose, s.chassis.length * 0.5, 0);

    // HC-SR04 Ultrasonic (15-degree half-angle cone, 2..400 cm)
    const sonarDist = raycastArena(front.x, front.z, sensorYaw, 400, s.arena, s.obstacles, (12 * Math.PI) / 180);
    this.lastUltrasonicCm = Math.max(2, Math.min(400, Math.round(sonarDist)));
    if (b.distance) this.emitSensor(b.distance, "cm", this.lastUltrasonicCm, 1, force);

    // VL53L0X Laser ToF (tight single ray, 30..2000 mm)
    if (b.tof) {
      const tofCm = raycastArena(front.x, front.z, sensorYaw, 200, s.arena, s.obstacles, 0);
      this.lastTofMm = Math.max(30, Math.min(2000, Math.round(tofCm * 10)));
      this.emitSensor(b.tof, "mm", this.lastTofMm, 5, force);
    }

    // Under-nose IR sensors (Left / Center / Right) — detect black line on track, OR close obstacle if no track!
    const hasTrack = this.polyline.length >= 2;
    const evalIr = (rightOffCm: number): boolean => {
      const pt = roverSensorWorld(this.pose, s.chassis.length * 0.53, rightOffCm);
      if (hasTrack) return isPointOnTrack(pt.x, pt.z, this.polyline, s.track.lineWidthCm);
      const d = raycastArena(pt.x, pt.z, this.pose.yaw, 22, s.arena, s.obstacles, 0);
      return d < 16;
    };
    const irL = evalIr(-2.8);
    const irC = evalIr(0);
    const irR = evalIr(2.8);
    this.lastIr = { l: irL, c: irC, r: irR };
    if (b.irLeft) this.emitSensor(b.irLeft, "near", irL ? 1 : 0, 0.5, force);
    if (b.irCenter) this.emitSensor(b.irCenter, "near", irC ? 1 : 0, 0.5, force);
    if (b.irRight) this.emitSensor(b.irRight, "near", irR ? 1 : 0, 0.5, force);

    // MPU-6050 IMU feedback (yaw angular rate in °/s, forward accel in g)
    if (b.imu) {
      const gz = Math.max(-250, Math.min(250, Math.round((this.pose.omega * 180) / Math.PI)));
      const ax = Math.max(-2, Math.min(2, Math.round((this.pose.accel / 981) * 100) / 100));
      this.emitSensor(b.imu, "gz", gz, 1, force);
      this.emitSensor(b.imu, "ax", ax, 0.02, force);
    }

    // HMC5883L Compass heading (0..359°)
    if (b.compass) {
      const hdg = (((this.pose.yaw * 180) / Math.PI) % 360 + 360) % 360;
      this.emitSensor(b.compass, "heading", Math.round(hdg) % 360, 1, force);
    }
  }

  private syncRigTransforms(): void {
    const s = this.currentScene;
    const b = this.activeBindings;

    if (this.roverRig) {
      const r = this.roverRig;
      r.root.position.set(this.pose.x, 0, this.pose.z);
      // Three.js rotation.y rotates +X toward -Z, so negate pose.yaw (where +PI/2 points to +Z)
      r.root.rotation.y = -this.pose.yaw;
      r.wheelL.rotation.z = -this.pose.wheelLeftRad;
      r.wheelR.rotation.z = -this.pose.wheelRightRad;

      const turretDeg = b.turretServo ? this.readNum(b.turretServo, "angle", 90) - 90 : 0;
      r.turret.rotation.y = (-turretDeg * Math.PI) / 180;

      // Sonar cone visual feedback
      const showSonar = Boolean(b.distance || b.tof || s.obstacles.length > 0);
      r.sonarBeam.visible = showSonar;
      if (showSonar) {
        const beamLen = Math.max(4, Math.min(85, this.lastUltrasonicCm));
        const beamRad = Math.tan((12 * Math.PI) / 180) * beamLen;
        r.sonarBeam.scale.set(beamLen, beamRad, beamRad);
        const col = this.lastUltrasonicCm < 18 ? "#ef4444" : this.lastUltrasonicCm < 35 ? "#f59e0b" : "#22d3ee";
        r.sonarMat.color.set(col);
        r.sonarMat.opacity = this.lastUltrasonicCm < 28 ? 0.34 : 0.16;
      }

      // LED headlights & RGB status bar
      const ledOn = b.led ? this.readNum(b.led, "brightness", this.readNum(b.led, "on", 0)) : 0;
      const headInt = b.led ? 0.15 + ledOn * 1.4 : 0.35;
      r.headlightL.emissiveIntensity = headInt;
      r.headlightR.emissiveIntensity = headInt;

      if (b.rgbLed) {
        const rv = this.readNum(b.rgbLed, "r", 0);
        const gv = this.readNum(b.rgbLed, "g", 0);
        const bv = this.readNum(b.rgbLed, "b", 0);
        const max = Math.max(rv, gv, bv);
        r.rgbBarMat.emissive.setRGB(rv, gv, bv);
        r.rgbBarMat.emissiveIntensity = max > 0.05 ? 1.5 : 0;
      } else {
        r.rgbBarMat.emissive.set(s.chassis.color);
        r.rgbBarMat.emissiveIntensity = this.cb.isRunning() ? 0.65 : 0.15;
      }

      // IR dots glow green when active (on black line / near obstacle)
      r.irDotL.color.set(this.lastIr.l ? "#22c55e" : "#475569");
      r.irDotC.color.set(this.lastIr.c ? "#22c55e" : "#475569");
      r.irDotR.color.set(this.lastIr.r ? "#22c55e" : "#475569");

      // Chase & FPV dynamic cameras
      if (s.camera === "chase" && this.controls) {
        const backX = this.pose.x - Math.cos(this.pose.yaw) * 44;
        const backZ = this.pose.z - Math.sin(this.pose.yaw) * 44;
        this.camera.position.lerp(new THREE.Vector3(backX, 28, backZ), 0.12);
        this.controls.target.lerp(new THREE.Vector3(this.pose.x + Math.cos(this.pose.yaw) * 14, 5, this.pose.z + Math.sin(this.pose.yaw) * 14), 0.16);
      } else if (s.camera === "fpv" && this.controls) {
        const eye = roverSensorWorld(this.pose, s.chassis.length * 0.3, 0);
        const look = roverSensorWorld(this.pose, s.chassis.length * 0.5 + 40, 0);
        this.camera.position.set(eye.x, s.chassis.wheelRadius + 5.5, eye.z);
        this.controls.target.set(look.x, s.chassis.wheelRadius + 3.5, look.z);
      }
    }

    if (this.armRig) {
      const a = this.armRig;
      const yaw = ((this.armAngles.base - 90) * Math.PI) / 180;
      const sh = (this.armAngles.shoulder * Math.PI) / 180;
      const elRel = ((this.armAngles.elbow - 90) * Math.PI) / 180;
      a.yawGroup.rotation.y = yaw;
      a.shoulderPivot.rotation.z = sh;
      a.elbowPivot.rotation.z = elRel;
      const open = 0.75 + (this.armAngles.gripper / 180) * 2.1;
      a.clawL.position.z = -open;
      a.clawR.position.z = open;
    }
  }

  private updateTrailGeometry(): void {
    if (!this.trailLine) return;
    this.trailLine.geometry.dispose();
    this.trailLine.geometry = new THREE.BufferGeometry().setFromPoints(this.trailPoints);
  }

  private updateHud(now: number): void {
    if (now - this.lastHudAt < 100) return;
    this.lastHudAt = now;
    const s = this.currentScene;
    const b = this.activeBindings;

    if (s.kind === "urdf") {
      if (!this.urdfRig || !this.urdfRig.joints.size) {
        this.hudEl.textContent = t("URDF loaded ({0}) — add movable joints or open URDF tab to edit", this.urdfRig?.parsed.name ?? "empty");
        return;
      }
      const items: string[] = [`URDF: ${this.urdfRig.parsed.name}`];
      for (const [jName, handle] of [...this.urdfRig.joints.entries()].slice(0, 4)) {
        const val = handle.joint.type === "prismatic"
          ? `${(handle.value * 100).toFixed(1)}cm`
          : `${Math.round((handle.value * 180) / Math.PI)}°`;
        items.push(`${jName} ${val}`);
      }
      this.hudEl.textContent = items.join(" · ");
      return;
    }

    if (s.kind === "arm") {
      const held = [...this.pickups.values()].find((p) => p.held);
      const anyServo = Boolean(b.baseServo || b.shoulderServo || b.elbowServo || b.gripperServo);
      this.hudEl.textContent = anyServo
        ? `Base ${Math.round(this.armAngles.base)}° · Sh ${Math.round(this.armAngles.shoulder)}° · El ${Math.round(this.armAngles.elbow)}° · Grip ${Math.round(this.armAngles.gripper)}°${held ? ` · HELD ${held.id}` : ""}`
        : t("No servos bound — add Servo (SG90) parts or load 4-DOF Robot Arm example");
      return;
    }

    const hasMotors = Boolean(b.leftMotor || b.rightMotor);
    if (!hasMotors) {
      this.hudEl.textContent = t("No DC motors bound — wire Motor parts or load a 3D Robotics example");
      return;
    }
    const lSpd = (b.leftInvert ? -1 : 1) * this.readNum(b.leftMotor, "speed", 0);
    const rSpd = (b.rightInvert ? -1 : 1) * this.readNum(b.rightMotor, "speed", 0);
    const hdg = Math.round((((this.pose.yaw * 180) / Math.PI) % 360 + 360) % 360);
    const parts: string[] = [
      `L ${lSpd.toFixed(1)} · R ${rSpd.toFixed(1)} tps`,
      `(${Math.round(this.pose.x)}, ${Math.round(this.pose.z)}) ${hdg}°`,
    ];
    if (b.distance) parts.push(`Sonar ${this.lastUltrasonicCm} cm`);
    if (b.tof) parts.push(`ToF ${this.lastTofMm} mm`);
    if (b.irLeft || b.irCenter || b.irRight) {
      parts.push(`IR ${b.irLeft ? (this.lastIr.l ? "●" : "○") : ""}${b.irCenter ? (this.lastIr.c ? "●" : "○") : ""}${b.irRight ? (this.lastIr.r ? "●" : "○") : ""}`);
    }
    this.hudEl.textContent = parts.join("  |  ");

    if (this.drawerOpen && this.activeTab === "devices" && now - this.lastDeviceRefreshAt > 400) {
      this.lastDeviceRefreshAt = now;
      this.refreshLiveDeviceBadges();
    }
  }

  private startLoop(): void {
    const tick = (now: number) => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(tick);
      if (this.el.hidden) return;
      const dt = this.lastWallMs ? Math.min(0.06, Math.max(0, (now - this.lastWallMs) / 1000)) : 0;
      this.lastWallMs = now;
      this.stepSimulation(dt);
      this.controls?.update();
      if (this.renderer) this.renderer.render(this.scene3d, this.camera);
      this.updateHud(now);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  // ---- Customizer Drawer UI (Scene / Devices / JSON) ----

  private renderDrawer(): void {
    this.drawerBody.replaceChildren();
    if (this.activeTab === "scene") this.renderSceneTab();
    else if (this.activeTab === "devices") this.renderDevicesTab();
    else if (this.activeTab === "urdf") this.renderUrdfTab();
    else this.renderJsonTab();
  }

  private renderSceneTab(): void {
    const s = this.currentScene;
    const upd = (patch: Partial<RobotScene>, resetPose = false) => this.commitScene({ ...this.currentScene, ...patch }, resetPose);
    const updArena = (patch: Partial<RobotScene["arena"]>) => upd({ arena: { ...this.currentScene.arena, ...patch } }, false);
    const updChassis = (patch: Partial<RobotScene["chassis"]>, reset = false) => upd({ chassis: { ...this.currentScene.chassis, ...patch } }, reset);

    const numInput = (label: string, val: number, min: number, max: number, step: number, unit: string, onSet: (v: number) => void) => {
      const inp = h("input", {
        type: "number",
        value: String(val),
        min: String(min),
        max: String(max),
        step: String(step),
        onchange: () => {
          const n = Number(inp.value);
          if (Number.isFinite(n)) onSet(n);
        },
      }) as HTMLInputElement;
      return h("label", { className: "r3d-field" }, h("span", {}, label), h("span", { className: "r3d-num" }, inp, unit ? h("small", {}, unit) : null));
    };

    const kindSelect = h("select", {
      onchange: (ev: Event) => {
        const k = (ev.target as HTMLSelectElement).value as RobotKind;
        const base = defaultRobotScene(k === "arm" ? "arm" : k === "urdf" ? "urdf" : "obstacle");
        this.commitScene({ ...base, bindings: { ...this.currentScene.bindings, auto: true } }, true);
      },
    },
      h("option", { value: "rover", selected: s.kind === "rover" }, t("2WD Differential Rover")),
      h("option", { value: "arm", selected: s.kind === "arm" }, t("4-DOF Robotic Arm")),
      h("option", { value: "urdf", selected: s.kind === "urdf" }, t("Custom URDF Robot")),
    );

    const floorSelect = h("select", {
      onchange: (ev: Event) => updArena({ floor: (ev.target as HTMLSelectElement).value as RobotFloorStyle }),
    },
      h("option", { value: "grid", selected: s.arena.floor === "grid" }, t("Dark Lab Grid")),
      h("option", { value: "mat", selected: s.arena.floor === "mat" }, t("White Track Mat")),
      h("option", { value: "wood", selected: s.arena.floor === "wood" }, t("Workbench")),
    );

    const colorInp = h("input", {
      type: "color",
      value: s.chassis.color,
      onchange: () => updChassis({ color: colorInp.value }),
    }) as HTMLInputElement;

    const swatches = h("div", { className: "r3d-swatches" },
      ...SWATCHES.map((c) => h("button", {
        type: "button",
        className: `r3d-swatch${s.chassis.color.toLowerCase() === c ? " active" : ""}`,
        style: `background:${c}`,
        title: c,
        onclick: () => updChassis({ color: c }),
      })),
      colorInp,
    );

    const robotSec = h("div", { className: "r3d-sec" },
      h("h4", {}, t("Robot")),
      h("label", { className: "r3d-field" }, h("span", {}, t("Type")), kindSelect),
      h("div", { className: "r3d-field" }, h("span", {}, t("Color")), swatches),
      ...(s.kind === "rover" ? [
        numInput(t("Wheel radius"), s.chassis.wheelRadius, 1.5, 10, 0.2, "cm", (v) => updChassis({ wheelRadius: v })),
        numInput(t("Wheel base"), s.chassis.wheelBase, 6, 40, 0.5, "cm", (v) => updChassis({ wheelBase: v })),
        numInput(t("Speed scale"), s.chassis.speedScale, 0.2, 4, 0.1, "×", (v) => updChassis({ speedScale: v })),
        numInput(t("Start X"), s.chassis.startX, -200, 200, 5, "cm", (v) => updChassis({ startX: v }, true)),
        numInput(t("Start Z"), s.chassis.startZ, -200, 200, 5, "cm", (v) => updChassis({ startZ: v }, true)),
        numInput(t("Start yaw"), s.chassis.startYawDeg, -180, 180, 15, "°", (v) => updChassis({ startYawDeg: v }, true)),
      ] : s.kind === "urdf" ? [
        numInput(t("URDF scale"), s.urdfScale ?? 100, 1, 500, 10, "×", (v) => upd({ urdfScale: v })),
        h("button", {
          type: "button",
          className: "r3d-btn full",
          onclick: () => {
            this.activeTab = "urdf";
            this.syncDrawerTabs();
            this.renderDrawer();
          },
        }, t("Edit / Import URDF XML…")),
      ] : [
        numInput(t("Base height"), s.chassis.baseHeight, 4, 22, 1, "cm", (v) => updChassis({ baseHeight: v })),
        numInput(t("Lower arm L1"), s.chassis.link1, 6, 30, 1, "cm", (v) => updChassis({ link1: v })),
        numInput(t("Forearm L2"), s.chassis.link2, 6, 30, 1, "cm", (v) => updChassis({ link2: v })),
      ]),
    );

    const wallsChk = h("input", {
      type: "checkbox",
      checked: s.arena.walls,
      onchange: () => updArena({ walls: wallsChk.checked }),
    }) as HTMLInputElement;

    const arenaSec = h("div", { className: "r3d-sec" },
      h("h4", {}, t("Arena")),
      h("label", { className: "r3d-field" }, h("span", {}, t("Floor")), floorSelect),
      numInput(t("Width"), s.arena.width, 40, 600, 10, "cm", (v) => updArena({ width: v })),
      numInput(t("Depth"), s.arena.depth, 40, 600, 10, "cm", (v) => updArena({ depth: v })),
      h("label", { className: "r3d-check" }, wallsChk, h("span", {}, t("Perimeter walls"))),
      ...(s.arena.walls ? [numInput(t("Wall height"), s.arena.wallHeight, 4, 50, 2, "cm", (v) => updArena({ wallHeight: v }))] : []),
    );

    const children: HTMLElement[] = [robotSec, arenaSec];

    if (s.kind === "rover") {
      const trackSelect = h("select", {
        onchange: (ev: Event) => {
          const preset = (ev.target as HTMLSelectElement).value as RobotTrackPreset;
          upd({
            arena: { ...this.currentScene.arena, floor: preset !== "none" ? "mat" : this.currentScene.arena.floor },
            track: { ...this.currentScene.track, preset },
          });
        },
      },
        h("option", { value: "none", selected: s.track.preset === "none" }, t("None")),
        h("option", { value: "circuit", selected: s.track.preset === "circuit" }, t("Circuit (S-Curve)")),
        h("option", { value: "oval", selected: s.track.preset === "oval" }, t("Oval")),
        h("option", { value: "figure8", selected: s.track.preset === "figure8" }, t("Figure-8")),
        h("option", { value: "slalom", selected: s.track.preset === "slalom" }, t("Slalom")),
        h("option", { value: "custom", selected: s.track.preset === "custom" }, t("Custom Drawn")),
      );
      children.push(h("div", { className: "r3d-sec" },
        h("h4", {}, t("Line Track")),
        h("label", { className: "r3d-field" }, h("span", {}, t("Shape")), trackSelect),
        numInput(t("Line width"), s.track.lineWidthCm, 1.5, 12, 0.5, "cm", (v) => upd({ track: { ...this.currentScene.track, lineWidthCm: v } })),
        h("button", {
          type: "button",
          className: "r3d-btn full",
          onclick: () => this.setToolMode("draw-track"),
        }, t("Draw custom track on floor")),
      ));
    }

    // Obstacles / Pickup objects list
    const obsList = h("div", { className: "r3d-obs-list" },
      ...s.obstacles.map((o) => {
        const isSel = o.id === this.selectedObsId;
        return h("div", { className: `r3d-obs-row${isSel ? " selected" : ""}` },
          h("span", { className: "r3d-obs-dot", style: `background:${o.color}` }),
          h("span", {
            className: "r3d-obs-name",
            onclick: () => {
              this.selectedObsId = o.id;
              this.highlightSelectedObstacle();
              this.renderDrawer();
            },
          }, `${o.id} (${Math.round(o.x)}, ${Math.round(o.z)})`),
          h("button", {
            type: "button",
            className: "r3d-mini-btn",
            title: t("Remove"),
            onclick: () => {
              if (this.selectedObsId === o.id) this.selectedObsId = null;
              upd({ obstacles: this.currentScene.obstacles.filter((x) => x.id !== o.id) });
            },
          }, "×"),
        );
      }),
    );

    children.push(h("div", { className: "r3d-sec" },
      h("h4", {}, t("Obstacles & Objects ({0})", s.obstacles.length)),
      h("div", { className: "r3d-row-btns" },
        h("button", { type: "button", className: "r3d-mini-btn", onclick: () => this.setToolMode("add-box") }, t("+ Box")),
        h("button", { type: "button", className: "r3d-mini-btn", onclick: () => this.setToolMode("add-cyl") }, t("+ Pillar")),
        h("button", { type: "button", className: "r3d-mini-btn", onclick: () => this.setToolMode("add-cube") }, t("+ Cube")),
        ...(s.obstacles.length ? [h("button", { type: "button", className: "r3d-mini-btn", onclick: () => upd({ obstacles: [] }) }, t("Clear"))] : []),
      ),
      obsList,
    ));

    this.drawerBody.append(...children);
  }

  private renderDevicesTab(): void {
    const s = this.currentScene;
    const parts = this.cb.getParts();
    this.activeBindings = resolveRobotBindings(parts, s, this.urdfRig?.parsed.joints);

    const autoChk = h("input", {
      type: "checkbox",
      checked: s.bindings.auto !== false,
      onchange: () => this.commitScene({ ...s, bindings: { ...s.bindings, auto: autoChk.checked } }, false),
    }) as HTMLInputElement;

    const resetAutoBtn = h("button", {
      type: "button",
      className: "r3d-mini-btn",
      onclick: () => this.commitScene({ ...s, bindings: { auto: true } }, false),
    }, t("Auto-bind"));

    const slot = (
      label: string,
      key: keyof RobotBindings,
      allowedTypes: string[],
      invertKey?: keyof RobotBindings,
    ): HTMLElement => {
      const matching = parts.filter((p) => allowedTypes.includes(p.type));
      const explicitVal = (s.bindings[key] as string | undefined) ?? "";
      const resolvedVal = (this.activeBindings[key] as string | undefined) ?? "";
      const sel = h("select", {
        onchange: () => {
          const nextB: RobotBindings = { ...this.currentScene.bindings };
          const v = sel.value;
          if (v === "__none__") {
            delete nextB[key];
            nextB.auto = false;
          } else if (v === "") {
            delete nextB[key];
          } else {
            (nextB as Record<string, unknown>)[key] = v;
          }
          this.commitScene({ ...this.currentScene, bindings: nextB }, false);
        },
      },
        h("option", { value: "", selected: explicitVal === "" }, resolvedVal ? t("Auto ({0})", resolvedVal) : t("Auto (none)")),
        h("option", { value: "__none__", selected: s.bindings.auto === false && !explicitVal }, t("Unbound")),
        ...matching.map((p) => h("option", { value: p.id, selected: explicitVal === p.id }, `${p.id} (${p.type})`)),
      ) as HTMLSelectElement;

      const invEl = invertKey ? (() => {
        const chk = h("input", {
          type: "checkbox",
          checked: Boolean(s.bindings[invertKey]),
          onchange: () => {
            const nextB: RobotBindings = { ...this.currentScene.bindings, [invertKey]: chk.checked || undefined };
            this.commitScene({ ...this.currentScene, bindings: nextB }, false);
          },
        }) as HTMLInputElement;
        return h("label", { className: "r3d-inv", title: t("Invert direction") }, chk, "Inv");
      })() : null;

      const badge = h("span", { className: "r3d-live mono", "data-slot": key }, this.slotLiveText(key));
      return h("div", { className: "r3d-dev-row" },
        h("div", { className: "r3d-dev-top" }, h("span", {}, label), badge),
        h("div", { className: "r3d-dev-ctrl" }, sel, invEl),
      );
    };

    const header = h("div", { className: "r3d-sec" },
      h("div", { className: "r3d-row-between" },
        h("label", { className: "r3d-check" }, autoChk, h("span", {}, t("Auto-detect bench parts"))),
        resetAutoBtn,
      ),
      h("p", { className: "r3d-help" }, t("Connect any DC motor, servo, ultrasonic, ToF, IR sensor, IMU, compass, or LED on the bench to this 3D robot.")),
    );

    const slots = s.kind === "urdf"
      ? this.renderUrdfJointSlots(parts)
      : s.kind === "rover"
      ? [
          h("h4", {}, t("Drive Actuators")),
          slot(t("Left Wheel"), "leftMotor", ["motor"], "leftInvert"),
          slot(t("Right Wheel"), "rightMotor", ["motor"], "rightInvert"),
          slot(t("Sensor Turret"), "turretServo", ["servo"]),
          h("h4", {}, t("Closed-Loop Sensors")),
          slot(t("Ultrasonic Front"), "distance", ["hc-sr04"]),
          slot(t("Laser ToF Front"), "tof", ["vl53l0x"]),
          slot(t("Left IR Line/Obs"), "irLeft", ["obstacle"]),
          slot(t("Center IR Line/Obs"), "irCenter", ["obstacle"]),
          slot(t("Right IR Line/Obs"), "irRight", ["obstacle"]),
          slot(t("IMU (Gyro/Accel)"), "imu", ["mpu6050"]),
          slot(t("Compass Heading"), "compass", ["hmc5883"]),
          h("h4", {}, t("Lights")),
          slot(t("Headlight LED"), "led", ["led"]),
          slot(t("RGB Status Bar"), "rgbLed", ["rgb-led"]),
        ]
      : [
          h("h4", {}, t("Arm Joints (Servos)")),
          slot(t("Base Yaw"), "baseServo", ["servo"], "baseInvert"),
          slot(t("Shoulder"), "shoulderServo", ["servo"], "shoulderInvert"),
          slot(t("Elbow"), "elbowServo", ["servo"], "elbowInvert"),
          slot(t("Gripper Claw"), "gripperServo", ["servo"], "gripperInvert"),
          h("h4", {}, t("Sensors & Lights")),
          slot(t("Gripper Distance"), "distance", ["hc-sr04"]),
          slot(t("Status LED"), "led", ["led"]),
        ];

    this.drawerBody.append(header, h("div", { className: "r3d-sec" }, ...slots));
  }

  private renderUrdfJointSlots(parts: readonly PartInstance[]): HTMLElement[] {
    const s = this.currentScene;
    const actuators = parts.filter((p) => ["servo", "motor", "stepper", "a4988"].includes(p.type));
    const movable = this.urdfRig ? [...this.urdfRig.joints.values()] : [];
    if (!movable.length) {
      return [h("p", { className: "r3d-help" }, t("No movable joints found in this URDF. Add revolute, continuous, or prismatic joints in the URDF tab."))];
    }
    const rows: HTMLElement[] = [h("h4", {}, t("URDF Joints ({0})", movable.length))];
    for (const handle of movable) {
      const j = handle.joint;
      const explicit = s.bindings.urdfJoints?.[j.name];
      const resolved = this.activeBindings.urdfJoints?.[j.name];
      const sel = h("select", {
        onchange: () => {
          const nextMap = { ...(this.currentScene.bindings.urdfJoints ?? {}) };
          if (sel.value === "__none__") {
            delete nextMap[j.name];
            this.commitScene({ ...this.currentScene, bindings: { ...this.currentScene.bindings, auto: false, urdfJoints: nextMap } }, false);
            return;
          }
          if (sel.value === "") delete nextMap[j.name];
          else nextMap[j.name] = { ...nextMap[j.name], partId: sel.value };
          this.commitScene({ ...this.currentScene, bindings: { ...this.currentScene.bindings, urdfJoints: nextMap } }, false);
        },
      },
        h("option", { value: "", selected: !explicit?.partId }, resolved?.partId ? t("Auto ({0})", resolved.partId) : t("Manual slider")),
        h("option", { value: "__none__", selected: s.bindings.auto === false && !explicit?.partId }, t("Manual only")),
        ...actuators.map((p) => h("option", { value: p.id, selected: explicit?.partId === p.id }, `${p.id} (${p.type})`)),
      ) as HTMLSelectElement;

      const invChk = h("input", {
        type: "checkbox",
        checked: Boolean(explicit?.invert),
        onchange: () => {
          const nextMap = { ...(this.currentScene.bindings.urdfJoints ?? {}) };
          nextMap[j.name] = { ...nextMap[j.name], invert: invChk.checked || undefined };
          this.commitScene({ ...this.currentScene, bindings: { ...this.currentScene.bindings, urdfJoints: nextMap } }, false);
        },
      }) as HTMLInputElement;

      const slider = h("input", {
        type: "range",
        className: "r3d-slider",
        min: String(j.type === "continuous" ? -Math.PI : j.lower),
        max: String(j.type === "continuous" ? Math.PI : j.upper),
        step: String(j.type === "prismatic" ? 0.001 : 0.02),
        value: String(handle.value),
        oninput: () => {
          this.urdfManual.set(j.name, Number(slider.value));
        },
      }) as HTMLInputElement;

      rows.push(h("div", { className: "r3d-dev-row" },
        h("div", { className: "r3d-dev-top" },
          h("span", {}, j.name),
          h("span", { className: "r3d-live mono" }, j.type),
        ),
        h("div", { className: "r3d-dev-ctrl" }, sel, h("label", { className: "r3d-inv" }, invChk, "Inv")),
        ...(!resolved?.partId ? [slider] : []),
      ));
    }
    return rows;
  }

  private renderUrdfTab(): void {
    const s = this.currentScene;
    const area = h("textarea", {
      className: "r3d-json mono",
      spellcheck: false,
      oninput: () => {
        this.urdfDraft = area.value;
      },
    }) as HTMLTextAreaElement;
    area.value = this.urdfDraft || s.urdf || SAMPLE_URDF_ARM;

    const errEl = h("p", { className: "r3d-err", hidden: !this.urdfError }, this.urdfError);

    const applyUrdf = (xmlText = area.value) => {
      const parsed = parseUrdf(xmlText);
      if (parsed.errors.length && !parsed.rootLink) {
        this.urdfError = parsed.errors.join("; ");
        errEl.textContent = this.urdfError;
        errEl.hidden = false;
        return;
      }
      this.urdfError = parsed.errors.length ? `Warning: ${parsed.errors.join("; ")}` : "";
      errEl.textContent = this.urdfError;
      errEl.hidden = !this.urdfError;
      this.urdfDraft = xmlText;
      this.urdfManual.clear();
      this.commitScene({
        ...this.currentScene,
        kind: "urdf",
        title: parsed.name || "URDF Robot",
        urdf: xmlText,
        urdfScale: this.currentScene.urdfScale ?? 100,
      }, true);
    };

    const fileInp = h("input", {
      type: "file",
      hidden: true,
      accept: ".urdf,.xml,.xacro",
      onchange: async () => {
        const f = fileInp.files?.[0];
        fileInp.value = "";
        if (!f) return;
        const text = await f.text();
        area.value = text;
        applyUrdf(text);
      },
    }) as HTMLInputElement;

    const exportUrdf = () => {
      const blob = new Blob([area.value], { type: "application/xml" });
      const url = URL.createObjectURL(blob);
      const a = h("a", { href: url, download: `${(this.urdfRig?.parsed.name || "robot").replace(/[^a-z0-9_-]+/gi, "-")}.urdf` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    this.drawerBody.append(
      h("div", { className: "r3d-sec r3d-json-wrap" },
        h("p", { className: "r3d-help" }, t("Load or edit standard ROS URDF XML (<link>, <visual>, <joint> revolute/continuous/prismatic/fixed, box/cylinder/sphere/STL mesh). Bind joints to servos, motors, or steppers in the Devices tab.")),
        h("div", { className: "r3d-row-btns" },
          h("button", { type: "button", className: "r3d-mini-btn primary", onclick: () => applyUrdf() }, t("Apply URDF")),
          h("button", { type: "button", className: "r3d-mini-btn", onclick: () => fileInp.click() }, t("Import .urdf")),
          h("button", { type: "button", className: "r3d-mini-btn", onclick: exportUrdf }, t("Export .urdf")),
          fileInp,
        ),
        h("div", { className: "r3d-row-btns" },
          h("button", { type: "button", className: "r3d-mini-btn", onclick: () => { area.value = SAMPLE_URDF_ARM; applyUrdf(SAMPLE_URDF_ARM); } }, t("4-DOF Arm URDF")),
          h("button", { type: "button", className: "r3d-mini-btn", onclick: () => { area.value = SAMPLE_URDF_PANTILT; applyUrdf(SAMPLE_URDF_PANTILT); } }, t("Pan-Tilt URDF")),
        ),
        errEl,
        area,
      ),
    );
  }

  private slotLiveText(key: keyof RobotBindings): string {
    const id = this.activeBindings[key] as string | undefined;
    if (!id) return "—";
    if (key === "leftMotor" || key === "rightMotor") return `${this.readNum(id, "speed", 0).toFixed(1)} tps`;
    if (key === "distance") return `${this.lastUltrasonicCm} cm`;
    if (key === "tof") return `${this.lastTofMm} mm`;
    if (key === "irLeft") return this.lastIr.l ? "LOW" : "HIGH";
    if (key === "irCenter") return this.lastIr.c ? "LOW" : "HIGH";
    if (key === "irRight") return this.lastIr.r ? "LOW" : "HIGH";
    if (key.endsWith("Servo")) return `${Math.round(this.readNum(id, "angle", 90))}°`;
    return id;
  }

  private refreshLiveDeviceBadges(): void {
    for (const el of this.drawerBody.querySelectorAll<HTMLElement>("[data-slot]")) {
      const k = el.dataset.slot as keyof RobotBindings;
      el.textContent = this.slotLiveText(k);
    }
  }

  private renderJsonTab(): void {
    const area = h("textarea", {
      className: "r3d-json mono",
      spellcheck: false,
      value: this.jsonDraft || JSON.stringify(this.currentScene, null, 2),
      oninput: () => {
        this.jsonDraft = area.value;
      },
    }) as HTMLTextAreaElement;
    area.value = this.jsonDraft || JSON.stringify(this.currentScene, null, 2);

    const errEl = h("p", { className: "r3d-err", hidden: !this.jsonError }, this.jsonError);

    const applyJson = () => {
      try {
        const parsed = JSON.parse(area.value);
        const norm = normalizeRobotScene(parsed);
        if (!norm) {
          this.jsonError = t("Invalid robot scene JSON.");
          errEl.textContent = this.jsonError;
          errEl.hidden = false;
          return;
        }
        this.jsonError = "";
        errEl.hidden = true;
        this.commitScene(norm, true);
      } catch (e) {
        this.jsonError = e instanceof Error ? e.message : String(e);
        errEl.textContent = this.jsonError;
        errEl.hidden = false;
      }
    };

    const fileInp = h("input", {
      type: "file",
      hidden: true,
      accept: ".json",
      onchange: async () => {
        const f = fileInp.files?.[0];
        fileInp.value = "";
        if (!f) return;
        area.value = await f.text();
        this.jsonDraft = area.value;
        applyJson();
      },
    }) as HTMLInputElement;

    const exportJson = () => {
      const blob = new Blob([JSON.stringify(this.currentScene, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = h("a", { href: url, download: `${(this.currentScene.title || "robot-scene").toLowerCase().replace(/[^a-z0-9]+/g, "-")}.robot.json` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    const copyBtn = h("button", {
      type: "button",
      className: "r3d-mini-btn",
      onclick: () => {
        void navigator.clipboard?.writeText(area.value);
        copyBtn.textContent = t("Copied");
        setTimeout(() => { copyBtn.textContent = t("Copy"); }, 1200);
      },
    }, t("Copy")) as HTMLButtonElement;

    this.drawerBody.append(
      h("div", { className: "r3d-sec r3d-json-wrap" },
        h("p", { className: "r3d-help" }, t("Edit or paste any RobotScene JSON to create custom arenas, tracks, obstacles, or device mappings. Saved automatically with your project.")),
        h("div", { className: "r3d-row-btns" },
          h("button", { type: "button", className: "r3d-mini-btn primary", onclick: applyJson }, t("Apply JSON")),
          copyBtn,
          h("button", { type: "button", className: "r3d-mini-btn", onclick: () => fileInp.click() }, t("Import")),
          h("button", { type: "button", className: "r3d-mini-btn", onclick: exportJson }, t("Export")),
          fileInp,
        ),
        errEl,
        area,
      ),
    );
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObs?.disconnect();
    this.controls?.dispose();
    this.clearGroup(this.worldGroup);
    this.renderer?.dispose();
  }
}
