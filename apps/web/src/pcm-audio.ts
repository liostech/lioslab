// Real-time Web Audio API bridges for I2S hardware parts:
// - `PcmPlayer`: streams raw 16-bit PCM chunks from MAX98357A to the browser speaker.
// - `PcmMic`: captures raw 16 kHz 16-bit PCM from the user's real microphone into INMP441.

import { muted } from "./sound.ts";

export interface PcmChunk {
  rate: number;
  samples: Int16Array;
}

export const canUsePcmAudio =
  typeof window !== "undefined" && typeof AudioContext !== "undefined";

export const canUsePcmMic =
  canUsePcmAudio &&
  typeof navigator !== "undefined" &&
  !!navigator.mediaDevices &&
  typeof navigator.mediaDevices.getUserMedia === "function";

/** Plays continuous raw PCM audio streams from MAX98357A parts via Web Audio API. */
export class PcmPlayer {
  onChange: () => void = () => {};

  private ctx: AudioContext | null = null;
  private readonly nextAt = new Map<string, number>();
  private readonly lastRate = new Map<string, number>();
  private readonly lastActiveAt = new Map<string, number>();
  private readonly sources = new Set<AudioBufferSourceNode>();

  constructor() {
    if (typeof window !== "undefined" && canUsePcmAudio) {
      const unlock = () => {
        if (muted) return;
        this.ctx ??= new AudioContext();
        if (this.ctx.state !== "running") void this.ctx.resume();
      };
      for (const ev of ["pointerdown", "pointerup", "keydown"]) {
        window.addEventListener(ev, unlock, { capture: true, passive: true });
      }
      window.addEventListener("pagehide", () => this.stopAll());
    }
  }

  isPlaying(partId: string): boolean {
    const t = this.lastActiveAt.get(partId) ?? 0;
    return performance.now() - t < 400;
  }

  sampleRate(partId: string): number {
    return this.lastRate.get(partId) ?? 0;
  }

  play(partId: string, chunk: PcmChunk): void {
    const { rate, samples } = chunk;
    if (!samples || !samples.length || rate < 4000 || rate > 96000) return;
    const wasPlaying = this.isPlaying(partId);
    this.lastRate.set(partId, rate);
    this.lastActiveAt.set(partId, performance.now());
    if (!wasPlaying) this.onChange();

    if (muted || !canUsePcmAudio) return;
    this.ctx ??= new AudioContext();
    const ctx = this.ctx;
    if (ctx.state === "suspended") void ctx.resume();

    const buf = ctx.createBuffer(1, samples.length, rate);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < samples.length; i++) ch[i] = samples[i] / 32768;

    const now = ctx.currentTime;
    let at = this.nextAt.get(partId) ?? 0;
    if (at < now + 0.008) at = now + 0.03;
    // Drop excess backlog if the emulator ran faster than real time.
    if (at > now + 0.35) {
      this.nextAt.set(partId, now + 0.03);
      return;
    }

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
    src.start(at);
    this.nextAt.set(partId, at + buf.duration);
  }

  stopAll(): void {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {
        // ignore
      }
    }
    this.sources.clear();
    this.nextAt.clear();
    this.lastActiveAt.clear();
    this.onChange();
  }

  retain(validIds: Set<string>): void {
    for (const id of [...this.nextAt.keys()]) {
      if (!validIds.has(id)) {
        this.nextAt.delete(id);
        this.lastRate.delete(id);
        this.lastActiveAt.delete(id);
      }
    }
  }
}

/** Captures real browser microphone audio and downsamples to 16 kHz Int16 PCM for INMP441 parts. */
export class PcmMic {
  onPcm: (partId: string, rate: number, samples: Int16Array) => void = () => {};
  onChange: () => void = () => {};

  level = 0;
  error = "";

  private readonly targets = new Set<string>();
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private proc: ScriptProcessorNode | null = null;
  private srcNode: MediaStreamAudioSourceNode | null = null;
  private sink: GainNode | null = null;
  private starting: Promise<boolean> | null = null;
  private resFrac = 0;
  private pending: number[] = [];

  constructor() {
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", () => this.stopAll());
    }
  }

  isActive(partId: string): boolean {
    return this.targets.has(partId) && this.stream !== null;
  }

  async start(partId: string): Promise<boolean> {
    this.error = "";
    if (!canUsePcmMic) {
      this.error = "This browser cannot access the microphone.";
      this.onChange();
      return false;
    }
    this.targets.add(partId);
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

  retain(validIds: Set<string>): void {
    let changed = false;
    for (const id of [...this.targets]) {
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
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });
      if (!this.targets.size) {
        for (const t of stream.getTracks()) t.stop();
        return false;
      }
      const ctx = new AudioContext();
      if (ctx.state === "suspended") await ctx.resume();
      const src = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(1024, 1, 1);
      const sink = ctx.createGain();
      sink.gain.value = 0;

      const TARGET_RATE = 16000;
      const step = ctx.sampleRate / TARGET_RATE;
      this.resFrac = 0;
      this.pending = [];

      proc.onaudioprocess = (ev) => {
        if (!this.targets.size) return;
        const input = ev.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
        this.level = Math.min(100, Math.round(Math.sqrt(sumSq / input.length) * 320));

        // Linear-interpolated downsample from ctx.sampleRate -> 16 kHz Int16
        let pos = this.resFrac;
        while (pos < input.length) {
          const i0 = Math.floor(pos);
          const i1 = Math.min(input.length - 1, i0 + 1);
          const f = pos - i0;
          const v = input[i0] * (1 - f) + input[i1] * f;
          this.pending.push(Math.max(-32768, Math.min(32767, Math.round(v * 32767))));
          pos += step;
        }
        this.resFrac = pos - input.length;

        if (this.pending.length >= 512) {
          const chunk = new Int16Array(this.pending);
          this.pending = [];
          for (const partId of this.targets) {
            this.onPcm(partId, TARGET_RATE, chunk);
          }
        }
      };

      src.connect(proc);
      proc.connect(sink);
      sink.connect(ctx.destination);

      this.stream = stream;
      this.ctx = ctx;
      this.srcNode = src;
      this.proc = proc;
      this.sink = sink;
      return true;
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        this.error = "Microphone permission was denied.";
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        this.error = "No microphone found on this device.";
      } else {
        this.error = err instanceof Error ? err.message : "Could not start the microphone.";
      }
      return false;
    }
  }

  private closeStream(): void {
    if (this.proc) {
      this.proc.onaudioprocess = null;
      this.proc.disconnect();
      this.proc = null;
    }
    this.srcNode?.disconnect();
    this.srcNode = null;
    this.sink?.disconnect();
    this.sink = null;
    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
    this.level = 0;
    this.pending = [];
  }
}
