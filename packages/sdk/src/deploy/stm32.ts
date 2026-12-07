// ST's boot loader in the system memory of the STM32F1 (AN3155), on USART1.

import { Reader, units, type Part, type Port, type Progress } from "./port.ts";

const BASE = 0x0800_0000;

export async function flashStm32(port: Port, parts: Part[], say: Progress): Promise<void> {
  const input = new Reader(port);
  const ack = async (ms = 1000) => {
    const b = await input.byte(ms);
    if (b !== 0x79) throw new Error("the boot loader refused");
  };
  const send = (bytes: number[]) => port.write(Uint8Array.from(bytes));
  const command = async (c: number) => {
    await send([c, c ^ 255]);
    await ack();
  };
  const sumOf = (b: number[]) => [...b, b.reduce((s, x) => s ^ x, 0)];
  const address = async (a: number) => {
    await send(sumOf([a >>> 24, (a >>> 16) & 255, (a >>> 8) & 255, a & 255]));
    await ack();
  };
  say("Connecting");
  await port.baud(115_200, "even");
  let ok = false;
  for (let i = 0; i < 10 && !ok; i++) {
    await input.drain(1);
    await send([0x7f]);
    // It answers "no" when it was talked to before.
    ok = await input.byte(200).then((b) => b === 0x79 || b === 0x1f, () => false);
  }
  if (!ok) throw new Error("the board does not answer. Set BOOT0 to 1, connect the adapter to PA9 and PA10, press RESET, and try again.");
  await command(0x02);
  const n = await input.byte(500);
  const id = await input.bytes(n + 1, 500);
  await ack();
  if (id[0] !== 4 || ![0x10, 0x12, 0x14, 0x18, 0x20, 0x28, 0x30].includes(id[1])) throw new Error("this is not an STM32F1");
  const pages = units(parts, 1024);
  const count = pages.reduce((s, p) => s + p.data.length / 1024, 0);
  const all = pages.flatMap((p) => Array.from({ length: p.data.length / 1024 }, (_, i) => ({ at: p.address + i * 1024, data: p.data.subarray(i * 1024, (i + 1) * 1024) })));
  say("Erasing", 0);
  for (let i = 0; i < all.length; i += 64) {
    const some = all.slice(i, i + 64).map((p) => p.at / 1024);
    await command(0x43);
    await send(sumOf([some.length - 1, ...some]));
    await ack(10_000);
  }
  for (const [i, p] of all.entries()) {
    for (let o = 0; o < 1024; o += 256) {
      await command(0x31);
      await address(BASE + p.at + o);
      await send(sumOf([255, ...p.data.subarray(o, o + 256)]));
      await ack(2000);
    }
    say("Writing", (i + 1) / count);
  }
  for (const [i, p] of all.entries()) {
    for (let o = 0; o < 1024; o += 256) {
      await command(0x11);
      await address(BASE + p.at + o);
      await send([255, 0]);
      await ack();
      const got = await input.bytes(256, 1000);
      if (got.some((b, k) => b !== p.data[o + k])) throw new Error("what was written does not read back the same");
    }
    say("Checking", (i + 1) / count);
  }
  await command(0x21);
  await address(BASE);
  say("Done", 1);
}
