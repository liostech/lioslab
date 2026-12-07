// Boot loaders of the Arduino Uno (STK500 v1) and Mega (STK500 v2).

import { Reader, units, type Part, type Port, type Progress } from "./port.ts";

async function reset(port: Port): Promise<void> {
  // The edge on DTR resets the board.
  await port.signals({ dtr: false, rts: false });
  await port.sleep(250);
  await port.signals({ dtr: true, rts: true });
  await port.sleep(50);
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export async function flashUno(port: Port, parts: Part[], say: Progress, baud = 115_200): Promise<void> {
  const input = new Reader(port);
  const command = async (bytes: number[] | Uint8Array, answer = 0, ms = 500): Promise<Uint8Array> => {
    await port.write(Uint8Array.from([...bytes, 0x20]));
    if ((await input.byte(ms)) !== 0x14) throw new Error("the boot loader lost track");
    const r = await input.bytes(answer, ms);
    if ((await input.byte(ms)) !== 0x10) throw new Error("the boot loader refused");
    return r;
  };
  say("Connecting");
  await port.baud(baud);
  let ok = false;
  for (let round = 0; round < 4 && !ok; round++) {
    await reset(port);
    for (let i = 0; i < 8 && !ok; i++) {
      await input.drain(1);
      ok = await command([0x30], 0, 120).then(() => true, () => false);
    }
  }
  if (!ok) throw new Error("the board does not answer");
  await input.drain(30);
  const sig = await command([0x75], 3);
  if (!same(sig, Uint8Array.from([0x1e, 0x95, 0x0f]))) throw new Error("this is not an ATmega328P");
  const address = (a: number) => command([0x55, (a >> 1) & 255, a >> 9]);
  const pages = units(parts, 128).flatMap((r) => Array.from({ length: r.data.length / 128 }, (_, i) => ({ at: r.address + i * 128, data: r.data.subarray(i * 128, (i + 1) * 128) })));
  for (const [i, p] of pages.entries()) {
    await address(p.at);
    await command([0x64, 0, 128, 0x46, ...p.data], 0, 1000);
    say("Writing", (i + 1) / pages.length);
  }
  for (const [i, p] of pages.entries()) {
    await address(p.at);
    if (!same(await command([0x74, 0, 128, 0x46], 128, 1000), p.data)) throw new Error("what was written does not read back the same");
    say("Checking", (i + 1) / pages.length);
  }
  await command([0x51]).catch(() => {});
  say("Done", 1);
}

export async function flashMega(port: Port, parts: Part[], say: Progress): Promise<void> {
  const input = new Reader(port);
  let seq = 0;
  const command = async (body: number[], ms = 1000): Promise<Uint8Array> => {
    const msg = [0x1b, seq, body.length >> 8, body.length & 255, 0x0e, ...body];
    const mine = seq;
    seq = (seq + 1) & 255;
    await port.write(Uint8Array.from([...msg, msg.reduce((s, b) => s ^ b, 0)]));
    for (;;) {
      if ((await input.byte(ms)) !== 0x1b) continue;
      const h = await input.bytes(4, ms);
      const data = await input.bytes((h[1] << 8) | h[2], ms);
      const sum = await input.byte(ms);
      if ([0x1b, ...h, ...data, sum].reduce((s, b) => s ^ b, 0) || h[3] !== 0x0e || h[0] !== mine || data[0] !== body[0]) continue;
      if (data[1] !== 0) throw new Error(`the boot loader refused command ${body[0]}`);
      return data;
    }
  };
  say("Connecting");
  await port.baud(115_200);
  let ok = false;
  for (let round = 0; round < 4 && !ok; round++) {
    await reset(port);
    for (let i = 0; i < 8 && !ok; i++) {
      seq = 0;
      ok = await command([1], 150).then(() => true, () => false);
    }
  }
  if (!ok) throw new Error("the board does not answer");
  await input.drain(30);
  await command([0x10, 0xc8, 0x64, 0x19, 0x20, 0, 0x53, 3, 0xac, 0x53, 0, 0]);
  for (const [i, want] of [0x1e, 0x98, 0x01].entries()) {
    const r = await command([0x1d, 4, 4, 0, 0x30, 0, i, 0]);
    if (r[5] !== want) throw new Error("this is not an ATmega2560");
  }
  const address = (a: number) => command([6, 0x80 | ((a >>> 25) & 127), (a >>> 17) & 255, (a >>> 9) & 255, (a >>> 1) & 255]);
  const pages = units(parts, 256).flatMap((r) => Array.from({ length: r.data.length / 256 }, (_, i) => ({ at: r.address + i * 256, data: r.data.subarray(i * 256, (i + 1) * 256) })));
  for (const [i, p] of pages.entries()) {
    await address(p.at);
    await command([0x13, 1, 0, 0xc1, 10, 0x40, 0x4c, 0x20, 0, 0, ...p.data], 2000);
    say("Writing", (i + 1) / pages.length);
  }
  for (const [i, p] of pages.entries()) {
    await address(p.at);
    const r = await command([0x14, 1, 0, 0x20], 2000);
    if (!same(r.subarray(2, 258), p.data)) throw new Error("what was written does not read back the same");
    say("Checking", (i + 1) / pages.length);
  }
  await command([0x11, 1, 1]).catch(() => {});
  say("Done", 1);
}
