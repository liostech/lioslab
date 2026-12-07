// Every demo the app offers runs: no unmodelled registers that matter, no
// lock-up, and something to see.

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";

import { BOARDS } from "../src/boards.ts";
import { Rig, file, web } from "./rig.ts";

const used = new Set<string>();

for (const board of Object.values(BOARDS)) {
  for (const demo of board.demos) {
    used.add(demo.file);
    test(`${board.id}: ${demo.name}`, async () => {
      const rig = await Rig.make(board.id, file(`demos/${demo.file}`), {});
      let edges = 0;
      const before = rig.engine.pins().map((p) => p.level);
      for (let t = 0; t < 40; t++) {
        rig.run(50);
        rig.engine.pins().forEach((p, i) => {
          if (p.level !== before[i]) edges++;
          before[i] = p.level;
        });
      }
      const s = rig.engine.stats();
      assert.equal(s.lockedUp, false);
      const seen = { edges, text: rig.text.length, screen: rig.engine.screen() !== null };
      assert.ok(seen.edges || seen.text || seen.screen, JSON.stringify(seen));
      assert.doesNotMatch(rig.text, /FAIL|panic|abort|Guru/i);
      // arduino-pico touches a few addresses that do not exist.
      assert.ok(s.unmodelledCount <= 12, `${s.unmodelledCount} unmodelled accesses, last 0x${s.unmodelledLast.toString(16)}`);
    });
  }
}

test("no demo is left over", () => {
  for (const f of readdirSync(new URL("demos/", web))) assert.ok(used.has(f), f);
});
