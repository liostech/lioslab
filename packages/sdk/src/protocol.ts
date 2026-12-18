// Messages between the main thread (Board) and the worker that owns the engine.

import type { BenchUpdate } from "./bench.ts";
import type { ChipDescriptor } from "./chips.ts";
import type { EngineStats, LoadResult, RegionInfo, Screen } from "./engine.ts";
import type { BtStatus } from "./bt.ts";
import type { HttpReply, NetStatus, WifiSettings } from "./net.ts";
import type { StopCode } from "./layout.ts";
import type { Feed, Project } from "./parts.ts";

/** A device outside the emulation that the board may connect to. */
export interface RealDevice {
  id: string;
  name: string;
  services: { uuid: string; chars: { uuid: string; props: number }[] }[];
}

export type ToWorker =
  | { t: "init"; wasm: ArrayBuffer; chip: string; chipDef?: ChipDescriptor; rom?: Uint8Array; boot?: Uint8Array; flashSize?: number; history?: boolean; historyBytes?: number; historySnapshots?: number; frameMs?: number }
  | { t: "flashSize"; id: number; bytes: number }
  | { t: "frameMs"; ms: number }
  | { t: "load"; id: number; image: Uint8Array }
  | { t: "card"; image: Blob | null }
  /** Answered with "pong" unless the worker hangs. */
  | { t: "ping" }
  | { t: "run" }
  | { t: "pause" }
  | { t: "step"; count: number }
  | { t: "reset" }
  /** Back by so much virtual time, or by one instruction. */
  | { t: "back"; us: number | "instruction" }
  | { t: "speed"; factor: number }
  | { t: "input"; pin: number; level: 0 | 1 | null }
  | { t: "project"; project: Project }
  | { t: "control"; part: string; key: string; value: number }
  | { t: "feed"; part: string; feed?: Feed }
  | { t: "partdata"; part: string; value: unknown }
  | { t: "uart"; index: number; data: Uint8Array }
  | { t: "breakpoints"; addrs: number[] }
  | { t: "mem"; id: number; addr: number; length: number }
  | { t: "http"; id: number; path: string; method: string; port: number; body: Uint8Array; headers: [string, string][] }
  | { t: "wifi"; settings: WifiSettings }
  | { t: "udp"; id: number; port: number; data: Uint8Array }
  | { t: "btphone"; id: number; what: "connect" | "disconnect" | "read" | "write" | "subscribe" | "passkey" | "serial" | "send"; handle: number; on: boolean; data: Uint8Array }
  | { t: "btdevice"; what: "add"; device: RealDevice }
  | { t: "btdevice"; what: "remove"; device: { id: string } }
  | { t: "btvalue"; device: string; service: number; char: number; data: Uint8Array }
  | { t: "btreply"; req: number; data?: Uint8Array; error?: string }
  | { t: "net"; what: "opened" | "closed" | "failed" | "data"; conn: number; data?: Uint8Array }
  | { t: "netid"; ip?: string; peers?: Record<string, string> }
  | { t: "netin"; what: "open" | "data" | "half" | "close"; conn: number; port?: number; data?: Uint8Array }
  | { t: "espnow"; from: Uint8Array; to: Uint8Array; data: Uint8Array; raw?: boolean };

export interface Frame {
  t: "frame";
  cycles: number;
  timeUs: number;
  clockHz: number;
  running: boolean;
  /** Why the engine last stopped by itself, or null while running or after a manual pause. */
  stop: StopCode | null;
  pins: Uint8Array;
  regs: BigUint64Array;
  events: Uint8Array;
  droppedEvents: number;
  stats: EngineStats;
  /** How far back it could go, in microseconds of virtual time. */
  past: number;
  /** Set on the first frame after going back. */
  back?: boolean;
  /** Virtual seconds per wall-clock second actually achieved. */
  rate: number;
  bench: BenchUpdate | null;
  /** Display output; undefined when it was not sampled for this frame. */
  screen?: Screen | null;
}

export type FromWorker =
  | { t: "ready"; pinCount: number; clockHz: number; regions: RegionInfo[] }
  | Frame
  | { t: "loaded"; id: number; result: LoadResult; regions?: RegionInfo[] }
  | { t: "flashSize"; id: number; bytes: number; regions: RegionInfo[] }
  | { t: "mem"; id: number; addr: number; bytes: Uint8Array }
  | { t: "http"; id: number; reply: HttpReply }
  | { t: "btstatus"; status: BtStatus }
  | { t: "done"; id: number }
  | { t: "pong" }
  | { t: "btreal"; req: number; device: string; service: number; char: number; what: "read" | "write" | "subscribe"; data: Uint8Array; on: boolean }
  | { t: "net"; what: "connect"; conn: number; host: string; port: number; udp: boolean }
  | { t: "net"; what: "data"; conn: number; data: Uint8Array }
  | { t: "net"; what: "half" | "close"; conn: number }
  | { t: "netin"; what: "opened" | "data" | "closed" | "failed"; conn: number; data?: Uint8Array }
  | { t: "espnow"; from: Uint8Array; to: Uint8Array; data: Uint8Array }
  | { t: "netstatus"; status: NetStatus }
  | { t: "error"; id?: number; message: string };
