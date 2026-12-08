import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  armEndEffectorPos,
  autoBuildRobotTwin,
  buildAiWorldPrompt,
  ChallengeTracker,
  defaultRobotScene,
  detectChallengeMode,
  initialRoverPose,
  isPointOnSumoEdge,
  isPointOnTrack,
  normalizeRobotScene,
  raycastArena,
  stepMecanumRover,
  stepRover,
  trackPolyline,
  TsxPhysicsWorld,
  type RobotArena,
  type RobotChassis,
  type RobotObstacle,
} from "../src/index.ts";

const ARENA: RobotArena = { width: 240, depth: 180, wallHeight: 18, walls: true, floor: "grid" };
const CHASSIS: RobotChassis = {
  color: "#22d3ee",
  length: 19,
  width: 15,
  wheelRadius: 3.4,
  wheelBase: 14,
  speedScale: 1,
  startX: 0,
  startZ: 0,
  startYawDeg: 0,
  baseHeight: 9,
  link1: 16,
  link2: 14,
};

describe("3D robot kinematics, collision, TSX Auto-Builder, and ChallengeTracker", () => {
  it("normalizes unified TSX RobotScene JSON and migrates legacy scenes cleanly", () => {
    const sc = defaultRobotScene("obstacle");
    assert.ok(sc.code.includes("<Arena"));
    const rt = normalizeRobotScene(JSON.parse(JSON.stringify(sc)));
    assert.ok(rt);
    assert.equal(rt.code, sc.code);

    // Legacy pre-TSX scene migration
    const legacy = normalizeRobotScene({ version: 1, kind: "arm", title: "Old Arm" });
    assert.ok(legacy);
    assert.equal(legacy.title, "Old Arm");
    assert.ok(legacy.code.includes("<Gripper"));
  });

  it("steps differential-drive and Mecanum kinematics with collision & push physics", () => {
    let pose = initialRoverPose(CHASSIS);
    const box: RobotObstacle = { id: "o1", shape: "box", x: 25, z: 0, w: 12, h: 12, d: 12, color: "#f59e0b", movable: true };
    for (let i = 0; i < 40; i++) {
      pose = stepRover(pose, 12, 12, 0.05, CHASSIS, ARENA, [box]);
    }
    assert.ok(pose.x > 10, `expected rover to drive forward, got x=${pose.x}`);
    assert.ok(box.x > 26, `expected rover to push movable box, got box.x=${box.x}`);

    // Pure sideways Mecanum strafing (+Z)
    let mPose = initialRoverPose(CHASSIS);
    for (let i = 0; i < 15; i++) {
      mPose = stepMecanumRover(mPose, 10, -10, -10, 10, 0.05, CHASSIS, ARENA, []);
    }
    assert.ok(mPose.z > 5 && Math.abs(mPose.x) < 1, `expected pure Mecanum strafe, got (${mPose.x}, ${mPose.z})`);
  });

  it("raycasts arena walls, cylinders, and rotated boxes accurately", () => {
    const obs: RobotObstacle[] = [
      { id: "b1", shape: "box", x: 50, z: 0, w: 10, h: 16, d: 10, rotDeg: 45, color: "#f97316" },
      { id: "c1", shape: "cylinder", x: 0, z: 40, w: 16, h: 16, d: 16, color: "#3b82f6" },
    ];
    const dBox = raycastArena(0, 0, 0, 400, ARENA, obs, 0);
    assert.ok(dBox > 40 && dBox < 46, `expected rotated box hit ~42.9 cm, got ${dBox}`);
    const dCyl = raycastArena(0, 0, Math.PI / 2, 400, ARENA, obs, 0);
    assert.ok(Math.abs(dCyl - 32) < 1, `expected cylinder hit at 32 cm, got ${dCyl}`);
  });

  it("samples line-follower tracks, sumo edges, and 4-DOF arm forward kinematics", () => {
    const poly = trackPolyline({ preset: "oval", lineWidthCm: 4 }, ARENA);
    assert.ok(poly.length > 60);
    assert.equal(isPointOnTrack(poly[0][0], poly[0][1], poly, 4), true);
    assert.equal(isPointOnTrack(0, 0, poly, 4), false);

    const sumoArena: RobotArena = { width: 200, depth: 200, wallHeight: 0, walls: false, floor: "sumo" };
    assert.equal(isPointOnSumoEdge(0, 0, sumoArena), false);
    assert.equal(isPointOnSumoEdge(84, 0, sumoArena), true);

    const eff = armEndEffectorPos({ base: 90, shoulder: 45, elbow: 90, gripper: 90 }, CHASSIS);
    assert.ok(eff.x > 10 && eff.y > CHASSIS.baseHeight);
  });

  it("auto-builds tailored TSX Digital Twins and generates TSX AI prompts", () => {
    const deskTwin = autoBuildRobotTwin([
      { id: "oled1", type: "ssd1306" },
      { id: "s1", type: "servo" },
      { id: "s2", type: "servo" },
      { id: "sonar1", type: "hc-sr04" },
    ]);
    assert.equal(deskTwin.label, "Desk Companion Robot");
    assert.ok(deskTwin.scene.code.includes('<OLED bind="oled1"'));

    const mecTwin = autoBuildRobotTwin([
      { id: "m1", type: "motor" },
      { id: "m2", type: "motor" },
      { id: "m3", type: "motor" },
      { id: "m4", type: "motor" },
    ]);
    assert.equal(mecTwin.label, "4WD Mecanum Bot");
    assert.ok(mecTwin.scene.code.includes('drive="mecanum"'));

    const prompt = buildAiWorldPrompt({
      board: "uno",
      parts: [{ id: "oled1", type: "ssd1306" }, { id: "s1", type: "servo" }],
      scene: deskTwin.scene,
      sketchExcerpt: "void setup() {}",
    });
    assert.ok(prompt.includes("`oled1` (ssd1306)") && prompt.includes("lioslab/3d") && prompt.includes("useFrame"));
  });

  it("tracks Sumo KO, Maze Goal, Line Follower laps, and Arm Pick-and-Place on TsxPhysicsWorld", () => {
    const tracker = new ChallengeTracker();
    const world = new TsxPhysicsWorld();

    // 1. Sumo KO
    world.configure({ width: 200, depth: 200, wallHeight: 0, walls: false, floor: "sumo" }, -980, { preset: "none", lineWidthCm: 3.8 });
    world.spawnDynamic({ id: "opp", shape: "cylinder", pos: [30, 7, 0], radius: 10, height: 14, physics: "dynamic" });
    assert.equal(detectChallengeMode(world), "sumo-ko");
    tracker.configure(world);
    let st = tracker.step(world, 1.2);
    assert.equal(st.completed, false);
    world.bodies.get("opp")!.x = 96;
    st = tracker.step(world, 0.5);
    assert.equal(st.completed, true);
    assert.match(st.badge, /SUMO KO · 1\.7s/);

    // 2. Maze Goal
    world.configure(ARENA, -980, { preset: "none", lineWidthCm: 3.8 });
    world.addRover({ id: "r", pose: initialRoverPose(CHASSIS), chassis: CHASSIS, drive: "diff", leftInvert: false, rightInvert: false });
    world.spawnDynamic({ id: "goal", shape: "box", pos: [80, 0.2, 60], size: [30, 0.4, 30], physics: "zone" });
    assert.equal(detectChallengeMode(world), "maze-goal");
    tracker.configure(world);
    world.rovers.get("r")!.pose.x = 80;
    world.rovers.get("r")!.pose.z = 60;
    st = tracker.step(world, 2.0);
    assert.equal(st.completed, true);
    assert.match(st.badge, /MAZE SOLVED · 2\.0s/);

    // 3. Line Follower Lap
    world.configure({ width: 240, depth: 180, wallHeight: 0, walls: false, floor: "mat" }, -980, { preset: "oval", lineWidthCm: 4 });
    world.addRover({ id: "r", pose: initialRoverPose(CHASSIS), chassis: CHASSIS, drive: "diff", leftInvert: false, rightInvert: false });
    assert.equal(detectChallengeMode(world), "line-lap");
    tracker.configure(world);
    world.rovers.get("r")!.pose.x = 50;
    st = tracker.step(world, 3.0);
    world.rovers.get("r")!.pose.x = 2;
    st = tracker.step(world, 0.5);
    assert.equal(st.bestSec, 3.5);
    assert.match(st.badge, /Lap 2 · 0\.0s \(Best 3\.5s\)/);

    // 4. Arm Pick-and-Place
    world.configure({ width: 96, depth: 96, wallHeight: 0, walls: false, floor: "wood" }, -980, { preset: "none", lineWidthCm: 3.8 });
    world.spawnDynamic({ id: "c1", shape: "box", pos: [18, 2, 10], size: [4, 4, 4], physics: "dynamic", pickup: true });
    world.spawnDynamic({ id: "drop", shape: "box", pos: [-16, 0.2, 14], size: [14, 0.4, 14], physics: "zone" });
    assert.equal(detectChallengeMode(world), "arm-pick");
    tracker.configure(world);
    world.bodies.get("c1")!.x = -16;
    world.bodies.get("c1")!.z = 14;
    st = tracker.step(world, 2.2);
    assert.equal(st.completed, true);
    assert.match(st.badge, /ALL DELIVERED · 2\.2s/);
  });
});
