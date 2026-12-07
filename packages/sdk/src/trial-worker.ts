/// <reference lib="webworker" />
// Runs a part on its own in real time, for the part editor.

import { lockDown } from "./lockdown.ts";
import type { FromTrial, ToTrial } from "./trial-page.ts";
import { PartTrial } from "./trial.ts";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const post = scope.postMessage.bind(scope) as (m: FromTrial, transfer?: Transferable[]) => void;
lockDown(scope);

const FRAME_MS = 16;
let trial: PartTrial | null = null;
let last = 0;

function frame(): void {
  setTimeout(frame, FRAME_MS);
  const now = performance.now();
  const us = Math.min(50, now - last) * 1000;
  last = now;
  if (!trial) return;
  trial.run(Math.round(us));
  const update = trial.update();
  post({ t: "update", update, timeUs: trial.timeUs }, update.pixels.map((p) => p.rgba.buffer as ArrayBuffer));
}

scope.onmessage = (ev: MessageEvent<ToTrial>) => {
  const m = ev.data;
  try {
    if (m.t === "start") {
      trial = null;
      trial = new PartTrial(m.def, m.options);
      for (const [k, v] of Object.entries(m.controls)) trial.control(k, v);
      for (const [pin, to] of Object.entries(m.pins)) trial.drive(pin, to);
      post({ t: "started", buses: trial.buses });
      last = performance.now();
    } else if (!trial) return;
    else if (m.t === "drive") trial.drive(m.pin, m.to);
    else if (m.t === "control") trial.control(m.key, m.value, m.id);
    else if (m.t === "uart") trial.uart(m.data);
    else if (m.t === "i2c") post({ t: "reply", reply: trial.i2c(m.address, m.write, m.read) });
    else if (m.t === "spi") post({ t: "reply", reply: trial.spi(m.data) });
  } catch (err) {
    post({ t: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
frame();
