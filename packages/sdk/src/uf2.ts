// UF2 is a drag-and-drop firmware format. Each 512-byte block
// carries up to 476 bytes of payload and the address it belongs at.

const MAGIC_START0 = 0x0a324655;
const MAGIC_START1 = 0x9e5d5157;
const MAGIC_END = 0x0ab16f30;
const FLAG_NOT_MAIN_FLASH = 0x1;
const FLAG_FAMILY = 0x2000;

export interface Uf2Block {
  address: number;
  data: Uint8Array;
}

export function isUf2(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 512) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(0, true) === MAGIC_START0 && view.getUint32(4, true) === MAGIC_START1;
}

/** Blocks in the file; with `family`, only those meant for that chip family (or list of families). */
export function parseUf2(bytes: Uint8Array, family?: number | readonly number[]): Uf2Block[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const blocks: Uf2Block[] = [];
  if (bytes.byteLength % 512) throw new Error("this UF2 file is cut off");
  const families = family === undefined ? undefined : Array.isArray(family) ? family : [family];
  for (let o = 0; o + 512 <= bytes.byteLength; o += 512) {
    if (
      view.getUint32(o, true) !== MAGIC_START0 ||
      view.getUint32(o + 4, true) !== MAGIC_START1 ||
      view.getUint32(o + 508, true) !== MAGIC_END
    ) {
      throw new Error(`UF2 block ${o / 512} has bad magic numbers`);
    }
    const flags = view.getUint32(o + 8, true);
    if (flags & FLAG_NOT_MAIN_FLASH) continue;
    if (families !== undefined && flags & FLAG_FAMILY && !families.includes(view.getUint32(o + 28, true))) continue;
    const size = view.getUint32(o + 16, true);
    if (size > 476) throw new Error(`UF2 block ${o / 512} claims ${size} payload bytes`);
    blocks.push({
      address: view.getUint32(o + 12, true),
      data: bytes.subarray(o + 32, o + 32 + size),
    });
  }
  return blocks;
}
