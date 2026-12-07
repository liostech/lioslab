// Tries an image as the page does, and puts into apps/web/public/pio/<board>.json
// how much of it a plain sketch reads, and how much PlatformIO.
//
//   node --experimental-strip-types scripts/pio-recipe.mjs <board>

import { readFileSync, writeFileSync } from "node:fs";
import { createKernel } from "unkernel/node";
import { PioClient } from "../apps/web/src/pio/client.ts";

const board = process.argv[2];
const at = new URL(`../apps/web/public/pio/${board}`, import.meta.url).pathname;
const info = JSON.parse(readFileSync(`${at}.json`, "utf8"));

/** The page's client, with the disk from here. */
class Local extends PioClient {
  vmNow = null;
  available() {
    return Promise.resolve({ ...info, hot: undefined, warm: undefined });
  }
  async kernel() {
    return (this.vmNow = await createKernel({ worker: true, cpus: 4, memoryMiB: 2048, disks: [{ kind: "file", path: `${at}.squashfs`, readOnly: true }] }));
  }
  async read() {}
  async bytes() {
    const r = await this.vmNow.exec("cat", ["/sys/block/wda/stat"], { user: "root" });
    return Number(r.stdout.trim().split(/\s+/)[2]) * 512;
  }
}
const c = new Local("/");
const sketch = (n, include = "") => [{ name: "sketch.ino", text: `${include}void setup() { Serial.begin(115200); }\nvoid loop() { Serial.println("halo ${n}"); delay(200); }\n` }];
async function go(title, files) {
  const t = performance.now();
  let last = t;
  const steps = [];
  const r = await c.build(board, files, [], new AbortController().signal, { step: (w) => { steps.push(((performance.now() - last) / 1000).toFixed(1), w); last = performance.now(); } });
  steps.push(((performance.now() - last) / 1000).toFixed(1));
  console.log(`${title}: ${((performance.now() - t) / 1000).toFixed(1)} s, ${r.image?.length ?? "no"} bytes, ${((await c.bytes()) / 1e6).toFixed(0)} MB read [${steps.slice(1).join(" ")}]`);
  if (!r.image) console.log(r.log.slice(-1500));
  return r;
}
if (!(await go("first", sketch(1))).image) process.exit(1);
const hot = await c.bytes();
await go("again", sketch(2));
const bad = await go("wrong code", [{ name: "sketch.ino", text: "void setup() { nope(); }\nvoid loop() {}\n" }]);
if (bad.image || !bad.problems.some((p) => p.severity === "error")) throw new Error("a mistake was not told");
if (!(await go("a library, with PlatformIO", sketch(3, "#include <Wire.h>\n"))).image) process.exit(1);
const warm = await c.bytes();
if (!(await go("again", sketch(4, "#include <Wire.h>\n"))).image) process.exit(1);
const MB = 2 ** 20;
writeFileSync(`${at}.json`, `${JSON.stringify({ ...info, hot: Math.ceil(hot / MB) * MB, warm: Math.ceil(warm / MB) * MB })}\n`);
process.exit(0);
