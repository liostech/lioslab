// Values that come by themselves, and a card that files go in and out of.

import assert from "node:assert/strict";
import { test } from "node:test";

import { csvPoints, gpxPoints, takesFeed } from "../src/feed.ts";
import { cardOf, filesOf } from "../src/library/fat.ts";
import { LIBRARY } from "../src/library/index.ts";
import { checkedFeed, type Feed, type PartInstance } from "../src/parts.ts";
import { Rig, file } from "./rig.ts";

const enc = (s: string) => new TextEncoder().encode(s);

test("files go onto a card and come off it again", () => {
  const big = new Uint8Array(5000).map((_, i) => i & 255);
  const card = cardOf([{ name: "data-log.csv", data: enc("t,v\n1,2\n") }, { name: "BIG.BIN", data: big }, { name: "empty.txt", data: new Uint8Array(0) }, { name: "DATA-LOG.CSV", data: enc("twice") }]);
  const out = filesOf(card);
  assert.deepEqual(out.map((f) => f.name), ["DATA-LOG.CSV", "BIG.BIN", "EMPTY.TXT"]);
  assert.equal(new TextDecoder().decode(out[0].data), "t,v\n1,2\n");
  assert.deepEqual(out[1].data, big);
  assert.equal(out[2].data.length, 0);
});

/** A board running nothing, and parts whose values come by themselves. */
async function rig(parts: PartInstance[]): Promise<Rig> {
  return Rig.make("uno", file("demos/blink-uno.hex"), { parts });
}
const last = (r: Rig, part: string, key: string) => r.all.flatMap((u) => (u.controls[part]?.[key] !== undefined ? [u.controls[part][key]] : [])).at(-1);

test("random values wander about where they were set, the same each run", async () => {
  const feed: Feed = { kind: "random", every: 200, seed: 3 };
  const make = () => rig([{ id: "t", type: "dht22", x: 0, y: 0, feed }]);
  const a = await make();
  a.run(30000);
  const b = await make();
  b.run(30000);
  const temp = last(a, "t", "temp");
  assert.equal(temp, last(b, "t", "temp"));
  const def = LIBRARY.dht22.controls!.find((c) => c.key === "temp")!;
  assert.ok(temp !== undefined && temp !== def.default && Math.abs(temp - def.default) < 10, `temp ${temp}`);
});

test("a GPS walks about by itself", async () => {
  const r = await rig([{ id: "g", type: "gps", x: 0, y: 0, feed: { kind: "random", every: 500 } }]);
  r.run(20000);
  const [lat, lon, kmh] = ["lat", "lon", "kmh"].map((k) => last(r, "g", k)!);
  const moved = Math.hypot((lat + 6.2088) * 111320, (lon - 106.8456) * 111320);
  // A few metres a second, not across the world.
  assert.ok(moved > 3 && moved < 150, `moved ${moved} m`);
  assert.ok(kmh >= 0 && kmh <= 12);
});

test("a GPX route is followed", async () => {
  const gpx = `<?xml version="1.0"?><gpx><trk><trkseg>
    <trkpt lat="-6.2000" lon="106.8000"><ele>10</ele><time>2026-01-01T00:00:00Z</time></trkpt>
    <trkpt lat="-6.2009" lon="106.8000"><ele>12</ele><time>2026-01-01T00:00:10Z</time></trkpt>
    <trkpt lat="-6.2009" lon="106.8009"><time>2026-01-01T00:00:20Z</time></trkpt>
  </trkseg></trk></gpx>`;
  const points = gpxPoints(gpx);
  assert.deepEqual(points.map((p) => p.t), [0, 10000, 20000]);
  assert.equal(points[0].v.course, 180);
  assert.ok(Math.abs(points[0].v.kmh - 36) < 1, `${points[0].v.kmh} km/h`);
  const r = await rig([{ id: "g", type: "gps", x: 0, y: 0, feed: { kind: "track", points, loop: false } }]);
  r.run(5000);
  assert.ok(Math.abs(last(r, "g", "lat")! + 6.20045) < 0.00002, `lat ${last(r, "g", "lat")}`);
  r.run(20000);
  assert.ok(Math.abs(last(r, "g", "lon")! - 106.8009) < 0.00001);
  // Without times, it is walked.
  assert.equal(gpxPoints(gpx.replace(/<time>[^<]+<\/time>/g, ""), 3.6).at(-1)!.t > 150000, true);
});

test("a CSV of values, and feeds from outside are kept in bounds", () => {
  const pts = csvPoints("t,temp,Humidity\n0,20,50\n2,25,60\n", LIBRARY.dht22);
  assert.deepEqual(pts, [{ t: 0, v: { temp: 20, hum: 50 } }, { t: 2000, v: { temp: 25, hum: 60 } }]);
  assert.deepEqual(checkedFeed({ kind: "random", every: 1, seed: 2.5 }), { kind: "random", every: 50 });
  assert.equal(checkedFeed({ kind: "track", points: [{ t: "x", v: {} }] }), undefined);
  assert.deepEqual(checkedFeed({ kind: "track", points: [{ t: 5.4, v: { lat: 1, "bad key": 2, lon: "3" } }], loop: false }), { kind: "track", points: [{ t: 5, v: { lat: 1 } }], loop: false });
  assert.equal(checkedFeed({ kind: "eval" }), undefined);
});

test("random values are like the thing they measure", async () => {
  const series = async (type: string, ms: number) => {
    const r = await rig([{ id: "p", type, x: 0, y: 0, feed: { kind: "random" } }]);
    r.run(ms);
    const out: Record<string, number[]> = {};
    for (const u of r.all) for (const [k, v] of Object.entries(u.controls.p ?? {})) (out[k] ??= []).push(v);
    return out;
  };
  const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
  assert.equal(takesFeed(LIBRARY.supply), false);
  // A room's temperature moves by tenths, not tens; and it does move.
  const dht = await series("dht22", 120_000);
  assert.ok(spread(dht.temp) > 0 && spread(dht.temp) < 3, `dht temp ${spread(dht.temp)}`);
  // Gravity stays about 1 g, whichever way it is held.
  const mpu = await series("mpu6050", 30_000);
  const g = mpu.ax.map((x, i) => Math.hypot(x, mpu.ay[i], mpu.az[i]));
  assert.ok(g.every((x) => x > 0.9 && x < 1.1), `g ${Math.min(...g)}..${Math.max(...g)}`);
  assert.ok(spread(mpu.ax) > 0.1);
  // A flame comes and goes.
  const flame = await series("flame", 180_000);
  assert.ok(flame.flame.includes(0) && flame.flame.some((x) => x > 50), "flame");
  // Soil dries, and is watered.
  const soil = await series("soil", 300_000);
  assert.ok(soil.wet.some((x, i) => i > 0 && x > soil.wet[i - 1] + 20), "watered");
  assert.ok(soil.wet.some((x, i) => i > 0 && x < soil.wet[i - 1]), "dries");
  // The stick goes back to the middle.
  const js = await series("joystick", 30_000);
  assert.ok(js.x.some((x) => Math.abs(x) > 30) && js.x.includes(0), "joystick");
});

test("sliders kept fixed stay where they were set", async () => {
  const r = await rig([{ id: "g", type: "gps", x: 0, y: 0, feed: { kind: "random", fixed: ["alt", "lat"] } }]);
  r.run(20000);
  assert.equal(last(r, "g", "alt"), undefined);
  assert.equal(last(r, "g", "lat"), undefined);
  assert.notEqual(last(r, "g", "lon"), undefined);
  assert.equal(checkedFeed({ kind: "random", fixed: ["alt", 3, "a b"] } as never)?.kind === "random" && (checkedFeed({ kind: "random", fixed: ["alt", 3, "a b"] } as never) as { fixed?: string[] }).fixed?.join(), "alt");
});

test("toggling a sensor feed live starts/stops wandering without resetting sibling parts", async () => {
  const r = await Rig.make("uno", file("demos/blink-uno.hex"), {
    parts: [
      { id: "bme1", type: "bme280", x: 0, y: 0 },
      { id: "oled1", type: "ssd1306", x: 100, y: 0 },
    ],
  });
  // Before enabling random, bme1 stays untouched and sibling part receives live state.
  r.run(1000);
  assert.equal(last(r, "bme1", "temp"), undefined);
  const keptBefore = r.bench.keptValues().length;

  // Enable random feed live while running: bme1 wanders, sibling state is not rebuilt.
  r.bench.setFeed("bme1", { kind: "random", every: 200, seed: 7 });
  r.run(10000);
  const afterRandom = last(r, "bme1", "temp");
  assert.ok(afterRandom !== undefined, "bme1 temp should wander after live setFeed(random)");
  assert.ok(r.bench.keptValues().length > keptBefore, "feed keeps added while active");

  // Disable feed back to manual: wandering stops and keeps count returns to baseline.
  r.bench.setFeed("bme1", undefined);
  assert.equal(r.bench.keptValues().length, keptBefore, "feed keeps cleaned up when disabled");
  const updatesBeforeStop = r.all.length;
  r.run(5000);
  const movedAfterStop = r.all.slice(updatesBeforeStop).some((u) => u.controls.bme1?.temp !== undefined);
  assert.equal(movedAfterStop, false, "bme1 should stop wandering once feed is cleared");
});
