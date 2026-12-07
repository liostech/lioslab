// The RP2040 boot ROM's USB interface.

import { units, type Part, type Progress } from "./port.ts";

/** The vendor interface of a Pico in BOOTSEL mode. */
export interface Usb {
  out(data: Uint8Array): Promise<void>;
  in(length: number): Promise<Uint8Array>;
  /** Interface reset, a control request. */
  reset(): Promise<void>;
}

const MAGIC = 0x431f_d10b;
const FLASH = 0x1000_0000;
const SECTOR = 4096;
const PAGE = 256;

export async function flashPico(usb: Usb, parts: Part[], say: Progress): Promise<void> {
  let token = 1;
  const command = async (id: number, args: number[], transfer: number, data?: Uint8Array): Promise<Uint8Array> => {
    const b = new Uint8Array(32);
    const v = new DataView(b.buffer);
    v.setUint32(0, MAGIC, true);
    v.setUint32(4, token++, true);
    b[8] = id;
    v.setUint32(12, transfer, true);
    args.forEach((a, i) => v.setUint32(16 + i * 4, a, true));
    if (id === 1) b[9] = 1;
    else b[9] = args.length * 4;
    await usb.out(b);
    // The status goes the other way than the data.
    if (id & 0x80) {
      const got = await usb.in(transfer);
      await usb.out(new Uint8Array(0));
      return got;
    }
    if (data) await usb.out(data);
    await usb.in(0).catch(() => {});
    return new Uint8Array(0);
  };
  say("Connecting");
  await usb.reset();
  await command(1, [2], 0); // alone, and out of the drive's way
  await command(6, [], 0); // flash out of its execute-in-place mode
  const runs = units(parts, SECTOR);
  const total = runs.reduce((n, r) => n + r.data.length, 0);
  let done = 0;
  for (const r of runs) {
    for (let o = 0; o < r.data.length; o += SECTOR) {
      const at = FLASH + r.address + o;
      await command(3, [at, SECTOR], 0);
      for (let p = 0; p < SECTOR; p += PAGE * 4) {
        await command(5, [at + p, PAGE * 4], PAGE * 4, r.data.subarray(o + p, o + p + PAGE * 4));
      }
      say("Writing", (done += SECTOR) / total);
    }
  }
  for (const r of runs) {
    for (let o = 0; o < r.data.length; o += SECTOR) {
      const got = await command(0x84, [FLASH + r.address + o, SECTOR], SECTOR);
      if (got.length !== SECTOR || got.some((b, i) => b !== r.data[o + i])) throw new Error("what was written does not read back the same");
    }
  }
  await command(2, [0, 0x2004_2000, 500], 0);
  say("Done", 1);
}
