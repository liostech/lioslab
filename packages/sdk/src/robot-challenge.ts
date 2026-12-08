// Pure-TS Arena Challenge Tracker running directly on `TsxPhysicsWorld`.
// Supports Line Follower Lap Timer, Sumo Dohyo KO Timer, Micromouse Maze Escape,
// and 4-DOF Arm Pick-and-Place Delivered Cube Counter.

import { isPointOnSumoEdge } from "./robot.ts";
import type { TsxBodyState, TsxPhysicsWorld } from "./robot-tsx.ts";

export type ChallengeMode = "none" | "line-lap" | "sumo-ko" | "maze-goal" | "arm-pick";

export interface ChallengeStatus {
  mode: ChallengeMode;
  active: boolean;
  completed: boolean;
  elapsedSec: number;
  bestSec: number | null;
  badge: string;
}

function pointInsideZone(x: number, z: number, zone: TsxBodyState): boolean {
  return Math.abs(x - zone.x) <= zone.w * 0.5 && Math.abs(z - zone.z) <= zone.d * 0.5;
}

/** Detect the best matching challenge mode from a mounted `TsxPhysicsWorld`. */
export function detectChallengeMode(world: TsxPhysicsWorld): ChallengeMode {
  const bodies = [...world.bodies.values()];
  if (world.arena.floor === "sumo" && bodies.some((b) => b.mode === "dynamic")) return "sumo-ko";
  if (world.rovers.size > 0 && world.track.preset !== "none") return "line-lap";
  if (world.rovers.size > 0 && bodies.some((b) => b.mode === "zone")) return "maze-goal";
  if (bodies.some((b) => b.pickup) && bodies.some((b) => b.mode === "zone")) return "arm-pick";
  return "none";
}

export class ChallengeTracker {
  private mode: ChallengeMode = "none";
  private elapsedSec = 0;
  private bestSec: number | null = null;
  private completed = false;
  private lapCount = 0;
  private leftStart = false;
  private deliveredCount = 0;
  private totalPickups = 0;
  private startX = 0;
  private startZ = 0;

  configure(world: TsxPhysicsWorld, keepBest = false): void {
    const nextMode = detectChallengeMode(world);
    if (!keepBest || nextMode !== this.mode) this.bestSec = null;
    this.mode = nextMode;
    const firstRover = [...world.rovers.values()][0];
    this.startX = firstRover?.chassis.startX ?? 0;
    this.startZ = firstRover?.chassis.startZ ?? 0;
    this.totalPickups = [...world.bodies.values()].filter((b) => b.pickup).length;
    this.resetRun();
  }

  resetRun(): void {
    this.elapsedSec = 0;
    this.completed = false;
    this.lapCount = 0;
    this.leftStart = false;
    this.deliveredCount = 0;
  }

  step(world: TsxPhysicsWorld, dtSec: number): ChallengeStatus {
    if (this.mode === "none") return this.status();
    if (!this.completed && dtSec > 0) this.elapsedSec += dtSec;

    const bodies = [...world.bodies.values()];
    const firstRover = [...world.rovers.values()][0];

    if (this.mode === "sumo-ko" && !this.completed) {
      const opp = bodies.find((b) => b.mode === "dynamic");
      if (opp) {
        const ringR = Math.min(world.arena.width, world.arena.depth) * 0.43;
        const dist = Math.hypot(opp.x, opp.z);
        if (dist > ringR + opp.w * 0.25 || (isPointOnSumoEdge(opp.x, opp.z, world.arena) && dist > ringR * 0.98)) {
          this.completed = true;
          if (this.bestSec === null || this.elapsedSec < this.bestSec) this.bestSec = this.elapsedSec;
        }
      }
    } else if (this.mode === "maze-goal" && !this.completed && firstRover) {
      const goal = bodies.find((b) => b.mode === "zone");
      if (goal && pointInsideZone(firstRover.pose.x, firstRover.pose.z, goal)) {
        this.completed = true;
        if (this.bestSec === null || this.elapsedSec < this.bestSec) this.bestSec = this.elapsedSec;
      }
    } else if (this.mode === "line-lap" && firstRover) {
      const dStart = Math.hypot(firstRover.pose.x - this.startX, firstRover.pose.z - this.startZ);
      if (dStart > 35) this.leftStart = true;
      if (this.leftStart && dStart < 14 && this.elapsedSec > 2.5) {
        this.lapCount++;
        if (this.bestSec === null || this.elapsedSec < this.bestSec) this.bestSec = this.elapsedSec;
        this.elapsedSec = 0;
        this.leftStart = false;
      }
    } else if (this.mode === "arm-pick") {
      const drop = bodies.find((b) => b.mode === "zone");
      if (drop) {
        let count = 0;
        for (const b of bodies) {
          if (b.pickup && !b.held && pointInsideZone(b.x, b.z, drop)) count++;
        }
        this.deliveredCount = count;
        if (this.totalPickups > 0 && count >= this.totalPickups && !this.completed) {
          this.completed = true;
          if (this.bestSec === null || this.elapsedSec < this.bestSec) this.bestSec = this.elapsedSec;
        }
      }
    }

    return this.status();
  }

  status(): ChallengeStatus {
    const fmt = (s: number) => `${s.toFixed(1)}s`;
    let badge = "";
    if (this.mode === "sumo-ko") {
      badge = this.completed ? `SUMO KO · ${fmt(this.elapsedSec)}` : `Sumo Ring · ${fmt(this.elapsedSec)}`;
    } else if (this.mode === "maze-goal") {
      badge = this.completed ? `MAZE SOLVED · ${fmt(this.elapsedSec)}` : `Maze Timer · ${fmt(this.elapsedSec)}`;
    } else if (this.mode === "line-lap") {
      badge =
        this.bestSec !== null
          ? `Lap ${this.lapCount + 1} · ${fmt(this.elapsedSec)} (Best ${fmt(this.bestSec)})`
          : `Lap ${this.lapCount + 1} · ${fmt(this.elapsedSec)}`;
    } else if (this.mode === "arm-pick") {
      badge = this.completed
        ? `ALL DELIVERED · ${fmt(this.elapsedSec)}`
        : `Delivered ${this.deliveredCount}/${this.totalPickups} · ${fmt(this.elapsedSec)}`;
    }
    return {
      mode: this.mode,
      active: this.mode !== "none",
      completed: this.completed,
      elapsedSec: this.elapsedSec,
      bestSec: this.bestSec,
      badge,
    };
  }
}
