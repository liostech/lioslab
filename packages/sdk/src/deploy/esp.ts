// The serial protocol of Espressif's boot ROMs.

import { md5 } from "./md5.ts";
import { Reader, units, type Part, type Port, type Progress } from "./port.ts";

const CMD = { FlashBegin: 2, FlashData: 3, FlashEnd: 4, Sync: 8, ReadReg: 10, SetParams: 11, SpiAttach: 13, Baud: 15, Md5: 19 };
const BLOCK = 0x400;
const SECTOR = 0x1000;
const MAGIC_REG = 0x4000_1000;
/** What the register above reads, by chip. */
const MAGIC: Record<string, number[]> = {
  esp32: [0x00f01d83], esp32c3: [0x6921506f, 0x1b31506f, 0x4881606f, 0x4361606f], esp32s3: [0x9],
};

const le = (...v: number[]) => v.flatMap((x) => [x & 255, (x >>> 8) & 255, (x >>> 16) & 255, (x >>> 24) & 255]);

export interface EspOptions {
  chip: string;
  /** Bytes of flash on the board. */
  flash?: number;
  /** Speed to write at. */
  baud?: number;
  /** The port is the chip's own USB, with other reset lines. */
  usb?: boolean;
}

export class EspLoader {
  private readonly port: Port;
  private readonly in: Reader;
  private readonly opt: EspOptions;

  constructor(port: Port, opt: EspOptions) {
    this.port = port;
    this.in = new Reader(port);
    this.opt = opt;
  }

  private async send(op: number, data: number[] | Uint8Array, check = 0): Promise<void> {
    const out = [0xc0];
    for (const b of [0, op, data.length & 255, data.length >> 8, ...le(check), ...data]) {
      if (b === 0xc0) out.push(0xdb, 0xdc);
      else if (b === 0xdb) out.push(0xdb, 0xdd);
      else out.push(b);
    }
    out.push(0xc0);
    await this.port.write(Uint8Array.from(out));
  }

  private async frame(ms: number): Promise<number[]> {
    const out: number[] = [];
    for (;;) {
      let b = await this.in.byte(ms);
      if (b === 0xc0) {
        if (out.length) return out;
        continue;
      }
      if (b === 0xdb) b = (await this.in.byte(ms)) === 0xdc ? 0xc0 : 0xdb;
      out.push(b);
    }
  }

  /** The answer to a command: its value and its data without the status. */
  private async command(op: number, data: number[] | Uint8Array, ms = 3000, check = 0): Promise<{ value: number; data: number[] }> {
    await this.send(op, data, check);
    for (let i = 0; i < 100; i++) {
      const f = await this.frame(ms);
      if (f.length < 8 || f[0] !== 1 || f[1] !== op) continue;
      const body = f.slice(8);
      // Boot ROMs end with four bytes of status, the oldest with two.
      const at = body.length >= 4 ? body.length - 4 : 0;
      if (body[at]) throw new Error(`the chip refused command ${op} (error ${body[at + 1]})`);
      return { value: (f[4] | (f[5] << 8) | (f[6] << 16) | (f[7] << 24)) >>> 0, data: body.slice(0, at) };
    }
    throw new Error("the board does not answer");
  }

  private async enter(): Promise<void> {
    const set = (dtr: boolean, rts: boolean) => this.port.signals({ dtr, rts });
    if (this.opt.usb) {
      await set(false, false);
      await this.port.sleep(100);
      await set(true, false);
      await this.port.sleep(100);
      await set(true, true);
      await set(false, true);
      await this.port.sleep(100);
      await set(false, false);
    } else {
      // RTS holds the chip in reset, DTR its boot pin low.
      await set(false, true);
      await this.port.sleep(100);
      await set(true, false);
      await this.port.sleep(50);
      await set(false, false);
    }
    await this.port.sleep(50);
  }

  private async sync(): Promise<void> {
    const hello = [7, 7, 0x12, 0x20, ...Array<number>(32).fill(0x55)];
    for (let round = 0; round < 5; round++) {
      await this.enter();
      for (let i = 0; i < 6; i++) {
        try {
          await this.command(CMD.Sync, hello, 120);
          await this.in.drain(60);
          return;
        } catch {
          // Again: the ROM measures our speed first.
        }
      }
    }
    throw new Error("the board does not answer. Hold its BOOT button, press RESET, and try again.");
  }

  async flash(parts: Part[], say: Progress): Promise<void> {
    const { chip, flash = 4 << 20, baud = 460_800 } = this.opt;
    say("Connecting");
    await this.port.baud(115_200);
    await this.sync();
    const magic = (await this.command(CMD.ReadReg, le(MAGIC_REG))).value;
    const is = Object.entries(MAGIC).find(([, m]) => m.includes(magic))?.[0];
    if (is !== chip) throw new Error(`this is ${is ? `an ${is}` : "another chip"}, not an ${chip}`);
    await this.command(CMD.SpiAttach, le(0, 0));
    await this.command(CMD.SetParams, le(0, flash, 0x10000, SECTOR, 0x100, 0xffff));
    if (baud !== 115_200) {
      await this.command(CMD.Baud, le(baud, 0));
      await this.port.baud(baud);
      await this.port.sleep(50);
      await this.in.drain();
    }
    const runs = units(parts, SECTOR);
    const total = runs.reduce((n, r) => n + r.data.length, 0);
    let done = 0;
    for (const r of runs) {
      say("Erasing", done / total);
      const blocks = r.data.length / BLOCK;
      await this.command(CMD.FlashBegin, le(r.data.length, blocks, BLOCK, r.address, ...(chip === "esp32" ? [] : [0])), 10_000 + r.data.length / 20);
      for (let i = 0; i < blocks; i++) {
        const b = r.data.subarray(i * BLOCK, (i + 1) * BLOCK);
        const check = b.reduce((s, x) => s ^ x, 0xef);
        await this.command(CMD.FlashData, [...le(BLOCK, i, 0, 0), ...b], 5000, check);
        done += BLOCK;
        say("Writing", done / total);
      }
    }
    say("Checking", 1);
    for (const r of runs) {
      const got = (await this.command(CMD.Md5, le(r.address, r.data.length, 0, 0), 10_000 + r.data.length / 50)).data;
      if (String.fromCharCode(...got.slice(0, 32)) !== md5(r.data)) throw new Error("what was written does not read back the same");
    }
    // Leave through reset.
    await this.port.signals({ dtr: false, rts: true });
    await this.port.sleep(100);
    await this.port.signals({ dtr: false, rts: false });
    say("Done", 1);
  }
}
