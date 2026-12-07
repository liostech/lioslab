// The page's end of a part trial.

import type { BenchUpdate } from "./bench.ts";
import type { PartDef } from "./parts.ts";
import type { TrialPin } from "./trial.ts";

export type ToTrial =
  | { t: "start"; def: PartDef; options: { vcc?: number; powered?: boolean; customParts?: PartDef[] }; pins: Record<string, TrialPin>; controls: Record<string, number> }
  | { t: "drive"; pin: string; to: TrialPin }
  | { t: "control"; key: string; value: number; id?: string }
  | { t: "i2c"; address: number; write: number[]; read: number }
  | { t: "spi"; data: number[] }
  | { t: "uart"; data: number[] };

export type FromTrial =
  | { t: "started"; buses: { i2c: number[]; spi: boolean; uart: boolean } }
  | { t: "update"; update: BenchUpdate & { received: number[] }; timeUs: number }
  | { t: "reply"; reply: (number | null)[] }
  | { t: "error"; message: string };

const HANG_MS = 2000;

export class Trial {
  onMessage: (m: FromTrial) => void = () => {};
  private worker: Worker | null = null;
  private heard = 0;
  private watchdog: ReturnType<typeof setInterval> | null = null;

  start(m: Omit<Extract<ToTrial, { t: "start" }>, "t">): void {
    if (!this.worker) {
      this.worker = new Worker(new URL("./trial-worker.ts", import.meta.url), { type: "module" });
      this.worker.onmessage = (ev: MessageEvent<FromTrial>) => {
        this.heard = performance.now();
        this.onMessage(ev.data);
      };
      this.worker.onerror = (ev) => this.onMessage({ t: "error", message: ev.message || "the preview failed to start" });
      // The worker takes a moment to load.
      this.heard = performance.now() + 5000;
      this.watchdog = setInterval(() => {
        // A page in the background hears late.
        if (document.hidden) this.heard = performance.now();
        else if (performance.now() - this.heard > HANG_MS) {
          this.stop();
          this.onMessage({ t: "error", message: "The code does not come to an end, probably an endless loop. Change it to try again." });
        }
      }, 500);
    } else this.heard = Math.max(this.heard, performance.now());
    this.send({ t: "start", ...m });
  }

  send(m: ToTrial): void {
    this.worker?.postMessage(m);
  }

  stop(): void {
    this.worker?.terminate();
    this.worker = null;
    if (this.watchdog !== null) clearInterval(this.watchdog);
    this.watchdog = null;
  }
}
