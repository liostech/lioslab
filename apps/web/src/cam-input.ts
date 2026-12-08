// Real-time browser webcam & custom image bridge for OV2640 camera parts
// (standalone `ov2640-module` and onboard cameras on `xiao-esp32s3-sense` & `esp32cam`).

export type CamSourceMode = "pattern" | "webcam" | "image";

export interface CamDeviceOption {
  deviceId: string;
  label: string;
}

export const canUseWebcam =
  typeof window !== "undefined" &&
  typeof navigator !== "undefined" &&
  !!navigator.mediaDevices &&
  typeof navigator.mediaDevices.getUserMedia === "function";

const FRAME_W = 320;
const FRAME_H = 240;
const WEBCAM_INTERVAL_MS = 150;
const MAX_JPEG_BYTES = 60_000;

interface PartCamState {
  mode: CamSourceMode;
  jpeg: Uint8Array | null;
  previewUrl: string;
  fileName: string;
  mirror: boolean;
  deviceId: string;
}

function drawCover(
  ctx: CanvasRenderingContext2D,
  src: CanvasImageSource,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  mirror: boolean,
): void {
  if (!sw || !sh) return;
  const scale = Math.max(dw / sw, dh / sh);
  const cw = dw / scale;
  const ch = dh / scale;
  const sx = (sw - cw) / 2;
  const sy = (sh - ch) / 2;
  ctx.save();
  if (mirror) {
    ctx.translate(dw, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(src, sx, sy, cw, ch, 0, 0, dw, dh);
  ctx.restore();
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Uint8Array<ArrayBuffer> | null> {
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) return resolve(null);
        void blob.arrayBuffer().then(
          (ab) => resolve(new Uint8Array(ab)),
          () => resolve(null),
        );
      },
      "image/jpeg",
      quality,
    );
  });
}

export class CamInput {
  /** Called whenever a new JPEG frame (or null = revert to test pattern) is ready for a part. */
  onFrame: (partId: string, jpeg: Uint8Array | null, source: CamSourceMode) => void = () => {};
  /** Called when camera status / mode / device list / error changes (triggers Inspector re-render). */
  onChange: () => void = () => {};
  /** Lightweight tick callback for live preview updates without rebuilding the full Inspector DOM. */
  onPreview: (partId: string, previewUrl: string, bytes: number) => void = () => {};

  error = "";
  devices: CamDeviceOption[] = [];

  private readonly parts = new Map<string, PartCamState>();
  private webcamPartId: string | null = null;
  private stream: MediaStream | null = null;
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private timer = 0;
  private encoding = false;

  constructor() {
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", () => this.stopAll());
    }
  }

  private ensureState(partId: string): PartCamState {
    let st = this.parts.get(partId);
    if (!st) {
      st = { mode: "pattern", jpeg: null, previewUrl: "", fileName: "", mirror: true, deviceId: "" };
      this.parts.set(partId, st);
    }
    return st;
  }

  private ensureCanvas(): HTMLCanvasElement {
    if (!this.canvas) {
      this.canvas = document.createElement("canvas");
      this.canvas.width = FRAME_W;
      this.canvas.height = FRAME_H;
    }
    return this.canvas;
  }

  mode(partId: string): CamSourceMode {
    return this.parts.get(partId)?.mode ?? "pattern";
  }

  isWebcam(partId: string): boolean {
    return this.webcamPartId === partId && this.mode(partId) === "webcam";
  }

  isMirror(partId: string): boolean {
    return this.parts.get(partId)?.mirror ?? true;
  }

  deviceId(partId: string): string {
    return this.parts.get(partId)?.deviceId ?? "";
  }

  previewUrl(partId: string): string {
    return this.parts.get(partId)?.previewUrl ?? "";
  }

  lastBytes(partId: string): number {
    return this.parts.get(partId)?.jpeg?.length ?? 0;
  }

  fileName(partId: string): string {
    return this.parts.get(partId)?.fileName ?? "";
  }

  setMirror(partId: string, mirror: boolean): void {
    const st = this.ensureState(partId);
    st.mirror = mirror;
    this.onChange();
  }

  async refreshDevices(): Promise<void> {
    if (!canUseWebcam || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      this.devices = list
        .filter((d) => d.kind === "videoinput")
        .map((d, i) => ({
          deviceId: d.deviceId,
          label: d.label || `Camera ${i + 1}`,
        }));
    } catch {
      // ignore enumeration errors
    }
  }

  async startWebcam(partId: string, deviceId?: string): Promise<void> {
    if (!canUseWebcam) {
      this.error = "Camera API is unavailable in this browser or context (requires HTTPS).";
      this.onChange();
      return;
    }
    this.error = "";
    const st = this.ensureState(partId);
    const wantedDevice = deviceId ?? st.deviceId;
    // Stop any existing webcam stream before opening a new one.
    this.stopWebcamOnly();

    try {
      const videoConstraints: MediaTrackConstraints = wantedDevice
        ? { deviceId: { exact: wantedDevice }, width: { ideal: FRAME_W }, height: { ideal: FRAME_H } }
        : { facingMode: "user", width: { ideal: FRAME_W }, height: { ideal: FRAME_H } };
      const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false });
      this.stream = stream;
      this.webcamPartId = partId;
      st.mode = "webcam";
      st.fileName = "";
      const activeSettings = stream.getVideoTracks()[0]?.getSettings?.();
      if (activeSettings?.deviceId) st.deviceId = activeSettings.deviceId;

      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await video.play();
      this.video = video;

      await this.refreshDevices();
      this.onChange();

      // Grab first frame immediately, then poll cleanly at ~6.7 FPS.
      void this.captureWebcamFrame(partId);
      this.timer = window.setInterval(() => {
        void this.captureWebcamFrame(partId);
      }, WEBCAM_INTERVAL_MS);
    } catch (err) {
      this.stopWebcamOnly();
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        this.error = "Camera permission was denied. Allow camera access in your browser bar and try again.";
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        this.error = "No webcam detected on this device.";
      } else {
        this.error = err instanceof Error ? err.message : "Could not open webcam.";
      }
      this.onChange();
    }
  }

  private async captureWebcamFrame(partId: string): Promise<void> {
    if (this.encoding || this.webcamPartId !== partId || !this.video) return;
    const v = this.video;
    if (v.readyState < 2 || !v.videoWidth || !v.videoHeight) return;
    const st = this.parts.get(partId);
    if (!st || st.mode !== "webcam") return;

    this.encoding = true;
    try {
      const canvas = this.ensureCanvas();
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      drawCover(ctx, v, v.videoWidth, v.videoHeight, FRAME_W, FRAME_H, st.mirror);
      let jpeg = await canvasToJpeg(canvas, 0.62);
      if (jpeg && jpeg.length > MAX_JPEG_BYTES) {
        jpeg = await canvasToJpeg(canvas, 0.42);
      }
      if (!jpeg || this.webcamPartId !== partId) return;
      st.jpeg = jpeg;
      const prevUrl = st.previewUrl;
      const nextUrl = URL.createObjectURL(new Blob([jpeg], { type: "image/jpeg" }));
      st.previewUrl = nextUrl;
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      this.onFrame(partId, jpeg, "webcam");
      this.onPreview(partId, nextUrl, jpeg.length);
    } finally {
      this.encoding = false;
    }
  }

  async setImageFile(partId: string, file: File): Promise<void> {
    this.error = "";
    if (this.webcamPartId === partId) this.stopWebcamOnly();
    const st = this.ensureState(partId);
    try {
      const bmp = await createImageBitmap(file);
      const canvas = this.ensureCanvas();
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        bmp.close();
        return;
      }
      drawCover(ctx, bmp, bmp.width, bmp.height, FRAME_W, FRAME_H, false);
      bmp.close();
      let jpeg = await canvasToJpeg(canvas, 0.72);
      if (jpeg && jpeg.length > MAX_JPEG_BYTES) {
        jpeg = await canvasToJpeg(canvas, 0.48);
      }
      if (!jpeg) {
        this.error = "Could not encode image to JPEG.";
        this.onChange();
        return;
      }
      const prevUrl = st.previewUrl;
      st.mode = "image";
      st.jpeg = jpeg;
      st.fileName = file.name;
      st.previewUrl = URL.createObjectURL(new Blob([jpeg], { type: "image/jpeg" }));
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      this.onFrame(partId, jpeg, "image");
      this.onChange();
    } catch (err) {
      this.error = err instanceof Error ? err.message : "Could not load selected image.";
      this.onChange();
    }
  }

  resetToPattern(partId: string): void {
    if (this.webcamPartId === partId) this.stopWebcamOnly();
    const st = this.parts.get(partId);
    if (st) {
      if (st.previewUrl) URL.revokeObjectURL(st.previewUrl);
      st.mode = "pattern";
      st.jpeg = null;
      st.previewUrl = "";
      st.fileName = "";
    }
    this.error = "";
    this.onFrame(partId, null, "pattern");
    this.onChange();
  }

  /** Re-push any active webcam/uploaded JPEG frames (e.g. after restarting simulation). */
  resendAll(): void {
    for (const [partId, st] of this.parts) {
      if (st.mode !== "pattern" && st.jpeg) {
        this.onFrame(partId, st.jpeg, st.mode);
      }
    }
  }

  retain(validIds: Set<string>): void {
    let changed = false;
    for (const [id, st] of [...this.parts]) {
      if (!validIds.has(id)) {
        if (this.webcamPartId === id) this.stopWebcamOnly();
        if (st.previewUrl) URL.revokeObjectURL(st.previewUrl);
        this.parts.delete(id);
        changed = true;
      }
    }
    if (changed) this.onChange();
  }

  private stopWebcamOnly(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = 0;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.video) {
      this.video.srcObject = null;
      this.video = null;
    }
    this.webcamPartId = null;
    this.encoding = false;
  }

  stopAll(): void {
    this.stopWebcamOnly();
    for (const st of this.parts.values()) {
      if (st.previewUrl) URL.revokeObjectURL(st.previewUrl);
      st.previewUrl = "";
      st.jpeg = null;
      st.mode = "pattern";
    }
  }
}
