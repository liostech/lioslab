// Values that come by themselves: a sensor's sliders wandering as such a value
// does in the world, or following a recorded route. They run in the bench's
// own time, from a seed, so a run can be repeated and graded.

import type { Feed, FeedPoint, PartApi, PartControl, PartDef } from "./parts.ts";

/** Most points of a track that are kept. */
export const MAX_POINTS = 20000;

/** A small seeded generator: mulberry32. */
function random(seed: number): { next(): number; state(): number; set(s: number): void } {
  let a = seed >>> 0;
  return {
    next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    state: () => a,
    set: (s) => void (a = s),
  };
}

function hash(text: string): number {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

const sliders = (def: PartDef) => (def.controls ?? []).filter((c): c is PartControl & { min: number; max: number } => c.type === "slider" && c.min !== undefined && c.max !== undefined);

function snap(c: PartControl & { min: number; max: number }, v: number): number {
  const x = Math.min(c.max, Math.max(c.min, v));
  return c.step ? Math.round(x / c.step) * c.step : x;
}

type Rnd = () => number;
type Drive = (key: string, v: number) => void;
type Step = (dt: number) => void;

/** Normally distributed, from two uniform ones. */
const gauss = (rnd: Rnd) => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
/** Something that happens on average `perMinute` times a minute. */
const happens = (rnd: Rnd, perMinute: number, dt: number) => rnd() < 1 - Math.exp((-perMinute * dt) / 60);
const between = (rnd: Rnd, lo: number, hi: number) => lo + (hi - lo) * rnd();

/**
 * How far such a value wanders in a second, where the width of the slider
 * would make it jump: a room warms slowly, and air pressure hardly moves.
 */
const SLOW: Record<string, number> = { temp: 0.08, hum: 0.3, hpa: 0.03, object: 0.05, ambient: 0.05 };
const SLOW_OF: Record<string, Record<string, number>> = { max6675: { temp: 0.6 } };

/**
 * Ways of their own, for parts whose values belong together or come in
 * events rather than drift. Each makes a step function; `home` is where the
 * sliders were set when the run began.
 */
const OWN: Record<string, (api: PartApi, rnd: Rnd, drive: Drive, home: (key: string) => number) => Step> = {
  // Someone walking about: speed and course drift, and the place follows them.
  gps(api, rnd, drive, home) {
    const s = { kmh: 4.5, course: home("course"), lat: home("lat"), lon: home("lon"), alt: home("alt") };
    api.keep(() => [s], () => {});
    return (dt) => {
      s.kmh = clamp(s.kmh + (rnd() - 0.5) * 1.2 * dt + (4.5 - s.kmh) * 0.1 * dt, 0.5, 12);
      s.course = (s.course + (rnd() - 0.5) * 30 * dt + 360) % 360;
      const m = (s.kmh / 3.6) * dt;
      const rad = (s.course * Math.PI) / 180;
      s.lat += (m * Math.cos(rad)) / 111320;
      s.lon += (m * Math.sin(rad)) / (111320 * Math.max(0.01, Math.cos((s.lat * Math.PI) / 180)));
      s.alt += (rnd() - 0.5) * 0.4 * dt;
      drive("kmh", Math.round(s.kmh));
      drive("course", Math.round(s.course) % 360);
      drive("lat", s.lat);
      drive("lon", s.lon);
      drive("alt", Math.round(s.alt));
    };
  },
  // Held in a hand that tilts it about: gravity moves between the axes, and the gyroscope sees the turning.
  mpu6050(api, rnd, drive, home) {
    const s = { pitch: 0, roll: 0, yaw: 0, temp: home("temp") };
    api.keep(() => [s], () => {});
    return (dt) => {
      const before = { ...s };
      s.pitch = clamp(s.pitch + gauss(rnd) * 8 * Math.sqrt(dt) - s.pitch * 0.15 * dt, -80, 80);
      s.roll = clamp(s.roll + gauss(rnd) * 8 * Math.sqrt(dt) - s.roll * 0.15 * dt, -80, 80);
      s.yaw += gauss(rnd) * 10 * Math.sqrt(dt);
      s.temp += gauss(rnd) * 0.05 * Math.sqrt(dt) + ((home("temp") - s.temp) * dt) / 30;
      const r = Math.PI / 180;
      const noise = () => gauss(rnd) * 0.01;
      drive("ax", round(-Math.sin(s.pitch * r) + noise(), 2));
      drive("ay", round(Math.sin(s.roll * r) * Math.cos(s.pitch * r) + noise(), 2));
      drive("az", round(Math.cos(s.roll * r) * Math.cos(s.pitch * r) + noise(), 2));
      drive("gx", Math.round((s.roll - before.roll) / dt + gauss(rnd) * 0.5));
      drive("gy", Math.round((s.pitch - before.pitch) / dt + gauss(rnd) * 0.5));
      drive("gz", Math.round((s.yaw - before.yaw) / dt + gauss(rnd) * 0.5));
      drive("temp", round(s.temp, 1));
    };
  },
  // A compass carried about: the heading turns, and goes round past north.
  hmc5883(api, rnd, drive, home) {
    let h = home("heading");
    api.keep(() => [h], ([x]) => (h = x));
    return (dt) => {
      h = (h + gauss(rnd) * 6 * Math.sqrt(dt) + 360) % 360;
      drive("heading", Math.round(h) % 360);
    };
  },
  // Soil dries out slowly, until someone waters it.
  soil(api, rnd, drive, home) {
    let wet = home("wet");
    api.keep(() => [wet], ([x]) => (wet = x));
    return (dt) => {
      wet = Math.max(0, wet - 0.15 * dt * (wet / 50) + gauss(rnd) * 0.1 * Math.sqrt(dt));
      if (wet < 15 || happens(rnd, 0.3, dt)) wet = between(rnd, 65, 85);
      drive("wet", Math.round(wet));
    };
  },
  // Clean air, and now and then a whiff of gas that clears away.
  mq2(api, rnd, drive, home) {
    const s = { leak: 0 };
    api.keep(() => [s.leak], ([x]) => (s.leak = x));
    return (dt) => {
      if (happens(rnd, 1.2, dt)) s.leak = Math.max(s.leak, between(rnd, 30, 70));
      s.leak *= Math.exp(-dt / 8);
      drive("gas", Math.round(clamp(home("gas") + s.leak + gauss(rnd) * 1, 0, 100)));
    };
  },
  // Mostly nothing; now and then a flame that flickers for a few seconds.
  flame(api, rnd, drive) {
    const s = { left: 0, peak: 0 };
    api.keep(() => [s], () => {});
    return (dt) => {
      if (s.left <= 0 && happens(rnd, 1.5, dt)) Object.assign(s, { left: between(rnd, 3, 8), peak: between(rnd, 60, 95) });
      s.left -= dt;
      drive("flame", s.left > 0 ? Math.round(clamp(s.peak + gauss(rnd) * 8, 0, 100)) : 0);
    };
  },
  // A quiet room, with claps and voices.
  sound(api, rnd, drive, home) {
    const s = { loud: 0 };
    api.keep(() => [s.loud], ([x]) => (s.loud = x));
    return (dt) => {
      if (happens(rnd, 8, dt)) s.loud = Math.max(s.loud, between(rnd, 30, 85));
      s.loud *= Math.exp(-dt / 0.4);
      drive("level", Math.round(clamp(home("level") + s.loud + Math.abs(gauss(rnd)) * 2, 0, 100)));
    };
  },
  // Showers come and go; the board dries after.
  rain(api, rnd, drive, home) {
    const s = { left: 0, hard: 0, water: home("water") };
    api.keep(() => [s], () => {});
    return (dt) => {
      if (s.left <= 0 && happens(rnd, 1, dt)) Object.assign(s, { left: between(rnd, 10, 30), hard: between(rnd, 40, 90) });
      s.left -= dt;
      s.water = s.left > 0 ? s.water + (s.hard - s.water) * Math.min(1, dt / 3) : s.water * Math.exp(-dt / 20);
      drive("water", Math.round(clamp(s.water + (s.left > 0 ? gauss(rnd) * 4 : 0), 0, 100)));
    };
  },
  // A magnet that comes near now and then, as on a door or a wheel.
  hall(api, rnd, drive, home) {
    const s = { left: 0, near: 0 };
    api.keep(() => [s], () => {});
    return (dt) => {
      if (s.left <= 0 && happens(rnd, 6, dt)) Object.assign(s, { left: between(rnd, 0.5, 3), near: between(rnd, 70, 100) });
      s.left -= dt;
      drive("field", s.left > 0 ? Math.round(s.near) : home("field"));
    };
  },
  // Things put on the scale and taken off, with the jitter of a load cell.
  hx711(api, rnd, drive, home) {
    const s = { load: home("g") };
    api.keep(() => [s.load], ([x]) => (s.load = x));
    return (dt) => {
      if (happens(rnd, 4, dt)) s.load = rnd() < 0.3 || s.load > 4000 ? 0 : s.load + Math.round(between(rnd, 50, 1000));
      drive("g", round(Math.max(0, s.load + gauss(rnd) * 0.5), 1));
    };
  },
  // A thumb pushes the stick somewhere for a moment, and the spring brings it back.
  joystick(api, rnd, drive) {
    const s = { x: 0, y: 0, hold: 0 };
    api.keep(() => [s], () => {});
    return (dt) => {
      if (s.hold <= 0 && happens(rnd, 25, dt)) {
        const a = rnd() * 2 * Math.PI;
        const m = between(rnd, 40, 100);
        Object.assign(s, { hold: between(rnd, 0.4, 1.5), x: Math.cos(a) * m, y: Math.sin(a) * m });
      }
      s.hold -= dt;
      if (s.hold <= 0) {
        s.x = 0;
        s.y = 0;
      }
      drive("x", Math.round(clamp(s.x, -100, 100)));
      drive("y", Math.round(clamp(s.y, -100, 100)));
    };
  },
};

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

/** Parts whose sliders are set by a person, not measured: a supply is not random. */
const SET_BY_HAND = new Set(["supply"]);

/** The part has sliders that can come from a feed. */
export function takesFeed(def: PartDef): boolean {
  return !SET_BY_HAND.has(def.type) && sliders(def).length > 0;
}

/** What random values of the part are like, to tell the person. */
export function feedNote(type: string): string {
  return NOTES[type] ?? "The sliders wander about where they are set, as such a value does. The same each run.";
}

const NOTES: Record<string, string> = {
  gps: "Someone walking about: the place, speed and course change by themselves. The same each run.",
  mpu6050: "Held in a hand that tilts it about: gravity moves between the axes and the gyroscope sees the turning. The same each run.",
  hmc5883: "Carried about: the heading turns, and goes round past north. The same each run.",
  soil: "The soil dries out slowly, and is watered now and then. The same each run.",
  mq2: "Clean air, with a whiff of gas now and then that clears away. The same each run.",
  flame: "Mostly nothing, and now and then a flame that flickers for a few seconds. The same each run.",
  sound: "A quiet room with claps and voices. The same each run.",
  microphone: "A quiet room with claps and voices. The same each run.",
  rain: "Showers come and go, and the board dries after. The same each run.",
  hall: "A magnet comes near now and then, as on a door. The same each run.",
  hx711: "Things are put on the scale and taken off. The same each run.",
  joystick: "A thumb pushes the stick about, and the spring brings it back. The same each run.",
};

/** Starts a feed on a part; `drive` moves one of its sliders. */
export function startFeed(api: PartApi, def: PartDef, feed: Feed, drive: (key: string, value: number) => void): void {
  if (!takesFeed(def)) return;
  if (feed.kind === "random") {
    // Sliders the person keeps where they set them.
    const fixed = new Set(Array.isArray(feed.fixed) ? feed.fixed : []);
    const free = drive;
    drive = (key, v) => {
      if (!fixed.has(key)) free(key, v);
    };
    const every = Math.min(60000, Math.max(50, Number(feed.every) || 500));
    const rnd = random(hash(`${api.id}:${Number(feed.seed) || 0}`));
    api.keep(() => [rnd.state()], ([s]) => rnd.set(s));
    const list = sliders(def);
    // Where the person set them: random values stay about there.
    const homes = new Map(list.map((c) => [c.key, api.control(c.key)]));
    const home = (key: string) => homes.get(key) ?? api.control(key);
    const own = OWN[def.type]?.(api, () => rnd.next(), drive, home);
    // Kept unrounded: a slider's step would otherwise round small changes away.
    const now = new Map(homes);
    api.keep(() => [now], () => {});
    api.every(every * 1000, () => {
      const dt = every / 1000;
      if (own) return own(dt);
      for (const c of list) {
        const sigma = c.wander ?? SLOW_OF[def.type]?.[c.key] ?? SLOW[c.key] ?? (c.max - c.min) / 100;
        if (!sigma || fixed.has(c.key)) continue;
        const v = now.get(c.key)!;
        // Drifts back to where it was set over half a minute, so it stays a likely value.
        const next = clamp(v + ((home(c.key) - v) * dt) / 30 + sigma * Math.sqrt(dt) * gauss(() => rnd.next()), c.min, c.max);
        now.set(c.key, next);
        drive(c.key, snap(c, next));
      }
    });
    return;
  }
  const points = (Array.isArray(feed.points) ? feed.points : []).filter((p) => Number.isFinite(p?.t) && p.v && typeof p.v === "object").slice(0, MAX_POINTS).sort((a, b) => a.t - b.t);
  if (!points.length) return;
  const known = new Map((def.controls ?? []).map((c) => [c.key, c]));
  const start = points[0].t;
  const span = points[points.length - 1].t - start;
  const loop = feed.loop !== false && span > 0;
  const at = (ms: number): Record<string, number> => {
    const t = start + (loop ? ms % span : Math.min(ms, span));
    let i = 0;
    while (i + 1 < points.length && points[i + 1].t <= t) i++;
    const a = points[i];
    const b = points[Math.min(i + 1, points.length - 1)];
    const k = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
    const out: Record<string, number> = {};
    for (const key of Object.keys(a.v)) {
      const x = Number(a.v[key]);
      const y = Number(b.v[key] ?? x);
      if (!Number.isFinite(x) || !known.has(key)) continue;
      // A course goes the short way round.
      const d = key === "course" ? ((y - x + 540) % 360) - 180 : y - x;
      out[key] = key === "course" ? (x + d * k + 360) % 360 : x + d * k;
    }
    return out;
  };
  const apply = () => {
    for (const [key, v] of Object.entries(at(api.now() / 1000))) {
      const c = known.get(key)!;
      drive(key, c.type === "slider" && c.min !== undefined && c.max !== undefined ? Math.min(c.max, Math.max(c.min, v)) : v);
    }
  };
  apply();
  api.every(200_000, apply);
}

/** Distance in metres and bearing in degrees from one place to another. */
function leg(a: { lat: number; lon: number }, b: { lat: number; lon: number }): { m: number; deg: number } {
  const r = Math.PI / 180;
  const [p1, p2] = [a.lat * r, b.lat * r];
  const dp = p2 - p1;
  const dl = (b.lon - a.lon) * r;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  const m = 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
  const deg = (Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)) / r + 360) % 360;
  return { m, deg };
}

/**
 * Points of a GPX route for a GPS receiver. Without times, it is walked at
 * `kmh`. Track points, route points and waypoints are taken, in that order of
 * preference.
 */
export function gpxPoints(xml: string, kmh = 5): FeedPoint[] {
  const tag = ["trkpt", "rtept", "wpt"].find((t) => new RegExp(`<${t}\\b`).test(xml));
  if (!tag) return [];
  const raw: { lat: number; lon: number; ele?: number; time?: number }[] = [];
  for (const m of xml.matchAll(new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, "g"))) {
    const attr = (n: string) => Number(new RegExp(`${n}\\s*=\\s*["']([^"']+)`).exec(m[1])?.[1]);
    const lat = attr("lat");
    const lon = attr("lon");
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const body = m[2] ?? "";
    const ele = Number(/<ele>([^<]+)<\/ele>/.exec(body)?.[1]);
    const time = Date.parse(/<time>([^<]+)<\/time>/.exec(body)?.[1] ?? "");
    raw.push({ lat, lon, ele: Number.isFinite(ele) ? ele : undefined, time: Number.isFinite(time) ? time : undefined });
    if (raw.length >= MAX_POINTS) break;
  }
  if (!raw.length) return [];
  const timed = raw.every((p) => p.time !== undefined) && raw[raw.length - 1].time! > raw[0].time!;
  let t = 0;
  return raw.map((p, i) => {
    const next = raw[i + 1];
    const prev = raw[i - 1];
    if (i > 0) t = timed ? p.time! - raw[0].time! : t + (leg(prev, p).m / (kmh / 3.6)) * 1000;
    const ahead = next ? leg(p, next) : prev ? leg(prev, p) : { m: 0, deg: 0 };
    const dtS = next ? (timed ? (next.time! - p.time!) / 1000 : ahead.m / (kmh / 3.6)) : 0;
    const v: Record<string, number> = { lat: p.lat, lon: p.lon, course: Math.round(ahead.deg), kmh: dtS > 0 ? Math.round(((ahead.m / dtS) * 3.6) * 10) / 10 : 0 };
    if (p.ele !== undefined) v.alt = p.ele;
    return { t: Math.round(t), v };
  });
}

/**
 * Points from a CSV whose first row names the columns: `t` (seconds) and
 * control keys or labels. Without a `t` column, a row a second.
 */
export function csvPoints(text: string, def: PartDef): FeedPoint[] {
  const rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => l.split(/[,;\t]/).map((c) => c.trim()));
  if (rows.length < 2) return [];
  const controls = def.controls ?? [];
  const names = rows[0].map((h) => h.toLowerCase());
  const tCol = names.findIndex((n) => n === "t" || n === "time" || n === "waktu" || n === "s");
  const cols = names.map((n) => controls.find((c) => c.key.toLowerCase() === n || c.label.toLowerCase() === n)?.key);
  return rows.slice(1, MAX_POINTS + 1).flatMap((r, i) => {
    const v: Record<string, number> = {};
    cols.forEach((k, j) => {
      const x = Number(r[j]);
      if (k && Number.isFinite(x)) v[k] = x;
    });
    const t = tCol >= 0 ? Number(r[tCol]) * 1000 : i * 1000;
    return Object.keys(v).length && Number.isFinite(t) ? [{ t: Math.round(t), v }] : [];
  });
}
