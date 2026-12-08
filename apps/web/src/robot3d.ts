// Pure TSX-Based 3D Robot & Physics Simulation Panel (Three.js + `lioslab/3d`).
// Lazy-loaded only when the user opens the 3D view or loads a 3D Robotics example.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import {
  autoBuildRobotTwin,
  buildAiWorldPrompt,
  ChallengeTracker,
  DEFAULT_TSX_SCENE_CODE,
  defaultRobotScene,
  normalizeRobotScene,
  patchTrackInTsxCode,
  roverSensorWorld,
  simplifyTrackPoints,
  trackPolyline,
  TSX_SCENE_TEMPLATES,
  type BenchUpdate,
  type PartInstance,
  type RobotArena,
  type RobotCameraMode,
  type RobotPresetKind,
  type RobotScene,
  type RobotTrack,
  type RobotTrackPreset,
  type TsxHardwareHost,
  type TsxPanelControl,
  type TsxPanelSpec,
} from "@lioslab/sdk";
import { t } from "./lang.ts";
import { robotIcon, type RobotIconName } from "./robot-icons.ts";
import { TsxSceneRuntime } from "./robot-tsx-renderer.ts";
import { h } from "./svg.ts";

export interface Robot3DCallbacks {
  getScene: () => RobotScene;
  setScene: (scene: RobotScene) => void;
  getParts: () => readonly PartInstance[];
  getBoard?: () => string;
  getSketchExcerpt?: () => string;
  isRunning: () => boolean;
  onSensor: (partId: string, key: string, value: number) => void;
  /** Called when a `<Camera bind="..." />` renders a live 3D JPEG frame + center RGB for an OV2640 / ESP32-CAM part. */
  onCameraFrame?: (partId: string, jpeg: Uint8Array, rgb: [number, number, number]) => void;
  onSpawnBenchPart?: (type: string) => string | null;
  onOpenSceneFile?: () => void;
  onLayoutChange?: (mode: "split" | "full") => void;
  onClose?: () => void;
}

type ToolMode = "select" | "drop-box" | "drop-cyl" | "drop-cube" | "draw-track";
type DrawerTab = "tsx" | "hardware";

const DROP_COLORS = ["#f59e0b", "#38bdf8", "#a855f7", "#10b981", "#ef4444", "#eab308"];

const BENCH_QUICK_PARTS: readonly [string, string][] = [
  ["motor", "DC Motor"],
  ["l298n", "L298N Driver"],
  ["servo", "SG90 Servo"],
  ["hc-sr04", "HC-SR04 Sonar"],
  ["vl53l0x", "VL53L0X ToF"],
  ["obstacle", "IR Sensor"],
  ["ssd1306", "OLED 128×64"],
  ["led", "LED"],
];

export interface GpuCapability {
  tier: "hardware" | "software" | "none";
  webgpu: boolean;
  webgl2: boolean;
  rendererName: string;
}

const SOFTWARE_GPU_RE = /swiftshader|llvmpipe|softpipe|basic render|microsoft basic|mesa offscreen|lavapipe|subzero/i;

/**
 * Probe browser GPU capability before creating a Three.js context so software WebGL
 * or unsupported GPUs never force heavy shaders/shadows and choke the MCU emulator.
 */
export function detectGpuCapability(): GpuCapability {
  const webgpu = typeof navigator !== "undefined" && "gpu" in navigator;
  if (typeof document === "undefined") {
    return { tier: "none", webgpu, webgl2: false, rendererName: "" };
  }
  const probe = (opts: WebGLContextAttributes): { gl: WebGLRenderingContext | WebGL2RenderingContext; webgl2: boolean } | null => {
    const c = document.createElement("canvas");
    c.width = 1;
    c.height = 1;
    try {
      const gl2 = c.getContext("webgl2", opts) as WebGL2RenderingContext | null;
      if (gl2) return { gl: gl2, webgl2: true };
      const gl1 = (c.getContext("webgl", opts) ?? c.getContext("experimental-webgl", opts)) as WebGLRenderingContext | null;
      if (gl1) return { gl: gl1, webgl2: false };
    } catch {
      return null;
    }
    return null;
  };
  const release = (gl: WebGLRenderingContext | WebGL2RenderingContext) => {
    try {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      // ignore
    }
  };
  const readName = (gl: WebGLRenderingContext | WebGL2RenderingContext): string => {
    try {
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      if (ext) return String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "");
      return String(gl.getParameter(gl.RENDERER) || "");
    } catch {
      return "";
    }
  };

  // 1. Try strict hardware-accelerated context first
  const hw = probe({ failIfMajorPerformanceCaveat: true, powerPreference: "default" });
  if (hw) {
    const rendererName = readName(hw.gl);
    release(hw.gl);
    const tier = SOFTWARE_GPU_RE.test(rendererName) ? "software" : "hardware";
    return { tier, webgpu, webgl2: hw.webgl2, rendererName };
  }

  // 2. Fallback probe allowing software WebGL -> Lite 3D Mode
  const sw = probe({ failIfMajorPerformanceCaveat: false });
  if (sw) {
    const rendererName = readName(sw.gl);
    release(sw.gl);
    return { tier: "software", webgpu, webgl2: sw.webgl2, rendererName };
  }

  return { tier: "none", webgpu, webgl2: false, rendererName: "" };
}

export class Robot3DPanel {
  readonly el: HTMLElement;
  private readonly cb: Robot3DCallbacks;

  // UI elements
  private readonly viewportHost: HTMLElement;
  private readonly hudEl: HTMLElement;
  private readonly challengeEl: HTMLElement;
  private readonly drawerEl: HTMLElement;
  private readonly drawerBody: HTMLElement;
  private readonly layoutBtn: HTMLButtonElement;
  private readonly codeBtn: HTMLButtonElement;
  private readonly camSelect: HTMLSelectElement;
  private readonly presetSelect: HTMLSelectElement;
  private readonly toolBarEl: HTMLElement;
  private readonly trackBarEl: HTMLElement;
  private readonly trackPresetSelect: HTMLSelectElement;
  private readonly trackClosedBtn: HTMLButtonElement;
  private readonly trackSmoothBtn: HTMLButtonElement;
  private readonly trackWidthInput: HTMLInputElement;
  private readonly trackWidthLabel: HTMLElement;
  private readonly customPanelsHost: HTMLElement;
  private activeCustomDrawTool: Extract<TsxPanelControl, { kind: "draw-tool" }> | null = null;
  private floorMesh: THREE.Mesh | null = null;
  private toolButtons = new Map<ToolMode, HTMLButtonElement>();
  private tabButtons = new Map<DrawerTab, HTMLButtonElement>();

  // Three.js scene objects
  private renderer: THREE.WebGLRenderer | null = null;
  private scene3d = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(46, 1.5, 0.5, 1600);
  private controls: OrbitControls | null = null;
  private worldGroup = new THREE.Group();
  private readonly tsxRuntime = new TsxSceneRuntime();
  private readonly challenge = new ChallengeTracker();
  private trailLine: THREE.Line | null = null;
  private trailPosAttr: THREE.BufferAttribute | null = null;
  private trailCount = 0;
  private lastTrailX = Infinity;
  private lastTrailZ = Infinity;
  private readonly trailMax = 420;
  private drawPreviewLine: THREE.Line | null = null;
  private drawPreviewPosAttr: THREE.BufferAttribute | null = null;
  private readonly drawPreviewMax = 512;
  private drawingTrack: [number, number][] | null = null;
  private trackClosed = true;
  private trackSmooth = true;
  private trackWidthCm = 4.2;
  private resizeObs: ResizeObserver | null = null;

  // Scratch vectors & frame throttling
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();
  private readonly tmpHit = new THREE.Vector3();
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private renderDirty = true;
  private controlsActive = false;
  private lastRenderAt = 0;
  private renderCount = 0;
  private skippedFrames = 0;
  private lastRenderMs = 0;
  private gpu: GpuCapability = { tier: "hardware", webgpu: false, webgl2: true, rendererName: "" };
  private liteMode = false;
  private slowFrames = 0;
  private minFrameIntervalMs = 13.2;
  private contextLost = false;
  private keyLight: THREE.DirectionalLight | null = null;

  // Simulation & editor state
  private currentScene: RobotScene;
  private currentCamera: RobotCameraMode = "orbit";
  private partStates = new Map<string, Record<string, string | number>>();
  private lastSent = new Map<string, number>();
  private displayTextures = new Map<string, { tex: THREE.DataTexture; w: number; h: number }>();
  private lastWallMs = 0;
  private lastSimTimeMs: number | null = null;
  private rafId = 0;
  private disposed = false;
  private layoutMode: "split" | "full" = "split";
  private drawerOpen = false;
  private activeTab: DrawerTab = "hardware";
  private toolMode: ToolMode = "select";
  private draggingBodyId: string | null = null;
  private tsxDraft = "";
  private tsxError = "";
  private toastMsg = "";
  private toastUntil = 0;
  private lastHudAt = 0;
  private lastHardwareRefreshAt = 0;

  private readonly onVisChange = () => {
    if (document.hidden) this.stopLoop();
    else if (!this.el.hidden) {
      this.renderDirty = true;
      this.startLoop();
    }
  };

  constructor(cb: Robot3DCallbacks) {
    this.cb = cb;
    this.currentScene = normalizeRobotScene(cb.getScene()) ?? defaultRobotScene("obstacle");
    this.currentCamera = this.currentScene.camera ?? "orbit";
    this.tsxDraft = this.currentScene.code;

    this.presetSelect = h(
      "select",
      {
        className: "r3d-select",
        "aria-label": t("3D World"),
        onchange: () => {
          const val = this.presetSelect.value as RobotPresetKind | "";
          if (!val) return;
          const next = defaultRobotScene(val);
          this.tsxDraft = next.code;
          this.commitScene(next, true);
          this.presetSelect.value = "";
        },
      },
      h("option", { value: "" }, t("Templates…")),
      ...TSX_SCENE_TEMPLATES.map((tpl) => h("option", { value: tpl.id }, tpl.label)),
    ) as HTMLSelectElement;

    this.camSelect = h(
      "select",
      {
        className: "r3d-select",
        "aria-label": t("Camera"),
        onchange: () => {
          const cam = this.camSelect.value as RobotCameraMode;
          this.currentCamera = cam;
          this.commitScene({ ...this.currentScene, camera: cam }, false);
          this.applyCameraPreset(cam);
        },
      },
      h("option", { value: "orbit" }, t("Orbit")),
      h("option", { value: "chase" }, t("Chase")),
      h("option", { value: "top" }, t("Top-Down")),
      h("option", { value: "fpv" }, t("First-Person")),
    ) as HTMLSelectElement;
    this.camSelect.value = this.currentCamera;

    const autoBtn = h(
      "button",
      {
        type: "button",
        className: "r3d-btn r3d-ico-btn",
        title: t("Auto-build a matching 3D Digital Twin from parts on your 2D bench"),
        onclick: () => this.autoBuildFromBench(),
      },
      robotIcon("sparkles"),
      h("span", {}, t("Auto-Build")),
    );

    const aiPromptBtn = h(
      "button",
      {
        type: "button",
        className: "r3d-btn r3d-ico-btn",
        title: t("Copy AI prompt with your circuit & LiosLab 3D schema (ChatGPT / Claude / Gemini)"),
        onclick: () => this.copyAiPrompt(aiPromptBtn),
      },
      robotIcon("copy"),
      h("span", {}, t("AI Prompt")),
    ) as HTMLButtonElement;

    const resetBtn = h(
      "button",
      {
        type: "button",
        className: "r3d-btn r3d-ico-btn",
        title: t("Reset robot position & objects"),
        onclick: () => this.resetPose(),
      },
      robotIcon("reset"),
      h("span", {}, t("Reset")),
    );

    const editTsxFileBtn = h(
      "button",
      {
        type: "button",
        className: "r3d-btn r3d-ico-btn",
        title: "Open scene.tsx in the main CodeMirror file navigator",
        onclick: () => {
          if (this.cb.onOpenSceneFile) this.cb.onOpenSceneFile();
          else this.openTsxEditor();
        },
      },
      robotIcon("code"),
      h("span", {}, "scene.tsx"),
    );

    this.codeBtn = h(
      "button",
      {
        type: "button",
        className: "r3d-btn r3d-ico-btn",
        title: "Toggle 3D hardware inspector & quick TSX drawer",
        "aria-pressed": "false",
        onclick: () => this.toggleDrawer(),
      },
      robotIcon("sliders"),
      h("span", {}, "Hardware"),
    ) as HTMLButtonElement;

    this.layoutBtn = h(
      "button",
      {
        type: "button",
        className: "r3d-btn r3d-ico-btn",
        title: t("Toggle Split / Full 3D view"),
        onclick: () => this.toggleLayout(),
      },
      robotIcon("expand"),
      h("span", {}, t("Full 3D")),
    ) as HTMLButtonElement;

    const closeBtn = h(
      "button",
      {
        type: "button",
        className: "r3d-btn r3d-close",
        title: t("Close 3D Robot view"),
        "aria-label": t("Close"),
        onclick: () => this.cb.onClose?.(),
      },
      robotIcon("close"),
    );

    const topBar = h(
      "div",
      { className: "r3d-bar" },
      h("div", { className: "r3d-bar-group" }, h("span", { className: "r3d-title" }, "3D"), this.presetSelect, this.camSelect, autoBtn),
      h("div", { className: "r3d-bar-group" }, editTsxFileBtn, aiPromptBtn, resetBtn, this.codeBtn, this.layoutBtn, closeBtn),
    );

    const makeToolBtn = (mode: ToolMode, ico: RobotIconName, label: string, tip: string) => {
      const b = h(
        "button",
        {
          type: "button",
          className: "r3d-tool-btn r3d-ico-btn",
          title: tip,
          "aria-pressed": String(mode === this.toolMode),
          onclick: () => this.setToolMode(mode),
        },
        robotIcon(ico, 13),
        h("span", {}, label),
      ) as HTMLButtonElement;
      this.toolButtons.set(mode, b);
      return b;
    };

    this.toolBarEl = h(
      "div",
      { className: "r3d-tools" },
      makeToolBtn("select", "move", t("Move"), "Orbit camera or drag physics objects across the floor"),
      makeToolBtn("draw-track", "spline", t("Track"), "Draw a custom line-follower track on the floor or switch track presets"),
      makeToolBtn("drop-box", "box", t("Box"), "Click floor to drop a dynamic physics box from above"),
      makeToolBtn("drop-cyl", "cylinder", t("Pillar"), "Click floor to drop a dynamic cylinder"),
      makeToolBtn("drop-cube", "cube", t("Cube"), "Click floor to drop a grab-able pickup cube"),
    );

    this.trackPresetSelect = h(
      "select",
      {
        className: "r3d-select r3d-track-select",
        "aria-label": "Track preset",
        onchange: () => {
          const preset = this.trackPresetSelect.value as RobotTrackPreset;
          if (!preset || preset === "custom") return;
          this.applyTrackPatch({ preset, lineWidth: this.trackWidthCm }, false);
        },
      },
      h("option", { value: "circuit" }, "Circuit"),
      h("option", { value: "oval" }, "Oval"),
      h("option", { value: "figure8" }, "Figure-8"),
      h("option", { value: "slalom" }, "Slalom"),
      h("option", { value: "custom" }, "Custom"),
      h("option", { value: "none" }, "None"),
    ) as HTMLSelectElement;

    this.trackClosedBtn = h(
      "button",
      {
        type: "button",
        className: "r3d-tool-btn",
        title: "Toggle closed loop vs open start-to-finish track",
        onclick: () => {
          this.trackClosed = !this.trackClosed;
          this.syncTrackBar();
          const cur = this.tsxRuntime.physics.track;
          if (cur.preset === "custom" && cur.points && cur.points.length >= 2) {
            this.applyTrackPatch({ preset: "custom", lineWidth: this.trackWidthCm, points: cur.points, closed: this.trackClosed, smooth: this.trackSmooth }, false);
          }
        },
      },
      "Loop",
    ) as HTMLButtonElement;

    this.trackSmoothBtn = h(
      "button",
      {
        type: "button",
        className: "r3d-tool-btn",
        title: "Toggle smooth Catmull-Rom curve vs sharp 90° corners",
        onclick: () => {
          this.trackSmooth = !this.trackSmooth;
          this.syncTrackBar();
          const cur = this.tsxRuntime.physics.track;
          if (cur.preset === "custom" && cur.points && cur.points.length >= 2) {
            this.applyTrackPatch({ preset: "custom", lineWidth: this.trackWidthCm, points: cur.points, closed: this.trackClosed, smooth: this.trackSmooth }, false);
          }
        },
      },
      "Smooth",
    ) as HTMLButtonElement;

    this.trackWidthLabel = h("span", { className: "r3d-track-val mono" }, "4.2 cm");
    this.trackWidthInput = h("input", {
      type: "range",
      className: "r3d-track-range",
      min: "2",
      max: "8",
      step: "0.2",
      value: "4.2",
      title: "Track tape width (cm)",
      oninput: () => {
        this.trackWidthCm = Number(this.trackWidthInput.value);
        this.trackWidthLabel.textContent = `${this.trackWidthCm.toFixed(1)} cm`;
      },
      onchange: () => {
        this.trackWidthCm = Number(this.trackWidthInput.value);
        const cur = this.tsxRuntime.physics.track;
        if (cur.preset !== "none") {
          this.applyTrackPatch(
            {
              preset: cur.preset,
              lineWidth: this.trackWidthCm,
              ...(cur.preset === "custom" ? { points: cur.points, closed: this.trackClosed, smooth: this.trackSmooth } : {}),
            },
            false,
          );
        }
      },
    }) as HTMLInputElement;

    this.trackBarEl = h(
      "div",
      { className: "r3d-track-bar", hidden: true },
      this.trackPresetSelect,
      this.trackClosedBtn,
      this.trackSmoothBtn,
      h("label", { className: "r3d-track-width" }, this.trackWidthInput, this.trackWidthLabel),
      h("span", { className: "r3d-track-hint" }, "Drag floor to draw"),
    );

    this.customPanelsHost = h("div", { className: "r3d-custom-panels" });
    this.challengeEl = h("div", { className: "r3d-challenge mono", hidden: true });
    this.hudEl = h("div", { className: "r3d-hud mono" });

    const tabRow = h(
      "div",
      { className: "r3d-tabs", role: "tablist" },
      ...([["tsx", "Scene.tsx"], ["hardware", "Hardware"]] as [DrawerTab, string][]).map(([id, label]) => {
        const b = h(
          "button",
          {
            type: "button",
            role: "tab",
            "aria-selected": String(id === this.activeTab),
            onclick: () => {
              this.activeTab = id;
              this.syncDrawerTabs();
              this.renderDrawer();
            },
          },
          label,
        ) as HTMLButtonElement;
        this.tabButtons.set(id, b);
        return b;
      }),
    );

    this.drawerBody = h("div", { className: "r3d-drawer-body" });
    this.drawerEl = h("aside", { className: "r3d-drawer", hidden: true }, tabRow, this.drawerBody);

    this.viewportHost = h("div", { className: "r3d-viewport" }, this.toolBarEl, this.trackBarEl, this.customPanelsHost, this.challengeEl, this.hudEl);
    this.tsxRuntime.onPanelsChange = (panels) => this.renderCustomPanels(panels);
    this.tsxRuntime.onTrackChange = (track) => this.refreshFloorTexture(track);
    this.el = h(
      "section",
      { className: "r3d-panel", "aria-label": t("3D Robot Simulation") },
      topBar,
      h("div", { className: "r3d-body" }, this.viewportHost, this.drawerEl),
    );

    this.initThree();
    document.addEventListener("visibilitychange", this.onVisChange);
    this.rebuildWorld(true);
    this.startLoop();
  }

  private initThree(): void {
    this.gpu = detectGpuCapability();
    if (this.gpu.tier === "none") {
      this.viewportHost.append(
        h(
          "div",
          { className: "r3d-fallback" },
          h("strong", {}, t("3D WebGL unavailable")),
          h("p", {}, t("Your browser or GPU does not support WebGL acceleration. 2D circuit simulation continues normally.")),
          h("button", { type: "button", className: "r3d-btn", onclick: () => this.cb.onClose?.() }, t("Back to 2D")),
        ),
      );
      return;
    }

    this.liteMode = this.gpu.tier === "software";
    this.minFrameIntervalMs = this.liteMode ? 42 : 13.2;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: !this.liteMode,
        powerPreference: this.liteMode ? "low-power" : "default",
      });
    } catch {
      this.gpu = { ...this.gpu, tier: "none" };
      this.viewportHost.append(
        h(
          "div",
          { className: "r3d-fallback" },
          h("strong", {}, t("3D WebGL unavailable")),
          h("p", {}, t("Your browser or GPU does not support WebGL acceleration. 2D circuit simulation continues normally.")),
          h("button", { type: "button", className: "r3d-btn", onclick: () => this.cb.onClose?.() }, t("Back to 2D")),
        ),
      );
      return;
    }

    renderer.setPixelRatio(this.liteMode ? 1 : Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.shadowMap.enabled = !this.liteMode;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.shadowMap.autoUpdate = false;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.domElement.className = "r3d-canvas";
    renderer.domElement.addEventListener("webglcontextlost", (ev) => {
      ev.preventDefault();
      this.contextLost = true;
      this.showToast("3D GPU context lost — waiting to recover", 4000);
    });
    renderer.domElement.addEventListener("webglcontextrestored", () => {
      this.contextLost = false;
      this.renderDirty = true;
      this.showToast("3D GPU context restored", 2200);
    });
    this.viewportHost.prepend(renderer.domElement);
    this.renderer = renderer;

    if (this.liteMode) {
      this.showToast("Software GPU detected — running Lite 3D mode (shadows off, 24 FPS)", 4200);
    }

    this.scene3d.background = new THREE.Color("#0e131a");
    this.scene3d.fog = new THREE.Fog("#0e131a", 340, 760);

    // Balanced warm studio key + emerald-cool rim light for realistic PCB, anodized metal & rubber
    this.scene3d.add(new THREE.HemisphereLight("#eef6ff", "#1e2228", 0.92));

    const key = new THREE.DirectionalLight("#fff8ee", 1.45);
    key.position.set(110, 195, 95);
    key.castShadow = !this.liteMode;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.near = 20;
    key.shadow.camera.far = 520;
    const d = 170;
    key.shadow.camera.left = -d;
    key.shadow.camera.right = d;
    key.shadow.camera.top = d;
    key.shadow.camera.bottom = -d;
    key.shadow.bias = -0.0004;
    this.keyLight = key;
    this.scene3d.add(key);

    const rim = new THREE.DirectionalLight("#8bd5ca", 0.55);
    rim.position.set(-130, 88, -110);
    this.scene3d.add(rim);

    this.scene3d.add(this.worldGroup);

    // Live 3D preview line when drawing a custom line-follower track on the floor
    const previewBuf = new Float32Array(this.drawPreviewMax * 3);
    const previewGeo = new THREE.BufferGeometry();
    this.drawPreviewPosAttr = new THREE.BufferAttribute(previewBuf, 3);
    previewGeo.setAttribute("position", this.drawPreviewPosAttr);
    previewGeo.setDrawRange(0, 0);
    const previewMat = new THREE.LineBasicMaterial({ color: "#10b981", depthTest: false });
    this.drawPreviewLine = new THREE.Line(previewGeo, previewMat);
    this.drawPreviewLine.renderOrder = 25;
    this.drawPreviewLine.frustumCulled = false;
    this.drawPreviewLine.visible = false;
    this.scene3d.add(this.drawPreviewLine);

    const controls = new OrbitControls(this.camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI * 0.485;
    controls.minDistance = 18;
    controls.maxDistance = 420;
    controls.addEventListener("start", () => {
      this.controlsActive = true;
      this.renderDirty = true;
    });
    controls.addEventListener("change", () => {
      this.renderDirty = true;
    });
    controls.addEventListener("end", () => {
      this.controlsActive = false;
      this.renderDirty = true;
    });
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
      return this.raycaster.ray.intersectPlane(this.groundPlane, this.tmpHit) ? this.tmpHit : null;
    };

    const pickBody = (ev: PointerEvent): string | null => {
      const rect = canvas.getBoundingClientRect();
      this.pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      this.pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
      this.raycaster.setFromCamera(this.pointer, this.camera);
      const hits = this.raycaster.intersectObjects([...this.tsxRuntime.getBodyMeshes()], true);
      let cur: THREE.Object3D | null = hits[0]?.object ?? null;
      while (cur) {
        if (typeof cur.userData.tsxBodyId === "string") return cur.userData.tsxBodyId;
        cur = cur.parent;
      }
      return null;
    };

    canvas.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      if (this.activeCustomDrawTool) {
        const pt = getFloorPoint(ev);
        if (!pt) return;
        const arena = this.tsxRuntime.physics.arena;
        const hx = arena.width * 0.47;
        const hz = arena.depth * 0.47;
        const x = Math.max(-hx, Math.min(hx, pt.x));
        const z = Math.max(-hz, Math.min(hz, pt.z));
        this.drawingTrack = [[x, z]];
        if (this.drawPreviewLine) {
          (this.drawPreviewLine.material as THREE.LineBasicMaterial).color.set(this.activeCustomDrawTool.color || "#10b981");
        }
        if (this.controls) this.controls.enabled = false;
        canvas.setPointerCapture(ev.pointerId);
        this.updateDrawPreview();
        this.renderDirty = true;
        return;
      }
      if (this.toolMode === "select") {
        const hitId = pickBody(ev);
        if (hitId) {
          this.draggingBodyId = hitId;
          if (this.controls) this.controls.enabled = false;
          canvas.setPointerCapture(ev.pointerId);
          this.renderDirty = true;
        }
        return;
      }

      const pt = getFloorPoint(ev);
      if (!pt) return;
      const arena = this.tsxRuntime.physics.arena;
      if (this.toolMode === "draw-track") {
        const hx = arena.width * 0.47;
        const hz = arena.depth * 0.47;
        const x = Math.max(-hx, Math.min(hx, pt.x));
        const z = Math.max(-hz, Math.min(hz, pt.z));
        this.drawingTrack = [[x, z]];
        if (this.controls) this.controls.enabled = false;
        canvas.setPointerCapture(ev.pointerId);
        this.updateDrawPreview();
        this.renderDirty = true;
        return;
      }

      const hx = arena.width * 0.5 - 6;
      const hz = arena.depth * 0.5 - 6;
      const x = Math.round(Math.max(-hx, Math.min(hx, pt.x)));
      const z = Math.round(Math.max(-hz, Math.min(hz, pt.z)));
      const color = DROP_COLORS[this.tsxRuntime.physics.bodies.size % DROP_COLORS.length];

      if (this.toolMode === "drop-cyl") {
        this.tsxRuntime.physics.spawnDynamic({ shape: "cylinder", pos: [x, 20, z], radius: 5, height: 10, color, physics: "dynamic", mass: 1.2, restitution: 0.25 });
      } else if (this.toolMode === "drop-cube") {
        this.tsxRuntime.physics.spawnDynamic({ shape: "box", pos: [x, 20, z], size: [4.5, 4.5, 4.5], color, physics: "dynamic", mass: 0.6, restitution: 0.35, pickup: true });
      } else {
        this.tsxRuntime.physics.spawnDynamic({ shape: "box", pos: [x, 20, z], size: [9, 8, 9], color, physics: "dynamic", mass: 1.0, restitution: 0.25 });
      }
      this.renderDirty = true;
    });

    canvas.addEventListener("pointermove", (ev) => {
      if (this.drawingTrack) {
        const pt = getFloorPoint(ev);
        if (!pt) return;
        const a = this.tsxRuntime.physics.arena;
        const hx = a.width * 0.47;
        const hz = a.depth * 0.47;
        const x = Math.max(-hx, Math.min(hx, pt.x));
        const z = Math.max(-hz, Math.min(hz, pt.z));
        const last = this.drawingTrack[this.drawingTrack.length - 1];
        if (Math.hypot(x - last[0], z - last[1]) >= 3.2 && this.drawingTrack.length < this.drawPreviewMax - 1) {
          this.drawingTrack.push([x, z]);
          this.updateDrawPreview();
          this.renderDirty = true;
        }
        return;
      }
      if (!this.draggingBodyId) return;
      const pt = getFloorPoint(ev);
      if (!pt) return;
      const a = this.tsxRuntime.physics.arena;
      const x = Math.round(Math.max(-a.width * 0.48, Math.min(a.width * 0.48, pt.x)) * 2) / 2;
      const z = Math.round(Math.max(-a.depth * 0.48, Math.min(a.depth * 0.48, pt.z)) * 2) / 2;
      this.tsxRuntime.dragBodyTo(this.draggingBodyId, x, z);
      this.renderDirty = true;
    });

    const endDrag = () => {
      if (this.drawingTrack) {
        const raw = this.drawingTrack;
        this.drawingTrack = null;
        if (this.controls) this.controls.enabled = true;
        if (this.drawPreviewLine) this.drawPreviewLine.visible = false;
        if (this.activeCustomDrawTool) {
          this.finishCustomDrawStroke(raw, this.activeCustomDrawTool);
        } else {
          this.finishDrawnTrack(raw);
        }
        this.renderDirty = true;
        return;
      }
      if (!this.draggingBodyId) return;
      this.draggingBodyId = null;
      if (this.controls) this.controls.enabled = true;
      this.renderDirty = true;
    };
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
  }

  private updateDrawPreview(): void {
    if (!this.drawPreviewLine || !this.drawPreviewPosAttr || !this.drawingTrack) return;
    const pts = this.drawingTrack;
    const arr = this.drawPreviewPosAttr.array as Float32Array;
    for (let i = 0; i < pts.length; i++) {
      arr[i * 3] = pts[i][0];
      arr[i * 3 + 1] = 0.7;
      arr[i * 3 + 2] = pts[i][1];
    }
    this.drawPreviewPosAttr.needsUpdate = true;
    this.drawPreviewLine.geometry.setDrawRange(0, pts.length);
    this.drawPreviewLine.visible = pts.length >= 2;
  }

  private finishCustomDrawStroke(raw: [number, number][], tool: Extract<TsxPanelControl, { kind: "draw-tool" }>): void {
    if (raw.length < 2) return;
    let pts = simplifyTrackPoints(raw, tool.simplify);
    if (pts.length < 2) return;
    if (tool.closed !== false && pts.length >= 4) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (Math.hypot(last[0] - first[0], last[1] - first[1]) < 12) {
        pts = pts.slice(0, -1);
      }
    }
    try {
      tool.onStroke?.(pts);
      this.tsxRuntime.flushReactiveUpdate();
    } catch (err) {
      this.tsxRuntime.runtimeError = err instanceof Error ? err.message : String(err);
    }
    this.showToast(`${tool.label}: ${pts.length} pts applied`, 2400);
  }

  private customPanelSig = "";
  private customStatValueEls: HTMLElement[] = [];

  private renderCustomPanels(panels: TsxPanelSpec[]): void {
    // Auto-create a compact camera PiP panel if a <Camera preview /> has no explicit <CameraPreview>
    const explicitCamIds = new Set<string>();
    for (const pnl of panels) {
      for (const c of pnl.controls) if (c.kind === "camera-preview") explicitCamIds.add(c.camera);
    }
    const autoCamPanels: TsxPanelSpec[] = [];
    for (const cam of this.tsxRuntime.getCameraSpecs()) {
      if (cam.preview && !explicitCamIds.has(cam.id)) {
        autoCamPanels.push({
          id: `auto-cam-${cam.id}`,
          title: cam.bind ? `${cam.id} → ${cam.bind}` : cam.id,
          pos: "bottom-right",
          controls: [{ kind: "camera-preview", camera: cam.id, width: Math.min(180, cam.width), height: Math.min(135, cam.height) }],
        });
      }
    }

    const allPanels = [...panels, ...autoCamPanels];
    const hasTopRightPanel = allPanels.some((p) => p.pos === "top-right");
    if (hasTopRightPanel) this.challengeEl.hidden = true;

    // Fast path: if only <Stat> values changed (e.g. live timer/vision readout), patch text in-place
    // so open <select> dropdowns, active sliders, and <CameraPreview> canvases never flicker or lose focus!
    const sig = allPanels
      .map((p) =>
        `${p.id}|${p.title}|${p.pos}:` +
        p.controls
          .map((c) =>
            c.kind === "stat"
              ? `stat:${c.label}`
              : c.kind === "draw-tool"
              ? `draw:${c.id}:${c.label}:${c.active}:${c.color}`
              : c.kind === "toggle"
              ? `tog:${c.label}:${c.value}`
              : c.kind === "select"
              ? `sel:${c.label}:${c.value}:${c.options.length}`
              : c.kind === "slider"
              ? `sld:${c.label}:${c.value}:${c.min}:${c.max}`
              : c.kind === "camera-preview"
              ? `cam:${c.camera}:${c.width}x${c.height}`
              : `btn:${c.label}`,
          )
          .join(","),
      )
      .join(";");

    const stats: Extract<TsxPanelControl, { kind: "stat" }>[] = [];
    for (const p of allPanels) {
      for (const c of p.controls) if (c.kind === "stat") stats.push(c);
    }

    if (sig === this.customPanelSig && stats.length === this.customStatValueEls.length) {
      for (let i = 0; i < stats.length; i++) {
        const el = this.customStatValueEls[i];
        if (el.textContent !== stats[i].value) el.textContent = stats[i].value;
        el.parentElement?.classList.toggle("accent", Boolean(stats[i].accent));
      }
      return;
    }

    // Also avoid tearing down DOM while user is actively dragging a slider inside the panel
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLInputElement && this.customPanelsHost.contains(activeEl) && allPanels.length > 0 && stats.length === this.customStatValueEls.length) {
      for (let i = 0; i < stats.length; i++) {
        const el = this.customStatValueEls[i];
        if (el.textContent !== stats[i].value) el.textContent = stats[i].value;
      }
      return;
    }

    this.customPanelSig = sig;
    this.customStatValueEls = [];
    this.tsxRuntime.clearCameraPreviews();
    this.activeCustomDrawTool = null;

    const nodes: HTMLElement[] = [];
    for (const panel of allPanels) {
      const bodyChildren: HTMLElement[] = [];
      for (const ctrl of panel.controls) {
        if (ctrl.kind === "stat") {
          const valNode = h("span", { className: "r3d-cp-val mono" }, ctrl.value);
          this.customStatValueEls.push(valNode);
          bodyChildren.push(
            h(
              "div",
              { className: `r3d-cp-stat${ctrl.accent ? " accent" : ""}` },
              h("span", { className: "r3d-cp-lbl" }, ctrl.label),
              valNode,
            ),
          );
        } else if (ctrl.kind === "button") {
          bodyChildren.push(
            h(
              "button",
              {
                type: "button",
                className: `r3d-cp-btn ${ctrl.variant ?? "default"}`,
                onclick: () => {
                  ctrl.onClick?.();
                  this.tsxRuntime.flushReactiveUpdate();
                  this.renderDirty = true;
                },
              },
              ctrl.label,
            ),
          );
        } else if (ctrl.kind === "select") {
          const sel = h(
            "select",
            {
              className: "r3d-select r3d-cp-select",
              onchange: () => {
                ctrl.onChange?.(sel.value);
                this.tsxRuntime.flushReactiveUpdate();
                this.renderDirty = true;
              },
            },
            ...ctrl.options.map((o) => h("option", { value: o.value, selected: o.value === ctrl.value }, o.label)),
          ) as HTMLSelectElement;
          sel.value = ctrl.value;
          bodyChildren.push(h("label", { className: "r3d-cp-row" }, h("span", { className: "r3d-cp-lbl" }, ctrl.label), sel));
        } else if (ctrl.kind === "slider") {
          const valEl = h("span", { className: "r3d-cp-val mono" }, `${ctrl.value}${ctrl.unit ? ` ${ctrl.unit}` : ""}`);
          const inp = h("input", {
            type: "range",
            className: "r3d-track-range",
            min: String(ctrl.min),
            max: String(ctrl.max),
            step: String(ctrl.step),
            value: String(ctrl.value),
            oninput: () => {
              const v = Number(inp.value);
              valEl.textContent = `${v}${ctrl.unit ? ` ${ctrl.unit}` : ""}`;
              ctrl.onChange?.(v);
              this.tsxRuntime.flushReactiveUpdate();
              this.renderDirty = true;
            },
          }) as HTMLInputElement;
          bodyChildren.push(
            h(
              "div",
              { className: "r3d-cp-slider" },
              h("div", { className: "r3d-cp-row" }, h("span", { className: "r3d-cp-lbl" }, ctrl.label), valEl),
              inp,
            ),
          );
        } else if (ctrl.kind === "toggle") {
          const btn = h(
            "button",
            {
              type: "button",
              className: "r3d-tool-btn r3d-cp-toggle",
              "aria-pressed": String(ctrl.value),
              onclick: () => {
                ctrl.onChange?.(!ctrl.value);
                this.tsxRuntime.flushReactiveUpdate();
                this.renderDirty = true;
              },
            },
            ctrl.value ? "ON" : "OFF",
          );
          bodyChildren.push(h("div", { className: "r3d-cp-row" }, h("span", { className: "r3d-cp-lbl" }, ctrl.label), btn));
        } else if (ctrl.kind === "draw-tool") {
          if (ctrl.active && !this.activeCustomDrawTool) this.activeCustomDrawTool = ctrl;
          const btn = h(
            "button",
            {
              type: "button",
              className: "r3d-cp-btn r3d-ico-btn draw",
              "aria-pressed": String(ctrl.active),
              onclick: () => {
                ctrl.onToggle?.(!ctrl.active);
                this.tsxRuntime.flushReactiveUpdate();
                this.renderDirty = true;
              },
            },
            robotIcon("spline", 13),
            h("span", {}, ctrl.active ? `${ctrl.label} (Drawing…)` : ctrl.label),
          );
          bodyChildren.push(btn);
          if (ctrl.active && ctrl.hint) {
            bodyChildren.push(h("div", { className: "r3d-cp-hint" }, ctrl.hint));
          }
        } else if (ctrl.kind === "camera-preview") {
          const cv = document.createElement("canvas");
          cv.width = ctrl.width;
          cv.height = ctrl.height;
          cv.className = "r3d-cam-canvas";
          this.tsxRuntime.registerCameraPreview(ctrl.camera, cv);
          bodyChildren.push(
            h(
              "div",
              { className: "r3d-cam-box" },
              ctrl.label ? h("div", { className: "r3d-cp-lbl" }, ctrl.label) : null,
              cv,
            ),
          );
        }
      }

      nodes.push(
        h(
          "section",
          { className: "r3d-cp", "data-pos": panel.pos, "aria-label": panel.title },
          h("header", { className: "r3d-cp-head" }, panel.title),
          h("div", { className: "r3d-cp-body" }, ...bodyChildren),
        ),
      );
    }

    this.customPanelsHost.replaceChildren(...nodes);
    if (this.activeCustomDrawTool) {
      this.viewportHost.dataset.tool = "draw-track";
    } else if (this.toolMode === "select") {
      this.viewportHost.dataset.tool = "select";
    }
  }

  private refreshFloorTexture(track: RobotTrack): void {
    if (!this.floorMesh) return;
    const mat = this.floorMesh.material as THREE.MeshStandardMaterial;
    const prev = mat.map;
    mat.map = this.createFloorTexture(this.tsxRuntime.physics.arena, track);
    mat.needsUpdate = true;
    prev?.dispose();
    this.renderDirty = true;
  }

  private finishDrawnTrack(raw: [number, number][]): void {
    if (raw.length < 2) return;
    let pts = simplifyTrackPoints(raw, this.trackSmooth ? 2.5 : 3.2);
    if (pts.length < 2) return;
    // Drop duplicate closing endpoint in Loop mode so spline doesn't pinch at the seam
    if (this.trackClosed && pts.length >= 4) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (Math.hypot(last[0] - first[0], last[1] - first[1]) < 12) {
        pts = pts.slice(0, -1);
      }
    }
    const dx = pts[1][0] - pts[0][0];
    const dz = pts[1][1] - pts[0][1];
    const yawDeg = Math.hypot(dx, dz) > 0.1 ? (Math.atan2(dz, dx) * 180) / Math.PI : 0;
    this.applyTrackPatch(
      {
        preset: "custom",
        lineWidth: this.trackWidthCm,
        points: pts,
        closed: this.trackClosed,
        smooth: this.trackSmooth,
      },
      true,
      { x: pts[0][0], z: pts[0][1], yawDeg },
    );
    this.showToast(`Custom track drawn (${pts.length} pts${this.trackClosed ? ", loop" : ", open"}) — synced to scene.tsx`, 3200);
  }

  private applyTrackPatch(
    track: {
      preset: RobotTrackPreset;
      lineWidth?: number;
      points?: [number, number][];
      closed?: boolean;
      smooth?: boolean;
    },
    resetPose: boolean,
    snapRover?: { x: number; z: number; yawDeg: number },
  ): void {
    const nextCode = patchTrackInTsxCode(this.currentScene.code, track, snapRover);
    this.tsxDraft = nextCode;
    this.commitScene({ ...this.currentScene, code: nextCode }, resetPose);
    this.syncTrackBar();
  }

  private syncTrackBar(): void {
    const cur = this.tsxRuntime.physics.track;
    this.trackPresetSelect.value = cur.preset;
    this.trackWidthCm = cur.lineWidthCm;
    this.trackWidthInput.value = String(cur.lineWidthCm);
    this.trackWidthLabel.textContent = `${cur.lineWidthCm.toFixed(1)} cm`;
    this.trackClosedBtn.textContent = this.trackClosed ? "Loop" : "Open";
    this.trackClosedBtn.setAttribute("aria-pressed", String(!this.trackClosed));
    this.trackSmoothBtn.textContent = this.trackSmooth ? "Smooth" : "90° Sharp";
    this.trackSmoothBtn.setAttribute("aria-pressed", String(!this.trackSmooth));
  }

  private setToolMode(mode: ToolMode): void {
    this.toolMode = mode;
    for (const [m, b] of this.toolButtons) b.setAttribute("aria-pressed", String(m === mode));
    this.trackBarEl.hidden = mode !== "draw-track";
    if (mode === "draw-track") {
      const cur = this.tsxRuntime.physics.track;
      this.trackClosed = cur.closed !== false;
      this.trackSmooth = cur.smooth !== false;
      this.syncTrackBar();
    }
    this.viewportHost.dataset.tool = mode === "select" ? "select" : mode === "draw-track" ? "draw-track" : "add-box";
  }

  private showToast(msg: string, ms = 2600): void {
    this.toastMsg = msg;
    this.toastUntil = performance.now() + ms;
    this.hudEl.textContent = msg;
  }

  autoBuildFromBench(): void {
    const res = autoBuildRobotTwin(this.cb.getParts());
    this.tsxDraft = res.scene.code;
    this.commitScene(res.scene, true);
    this.showToast(`${res.label}: ${res.summary}`, 3400);
  }

  private copyAiPrompt(btn: HTMLButtonElement): void {
    const prompt = buildAiWorldPrompt({
      board: this.cb.getBoard?.() ?? "uno",
      parts: this.cb.getParts(),
      scene: this.currentScene,
      sketchExcerpt: this.cb.getSketchExcerpt?.(),
    });
    void navigator.clipboard?.writeText(prompt);
    const label = btn.querySelector("span");
    const prev = label?.textContent ?? t("AI Prompt");
    if (label) label.textContent = t("Copied");
    this.showToast("AI TSX prompt copied — paste into ChatGPT, Claude, or Gemini", 3200);
    setTimeout(() => {
      if (label) label.textContent = prev;
    }, 1400);
  }

  private toggleLayout(): void {
    this.setLayout(this.layoutMode === "full" ? "split" : "full");
    this.cb.onLayoutChange?.(this.layoutMode);
  }

  setLayout(mode: "split" | "full"): void {
    this.layoutMode = mode;
    const isFull = mode === "full";
    this.layoutBtn.replaceChildren(robotIcon(isFull ? "split" : "expand"), h("span", {}, isFull ? t("Split") : t("Full 3D")));
    this.layoutBtn.setAttribute("aria-pressed", String(isFull));
    requestAnimationFrame(() => this.resize());
  }

  private toggleDrawer(): void {
    this.drawerOpen = !this.drawerOpen;
    this.drawerEl.hidden = !this.drawerOpen;
    this.codeBtn.setAttribute("aria-pressed", String(this.drawerOpen));
    if (this.drawerOpen) {
      this.syncDrawerTabs();
      this.renderDrawer();
    }
    requestAnimationFrame(() => this.resize());
  }

  /** Open the 3D drawer directly to the live `Scene.tsx` editor. */
  openTsxEditor(): void {
    this.activeTab = "tsx";
    if (!this.drawerOpen) {
      this.drawerOpen = true;
      this.drawerEl.hidden = false;
      this.codeBtn.setAttribute("aria-pressed", "true");
    }
    this.syncDrawerTabs();
    this.renderDrawer();
    requestAnimationFrame(() => this.resize());
  }

  private syncDrawerTabs(): void {
    for (const [id, b] of this.tabButtons) b.setAttribute("aria-selected", String(id === this.activeTab));
    this.drawerEl.dataset.wide = String(this.activeTab === "tsx");
  }

  /** Reload scene from project store (called when switching projects or loading presets). */
  syncFromProject(resetPose = false): void {
    const next = normalizeRobotScene(this.cb.getScene()) ?? defaultRobotScene("obstacle");
    this.currentScene = next;
    this.tsxDraft = next.code;
    this.currentCamera = next.camera ?? "orbit";
    this.camSelect.value = this.currentCamera;
    this.rebuildWorld(resetPose);
    if (this.drawerOpen) this.renderDrawer();
  }

  getScene(): RobotScene {
    return structuredClone(this.currentScene);
  }

  /** Programmatically load any TSX scene string (or normalized RobotScene) and hot-reload. */
  setCode(code: string, title?: string, resetPose = true): { ok: boolean; error: string } {
    this.tsxDraft = code;
    this.commitScene({
      ...this.currentScene,
      ...(title ? { title } : {}),
      code,
    }, resetPose);
    return { ok: !this.tsxError, error: this.tsxError };
  }

  /** Programmatically load a `RobotScene` object or raw TSX string. */
  setCustomScene(raw: unknown, resetPose = true): { ok: boolean; error: string } {
    if (typeof raw === "string") return this.setCode(raw, undefined, resetPose);
    const norm = normalizeRobotScene(raw);
    if (!norm) return { ok: false, error: "Invalid RobotScene payload." };
    this.tsxDraft = norm.code;
    this.commitScene(norm, resetPose);
    return { ok: !this.tsxError, error: this.tsxError };
  }

  private commitScene(next: RobotScene, resetPose: boolean): void {
    const norm = normalizeRobotScene(next) ?? next;
    this.currentScene = norm;
    if (norm.camera) {
      this.currentCamera = norm.camera;
      this.camSelect.value = norm.camera;
    }
    this.cb.setScene(norm);
    this.rebuildWorld(resetPose);
    if (this.drawerOpen) this.renderDrawer();
  }

  /** Reset physics bodies, rovers, springs, challenge timer, and motion trail. */
  resetPose(): void {
    this.tsxRuntime.reset();
    this.resetTrail();
    this.lastSent.clear();
    this.lastSimTimeMs = null;
    this.challenge.resetRun();
    this.renderDirty = true;
  }

  setVisible(on: boolean): void {
    this.el.hidden = !on;
    if (on) {
      this.renderDirty = true;
      this.lastWallMs = 0;
      this.startLoop();
      requestAnimationFrame(() => this.resize());
    } else {
      this.stopLoop();
    }
  }

  stats() {
    const info = this.renderer?.info;
    return {
      geometries: info?.memory.geometries ?? 0,
      textures: info?.memory.textures ?? 0,
      drawCalls: info?.render.calls ?? 0,
      triangles: info?.render.triangles ?? 0,
      renderCount: this.renderCount,
      skippedFrames: this.skippedFrames,
      lastRenderMs: Math.round(this.lastRenderMs * 100) / 100,
      loopActive: this.rafId !== 0,
    };
  }

  /** Receive live bench updates (motor speed, servo angles, LEDs, and live OLED/TFT pixels). */
  applyBench(u: BenchUpdate): void {
    let changed = false;
    for (const [id, st] of Object.entries(u.shown)) {
      const prev = this.partStates.get(id);
      if (prev) Object.assign(prev, st);
      else this.partStates.set(id, { ...st });
      changed = true;
    }
    if (u.pixels?.length) {
      for (const pic of u.pixels) {
        if (!pic.width || !pic.height || !pic.rgba?.length) continue;
        let entry = this.displayTextures.get(pic.part);
        if (!entry || entry.w !== pic.width || entry.h !== pic.height) {
          entry?.tex.dispose();
          const data = new Uint8Array(pic.rgba.length);
          data.set(pic.rgba);
          const tex = new THREE.DataTexture(data, pic.width, pic.height, THREE.RGBAFormat);
          tex.flipY = true;
          tex.magFilter = THREE.NearestFilter;
          tex.minFilter = THREE.NearestFilter;
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.needsUpdate = true;
          entry = { tex, w: pic.width, h: pic.height };
          this.displayTextures.set(pic.part, entry);
          this.tsxRuntime.notifyDisplayTexture(pic.part, tex);
        } else {
          (entry.tex.image.data as Uint8Array).set(pic.rgba);
          entry.tex.needsUpdate = true;
        }
        changed = true;
      }
    }
    if (changed) this.renderDirty = true;
  }

  syncSimTime(simTimeMs: number): void {
    if (this.lastSimTimeMs !== null && simTimeMs < this.lastSimTimeMs - 5) {
      this.resetPose();
    }
    this.lastSimTimeMs = simTimeMs;
  }

  clearLive(): void {
    this.partStates.clear();
    this.lastSent.clear();
    this.renderDirty = true;
    if (this.drawerOpen && this.activeTab === "hardware") this.renderDrawer();
  }

  private resize(): void {
    if (!this.renderer) return;
    const w = Math.max(200, this.viewportHost.clientWidth);
    const ht = Math.max(160, this.viewportHost.clientHeight);
    this.camera.aspect = w / ht;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, ht, false);
    this.renderDirty = true;
  }

  private clearArenaMeshes(): void {
    // Detach tsxRuntime.root before disposing floor/walls/plinth so tsxRuntime manages its own disposal
    if (this.tsxRuntime.root.parent === this.worldGroup) {
      this.worldGroup.remove(this.tsxRuntime.root);
    }
    const seenGeo = new Set<THREE.BufferGeometry>();
    const seenMat = new Set<THREE.Material>();
    while (this.worldGroup.children.length) {
      const child = this.worldGroup.children.pop()!;
      child.traverse((obj) => {
        const m = obj as THREE.Mesh;
        if (m.geometry && !seenGeo.has(m.geometry)) {
          seenGeo.add(m.geometry);
          m.geometry.dispose();
        }
        const mats = Array.isArray(m.material) ? m.material : m.material ? [m.material] : [];
        for (const mat of mats) {
          if (seenMat.has(mat)) continue;
          seenMat.add(mat);
          const std = mat as THREE.MeshStandardMaterial;
          if (std.map) std.map.dispose();
          mat.dispose();
        }
      });
    }
    this.floorMesh = null;
    this.customPanelSig = "";
    this.trailLine = null;
    this.trailPosAttr = null;
    this.trailCount = 0;
    this.lastTrailX = Infinity;
    this.lastTrailZ = Infinity;
  }

  private rebuildWorld(resetPose: boolean): void {
    this.clearArenaMeshes();

    const hwHost: TsxHardwareHost = {
      getParts: () => this.cb.getParts(),
      readSignal: (pid, key, fb) => this.readNum(pid, key, fb),
      readText: (pid, key, fb) => {
        const v = this.partStates.get(pid)?.[key];
        return v === undefined || v === null ? fb : String(v);
      },
      readState: (pid) => this.partStates.get(pid),
      writeSensor: (pid, key, val) => this.emitSensor(pid, key, val, 0.5, false),
    };

    this.tsxRuntime.onModelLoaded = () => {
      this.renderDirty = true;
    };
    const mounted = this.tsxRuntime.mount(
      this.currentScene.code || DEFAULT_TSX_SCENE_CODE,
      hwHost,
      this.displayTextures,
      this.currentScene.assets,
    );
    this.tsxError = mounted.ok ? "" : mounted.error;

    const arena: RobotArena = mounted.ok
      ? mounted.evaluated.arena
      : { width: 180, depth: 140, wallHeight: 14, walls: true, floor: "grid" };
    const track: RobotTrack = mounted.ok ? mounted.evaluated.track : { preset: "none", lineWidthCm: 3.8 };
    const camMode = this.currentScene.camera ?? (mounted.ok ? mounted.evaluated.camera : "orbit");
    this.currentCamera = camMode;
    this.camSelect.value = camMode;

    // Background tone adapts to floor style
    const bgHex = arena.floor === "mat" ? "#131922" : arena.floor === "wood" ? "#12151c" : "#0b1018";
    this.scene3d.background = new THREE.Color(bgHex);
    this.scene3d.fog = new THREE.Fog(bgHex, Math.max(260, arena.width * 1.4), Math.max(580, arena.width * 3.2));

    // Procedural arena floor texture
    const floorTex = this.createFloorTexture(arena, track);
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(arena.width, arena.depth),
      new THREE.MeshStandardMaterial({
        map: floorTex,
        roughness: arena.floor === "mat" ? 0.85 : 0.72,
        metalness: arena.floor === "grid" ? 0.12 : 0.04,
      }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.floorMesh = floor;
    this.worldGroup.add(floor);

    // Subtle platform plinth beneath floor
    const plinth = new THREE.Mesh(
      new THREE.BoxGeometry(arena.width + 4, 3, arena.depth + 4),
      new THREE.MeshStandardMaterial({ color: "#151b26", roughness: 0.85, metalness: 0.2 }),
    );
    plinth.position.y = -1.55;
    plinth.receiveShadow = true;
    this.worldGroup.add(plinth);

    // Perimeter walls
    if (arena.walls && arena.wallHeight > 0) {
      const wh = arena.wallHeight;
      const tWall = 3.2;
      const wallMat = new THREE.MeshStandardMaterial({ color: "#222b3a", roughness: 0.65, metalness: 0.25 });
      const stripeMat = new THREE.MeshStandardMaterial({ color: "#f59e0b", roughness: 0.45, metalness: 0.1 });
      const defs: [number, number, number, number][] = [
        [0, -arena.depth / 2 - tWall / 2, arena.width + tWall * 2, tWall],
        [0, arena.depth / 2 + tWall / 2, arena.width + tWall * 2, tWall],
        [-arena.width / 2 - tWall / 2, 0, tWall, arena.depth],
        [arena.width / 2 + tWall / 2, 0, tWall, arena.depth],
      ];
      for (const [wx, wz, ww, wd] of defs) {
        const wMesh = new THREE.Mesh(new THREE.BoxGeometry(ww, wh, wd), wallMat);
        wMesh.position.set(wx, wh / 2, wz);
        wMesh.castShadow = true;
        wMesh.receiveShadow = true;
        this.worldGroup.add(wMesh);

        const cap = new THREE.Mesh(new THREE.BoxGeometry(ww, 1.0, wd), stripeMat);
        cap.position.set(wx, wh + 0.5, wz);
        this.worldGroup.add(cap);
      }
    }

    // Mount compiled TSX Three.js scene graph
    this.worldGroup.add(this.tsxRuntime.root);

    // Add pre-allocated rover motion trail if the TSX scene has a <Rover>
    if (this.tsxRuntime.physics.rovers.size > 0) {
      const roverColor = [...this.tsxRuntime.physics.rovers.values()][0].chassis.color;
      const trailGeo = new THREE.BufferGeometry();
      const posAttr = new THREE.BufferAttribute(new Float32Array(this.trailMax * 3), 3);
      posAttr.setUsage(THREE.DynamicDrawUsage);
      trailGeo.setAttribute("position", posAttr);
      trailGeo.setDrawRange(0, 0);
      const trail = new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ color: roverColor, transparent: true, opacity: 0.65 }));
      trail.frustumCulled = false;
      this.worldGroup.add(trail);
      this.trailLine = trail;
      this.trailPosAttr = posAttr;
    }

    this.challenge.configure(this.tsxRuntime.physics, !resetPose);
    if (resetPose) {
      this.resetTrail();
      this.applyCameraPreset(camMode);
    }
    // Step once with dt=0 so sensors initialize cleanly
    this.tsxRuntime.step(0, false);
    this.renderDirty = true;
  }

  private createFloorTexture(arena: RobotArena, track: RobotTrack): THREE.CanvasTexture {
    const texW = 1024;
    const texH = Math.max(512, Math.round(texW * (arena.depth / arena.width)));
    const canvas = document.createElement("canvas");
    canvas.width = texW;
    canvas.height = texH;
    const ctx = canvas.getContext("2d")!;

    if (arena.floor === "mat") {
      ctx.fillStyle = "#f1f5f9";
      ctx.fillRect(0, 0, texW, texH);
      ctx.strokeStyle = "rgba(15, 23, 42, 0.08)";
      ctx.lineWidth = 1;
      const pxX = texW / arena.width;
      const pxZ = texH / arena.depth;
      for (let x = -arena.width / 2; x <= arena.width / 2; x += 20) {
        const px = (x + arena.width / 2) * pxX;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, texH);
        ctx.stroke();
      }
      for (let z = -arena.depth / 2; z <= arena.depth / 2; z += 20) {
        const pz = (z + arena.depth / 2) * pxZ;
        ctx.beginPath();
        ctx.moveTo(0, pz);
        ctx.lineTo(texW, pz);
        ctx.stroke();
      }
      ctx.strokeStyle = "rgba(15, 23, 42, 0.2)";
      ctx.lineWidth = 6;
      ctx.strokeRect(8, 8, texW - 16, texH - 16);
    } else if (arena.floor === "sumo") {
      ctx.fillStyle = "#161b26";
      ctx.fillRect(0, 0, texW, texH);
      const cx = texW / 2;
      const cy = texH / 2;
      const pxPerCm = Math.min(texW / arena.width, texH / arena.depth);
      const outerR = Math.min(arena.width, arena.depth) * 0.43 * pxPerCm;
      const borderW = 5.5 * pxPerCm;
      ctx.fillStyle = "#f8fafc";
      ctx.beginPath();
      ctx.arc(cx, cy, outerR, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#0b0f17";
      ctx.beginPath();
      ctx.arc(cx, cy, outerR - borderW, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#94a3b8";
      ctx.fillRect(cx - 18 * pxPerCm, cy - 16 * pxPerCm, 2.5 * pxPerCm, 32 * pxPerCm);
      ctx.fillRect(cx + 15.5 * pxPerCm, cy - 16 * pxPerCm, 2.5 * pxPerCm, 32 * pxPerCm);
    } else if (arena.floor === "wood") {
      ctx.fillStyle = "#1e232e";
      ctx.fillRect(0, 0, texW, texH);
      const cx = texW / 2;
      const cy = texH / 2;
      const pxPerCm = texW / arena.width;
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
      ctx.fillStyle = "#111824";
      ctx.fillRect(0, 0, texW, texH);
      const pxX = texW / arena.width;
      const pxZ = texH / arena.depth;
      for (let x = -Math.floor(arena.width / 20) * 10; x <= arena.width / 2; x += 10) {
        const major = x % 50 === 0;
        ctx.strokeStyle = major ? "rgba(56, 189, 248, 0.22)" : "rgba(148, 163, 184, 0.08)";
        ctx.lineWidth = major ? 2 : 1;
        const px = (x + arena.width / 2) * pxX;
        ctx.beginPath();
        ctx.moveTo(px, 0);
        ctx.lineTo(px, texH);
        ctx.stroke();
      }
      for (let z = -Math.floor(arena.depth / 20) * 10; z <= arena.depth / 2; z += 10) {
        const major = z % 50 === 0;
        ctx.strokeStyle = major ? "rgba(56, 189, 248, 0.22)" : "rgba(148, 163, 184, 0.08)";
        ctx.lineWidth = major ? 2 : 1;
        const pz = (z + arena.depth / 2) * pxZ;
        ctx.beginPath();
        ctx.moveTo(0, pz);
        ctx.lineTo(texW, pz);
        ctx.stroke();
      }
    }

    const poly = track.preset !== "none" ? trackPolyline(track, arena) : [];
    if (poly.length >= 2) {
      const pxX = texW / arena.width;
      const pxZ = texH / arena.depth;
      const toPx = (x: number, z: number): [number, number] => [(x + arena.width / 2) * pxX, (z + arena.depth / 2) * pxZ];
      ctx.save();
      ctx.strokeStyle = arena.floor === "mat" ? "#0f172a" : "#f8fafc";
      ctx.lineWidth = track.lineWidthCm * ((pxX + pxZ) * 0.5);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      const [sx, sz] = toPx(poly[0][0], poly[0][1]);
      ctx.moveTo(sx, sz);
      for (let i = 1; i < poly.length; i++) {
        const [px, pz] = toPx(poly[i][0], poly[i][1]);
        ctx.lineTo(px, pz);
      }
      if (poly.length >= 3 && track.closed !== false) ctx.closePath();
      ctx.stroke();
      if (track.closed === false) {
        // Start (emerald) & finish (amber-red) markers on open start-to-finish tracks
        const [ex, ez] = toPx(poly[poly.length - 1][0], poly[poly.length - 1][1]);
        const r = Math.max(8, track.lineWidthCm * ((pxX + pxZ) * 0.4));
        ctx.fillStyle = "#10b981";
        ctx.beginPath();
        ctx.arc(sx, sz, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#ef4444";
        ctx.beginPath();
        ctx.arc(ex, ez, r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.anisotropy = 8;
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private applyCameraPreset(mode: RobotCameraMode): void {
    if (!this.controls) return;
    const arena = this.tsxRuntime.physics.arena;
    const span = Math.max(arena.width, arena.depth);
    if (span <= 115) {
      if (mode === "top") {
        this.camera.position.set(0, 82, 12);
        this.controls.target.set(4, 8, 0);
      } else {
        this.camera.position.set(48, 38, 48);
        this.controls.target.set(4, 10, 0);
      }
      this.controls.update();
      return;
    }
    if (mode === "top") {
      this.camera.position.set(0, span * 1.12, 8);
      this.controls.target.set(0, 0, 0);
    } else if (mode === "orbit") {
      this.camera.position.set(0, span * 0.54, span * 0.6);
      this.controls.target.set(0, 0, 0);
    }
    this.controls.update();
  }

  private readNum(partId: string | undefined, key: string, fallback = 0): number {
    if (!partId) return fallback;
    const v = this.partStates.get(partId)?.[key];
    return typeof v === "number" && Number.isFinite(v) ? v : fallback;
  }

  private emitSensor(partId: string, key: string, value: number, eps: number, force = false): void {
    const k = `${partId}.${key}`;
    const prev = this.lastSent.get(k);
    if (!force && prev !== undefined && Math.abs(prev - value) < eps) return;
    this.lastSent.set(k, value);
    this.cb.onSensor(partId, key, value);
  }

  private resetTrail(): void {
    this.trailCount = 0;
    this.lastTrailX = Infinity;
    this.lastTrailZ = Infinity;
    if (this.trailLine) this.trailLine.geometry.setDrawRange(0, 0);
  }

  private appendTrailPoint(x: number, z: number): void {
    this.lastTrailX = x;
    this.lastTrailZ = z;
    if (!this.trailPosAttr || !this.trailLine) return;
    const arr = this.trailPosAttr.array as Float32Array;
    if (this.trailCount < this.trailMax) {
      const i = this.trailCount * 3;
      arr[i] = x;
      arr[i + 1] = 0.35;
      arr[i + 2] = z;
      this.trailCount++;
    } else {
      arr.copyWithin(0, 3, this.trailMax * 3);
      const i = (this.trailMax - 1) * 3;
      arr[i] = x;
      arr[i + 1] = 0.35;
      arr[i + 2] = z;
    }
    this.trailPosAttr.needsUpdate = true;
    this.trailLine.geometry.setDrawRange(0, this.trailCount);
  }

  private stepSimulation(dtSec: number): void {
    const running = this.cb.isRunning();
    this.tsxRuntime.step(dtSec, running);

    const pose = this.tsxRuntime.primaryRoverPose();
    if (pose) {
      if (running && dtSec > 0 && (this.trailCount === 0 || Math.hypot(pose.x - this.lastTrailX, pose.z - this.lastTrailZ) >= 2.2)) {
        this.appendTrailPoint(pose.x, pose.z);
      }
      if (this.currentCamera === "chase" && this.controls) {
        const backX = pose.x - Math.cos(pose.yaw) * 44;
        const backZ = pose.z - Math.sin(pose.yaw) * 44;
        this.tmpVecA.set(backX, 28, backZ);
        this.tmpVecB.set(pose.x + Math.cos(pose.yaw) * 14, 5, pose.z + Math.sin(pose.yaw) * 14);
        this.camera.position.lerp(this.tmpVecA, 0.12);
        this.controls.target.lerp(this.tmpVecB, 0.16);
      } else if (this.currentCamera === "fpv" && this.controls) {
        const eye = roverSensorWorld(pose, 6, 0);
        const look = roverSensorWorld(pose, 48, 0);
        this.camera.position.set(eye.x, 9, eye.z);
        this.controls.target.set(look.x, 7, look.z);
      }
    }

    if (running && dtSec > 0) {
      this.challenge.step(this.tsxRuntime.physics, dtSec);
      this.renderDirty = true;
    }
  }

  private updateHud(now: number): void {
    if (now - this.lastHudAt < 100) return;
    this.lastHudAt = now;

    const hasTopRightPanel = this.tsxRuntime.getPanels().some((p) => p.pos === "top-right");
    const ch = this.challenge.status();
    this.challengeEl.hidden = !ch.active || hasTopRightPanel;
    if (ch.active) {
      this.challengeEl.textContent = ch.badge;
      this.challengeEl.dataset.done = String(ch.completed);
    }

    if (this.toastMsg && now < this.toastUntil) {
      this.hudEl.textContent = this.toastMsg;
    } else {
      this.hudEl.textContent = this.tsxRuntime.hudSummary();
    }

    if (this.drawerOpen && this.activeTab === "hardware" && now - this.lastHardwareRefreshAt > 350) {
      this.lastHardwareRefreshAt = now;
      this.renderHardwareTab();
    }
  }

  private stopLoop(): void {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.lastWallMs = 0;
  }

  private startLoop(): void {
    if (this.rafId || this.disposed || this.el.hidden || document.hidden) return;
    const tick = (now: number) => {
      if (this.disposed || this.el.hidden || document.hidden) {
        this.rafId = 0;
        return;
      }
      this.rafId = requestAnimationFrame(tick);
      if (this.contextLost) return;
      if (this.lastRenderAt && now - this.lastRenderAt < this.minFrameIntervalMs) return;

      const running = this.cb.isRunning();
      const dt = this.lastWallMs ? Math.min(0.06, Math.max(0, (now - this.lastWallMs) / 1000)) : 0;
      this.lastWallMs = now;

      // Step physics whenever simulation is running OR dynamic bodies are still settling!
      const hasMovingBodies = [...this.tsxRuntime.physics.bodies.values()].some(
        (b) => b.mode === "dynamic" && (Math.abs(b.vx) > 0.1 || Math.abs(b.vy) > 0.1 || Math.abs(b.vz) > 0.1 || b.y > b.h * 0.5 + 0.15),
      );

      if (running || hasMovingBodies || this.renderDirty) {
        this.stepSimulation(dt);
        if (hasMovingBodies) this.renderDirty = true;
      }

      if (this.tsxRuntime.flushReactiveUpdate()) this.renderDirty = true;
      const moved = this.controls?.update() ?? false;
      const hasCam = this.tsxRuntime.hasCameras();
      const camInterval = this.liteMode ? 240 : 110;
      const shouldRender = running || hasMovingBodies || this.controlsActive || moved || this.renderDirty || (hasCam && now - this.lastRenderAt > camInterval);

      if (shouldRender && this.renderer) {
        const t0 = performance.now();
        if (!this.liteMode) this.renderer.shadowMap.needsUpdate = true;
        this.renderer.render(this.scene3d, this.camera);
        if (hasCam) {
          this.tsxRuntime.captureCameras(this.renderer, this.scene3d, now, this.cb.onCameraFrame);
        }
        this.lastRenderMs = performance.now() - t0;
        this.lastRenderAt = now;
        this.renderCount++;
        this.renderDirty = false;

        // Auto-downgrade to Lite 3D mode if frame rendering consistently stalls (>36ms for 12 frames)
        if (!this.liteMode) {
          if (this.lastRenderMs > 36) {
            this.slowFrames++;
            if (this.slowFrames >= 12) {
              this.liteMode = true;
              this.minFrameIntervalMs = 33;
              this.renderer.shadowMap.enabled = false;
              this.renderer.setPixelRatio(1);
              if (this.keyLight) this.keyLight.castShadow = false;
              this.showToast("3D switched to Lite mode for smoother simulation", 3200);
            }
          } else {
            this.slowFrames = 0;
          }
        }
      } else {
        this.skippedFrames++;
      }
      if (running || shouldRender) this.updateHud(now);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  // ---- Pure TSX & Hardware Inspector Drawer ----

  private renderDrawer(): void {
    this.drawerBody.replaceChildren();
    if (this.activeTab === "tsx") this.renderTsxTab();
    else this.renderHardwareTab();
  }

  private renderTsxTab(): void {
    const area = h("textarea", {
      className: "r3d-json r3d-tsx-editor mono",
      spellcheck: false,
      oninput: () => {
        this.tsxDraft = area.value;
      },
      onkeydown: (ev: KeyboardEvent) => {
        if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
          ev.preventDefault();
          applyTsx(area.value);
        }
      },
    }) as HTMLTextAreaElement;
    area.value = this.tsxDraft || this.currentScene.code;

    const errEl = h("p", { className: "r3d-err", hidden: !this.tsxError }, this.tsxError);

    const applyTsx = (code: string) => {
      const trimmed = code.trim();
      this.tsxDraft = trimmed;
      this.commitScene({ ...this.currentScene, code: trimmed }, false);
      errEl.textContent = this.tsxError;
      errEl.hidden = !this.tsxError;
      if (!this.tsxError) this.showToast("TSX 3D scene hot-reloaded");
    };

    const insertSnippet = (snippet: string) => {
      const start = area.selectionStart ?? area.value.length;
      const end = area.selectionEnd ?? area.value.length;
      area.value = area.value.slice(0, start) + snippet + area.value.slice(end);
      this.tsxDraft = area.value;
      area.focus();
      area.setSelectionRange(start + snippet.length, start + snippet.length);
    };

    const fileInp = h("input", {
      type: "file",
      hidden: true,
      accept: ".tsx,.jsx,.ts,.js",
      onchange: async () => {
        const f = fileInp.files?.[0];
        fileInp.value = "";
        if (!f) return;
        const text = await f.text();
        area.value = text;
        applyTsx(text);
      },
    }) as HTMLInputElement;

    const modelInp = h("input", {
      type: "file",
      hidden: true,
      accept: ".glb,.gltf,.stl,.obj",
      onchange: async () => {
        const f = modelInp.files?.[0];
        modelInp.value = "";
        if (!f) return;
        if (f.size > 2_500_000) {
          this.showToast("3D model too large (max 2.5 MB)");
          return;
        }
        const safeName = f.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 72) || "model.glb";
        const low = safeName.toLowerCase();
        let encoded: string;
        if (low.endsWith(".obj") || low.endsWith(".gltf")) {
          encoded = await f.text();
        } else {
          const buf = new Uint8Array(await f.arrayBuffer());
          let bin = "";
          for (let i = 0; i < buf.length; i += 0x8000) {
            bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          }
          const mime = low.endsWith(".glb") ? "model/gltf-binary" : "model/stl";
          encoded = `data:${mime};base64,${btoa(bin)}`;
        }
        const nextAssets = { ...(this.currentScene.assets ?? {}), [safeName]: encoded };
        this.commitScene({ ...this.currentScene, assets: nextAssets }, false);
        insertSnippet(`\n      <Model id="${safeName.replace(/\.[^.]+$/, "")}" src="${safeName}" pos={[0, 0, 0]} fit={16} ground />`);
        this.showToast(`Imported 3D model: ${safeName}`);
        this.renderTsxTab();
      },
    }) as HTMLInputElement;

    const exportTsx = () => {
      const blob = new Blob([area.value], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = h("a", {
        href: url,
        download: `${(this.currentScene.title || "scene").toLowerCase().replace(/[^a-z0-9]+/g, "-")}.tsx`,
      });
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };

    const chips: [string, string][] = [
      ["+ Dynamic Box", `\n      <Box id="box-1" pos={[0, 14, 0]} size={[8, 8, 8]} color="#f59e0b" physics="dynamic" mass={1} />`],
      ["+ RoundedBox", `\n      <RoundedBox id="case-1" pos={[0, 5, 0]} size={[14, 9, 3]} radius={1.2} color="#1e293b" metalness={0.35} />`],
      ["+ Extrude", `\n      <Extrude id="bracket-1" pos={[0, 6, 0]} points={[[-5,-4],[5,-4],[5,-1],[-2,-1],[-2,4],[-5,4]]} depth={3} color="#38bdf8" />`],
      ["+ SG90 Servo", `\n      <SG90 bind="servo1" pos={[0, 10, 0]} axis="y" min={-80} max={80} spring={{ stiffness: 170, damping: 18 }}>\n        <Box pos={[8, 0, 0]} size={[16, 1.4, 1.4]} color="#4fd1a5" physics="kinematic" />\n      </SG90>`],
      ["+ Gripper", `\n      <Gripper bind="servo_grip" pos={[14, 0, 0]} radius={8} />`],
      ["+ HC-SR04", `\n      <HCSR04 bind="sonar1" pos={[0, 6, 0]} beam />`],
      ["+ OLED", `\n      <OLED bind="oled1" pos={[0, 10, 0]} size={[8.6, 4.4]} />`],
      ["+ Conveyor", `\n      <Conveyor id="belt" pos={[0, 4, 0]} size={[90, 8, 20]} speed={24} dir={[1, 0]} bind="motor1" />`],
    ];

    const assetKeys = Object.keys(this.currentScene.assets ?? {});
    const assetRow = assetKeys.length
      ? h(
          "div",
          { className: "r3d-row-btns" },
          ...assetKeys.map((k) =>
            h(
              "span",
              { className: "r3d-asset-chip", style: "display:inline-flex;align-items:center;gap:4px;" },
              h(
                "button",
                {
                  type: "button",
                  className: "r3d-mini-btn",
                  title: `Insert <Model src="${k}" />`,
                  onclick: () => insertSnippet(`\n      <Model id="${k.replace(/\.[^.]+$/, "")}" src="${k}" pos={[0, 0, 0]} fit={16} ground />`),
                },
                `+ ${k}`,
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "r3d-mini-btn",
                  title: `Remove ${k}`,
                  onclick: () => {
                    const nextAssets = { ...(this.currentScene.assets ?? {}) };
                    delete nextAssets[k];
                    this.commitScene(
                      { ...this.currentScene, assets: Object.keys(nextAssets).length ? nextAssets : undefined },
                      false,
                    );
                    this.renderTsxTab();
                  },
                },
                "×",
              ),
            ),
          ),
        )
      : null;

    this.drawerBody.append(
      h(
        "div",
        { className: "r3d-sec r3d-json-wrap" },
        h("p", { className: "r3d-help" }, "Declarative `lioslab/3d` TSX scene with 3D rigid-body physics, springs, conveyors & live bench bindings. Press ⌘/Ctrl+Enter to hot-reload."),
        h(
          "div",
          { className: "r3d-row-btns" },
          h("button", { type: "button", className: "r3d-mini-btn primary", onclick: () => applyTsx(area.value) }, "Apply TSX"),
          h("button", { type: "button", className: "r3d-mini-btn", onclick: () => fileInp.click() }, "Import .tsx"),
          h("button", { type: "button", className: "r3d-mini-btn", onclick: exportTsx }, "Export .tsx"),
          h("button", { type: "button", className: "r3d-mini-btn", onclick: () => modelInp.click() }, "Import 3D (.glb/.stl/.obj)"),
          fileInp,
          modelInp,
        ),
        ...(assetRow ? [assetRow] : []),
        h(
          "div",
          { className: "r3d-row-btns" },
          ...chips.map(([label, sn]) => h("button", { type: "button", className: "r3d-mini-btn", onclick: () => insertSnippet(sn) }, label)),
        ),
        errEl,
        area,
      ),
    );
  }

  private renderHardwareTab(): void {
    this.drawerBody.replaceChildren();
    const parts = this.cb.getParts();

    const formatState = (p: PartInstance): string => {
      const st = this.partStates.get(p.id);
      if (!st) return p.type;
      if (typeof st.speed === "number") return `${st.speed.toFixed(1)} tps`;
      if (typeof st.angle === "number") return `${Math.round(st.angle)}°`;
      if (typeof st.cm === "number") return `${Math.round(st.cm)} cm`;
      if (typeof st.mm === "number") return `${Math.round(st.mm)} mm`;
      if (typeof st.near === "number") return st.near ? "DETECT" : "CLEAR";
      if (typeof st.brightness === "number") return `${Math.round(st.brightness * 100)}%`;
      return p.type;
    };

    const partRows = parts.length
      ? parts.map((p) =>
          h(
            "div",
            { className: "r3d-dev-row" },
            h("div", { className: "r3d-dev-top" }, h("span", { className: "mono" }, p.id), h("span", { className: "r3d-live mono" }, formatState(p))),
            h("span", { className: "r3d-help" }, `bind="${p.id}" · ${p.type}`),
          ),
        )
      : [h("p", { className: "r3d-help" }, "No parts on the 2D bench yet. Spawn motors, servos, sensors, or OLED below.")];

    const spawnRow = this.cb.onSpawnBenchPart
      ? h(
          "div",
          { className: "r3d-sec" },
          h("h4", {}, "Spawn Hardware on 2D Bench"),
          h(
            "div",
            { className: "r3d-row-btns" },
            ...BENCH_QUICK_PARTS.map(([type, label]) =>
              h(
                "button",
                {
                  type: "button",
                  className: "r3d-mini-btn",
                  onclick: () => {
                    const id = this.cb.onSpawnBenchPart?.(type);
                    if (id) {
                      this.showToast(`Added ${id} (${type}) to 2D bench`);
                      this.renderHardwareTab();
                    }
                  },
                },
                `+ ${label}`,
              ),
            ),
          ),
        )
      : null;

    this.drawerBody.append(
      h("div", { className: "r3d-sec" }, h("h4", {}, `2D Bench Parts (${parts.length})`), ...partRows),
      ...(spawnRow ? [spawnRow] : []),
    );
  }

  dispose(): void {
    this.disposed = true;
    this.stopLoop();
    document.removeEventListener("visibilitychange", this.onVisChange);
    this.resizeObs?.disconnect();
    this.controls?.dispose();
    this.tsxRuntime.clear();
    this.clearArenaMeshes();
    for (const d of this.displayTextures.values()) d.tex.dispose();
    this.displayTextures.clear();
    this.renderer?.dispose();
  }
}
