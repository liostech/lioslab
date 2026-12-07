// A board with firmware and parts, run synchronously.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { Bench, type BenchUpdate } from "../src/bench.ts";
import { BOARDS, chipOf } from "../src/boards.ts";
import { Engine } from "../src/engine.ts";
import { EventKind, Stop } from "../src/layout.ts";
import { LIBRARY } from "../src/library/index.ts";
import type { Project } from "../src/parts.ts";

export const web = new URL("../../../apps/web/public/", import.meta.url);
export const file = (p: string) => new Uint8Array(readFileSync(new URL(p, web)));

export class Rig {
  engine!: Engine;
  bench!: Bench;
  text = "";
  serial = 0;
  all: BenchUpdate[] = [];
  faults: number[] = [];

  static async make(board: string, firmware: Uint8Array, project: Partial<Project> = {}): Promise<Rig> {
    const rig = new Rig();
    const chip = chipOf(BOARDS[board]);
    rig.engine = await Engine.instantiate(file(`engines/${chip.family}.wasm`), chip, {
      rom: chip.romFile ? file(`roms/${chip.romFile}`) : undefined,
      boot: chip.bootFile ? file(`boot/${chip.bootFile}`) : undefined,
    });
    rig.serial = BOARDS[board].serial;
    rig.engine.loadFirmware(firmware);
    rig.bench = new Bench(rig.engine, BOARDS[board], { version: 1, board, parts: [], wires: [], customParts: [], ...project }, LIBRARY);
    return rig;
  }

  run(ms: number): void {
    const slice = this.engine.clockHz / 1000;
    for (let i = 0; i < ms; i++) {
      const end = this.engine.cycles + slice;
      while (this.engine.cycles < end) {
        const code = this.engine.run(end - this.engine.cycles);
        assert.ok(code === Stop.Budget || code === Stop.Reset, `stopped with ${code}`);
      }
      this.bench.sync();
      for (const e of this.engine.drainEvents()) {
        if (e.kind === EventKind.UartTx && e.a === this.serial) this.text += String.fromCharCode(e.data);
        if (e.kind === EventKind.Fault) this.faults.push(e.a);
      }
      if (i % 16 === 15) this.all.push(this.bench.takeUpdate());
    }
    this.all.push(this.bench.takeUpdate());
  }

  shown(part: string, key: string): string | number | undefined {
    for (let i = this.all.length - 1; i >= 0; i--) {
      const v = this.all[i].shown[part]?.[key];
      if (v !== undefined) return v;
    }
    return undefined;
  }

  warnings(): string[] {
    return this.all.flatMap((u) => Object.entries(u.warnings)).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
  }
}
