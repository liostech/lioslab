// Writing a program to the real board.

import type { ChipDef } from "../chips.ts";
import { parseFirmware } from "../firmware.ts";
import { flashMega, flashUno } from "./avr.ts";
import { EspLoader } from "./esp.ts";
import { flashPico, type Usb } from "./picoboot.ts";
import type { Part, Port, Progress } from "./port.ts";
import { flashStm32 } from "./stm32.ts";

export type { Part, Port, Progress, Usb };

export interface DeployMethod {
  over: "serial" | "usb";
  /** What to do first. */
  help: string;
  /** USB devices that are this board, for the browser's list. */
  usb?: { vendorId: number; productId: number }[];
  /** Speeds to write at, the usual one first. */
  speeds: number[];
}

const ESP: DeployMethod = {
  over: "serial", speeds: [460_800, 115_200, 921_600],
  help: "Connect the board by USB and choose its port. If it is not found, hold BOOT, press RESET, and try again.",
};
const METHODS: Record<string, DeployMethod> = {
  atmega328p: {
    over: "serial", speeds: [115_200, 57_600],
    help: "Connect the board by USB and choose its port. A Nano with the old boot loader needs 57600 baud.",
  },
  atmega2560: { over: "serial", speeds: [115_200], help: "Connect the board by USB and choose its port." },
  stm32f103: {
    over: "serial", speeds: [115_200],
    help: "Connect a USB serial adapter (3.3 V) to PA9 (its RX) and PA10 (its TX), set BOOT0 to 1 and press RESET. Set BOOT0 back to 0 afterwards.",
  },
  stm32f411: {
    over: "serial", speeds: [115_200],
    help: "Connect a USB serial adapter (3.3 V) to PA9 (its RX) and PA10 (its TX), hold BOOT0 and press NRST, then release BOOT0.",
  },
  rp2040: {
    over: "usb", speeds: [], usb: [{ vendorId: 0x2e8a, productId: 0x0003 }],
    help: "Hold BOOTSEL while you connect the board, then choose “RP2 Boot”.",
  },
  rp2350: {
    over: "usb", speeds: [], usb: [{ vendorId: 0x2e8a, productId: 0x000f }],
    help: "Hold BOOTSEL while you connect the board, then choose “RP2350”.",
  },
  esp32: ESP, esp32c3: ESP, esp32s3: ESP, esp32c6: ESP, esp32h2: ESP, esp32p4: ESP,
};

/** How this chip is written to; undefined if it is not (the Pi boots from a card). */
export function deployMethod(chip: ChipDef): DeployMethod | undefined {
  return METHODS[chip.id];
}

/** CRC of the RP2040's second-stage boot loader. */
function bootCrc(d: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of d) {
    c ^= b << 24;
    for (let i = 0; i < 8; i++) c = c & 0x8000_0000 ? (c << 1) ^ 0x04c1_1db7 : c << 1;
  }
  return c >>> 0;
}

/** What to write for a firmware file. `boot` is the ESP's boot loader and partition table. */
export function deployParts(chip: ChipDef, bytes: Uint8Array, boot?: Uint8Array): Part[] {
  const fw = parseFirmware(bytes, chip);
  const parts: Part[] = fw.segments.filter((s) => s.data.length).map((s) => ({ address: s.address, data: s.data }));
  if (!parts.length) throw new Error("there is nothing to write in this file");
  if (chip.family === "esp" && !parts.some((p) => p.address < 0x10000)) {
    if (!boot) throw new Error("the boot loader for this chip is missing");
    parts.unshift({ address: 0, data: boot.subarray(0, 0x10000) });
  }
  if (chip.id === "rp2040") {
    const first = new Uint8Array(256).fill(0);
    for (const p of parts) if (p.address < 256) first.set(p.data.subarray(0, 256 - p.address), p.address);
    if (bootCrc(first.subarray(0, 252)) !== new DataView(first.buffer).getUint32(252, true)) {
      throw new Error("this program lacks the second-stage boot loader that a real RP2040 needs to start");
    }
  }
  return parts;
}

export async function deploySerial(chip: ChipDef, port: Port, parts: Part[], options: { baud?: number; usb?: boolean }, say: Progress): Promise<void> {
  if (chip.family === "esp") {
    const end = Math.max(...parts.map((p) => p.address + p.data.length));
    let flash = 4 << 20;
    while (flash < end) flash *= 2;
    return new EspLoader(port, { chip: chip.id, flash, baud: options.baud, usb: options.usb }).flash(parts, say);
  }
  if (chip.id === "atmega328p") return flashUno(port, parts, say, options.baud);
  if (chip.id === "atmega2560") return flashMega(port, parts, say);
  if (chip.id === "stm32f103" || chip.id === "stm32f411") return flashStm32(port, parts, say);
  throw new Error(`${chip.id} is not written over a serial port`);
}

export async function deployUsb(chip: ChipDef, usb: Usb, parts: Part[], say: Progress): Promise<void> {
  if (chip.id !== "rp2040") throw new Error(`${chip.id} is not written over USB`);
  return flashPico(usb, parts, say);
}
