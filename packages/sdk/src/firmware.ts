// Firmware containers: UF2, Intel HEX, ELF, ESP images, raw binaries.
// Everything becomes a list of segments relative to program memory.

import type { ChipDef } from "./chips.ts";
import { parseDwarfLines, type SourceLine } from "./dwarf.ts";
import { isUf2, parseUf2 } from "./uf2.ts";

export interface Segment {
  address: number;
  data: Uint8Array;
}

export interface Firmware {
  format: "uf2" | "hex" | "elf" | "bin" | "esp-app" | "esp-flash";
  /** Offsets into program memory. */
  segments: Segment[];
  /** Offsets into EEPROM (AVR only). */
  eeprom: Segment[];
  bytes: number;
  symbols: { name: string; address: number; size: number; func: boolean }[];
  lines?: SourceLine[];
}

const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);

export function isElf(b: Uint8Array): boolean {
  return b.length > 52 && b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46;
}

export function isHex(b: Uint8Array): boolean {
  let i = 0;
  while (i < b.length && (b[i] === 0x0d || b[i] === 0x0a || b[i] === 0x20)) i++;
  if (b[i] !== 0x3a) return false;
  for (let k = i + 1; k < Math.min(b.length, i + 9); k++) {
    if (!/[0-9a-fA-F]/.test(String.fromCharCode(b[k]))) return false;
  }
  return true;
}

export function parseHex(bytes: Uint8Array): Segment[] {
  const out: Segment[] = [];
  let upper = 0;
  for (const line of new TextDecoder().decode(bytes).split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    if (!/^:([0-9a-fA-F]{2}){5,}$/.test(t)) throw new Error(`bad HEX record: ${t.slice(0, 40)}`);
    const rec = new Uint8Array(t.length >> 1);
    let sum = 0;
    for (let i = 0; i < rec.length; i++) {
      rec[i] = parseInt(t.substr(1 + i * 2, 2), 16);
      sum += rec[i];
    }
    if (sum & 0xff) throw new Error(`HEX checksum mismatch: ${t.slice(0, 40)}`);
    if (rec[0] + 5 !== rec.length) throw new Error(`HEX record length mismatch: ${t.slice(0, 40)}`);
    const addr = (rec[1] << 8) | rec[2];
    const data = rec.subarray(4, 4 + rec[0]);
    if (rec[3] === 0) out.push({ address: upper + addr, data });
    else if (rec[3] === 1) return out;
    else if (rec[3] === 2) upper = ((data[0] << 8) | data[1]) * 16;
    else if (rec[3] === 4) upper = ((data[0] << 8) | data[1]) * 65536;
  }
  throw new Error("this HEX file is cut off: it has no end record");
}

export function parseElf(b: Uint8Array): { machine: number; segments: Segment[]; symbols: Firmware["symbols"] } {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const wide = b[4] === 2;
  if (b[5] !== 1) throw new Error("big-endian ELF files are not supported");
  const num = (o: number) => (wide ? Number(v.getBigUint64(o, true)) : v.getUint32(o, true));
  const phoff = num(wide ? 32 : 28);
  const shoff = num(wide ? 40 : 32);
  const phsize = v.getUint16(wide ? 54 : 42, true);
  const phnum = v.getUint16(wide ? 56 : 44, true);
  const shsize = v.getUint16(wide ? 58 : 46, true);
  const shnum = v.getUint16(wide ? 60 : 48, true);
  const segments: Segment[] = [];
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phsize;
    if (v.getUint32(o, true) !== 1) continue;
    const off = num(o + (wide ? 8 : 4));
    const paddr = num(o + (wide ? 24 : 12));
    const size = num(o + (wide ? 32 : 16));
    if (off + size > b.length) throw new Error("this ELF file is cut off or damaged");
    if (size) segments.push({ address: paddr, data: b.subarray(off, off + size) });
  }
  const symbols: Firmware["symbols"] = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shsize;
    if (v.getUint32(o + 4, true) !== 2) continue;
    const off = num(o + (wide ? 24 : 16));
    const size = num(o + (wide ? 32 : 20));
    const strO = shoff + v.getUint32(o + (wide ? 40 : 24), true) * shsize;
    const str = num(strO + (wide ? 24 : 16));
    const ent = wide ? 24 : 16;
    for (let s = off; s + ent <= off + size; s += ent) {
      const type = b[s + (wide ? 4 : 12)] & 15;
      if (type !== 1 && type !== 2) continue;
      let p = str + v.getUint32(s, true);
      let name = "";
      while (p < b.length && b[p]) name += String.fromCharCode(b[p++]);
      if (!name) continue;
      symbols.push({ name, address: num(s + (wide ? 8 : 4)), size: num(s + (wide ? 16 : 8)), func: type === 2 });
    }
  }
  return { machine: v.getUint16(18, true), segments, symbols };
}

const MACHINE_NAME: Record<number, string> = {
  40: "ARM",
  83: "AVR",
  94: "Xtensa",
  183: "AArch64",
  243: "RISC-V",
};

const MACHINE: Record<string, { em: number; name: string }> = {
  avr: { em: 83, name: "AVR" },
  rp2040: { em: 40, name: "ARM" },
  stm32: { em: 40, name: "ARM" },
  bcm: { em: 183, name: "AArch64" },
};

export function parseFirmware(image: Uint8Array, chip: ChipDef): Firmware {
  const done = (format: Firmware["format"], segs: Segment[], symbols: Firmware["symbols"] = [], lines: SourceLine[] = []): Firmware => {
    const eeprom: Segment[] = [];
    const segments: Segment[] = [];
    for (const s of segs) {
      const off = s.address - chip.flashBase;
      if (chip.family === "avr" && off >= 0x810000) {
        if (off < 0x820000) eeprom.push({ address: off - 0x810000, data: s.data });
      } else if (chip.family === "avr" && off >= 0x800000) {
        continue;
      } else segments.push({ address: off, data: s.data });
    }
    return { format, segments, eeprom, symbols, lines, bytes: segments.reduce((n, s) => n + s.data.length, 0) };
  };
  if (!image.length) throw new Error("the file is empty");
  if (isUf2(image)) {
    const blocks = parseUf2(image, chip.uf2Family);
    if (!blocks.length) throw new Error(`this UF2 is for a different chip, not ${chip.name}`);
    return done("uf2", blocks);
  }
  if (isElf(image)) {
    if (chip.family === "esp" && chip.bootFile) throw new Error("ESP ELF files are not flash images; load the .bin or merged .bin that esptool makes");
    let elf: ReturnType<typeof parseElf>;
    try {
      elf = parseElf(image);
    } catch (e) {
      // Headers that point outside the file.
      throw e instanceof RangeError ? new Error("this ELF file is cut off or damaged") : e;
    }
    const expectedEm = chip.elfMachine ?? MACHINE[chip.family]?.em;
    if (expectedEm !== undefined && expectedEm !== elf.machine) {
      const wantName = MACHINE_NAME[expectedEm] ?? MACHINE[chip.family]?.name ?? `e_machine ${expectedEm}`;
      throw new Error(`this ELF is not ${wantName} code`);
    }
    const lines = parseDwarfLines(image);
    return done("elf", elf.segments, elf.symbols, lines);
  }
  if (isHex(image)) return done("hex", parseHex(image));
  if (chip.family === "esp" && image.length > 24 && image[0] === 0xe9) {
    // Merged C3/S3 images start at flash 0x0 with partition table at 0x8000.
    // Original ESP32 combined images (e.g. official MicroPython ESP32_GENERIC)
    // start at flash 0x1000 with partition table at file offset 0x7000 (flash 0x8000).
    if (image.length > 0x8002 && u16(image, 0x8000) === 0x50aa) {
      return done("esp-flash", [{ address: chip.flashBase, data: image }]);
    }
    if (chip.id === "esp32" && image.length > 0x7002 && u16(image, 0x7000) === 0x50aa) {
      return done("esp-flash", [{ address: chip.flashBase + 0x1000, data: image }]);
    }
    return { ...done("esp-app", [{ address: chip.flashBase + 0x10000, data: image }]) };
  }
  if (chip.family === "esp" && chip.bootFile) {
    const merged = image.length > 0x8002 && u16(image, 0x8000) === 0x50aa;
    if (!merged) throw new Error("not an ESP image: expected an app .bin or a merged flash .bin");
    return done("esp-flash", [{ address: chip.flashBase, data: image }]);
  }
  return done("bin", [{ address: chip.flashBase + chip.binOffset, data: image }]);
}

const ESP_HEADER_FLASH_SIZES = [1 << 20, 2 << 20, 4 << 20, 8 << 20, 16 << 20] as const;

function readSegSlice(segments: Firmware["segments"], addr: number, len: number): Uint8Array | null {
  for (const s of segments) {
    if (addr >= s.address && addr + len <= s.address + s.data.length) {
      const off = addr - s.address;
      return s.data.subarray(off, off + len);
    }
  }
  return null;
}

/**
 * Inspect an ESP32-family firmware image (image headers at 0x0000/0x1000/0x10000,
 * partition table at 0x8000, and raw segment bounds) and return the smallest
 * power-of-two SPI flash size in `[1 MB, 16 MB]` that satisfies the binary.
 */
export function detectEspFlashSize(segments: Firmware["segments"], flashBase = 0): number {
  let needed = 0;
  for (const s of segments) {
    const rel = s.address - flashBase;
    if (rel >= 0) needed = Math.max(needed, rel + s.data.length);
  }
  for (const off of [0x0000, 0x1000, 0x10000]) {
    const hdr = readSegSlice(segments, flashBase + off, 4);
    if (hdr && hdr[0] === 0xe9) {
      const code = (hdr[3] >> 4) & 0x0f;
      if (code < ESP_HEADER_FLASH_SIZES.length) {
        needed = Math.max(needed, ESP_HEADER_FLASH_SIZES[code]);
      }
    }
  }
  const pt = readSegSlice(segments, flashBase + 0x8000, 0xc00);
  if (pt) {
    const dv = new DataView(pt.buffer, pt.byteOffset, pt.byteLength);
    for (let o = 0; o + 32 <= pt.length; o += 32) {
      if (pt[o] !== 0xaa || pt[o + 1] !== 0x50) break;
      const pOff = dv.getUint32(o + 4, true);
      const pSize = dv.getUint32(o + 8, true);
      if (pOff + pSize <= (16 << 20)) needed = Math.max(needed, pOff + pSize);
    }
  }
  if (!needed) return 0;
  let size = 1 << 20;
  while (size < needed && size < (16 << 20)) size <<= 1;
  return size;
}
