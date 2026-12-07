// Hybrid Virtual LLM HTTP Gateway for ESP32 Wi-Fi (`http://ai.lioslab.local/v1/chat`).
// Works out-of-the-box with a free built-in robot assistant responder (Indonesian & English),
// and optionally routes directly from the user's browser to Gemini, Groq, or OpenAI using BYOK.

import type { Board, NetOutside } from "@lioslab/sdk";

export type LlmProvider = "builtin" | "gemini" | "groq" | "openai";

export interface LlmConfig {
  provider: LlmProvider;
  apiKey: string;
  model: string;
}

export interface LlmResponse {
  reply: string;
  emotion: "neutral" | "happy" | "thinking" | "surprised" | "sad" | "sleep";
  action: "none" | "led_on" | "led_off" | "nod" | "shake" | "wave";
  provider: LlmProvider;
  error?: string;
}

const STORAGE_KEY = "lioslab.llm";
const GATEWAY_HOSTS = new Set(["ai.lioslab.io", "llm.lioslab.io", "ai.lioslab.local", "llm.lioslab.local", "10.42.0.2"]);
const DEC = new TextDecoder();
const ENC = new TextEncoder();

export const DEFAULT_LLM_CONFIG: LlmConfig = {
  provider: "builtin",
  apiKey: "",
  model: "",
};

export function loadLlmConfig(): LlmConfig {
  if (typeof localStorage === "undefined") return { ...DEFAULT_LLM_CONFIG };
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    const provider = raw?.provider === "gemini" || raw?.provider === "groq" || raw?.provider === "openai" ? raw.provider : "builtin";
    return {
      provider,
      apiKey: typeof raw?.apiKey === "string" ? raw.apiKey : "",
      model: typeof raw?.model === "string" ? raw.model : "",
    };
  } catch {
    return { ...DEFAULT_LLM_CONFIG };
  }
}

export function saveLlmConfig(cfg: LlmConfig): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore storage quota / private mode
  }
}

export function isLlmGatewayHost(host: string, port: number): boolean {
  return (port === 80 || port === 8080) && GATEWAY_HOSTS.has(host.toLowerCase());
}

/** Smart offline/free Indonesian & English robot assistant responder. */
export function builtinRobotReply(prompt: string): LlmResponse {
  const raw = prompt.trim();
  const q = raw.toLowerCase();

  // Hardware control intents
  if (/(nyala|hidup|on|buka).*(lampu|led|cahaya)|turn on.*(led|light)/i.test(q)) {
    return { reply: "Siap, lampu sudah saya nyalakan!", emotion: "happy", action: "led_on", provider: "builtin" };
  }
  if (/(mati|padam|off|tutup).*(lampu|led|cahaya)|turn off.*(led|light)/i.test(q)) {
    return { reply: "Baik, lampu sudah saya matikan.", emotion: "neutral", action: "led_off", provider: "builtin" };
  }
  if (/(angguk|setuju|nod|yes)/i.test(q)) {
    return { reply: "Siap! Saya mengangguk setuju.", emotion: "happy", action: "nod", provider: "builtin" };
  }
  if (/(geleng|tidak|jangan|shake)/i.test(q)) {
    return { reply: "Oke, saya geleng-geleng kepala.", emotion: "surprised", action: "shake", provider: "builtin" };
  }
  if (/(dadah|salam|wave|lambai)/i.test(q)) {
    return { reply: "Halo, sampai jumpa lagi!", emotion: "happy", action: "wave", provider: "builtin" };
  }
  if (/(tidur|istirahat|sleep)/i.test(q)) {
    return { reply: "Selamat beristirahat, saya masuk mode tidur dulu.", emotion: "sleep", action: "none", provider: "builtin" };
  }

  // Time & date
  if (/(jam berapa|pukul berapa|what time|waktu sekarang)/i.test(q)) {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    return { reply: `Sekarang pukul ${hh} lewat ${mm} menit.`, emotion: "neutral", action: "none", provider: "builtin" };
  }

  // Simple arithmetic (e.g. "berapa 12 + 5", "7 kali 8")
  const math = /(\d+(?:\.\d+)?)\s*(\+|tambah|plus|\-|kurang|minus|\*|x|kali|times|\/|bagi|divided by)\s*(\d+(?:\.\d+)?)/i.exec(q);
  if (math) {
    const a = Number(math[1]);
    const op = math[2].toLowerCase();
    const b = Number(math[3]);
    let res = 0;
    if (op === "+" || op === "tambah" || op === "plus") res = a + b;
    else if (op === "-" || op === "kurang" || op === "minus") res = a - b;
    else if (op === "*" || op === "x" || op === "kali" || op === "times") res = a * b;
    else if (b !== 0) res = Math.round((a / b) * 100) / 100;
    else return { reply: "Pembagian dengan nol tidak bisa dihitung.", emotion: "surprised", action: "shake", provider: "builtin" };
    return { reply: `Hasilnya adalah ${res}.`, emotion: "happy", action: "nod", provider: "builtin" };
  }

  // Greetings & identity
  if (/^(halo|hai|hello|hi|pagi|siang|sore|malam|hey)\b/i.test(q)) {
    return { reply: "Halo! Saya robot asisten ESP32 kamu. Ada yang bisa saya bantu hari ini?", emotion: "happy", action: "nod", provider: "builtin" };
  }
  if (/(siapa kamu|namamu|who are you|your name)/i.test(q)) {
    return { reply: "Saya LiosBot, robot asisten berbasis ESP32 di LiosLab.", emotion: "happy", action: "nod", provider: "builtin" };
  }
  if (/(terima kasih|makasih|thanks|thank you)/i.test(q)) {
    return { reply: "Sama-sama! Senang bisa membantu.", emotion: "happy", action: "nod", provider: "builtin" };
  }
  if (/(apa kabar|how are you|gimana kabar)/i.test(q)) {
    return { reply: "Kabar saya sangat baik! Semua sensor dan Wi-Fi berjalan normal.", emotion: "happy", action: "nod", provider: "builtin" };
  }
  if (/(esp32|mikrokontroler|micropython|arduino)/i.test(q)) {
    return { reply: "ESP32 adalah mikrokontroler dual-core dengan Wi-Fi dan Bluetooth bawaan, sangat cocok untuk robot asisten IoT.", emotion: "happy", action: "nod", provider: "builtin" };
  }

  // Friendly fallback
  if (!raw) {
    return { reply: "Maaf, saya belum mendengar pertanyaan kamu. Coba katakan lagi ya.", emotion: "thinking", action: "none", provider: "builtin" };
  }
  return {
    reply: `Saya mendengar: ${raw.slice(0, 100)}. Kamu bisa menyuruh saya menyalakan lampu, mengangguk, menghitung, atau hubungkan API key Gemini atau Groq di panel Network untuk percakapan AI penuh.`,
    emotion: "happy",
    action: "nod",
    provider: "builtin",
  };
}

const SYSTEM_PROMPT = [
  "You are a concise, friendly ESP32 voice robot assistant.",
  "Always reply with valid JSON only (no markdown, no code fences): {\"reply\":\"short spoken answer in the user's language (max 2 sentences, plain text for TTS)\",\"emotion\":\"neutral|happy|thinking|surprised|sad|sleep\",\"action\":\"none|led_on|led_off|nod|shake|wave\"}.",
].join(" ");

function parseModelJson(raw: string, provider: LlmProvider): LlmResponse {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    const obj = JSON.parse(cleaned);
    const reply = String(obj.reply ?? obj.text ?? cleaned).replace(/[*_`#]/g, "").trim();
    const emotion = (["neutral", "happy", "thinking", "surprised", "sad", "sleep"].includes(obj.emotion) ? obj.emotion : "happy") as LlmResponse["emotion"];
    const action = (["none", "led_on", "led_off", "nod", "shake", "wave"].includes(obj.action) ? obj.action : "none") as LlmResponse["action"];
    return { reply: reply || "Siap!", emotion, action, provider };
  } catch {
    return {
      reply: cleaned.replace(/[*_`#]/g, "").slice(0, 260) || "Siap!",
      emotion: "happy",
      action: "none",
      provider,
    };
  }
}

export async function queryLlm(prompt: string, system: string, cfg: LlmConfig): Promise<LlmResponse> {
  const key = cfg.apiKey.trim();
  if (cfg.provider === "builtin" || !key) {
    return builtinRobotReply(prompt);
  }
  const sys = system ? `${SYSTEM_PROMPT} ${system}` : SYSTEM_PROMPT;
  try {
    if (cfg.provider === "gemini") {
      const model = cfg.model.trim() || "gemini-2.5-flash";
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: sys }] },
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: "application/json", maxOutputTokens: 200 },
          }),
        },
      );
      if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
      const data = await res.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
      return parseModelJson(text, "gemini");
    }

    const isGroq = cfg.provider === "groq";
    const url = isGroq ? "https://api.groq.com/openai/v1/chat/completions" : "https://api.openai.com/v1/chat/completions";
    const model = cfg.model.trim() || (isGroq ? "llama-3.3-70b-versatile" : "gpt-4o-mini");
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        max_tokens: 200,
        messages: [
          { role: "system", content: sys },
          { role: "user", content: prompt },
        ],
      }),
    });
    if (!res.ok) throw new Error(`${isGroq ? "Groq" : "OpenAI"} HTTP ${res.status}`);
    const data = await res.json() as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content ?? "";
    return parseModelJson(text, cfg.provider);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const fallback = builtinRobotReply(prompt);
    return { ...fallback, error: msg };
  }
}

interface PendingHttp {
  chunks: Uint8Array[];
  totalBytes: number;
  handled: boolean;
}

/**
 * Wraps a fallback `NetOutside` bridge and intercepts HTTP traffic to `ai.lioslab.local`
 * so ESP32 firmware can call `POST http://ai.lioslab.local/v1/chat` from both local and hosted builds.
 */
export class LlmGatewayOutside implements NetOutside {
  private readonly board: Board;
  private readonly fallback: NetOutside | null;
  private readonly getConfig: () => LlmConfig;
  private readonly onLog?: (line: string) => void;
  private readonly active = new Map<number, PendingHttp>();

  constructor(
    board: Board,
    fallback: NetOutside | null,
    getConfig: () => LlmConfig = loadLlmConfig,
    onLog?: (line: string) => void,
  ) {
    this.board = board;
    this.fallback = fallback;
    this.getConfig = getConfig;
    this.onLog = onLog;
  }

  connect(conn: number, host: string, port: number, udp: boolean): void {
    if (!udp && isLlmGatewayHost(host, port)) {
      this.active.set(conn, { chunks: [], totalBytes: 0, handled: false });
      this.board.netOpened(conn);
      return;
    }
    if (this.fallback) this.fallback.connect(conn, host, port, udp);
    else this.board.netClosed(conn, true);
  }

  data(conn: number, bytes: Uint8Array): void {
    const req = this.active.get(conn);
    if (!req) {
      this.fallback?.data(conn, bytes);
      return;
    }
    if (req.handled) return;
    req.chunks.push(bytes);
    req.totalBytes += bytes.length;
    if (req.totalBytes > 512 * 1024) {
      req.handled = true;
      this.replyHttp(conn, 413, { error: "Payload too large" });
      return;
    }
    const raw = concatBytes(req.chunks, req.totalBytes);
    const sep = findHeaderEnd(raw);
    if (sep < 0) return;

    const headText = DEC.decode(raw.subarray(0, sep));
    const contentLen = Number(/^content-length:\s*(\d+)/im.exec(headText)?.[1] ?? 0);
    const bodyStart = sep + 4;
    if (raw.length < bodyStart + contentLen) return;

    req.handled = true;
    const firstLine = headText.split("\r\n")[0] ?? "";
    const [, method = "GET", path = "/"] = /^(\w+)\s+(\S+)/.exec(firstLine) ?? [];
    const bodyBytes = raw.subarray(bodyStart, contentLen > 0 ? bodyStart + contentLen : raw.length);
    void this.handleRequest(conn, method.toUpperCase(), path, bodyBytes);
  }

  close(conn: number, graceful: boolean): void {
    if (this.active.delete(conn)) return;
    this.fallback?.close(conn, graceful);
  }

  private async handleRequest(conn: number, method: string, path: string, bodyBytes: Uint8Array): Promise<void> {
    const cfg = this.getConfig();
    if (method === "GET" && (path === "/" || path === "/health")) {
      this.replyHttp(conn, 200, { ok: true, provider: cfg.provider, endpoints: ["POST /v1/chat", "POST /v1/stt", "POST /v1/tts"] });
      return;
    }
    if (path.startsWith("/v1/stt") || path === "/stt") {
      await this.handleStt(conn, bodyBytes, cfg);
      return;
    }
    if (path.startsWith("/v1/tts") || path === "/tts") {
      await this.handleTts(conn, DEC.decode(bodyBytes).trim(), cfg);
      return;
    }
    const bodyText = DEC.decode(bodyBytes).trim();
    let prompt = bodyText;
    let system = "";
    if (bodyText.startsWith("{")) {
      try {
        const j = JSON.parse(bodyText) as {
          prompt?: string;
          text?: string;
          message?: string;
          system?: string;
          messages?: { role?: string; content?: string }[];
        };
        if (typeof j.system === "string") system = j.system;
        if (typeof j.prompt === "string") prompt = j.prompt;
        else if (typeof j.text === "string") prompt = j.text;
        else if (typeof j.message === "string") prompt = j.message;
        else if (Array.isArray(j.messages)) {
          const lastUser = [...j.messages].reverse().find((m) => m.role === "user");
          const sysMsg = j.messages.find((m) => m.role === "system");
          if (sysMsg?.content && !system) system = sysMsg.content;
          prompt = lastUser?.content ?? "";
        }
      } catch {
        // treat raw text as prompt
      }
    }
    this.onLog?.(`→ [${cfg.provider}] ${prompt.slice(0, 80)}`);
    const result = await queryLlm(prompt, system, cfg);
    this.onLog?.(`← ${result.reply.slice(0, 100)} (${result.emotion}/${result.action})`);
    this.replyHttp(conn, 200, result);
  }

  /** Speech-to-Text: accepts 16 kHz 16-bit mono PCM or WAV bytes from INMP441. */
  private async handleStt(conn: number, audioBytes: Uint8Array, cfg: LlmConfig): Promise<void> {
    const key = cfg.apiKey.trim();
    const isWav = audioBytes.length >= 12 && DEC.decode(audioBytes.subarray(0, 4)) === "RIFF";
    const wav = isWav ? audioBytes : wrapPcm16Wav(audioBytes, 16000);
    this.onLog?.(`→ [STT ${cfg.provider}] ${wav.byteLength} bytes`);
    if (key && (cfg.provider === "groq" || cfg.provider === "openai")) {
      try {
        const url = cfg.provider === "groq"
          ? "https://api.groq.com/openai/v1/audio/transcriptions"
          : "https://api.openai.com/v1/audio/transcriptions";
        const form = new FormData();
        form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "mic.wav");
        form.append("model", cfg.provider === "groq" ? "whisper-large-v3-turbo" : "whisper-1");
        form.append("language", "id");
        const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
        if (!res.ok) throw new Error(`STT HTTP ${res.status}`);
        const data = await res.json() as { text?: string };
        const text = (data.text ?? "").trim();
        this.onLog?.(`← [STT] "${text.slice(0, 80)}"`);
        this.replyHttp(conn, 200, { text, provider: cfg.provider });
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.replyHttp(conn, 200, { text: "", error: msg, provider: cfg.provider });
        return;
      }
    }
    // Built-in mode without Whisper key: compute RMS energy so offline sketches can verify audio capture.
    const pcm = isWav ? audioBytes.subarray(44) : audioBytes;
    const dv = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    let sumSq = 0;
    const count = Math.floor(pcm.byteLength / 2);
    for (let i = 0; i < count; i++) {
      const s = dv.getInt16(i * 2, true) / 32768;
      sumSq += s * s;
    }
    const rms = count > 0 ? Math.min(100, Math.round(Math.sqrt(sumSq / count) * 200)) : 0;
    const text = rms >= 4 ? "halo robot" : "";
    this.onLog?.(`← [STT built-in] rms=${rms}% "${text}" (add Groq/OpenAI key for real Whisper STT)`);
    this.replyHttp(conn, 200, { text, rms, provider: "builtin" });
  }

  /** Text-to-Speech: returns raw 16 kHz 16-bit mono PCM bytes for MAX98357A I2S playback. */
  private async handleTts(conn: number, bodyText: string, cfg: LlmConfig): Promise<void> {
    let text = bodyText;
    let voice = "alloy";
    if (bodyText.startsWith("{")) {
      try {
        const j = JSON.parse(bodyText) as { text?: string; voice?: string };
        if (typeof j.text === "string") text = j.text;
        if (typeof j.voice === "string") voice = j.voice;
      } catch {
        // raw text
      }
    }
    const key = cfg.apiKey.trim();
    this.onLog?.(`→ [TTS ${cfg.provider}] "${text.slice(0, 60)}"`);
    if (key && cfg.provider === "openai" && text) {
      try {
        const res = await fetch("https://api.openai.com/v1/audio/speech", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify({ model: "gpt-4o-mini-tts", voice, input: text, response_format: "pcm" }),
        });
        if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);
        // OpenAI PCM is 24 kHz 16-bit mono; downsample cleanly to 16 kHz for ESP32 I2S.
        const raw24 = new Uint8Array(await res.arrayBuffer());
        const pcm16 = downsamplePcm16(raw24, 24000, 16000);
        this.onLog?.(`← [TTS openai] ${pcm16.byteLength} PCM bytes @ 16kHz`);
        this.replyRaw(conn, 200, "audio/pcm", pcm16);
        return;
      } catch (err) {
        this.onLog?.(`← [TTS error] ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Built-in mode: synthesize a crisp 16 kHz 16-bit mono robot confirmation chime.
    const pcm = synthesizeRobotChime(text, 16000);
    this.onLog?.(`← [TTS built-in] ${pcm.byteLength} PCM bytes @ 16kHz`);
    this.replyRaw(conn, 200, "audio/pcm", pcm);
  }

  private replyHttp(conn: number, status: number, payload: unknown): void {
    this.replyRaw(conn, status, "application/json; charset=utf-8", ENC.encode(JSON.stringify(payload)));
  }

  private replyRaw(conn: number, status: number, contentType: string, body: Uint8Array): void {
    const head = ENC.encode(
      `HTTP/1.1 ${status} ${status === 200 ? "OK" : "Error"}\r\nContent-Type: ${contentType}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`,
    );
    const full = new Uint8Array(head.length + body.length);
    full.set(head);
    full.set(body, head.length);
    this.board.netData(conn, full);
    this.board.netClosed(conn, false);
    this.active.delete(conn);
  }
}

function wrapPcm16Wav(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + pcm.byteLength);
  const dv = new DataView(out.buffer);
  out.set(ENC.encode("RIFF"), 0);
  dv.setUint32(4, 36 + pcm.byteLength, true);
  out.set(ENC.encode("WAVEfmt "), 8);
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  out.set(ENC.encode("data"), 36);
  dv.setUint32(40, pcm.byteLength, true);
  out.set(pcm, 44);
  return out;
}

function downsamplePcm16(srcBytes: Uint8Array, fromRate: number, toRate: number): Uint8Array {
  const srcCount = Math.floor(srcBytes.byteLength / 2);
  const srcDv = new DataView(srcBytes.buffer, srcBytes.byteOffset, srcBytes.byteLength);
  const ratio = fromRate / toRate;
  const dstCount = Math.floor(srcCount / ratio);
  const out = new Uint8Array(dstCount * 2);
  const dstDv = new DataView(out.buffer);
  for (let i = 0; i < dstCount; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(srcCount - 1, i0 + 1);
    const f = pos - i0;
    const s0 = srcDv.getInt16(i0 * 2, true);
    const s1 = srcDv.getInt16(i1 * 2, true);
    dstDv.setInt16(i * 2, Math.round(s0 * (1 - f) + s1 * f), true);
  }
  return out;
}

function synthesizeRobotChime(text: string, rate: number): Uint8Array {
  const notes = text.length > 20 ? [523, 659, 784, 1047] : [587, 880];
  const noteSamples = Math.floor(rate * 0.08);
  const out = new Uint8Array(notes.length * noteSamples * 2);
  const dv = new DataView(out.buffer);
  let at = 0;
  for (const hz of notes) {
    for (let i = 0; i < noteSamples; i++) {
      const env = Math.sin((Math.PI * i) / noteSamples);
      const s = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 14000 * env);
      dv.setInt16(at * 2, s, true);
      at++;
    }
  }
  return out;
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function findHeaderEnd(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i;
  }
  return -1;
}
