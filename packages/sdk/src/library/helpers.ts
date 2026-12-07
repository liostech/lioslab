// Shared by the part files.

import type { PartApi } from "../parts.ts";

export const bcd = (n: number) => ((n / 10) | 0) * 16 + (n % 10);

/** Register-file I2C device: first written byte is the register pointer. */
export function regDevice(part: PartApi, address: number | (() => number[]), read: (reg: number) => number, write: (reg: number, v: number) => void, wrap = 256): void {
  let ptr = 0;
  let first = true;
  part.keep(() => [ptr, first], (v) => ([ptr, first] = v));
  part.i2c({
    sda: "SDA", scl: "SCL", address,
    onStart: (isRead) => void (first = !isRead),
    onWrite: (b) => {
      if (first) ptr = b % wrap;
      else {
        write(ptr, b);
        ptr = (ptr + 1) % wrap;
      }
      first = false;
    },
    onRead: () => {
      const v = read(ptr);
      ptr = (ptr + 1) % wrap;
      return v & 255;
    },
  });
}
