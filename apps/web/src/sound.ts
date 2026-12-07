// Tones from buzzers.

let ctx: AudioContext | null = null;

// Browsers let a page sound only from a click or a key on; Safari wants it started in there.
function unlock(): void {
  ctx ??= new AudioContext();
  if (ctx.state !== "running") void ctx.resume();
}
for (const type of ["pointerdown", "pointerup", "keydown"]) addEventListener(type, unlock, { capture: true, passive: true });

const voices = new Map<string, { osc: OscillatorNode; gain: GainNode }>();
const silenceHooks = new Set<() => void>();
export let muted = false;

export function onSilence(fn: () => void): () => void {
  silenceHooks.add(fn);
  return () => silenceHooks.delete(fn);
}

export function setMuted(on: boolean): void {
  muted = on;
  if (on) silence();
}

export function silence(): void {
  for (const id of [...voices.keys()]) tone(id, 0, 0);
  for (const fn of silenceHooks) fn();
}

export function tone(id: string, hz: number, volume: number): void {
  const v = voices.get(id);
  if (!hz || muted) {
    v?.osc.stop();
    voices.delete(id);
    return;
  }
  ctx ??= new AudioContext();
  if (ctx.state !== "running") void ctx.resume();
  if (v) {
    v.osc.frequency.value = hz;
    return;
  }
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "square";
  osc.frequency.value = hz;
  gain.gain.value = 0.12 * Math.max(0, Math.min(1, volume));
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  voices.set(id, { osc, gain });
}
