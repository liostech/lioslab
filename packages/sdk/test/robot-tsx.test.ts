import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compileTsxScene,
  createCameraFrame,
  createHardwareApi,
  defaultRobotScene,
  isPointOnTrack,
  normalizeRobotScene,
  patchTrackInTsxCode,
  simplifyTrackPoints,
  stepSpring,
  trackPolyline,
  transpileTsx,
  TSX_SCENE_TEMPLATES,
  TsxPhysicsWorld,
} from "../src/index.ts";

describe("Declarative 3D TSX Scene Compiler & Physics Engine", () => {
  it("transpiles TypeScript + JSX syntax cleanly (imports, interfaces, annotations, fragments, spread, map)", () => {
    const src = `
import { Arena, Box, Group, useHardware, useFrame } from "lioslab/3d";

interface BlockSpec {
  id: string;
  x: number;
}
type ColorHex = string;

function Stack({ items }: { items: BlockSpec[] }) {
  return (
    <>
      {items.map((b: BlockSpec) => (
        <Box id={b.id} pos={[b.x, 4, 0]} size={[6, 6, 6]} color={"#f59e0b" as ColorHex} physics="dynamic" />
      ))}
    </>
  );
}

export default function TestScene() {
  const hw = useHardware();
  const count: number = 2;
  const blocks: BlockSpec[] = Array.from({ length: count }, (_, i) => ({ id: \`blk-\${i}\`, x: i * 12 }));
  useFrame(({ dt }) => {
    if (dt < 0.5) hw.setSensor("sonar1", "cm", 42);
  });
  return (
    <Arena floor="grid" size={[160, 120]} gravity={-980}>
      <Group pos={[0, 0, 0]}>
        <Stack items={blocks} />
      </Group>
    </Arena>
  );
}
`;
    const tr = transpileTsx(src);
    assert.equal(tr.ok, true, tr.ok ? "" : tr.error);

    const compiled = compileTsxScene(src);
    assert.equal(compiled.ok, true, compiled.ok ? "" : compiled.error);
    if (!compiled.ok) return;

    const hw = createHardwareApi({
      getParts: () => [{ id: "sonar1", type: "hc-sr04" }],
      readSignal: () => 0,
      writeSensor: () => {},
    });
    const ev = compiled.evaluate(hw);
    assert.equal(ev.arena.width, 160);
    assert.equal(ev.arena.depth, 120);
    assert.equal(ev.gravity, -980);
    assert.equal(ev.frameCallbacks.length, 1);
    assert.equal(ev.root.type, "Arena");
    assert.equal(ev.root.children[0].children.length, 2);
    assert.equal(ev.root.children[0].children[1].props.id, "blk-1");
  });

  it("compiles all 10 built-in TSX presets and round-trips through normalizeRobotScene", () => {
    assert.ok(TSX_SCENE_TEMPLATES.length >= 10);
    for (const tpl of TSX_SCENE_TEMPLATES) {
      const res = compileTsxScene(tpl.code);
      assert.equal(res.ok, true, `Template ${tpl.id} failed: ${res.ok ? "" : res.error}`);
      const sc = defaultRobotScene(tpl.id);
      const norm = normalizeRobotScene(JSON.parse(JSON.stringify(sc)));
      assert.ok(norm);
      assert.ok(norm.code.includes("<Arena"));
    }
  });

  it("simulates 3D gravity, floor bounce, conveyor transport, kinematic sweep, Gripper grab/drop, and raycasting", () => {
    const world = new TsxPhysicsWorld();
    world.configure({ width: 180, depth: 120, wallHeight: 14, walls: true, floor: "grid" }, -980, {
      preset: "none",
      lineWidthCm: 3.8,
    });

    const hw = createHardwareApi({
      getParts: () => [{ id: "motor1", type: "motor" }],
      readSignal: (id, key, fb) => (id === "motor1" && key === "speed" ? 12 : fb),
      writeSensor: () => {},
    });

    // 1. Gravity drop & floor contact
    world.spawnDynamic({
      id: "drop-cube",
      shape: "box",
      pos: [-50, 30, 30],
      size: [8, 8, 8],
      physics: "dynamic",
      restitution: 0.2,
    });
    for (let i = 0; i < 60; i++) world.step(1 / 60, hw, true);
    const dropped = world.bodies.get("drop-cube")!;
    assert.ok(Math.abs(dropped.y - 4) < 0.25, `Expected cube resting on floor at y=4, got ${dropped.y}`);

    // 2. Motorized conveyor belt transports dynamic package along +X
    world.addConveyor({
      id: "belt",
      x: 0,
      y: 4,
      z: 0,
      w: 100,
      h: 8,
      d: 20,
      dirX: 1,
      dirZ: 0,
      speed: 20,
      bind: "motor1",
    });
    world.spawnDynamic({
      id: "pkg",
      shape: "box",
      pos: [-30, 12, 0],
      size: [6, 6, 6],
      physics: "dynamic",
    });
    for (let i = 0; i < 40; i++) world.step(1 / 60, hw, true);
    const pkg = world.bodies.get("pkg")!;
    assert.ok(pkg.x > -18, `Expected conveyor to carry package +X, got x=${pkg.x}`);
    assert.ok(Math.abs(pkg.y - 11) < 0.6, `Expected package supported on conveyor top (8+3=11), got y=${pkg.y}`);

    // 3. Kinematic sweeping paddle physically strikes & pushes a dynamic box
    world.addBody({
      id: "paddle",
      shape: "box",
      mode: "kinematic",
      x: 10,
      y: 4,
      z: -28,
      vx: 0,
      vy: 0,
      vz: 0,
      rx: 0,
      ry: 0,
      rz: 0,
      w: 4,
      h: 8,
      d: 10,
      color: "#4fd1a5",
      mass: 10,
      friction: 2,
      restitution: 0.3,
      pickup: false,
      held: false,
      prevX: 10,
      prevY: 4,
      prevZ: -28,
    });
    world.spawnDynamic({
      id: "target-box",
      shape: "box",
      pos: [16, 4, -28],
      size: [6, 6, 6],
      physics: "dynamic",
      mass: 1,
    });
    world.syncKinematicWorldPos("paddle", 14, 4, -28, 0, 1 / 60);
    world.step(1 / 60, hw, true);
    const target = world.bodies.get("target-box")!;
    assert.ok(target.vx > 20, `Expected kinematic paddle sweep to impart +vx impulse, got vx=${target.vx}`);

    // 4. Physical Gripper grabs, lifts, and releases pickup cube to fall with gravity
    world.spawnDynamic({
      id: "pick-1",
      shape: "box",
      pos: [40, 2, 25],
      size: [4, 4, 4],
      physics: "dynamic",
      pickup: true,
    });
    world.syncGripper("claw", 40, 4, 25, 0.1, 8);
    world.syncGripper("claw", 40, 18, 25, 0.1, 8);
    assert.equal(world.bodies.get("pick-1")!.held, true);
    assert.ok(world.bodies.get("pick-1")!.y > 15);
    world.syncGripper("claw", 40, 18, 25, 0.9, 8);
    assert.equal(world.bodies.get("pick-1")!.held, false);
    for (let i = 0; i < 45; i++) world.step(1 / 60, hw, true);
    assert.ok(Math.abs(world.bodies.get("pick-1")!.y - 2) < 0.3, "Released cube should fall back to floor via gravity");

    // 5. World-space raycast hits dynamic box cleanly
    const dist = world.raycast(0, -28, 0, 200);
    assert.ok(dist > 5 && dist < 25, `Expected raycast hit on paddle/box, got ${dist}`);
  });

  it("smoothly converges 2nd-order spring-damper joints via stepSpring", () => {
    const st = { value: 0, velocity: 0 };
    const target = Math.PI / 2;
    for (let i = 0; i < 90; i++) stepSpring(st, target, 1 / 60, { stiffness: 180, damping: 20 });
    assert.ok(Math.abs(st.value - target) < 0.02, `Expected spring to converge to ${target}, got ${st.value}`);
  });

  it("deflects packages diagonally off the conveyor when diverter is angled, and passes straight when parked open", () => {
    const hw = createHardwareApi({
      getParts: () => [{ id: "motor1", type: "motor" }],
      readSignal: (id, key, fb) => (id === "motor1" && key === "speed" ? 10 : fb),
      writeSensor: () => {},
    });

    const setupBelt = (paddleRyDeg: number, size: [number, number, number], mass: number) => {
      const w = new TsxPhysicsWorld();
      w.configure({ width: 175, depth: 120, wallHeight: 10, walls: true, floor: "grid" }, -980, { preset: "none", lineWidthCm: 3.8 });
      w.addConveyor({ id: "belt", x: 0, y: 4, z: 0, w: 116, h: 8, d: 22, dirX: 1, dirZ: 0, speed: 26, bind: "motor1" });
      const ry = (paddleRyDeg * Math.PI) / 180;
      // Paddle center at local (0, 0, -13) from pivot (14, 11, 11.8)
      const cx = 14 + -13 * Math.sin(ry);
      const cz = 11.8 + -13 * Math.cos(ry);
      w.addBody({
        id: "paddle",
        shape: "box",
        mode: "kinematic",
        x: cx,
        y: 11,
        z: cz,
        vx: 0,
        vy: 0,
        vz: 0,
        rx: 0,
        ry,
        rz: 0,
        w: 2.0,
        h: 5.5,
        d: 26,
        color: "#4fd1a5",
        mass: 10,
        friction: 1,
        restitution: 0.15,
        pickup: false,
        held: false,
        prevX: cx,
        prevY: 11,
        prevZ: cz,
      });
      w.spawnDynamic({ id: "pkg", shape: "box", pos: [-10, 8 + size[1] / 2 + 0.5, 0], size, physics: "dynamic", mass, friction: 3.2 });
      return w;
    };

    // Case A: SMALL package (4.5 cm wide) -> HC-SR04 reads ~10.75 cm (9..17 cm), glides straight to Blue Bin!
    const wSmall = setupBelt(-86, [5.5, 5.0, 4.5], 0.5);
    assert.ok(wSmall.raycast(0, 13, -Math.PI / 2, 200, 0, 10.2) > 50, "Empty belt should read > 50cm");
    let minSmallDist = 999;
    for (let i = 0; i < 200; i++) {
      wSmall.step(1 / 60, hw, true);
      const d = wSmall.raycast(0, 13, -Math.PI / 2, 200, 0, 10.2);
      if (d < minSmallDist) minSmallDist = d;
    }
    assert.ok(minSmallDist >= 9 && minSmallDist < 14, `SMALL crate should read 9..14 cm on HC-SR04, got ${minSmallDist.toFixed(2)} cm`);
    const passPkg = wSmall.bodies.get("pkg")!;
    assert.ok(passPkg.x > 58 && Math.abs(passPkg.z) < 4, `Expected SMALL package in straight Blue Bin, got (${passPkg.x.toFixed(1)}, ${passPkg.z.toFixed(1)})`);

    // Case B: LARGE package (13.5 cm wide) -> HC-SR04 reads ~6.25 cm (< 9 cm), angled paddle deflects into Green Bin (z < -13)!
    const wLarge = setupBelt(-38, [10, 9.5, 13.5], 1.2);
    let minLargeDist = 999;
    for (let i = 0; i < 180; i++) {
      wLarge.step(1 / 60, hw, true);
      const d = wLarge.raycast(0, 13, -Math.PI / 2, 200, 0, 10.2);
      if (d < minLargeDist) minLargeDist = d;
    }
    assert.ok(minLargeDist < 9, `LARGE crate should read < 9 cm on HC-SR04, got ${minLargeDist.toFixed(2)} cm`);
    const divPkg = wLarge.bodies.get("pkg")!;
    assert.ok(divPkg.z < -13, `Expected LARGE package diverted into Green Sort Bin, got (${divPkg.x.toFixed(1)}, ${divPkg.y.toFixed(1)}, ${divPkg.z.toFixed(1)})`);
  });

  it("supports custom open/sharp Track geometry, RDP stroke simplification, and TSX patching", () => {
    const arena = { width: 240, depth: 180, wallHeight: 12, walls: false, floor: "mat" as const };
    // Open 90-degree L-turn track: should NOT close the hypotenuse back from (40, 40) to (-40, 0)
    const openSharp = {
      preset: "custom" as const,
      lineWidthCm: 4,
      closed: false,
      smooth: false,
      points: [
        [-40, 0],
        [40, 0],
        [40, 40],
      ] as [number, number][],
    };
    const poly = trackPolyline(openSharp, arena);
    assert.equal(poly.length, 3);
    assert.equal(isPointOnTrack(0, 0, poly, 4, false), true, "Point on first leg is on track");
    assert.equal(isPointOnTrack(40, 20, poly, 4, false), true, "Point on 90-deg leg is on track");
    assert.equal(isPointOnTrack(0, 20, poly, 4, false), false, "Midpoint of open hypotenuse must NOT be on track");

    // Simplify noisy straight stroke down to endpoints
    const noisy: [number, number][] = [
      [0, 0], [10, 0.2], [20, -0.1], [30, 0.3], [40, 0], [40, 15], [40, 30],
    ];
    const simp = simplifyTrackPoints(noisy, 2.0);
    assert.equal(simp.length, 3, `Expected 3 simplified corner points, got ${simp.length}`);

    // Patch existing <Track> in line-follower preset and snap Rover start pose
    const lineCode = defaultRobotScene("line").code;
    const patched = patchTrackInTsxCode(lineCode, { preset: "custom", lineWidth: 5, closed: false, smooth: false, points: simp }, { x: 0, z: 0, yawDeg: 0 });
    assert.ok(patched.includes('preset="custom"'));
    assert.ok(patched.includes("closed={false}"));
    assert.ok(patched.includes("smooth={false}"));
    assert.ok(patched.includes("pos={[0, 0]}"));
    const hw = createHardwareApi({ getParts: () => [], readSignal: (_id, _key, fb) => fb, writeSensor: () => {} });
    const compiled = compileTsxScene(patched);
    assert.equal(compiled.ok, true, compiled.ok ? "" : compiled.error);
    if (compiled.ok) {
      assert.equal(compiled.evaluate(hw).track.closed, false);
      assert.equal(compiled.evaluate(hw).track.smooth, false);
    }

    // Patch into a scene with NO <Track> -> auto-adds Track import + tag inside <Arena>
    const obsCode = defaultRobotScene("obstacle").code;
    const withTrack = patchTrackInTsxCode(obsCode, { preset: "figure8", lineWidth: 4.5 });
    const compiled2 = compileTsxScene(withTrack);
    assert.equal(compiled2.ok, true, compiled2.ok ? "" : compiled2.error);
    if (compiled2.ok) {
      assert.equal(compiled2.evaluate(hw).track.preset, "figure8");
    }
  });

  it("evaluates reactive useState, declarative <Panel> + <DrawTool>, and <Camera> + pixel vision API", () => {
    const hw = createHardwareApi({ getParts: () => [], readSignal: (_id, _key, fb) => fb, writeSensor: () => {} });
    const lineTpl = defaultRobotScene("line");
    const compiled = compileTsxScene(lineTpl.code);
    assert.equal(compiled.ok, true, compiled.ok ? "" : compiled.error);
    if (!compiled.ok) return;

    let dirty = 0;
    const store = { values: [] as unknown[], onChange: () => { dirty++; } };
    const ev1 = compiled.evaluate(hw, store);
    assert.equal(ev1.panels.length, 1);
    assert.equal(ev1.panels[0].title, "Track & Lap Studio");
    const drawCtrl = ev1.panels[0].controls.find((c) => c.kind === "draw-tool");
    assert.ok(drawCtrl && drawCtrl.kind === "draw-tool");

    // Simulate drawing a custom stroke via <DrawTool onStroke> -> reactively switches <Track> to custom!
    drawCtrl.onStroke?.([[-40, 0], [0, 30], [40, 0]]);
    assert.ok(dirty > 0, "onStroke should trigger reactive state update");
    const ev2 = compiled.evaluate(hw, store);
    assert.equal(ev2.track.preset, "custom");
    assert.equal(ev2.track.points?.length, 3);

    // Verify ESP32-CAM Vision template mounts <Camera bind="cam-ov2640"> & <CameraPreview>
    const camTpl = defaultRobotScene("vision-cam");
    const camCompiled = compileTsxScene(camTpl.code);
    assert.equal(camCompiled.ok, true, camCompiled.ok ? "" : camCompiled.error);
    if (camCompiled.ok) {
      const camEval = camCompiled.evaluate(hw);
      assert.equal(camEval.cameras.length, 1);
      assert.equal(camEval.cameras[0].id, "esp_cam");
      assert.equal(camEval.cameras[0].bind, "cam-ov2640");
      assert.ok(camEval.panels[0].controls.some((c) => c.kind === "camera-preview"));
    }

    // Verify createCameraFrame lumaAt & lineCentroid on a synthetic 20x10 white frame with a dark band on the right
    const w = 20, h = 10;
    const pixels = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const dark = x >= 14 && x <= 16;
        pixels[i] = dark ? 10 : 240;
        pixels[i + 1] = dark ? 10 : 240;
        pixels[i + 2] = dark ? 10 : 240;
        pixels[i + 3] = 255;
      }
    }
    const frame = createCameraFrame(w, h, pixels, 1000);
    assert.ok(frame.lumaAt(0.1, 0.5) > 0.85, "White floor pixel should have high luma");
    assert.ok(frame.lumaAt(0.75, 0.5) < 0.1, "Black tape pixel should have low luma");
    const hit = frame.lineCentroid(0.5, 0.35);
    assert.ok(hit && hit.offset > 0.45 && hit.offset < 0.7, `Expected right-side centroid ~+0.58, got ${hit?.offset}`);
  });

  it("exposes universal hardware helpers (audio, stepper, pixel, text, state) and dynamic setColor/setScale + <LCD>", () => {
    const states: Record<string, Record<string, string | number>> = {
      amp1: { active: 1, rms: 68, hz: 440, rate: 44100 },
      lcd1: { line1: "Track 01 - Lofi", text: "Track 01 - Lofi\n01:24 / 03:45", backlight: 1 },
      strip1: { led0: "#ff3366", led1: "#22c55e" },
      step1: { angle: 135, steps: 1536 },
      led1: { bright: 0.75 },
    };
    const hw = createHardwareApi({
      getParts: () => [
        { id: "amp1", type: "max98357a" },
        { id: "lcd1", type: "lcd1602" },
        { id: "strip1", type: "ws2812-strip" },
        { id: "step1", type: "stepper" },
        { id: "led1", type: "led" },
      ],
      readSignal: (pid, k, fb) => (typeof states[pid]?.[k] === "number" ? (states[pid][k] as number) : fb),
      readText: (pid, k, fb) => (states[pid]?.[k] !== undefined ? String(states[pid][k]) : fb),
      readState: (pid) => states[pid],
      writeSensor: () => {},
    });

    assert.deepEqual(hw.audio(), { active: true, rms: 68, hz: 440, rate: 44100 });
    assert.deepEqual(hw.stepper(), { angle: 135, steps: 1536 });
    assert.equal(hw.led(), 0.75);
    assert.equal(hw.pixel("strip1", 0), "#ff3366");
    assert.equal(hw.pixel("strip1", 1), "#22c55e");
    assert.equal(hw.text("lcd1", "line1"), "Track 01 - Lofi");
    assert.equal(hw.state("lcd1").backlight, 1);

    // Compile a 3D MP3 player scene using <LCD>, hw.audio(), setColor(), and setScale()
    const mp3Code = `
      import { Arena, Box, LCD, Panel, Stat, useHardware, useFrame } from "lioslab/3d";
      export default function Mp3() {
        const hw = useHardware();
        useFrame(({ setColor, setScale }) => {
          const a = hw.audio("amp1");
          setColor("vu0", a.rms > 50 ? "#22c55e" : "#1e293b", 1.2);
          setScale("vu0", 1, 1 + a.rms / 100, 1);
        });
        return (
          <Arena floor="wood" size={[80, 60]} walls={false}>
            <Box id="vu0" pos={[0, 5, 0]} size={[4, 10, 4]} color="#1e293b" physics="static" />
            <LCD bind="lcd1" pos={[0, 12, 0]} size={[14, 5]} cols={16} rows={2} />
            <Panel id="p" title="MP3" pos="top-right">
              <Stat label="Now Playing" value={hw.text("lcd1", "line1", "Idle")} />
            </Panel>
          </Arena>
        );
      }
    `;
    const compiled = compileTsxScene(mp3Code);
    assert.equal(compiled.ok, true, compiled.ok ? "" : compiled.error);
    if (!compiled.ok) return;
    const ev = compiled.evaluate(hw);
    assert.equal(ev.panels[0].controls[0].kind, "stat");
    assert.equal(ev.panels[0].controls[0].kind === "stat" ? ev.panels[0].controls[0].value : "", "Track 01 - Lofi");

    let lastColor = "";
    let lastScaleY = 0;
    const w = new TsxPhysicsWorld();
    const ctx = w.makeFrameContext(0.016, hw, undefined, {
      setColor: (_id, c) => { lastColor = c; },
      setScale: (_id, _sx, sy) => { lastScaleY = sy; },
    });
    ev.frameCallbacks[0](ctx);
    assert.equal(lastColor, "#22c55e");
    assert.ok(Math.abs(lastScaleY - 1.68) < 1e-6);
  });

  it("compiles custom 3D geometry primitives, <Model> assets, and visual setPos/setRot hooks", () => {
    const hw = createHardwareApi({
      getParts: () => [],
      readSignal: (_id, _key, fb) => fb,
      writeSensor: () => {},
    });

    const code = `
      import {
        Arena, Group, RoundedBox, Cone, Capsule, Torus, Extrude, Mesh, Model, useFrame,
      } from "lioslab/3d";

      export default function CustomObjects() {
        useFrame(({ setPos, setRot }) => {
          setPos("custom-grp", 10, 5, -3);
          setRot("custom-grp", 0, 1.5, 0);
        });
        return (
          <Arena floor="wood" size={[100, 100]} walls={false}>
            <Group id="custom-grp" pos={[0, 4, 0]}>
              <RoundedBox id="body" size={[14, 9, 3]} radius={1.2} color="#1e293b" physics="none" />
              <Cone id="speaker" pos={[-3, 0, 2]} radius={2.2} height={2} color="#334155" physics="none" />
              <Torus id="ring" pos={[-3, 0, 2.5]} radius={2.2} tube={0.35} color="#38bdf8" physics="none" />
              <Capsule id="pill" pos={[4, 0, 2]} radius={0.8} length={2.2} color="#22c55e" physics="none" />
              <Extrude id="bracket" points={[[-4,-3],[4,-3],[4,0],[-1,0],[-1,3],[-4,3]]} depth={2} color="#f59e0b" />
              <Mesh id="wedge" vertices={[[0,0,0],[4,0,0],[0,3,0]]} indices={[0,1,2]} color="#a855f7" />
              <Model id="cad" src="chassis.glb" fit={18} ground />
            </Group>
          </Arena>
        );
      }
    `;

    const compiled = compileTsxScene(code);
    assert.equal(compiled.ok, true, compiled.ok ? "" : compiled.error);
    if (!compiled.ok) return;
    const ev = compiled.evaluate(hw);
    const groupNode = ev.root.children[0];
    assert.equal(groupNode.type, "Group");
    assert.deepEqual(
      groupNode.children.map((c) => c.type),
      ["RoundedBox", "Cone", "Torus", "Capsule", "Extrude", "Mesh", "Model"],
    );

    // Visual-only setPos / setRot hooks fire cleanly even when no physics body exists
    let movedTo: [number, number, number] = [0, 0, 0];
    let rotatedTo: [number, number, number] = [0, 0, 0];
    const w = new TsxPhysicsWorld();
    const ctx = w.makeFrameContext(0.016, hw, undefined, {
      setPos: (_id, x, y, z) => { movedTo = [x, y, z]; },
      setRot: (_id, rx, ry, rz) => { rotatedTo = [rx, ry, rz]; },
    });
    ev.frameCallbacks[0](ctx);
    assert.deepEqual(movedTo, [10, 5, -3]);
    assert.deepEqual(rotatedTo, [0, 1.5, 0]);

    // normalizeRobotScene preserves valid 3D model assets and rejects path traversal keys
    const norm = normalizeRobotScene({
      version: 1,
      title: "Custom Model",
      code,
      assets: {
        "chassis.glb": "data:model/gltf-binary;base64,Z2xURg==",
        "../evil.stl": "solid bad",
      },
    });
    assert.ok(norm);
    assert.deepEqual(norm.assets, { "chassis.glb": "data:model/gltf-binary;base64,Z2xURg==" });
  });
});
