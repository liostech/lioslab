// Live browser microphone bridge using Web Audio API (`getUserMedia` + `AnalyserNode`).
// Streams real-time RMS loudness (0..100%) into any microphone, sound sensor, or custom part
// that exposes a `level` or `mic` slider control.

import type { PartControl, PartDef } from "@lioslab/sdk";

export const canUseMic =
  typeof navigator !== "undefined" &&
  !!navigator.mediaDevices &&
  typeof navigator.mediaDevices.getUserMedia === "function" &&
  typeof AudioContext !== "undefined";

/** Returns the slider control a part uses for real microphone input, if any. */
export function micControlOf(def: PartDef): PartControl | null {
  const sliders = (def.controls ?? []).filter((c) => c.type === "slider");
  if (!sliders.length) return null;
  if (def.type === "microphone" || def.type === "sound") {
    return sliders.find((c) => c.key === "level") ?? sliders[0];
  }
  if (def.custom) {
    return sliders.find((c) => c.key === "level" || c.key === "mic" || c.key === "loudness") ?? null;
  }
  return null;
}

interface Target {
  controlKey: string;
  min: number;
  max: number;
  getGain: () => number;
}

export class MicInput {
  /** Called ~30×/s when live mic level changes for an attached part. */
  onLevel: (partId: string, controlKey: string, value: number) => void = () => {};
  /** Called whenever active state or error message changes (to re-render Inspector). */
  onChange: () => void = () => {};

  /** Last measured normalized loudness 0..100 and dominant frequency in Hz. */
  level = 0;
  freqHz = 0;
  error = "";

  private readonly targets = new Map<string, Target>();
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private timeBuf: Float32Array<ArrayBuffer> | null = null;
  private freqBuf: Uint8Array<ArrayBuffer> | null = null;
  private raf = 0;
  private lastEmit = 0;
  private starting: Promise<boolean> | null = null;

  constructor() {
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", () => this.stopAll());
    }
  }

  isActive(partId: string): boolean {
    return this.targets.has(partId) && this.stream !== null;
  }

  get activeCount(): number {
    return this.stream ? this.targets.size : 0;
  }

  async start(partId: string, control: PartControl, getGain: () => number): Promise<boolean> {
    this.error = "";
    if (!canUseMic) {
      this.error = "This browser cannot access the microphone.";
      this.onChange();
      return false;
    }
    this.targets.set(partId, {
      controlKey: control.key,
      min: control.min ?? 0,
      max: control.max ?? 100,
      getGain,
    });
    if (!this.stream) {
      if (!this.starting) this.starting = this.openStream();
      const ok = await this.starting;
      this.starting = null;
      if (!ok) {
        this.targets.delete(partId);
        this.onChange();
        return false;
      }
    }
    this.onChange();
    return true;
  }

  stop(partId: string): void {
    this.targets.delete(partId);
    if (!this.targets.size) this.closeStream();
    this.onChange();
  }

  /** Automatically stop listening for parts that were removed from the circuit. */
  retain(validIds: Set<string>): void {
    let changed = false;
    for (const id of [...this.targets.keys()]) {
      if (!validIds.has(id)) {
        this.targets.delete(id);
        changed = true;
      }
    }
    if (!this.targets.size && this.stream) {
      this.closeStream();
      changed = true;
    }
    if (changed) this.onChange();
  }

  stopAll(): void {
    this.targets.clear();
    this.closeStream();
    this.onChange();
  }

  private async openStream(): Promise<boolean> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const ctx = new AudioContext();
      if (ctx.state === "suspended") await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.35;
      source.connect(analyser);

      this.stream = stream;
      this.ctx = ctx;
      this.analyser = analyser;
      this.timeBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
      this.freqBuf = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      this.lastEmit = 0;
      this.schedule();
      return true;
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        this.error = "Microphone permission was denied.";
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        this.error = "No microphone found on this device.";
      } else {
        this.error = err instanceof Error ? err.message : "Could not start the microphone.";
      }
      this.closeStream();
      return false;
    }
  }

  private closeStream(): void {
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.analyser = null;
    this.timeBuf = null;
    this.freqBuf = null;
    this.level = 0;
    this.freqHz = 0;
  }

  private schedule(): void {
    this.raf = requestAnimationFrame((now) => {
      if (!this.analyser || !this.timeBuf || !this.freqBuf || !this.targets.size) return;
      if (now - this.lastEmit >= 33) {
        this.lastEmit = now;
        this.sample();
      }
      this.schedule();
    });
  }

  private sample(): void {
    const analyser = this.analyser;
    const timeBuf = this.timeBuf;
    const freqBuf = this.freqBuf;
    if (!analyser || !timeBuf || !freqBuf) return;

    analyser.getFloatTimeDomainData(timeBuf);
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < timeBuf.length; i++) {
      const s = timeBuf[i];
      sumSq += s * s;
      const a = Math.abs(s);
      if (a > peak) peak = a;
    }
    const rms = Math.sqrt(sumSq / timeBuf.length);
    // Blend RMS + peak so both steady speech and sharp claps register cleanly.
    const raw = Math.min(1, rms * 2.4 + peak * 0.35);

    // Dominant frequency estimate from FFT magnitude bins.
    analyser.getByteFrequencyData(freqBuf);
    let maxVal = 24;
    let maxBin = 0;
    for (let i = 2; i < freqBuf.length; i++) {
      if (freqBuf[i] > maxVal) {
        maxVal = freqBuf[i];
        maxBin = i;
      }
    }
    this.freqHz = maxBin && this.ctx ? Math.round((maxBin * this.ctx.sampleRate) / analyser.fftSize) : 0;

    let displayLevel = 0;
    for (const [partId, target] of this.targets) {
      const gain = Math.max(0.5, Math.min(10, Number(target.getGain()) || 2));
      const norm = Math.min(1, raw * gain);
      const pct = Math.round(norm * 100);
      displayLevel = Math.max(displayLevel, pct);
      const scaled = Math.round(target.min + norm * (target.max - target.min));
      this.onLevel(partId, target.controlKey, scaled);
    }
    this.level = displayLevel;
  }
}
