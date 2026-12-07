import { describe, it } from "node:test";
import assert from "node:assert/strict";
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
} from "../src/index.ts";

describe("3D robot scene model, physics, and URDF", () => {
  it("normalizes scenes safely and preserves custom URDF XML", () => {
    const urdf = defaultRobotScene("urdf");
    assert.equal(urdf.kind, "urdf");
    assert.ok(urdf.urdf?.includes("<robot"));

    const roundTrip = normalizeRobotScene(JSON.parse(JSON.stringify(urdf)));
    assert.ok(roundTrip);
    assert.equal(roundTrip.kind, "urdf");
    assert.equal(roundTrip.urdfScale, 100);
    assert.equal(roundTrip.urdf, SAMPLE_URDF_ARM);

    // Clamps out-of-range values safely
    const clamped = normalizeRobotScene({
      kind: "rover",
      arena: { width: 99999, depth: 5, wallHeight: -10, walls: true, floor: "grid" },
      chassis: { wheelRadius: 0.1, wheelBase: 500, speedScale: 99, color: "not-hex" },
      obstacles: [{ id: "o1", shape: "box", x: 0, z: 0, w: 20, h: 15, d: 20, color: "#123456" }],
    });
    assert.ok(clamped);
    assert.equal(clamped.arena.width, 800);
    assert.equal(clamped.arena.depth, 40);
    assert.equal(clamped.arena.wallHeight, 0);
    assert.equal(clamped.chassis.wheelRadius, 1.5);
    assert.equal(clamped.chassis.speedScale, 5);
    assert.equal(clamped.chassis.color, "#22d3ee");

    assert.equal(normalizeRobotScene(null), null);
    assert.equal(normalizeRobotScene("bad"), null);
  });

  it("parses ROS URDF XML links, materials, visuals, and joints", () => {
    const parsed = parseUrdf(SAMPLE_URDF_ARM);
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.name, "lioslab_arm_4dof");
    assert.equal(parsed.rootLink, "base_link");
    assert.ok(parsed.links.base_link);
    assert.ok(parsed.links.forearm);
    assert.equal(parsed.joints.length, 5);
    const movable = parsed.joints.filter((j) => j.type !== "fixed");
    assert.equal(movable.length, 4);
    assert.deepEqual(movable.map((j) => j.name), ["base_yaw", "shoulder_pitch", "elbow_pitch", "gripper_slide"]);
    assert.equal(movable[3].type, "prismatic");
    assert.equal(movable[3].upper, 0.022);

    const invalid = parseUrdf("<notarobot/>");
    assert.ok(invalid.errors.length > 0);
  });

  it("auto-binds bench parts for rover, arm, and URDF scenes", () => {
    const roverScene = defaultRobotScene("obstacle");
    const roverParts = [
      { id: "m1", type: "motor" },
      { id: "m2", type: "motor" },
      { id: "us1", type: "hc-sr04" },
      { id: "ir1", type: "obstacle" },
      { id: "ir2", type: "obstacle" },
      { id: "imu1", type: "mpu6050" },
    ];
    const rb = resolveRobotBindings(roverParts, roverScene);
    assert.equal(rb.leftMotor, "m1");
    assert.equal(rb.rightMotor, "m2");
    assert.equal(rb.distance, "us1");
    assert.equal(rb.irLeft, "ir1");
    assert.equal(rb.irRight, "ir2");
    assert.equal(rb.imu, "imu1");

    const urdfScene = defaultRobotScene("urdf");
    const parsed = parseUrdf(SAMPLE_URDF_ARM);
    const armParts = [
      { id: "s1", type: "servo" },
      { id: "s2", type: "servo" },
      { id: "s3", type: "servo" },
      { id: "s4", type: "servo" },
    ];
    const ub = resolveRobotBindings(armParts, urdfScene, parsed.joints);
    assert.equal(ub.urdfJoints?.base_yaw?.partId, "s1");
    assert.equal(ub.urdfJoints?.shoulder_pitch?.partId, "s2");
    assert.equal(ub.urdfJoints?.elbow_pitch?.partId, "s3");
    assert.equal(ub.urdfJoints?.gripper_slide?.partId, "s4");
  });

  it("steps differential-drive rover kinematics and resolves collisions", () => {
    const s = defaultRobotScene("obstacle");
    let pose = initialRoverPose({ ...s.chassis, startX: -40, startZ: 10, startYawDeg: 0 });
    // Drive straight forward (+X)
    for (let i = 0; i < 20; i++) {
      pose = stepRover(pose, 8.0, 8.0, 0.05, s.chassis, s.arena, []);
    }
    assert.ok(pose.x > -25, `expected rover to move forward, got x=${pose.x}`);
    assert.ok(Math.abs(pose.z - 10) < 0.01);
    assert.ok(pose.wheelLeftRad > 0 && pose.wheelRightRad > 0);

    // Turning: left wheel faster than right rotates clockwise (+yaw)
    const turned = stepRover(initialRoverPose({ ...s.chassis, startX: 0, startZ: 0, startYawDeg: 0 }), 8, -8, 0.2, s.chassis, s.arena, []);
    assert.ok(turned.yaw > 0.1);

    // Collision: cannot pass through box obstacle centered at (5, 10, w=22)
    let hitPose = initialRoverPose({ ...s.chassis, startX: -30, startZ: 10, startYawDeg: 0 });
    for (let i = 0; i < 120; i++) {
      hitPose = stepRover(hitPose, 12.0, 12.0, 0.05, s.chassis, s.arena, s.obstacles);
    }
    assert.ok(hitPose.x < -5, `expected rover stopped by box-1, got x=${hitPose.x}`);
  });

  it("raycasts arena walls, boxes, and cylinders accurately", () => {
    const s = defaultRobotScene("obstacle");
    // Box-1 is at x=5, z=10 with w=22 (left face at x=-6). Ray from (-26, 10) along +X should hit at 20 cm.
    const dBox = raycastArena(-26, 10, 0, 400, s.arena, s.obstacles, 0);
    assert.ok(Math.abs(dBox - 20) < 0.05, `expected ~20 cm, got ${dBox}`);

    // Empty arena: ray from (0, 0) along +X hits east wall at width/2 = 120 cm.
    const dWall = raycastArena(0, 0, 0, 400, s.arena, [], 0);
    assert.ok(Math.abs(dWall - 120) < 0.05, `expected ~120 cm, got ${dWall}`);

    // Cylinder at (30, 0) radius 10 -> surface at x=20
    const dCyl = raycastArena(0, 0, 0, 400, { ...s.arena, walls: false }, [{ id: "c", shape: "cylinder", x: 30, z: 0, w: 20, h: 15, d: 20, color: "#fff" }], 0);
    assert.ok(Math.abs(dCyl - 20) < 0.05, `expected ~20 cm, got ${dCyl}`);
  });

  it("samples line-follower track curves and arm forward kinematics", () => {
    const lineScene = defaultRobotScene("line");
    const poly = trackPolyline(lineScene.track, lineScene.arena);
    assert.ok(poly.length > 50);
    // A point right on the polyline must register as ON track; arena center must be OFF track.
    assert.equal(isPointOnTrack(poly[0][0], poly[0][1], poly, lineScene.track.lineWidthCm), true);
    assert.equal(isPointOnTrack(0, 0, poly, lineScene.track.lineWidthCm), false);

    // Sensor world offset check
    const pose = initialRoverPose({ ...lineScene.chassis, startX: 10, startZ: 20, startYawDeg: 90 });
    const front = roverSensorWorld(pose, 10, 0);
    assert.ok(Math.abs(front.x - 10) < 1e-4 && Math.abs(front.z - 30) < 1e-4);

    // Arm FK sanity check: base=90 points +X, shoulder=0 & elbow=90 stretches horizontally along +X
    const eff = armEndEffectorPos({ base: 90, shoulder: 0, elbow: 90, gripper: 180 }, lineScene.chassis);
    assert.ok(eff.x > 30);
    assert.ok(Math.abs(eff.z) < 0.05);
    assert.equal(eff.jawOpen, 1);
  });
});
