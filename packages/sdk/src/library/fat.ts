// A small FAT16 card for the microSD part: files go in, and come out again.
// Only the root directory, with 8.3 names, as the SD library of Arduino uses.

const SECTOR = 512;
/** 16 MB. */
const COUNT = 32768;
const PER_CLUSTER = 4;
const FAT_SECTORS = 32;
const ROOT_ENTRIES = 512;
const ROOT = 1 + 2 * FAT_SECTORS;
const DATA = ROOT + (ROOT_ENTRIES * 32) / SECTOR;
const CLUSTER = PER_CLUSTER * SECTOR;
/** Clusters that fit on the card. */
const CLUSTERS = Math.floor((COUNT - DATA) / PER_CLUSTER);
/** What fits on the card, with room left to write. */
export const CARD_BYTES = (CLUSTERS - 2) * CLUSTER;

export class CardImage {
  readonly count = COUNT;
  private readonly sectors = new Map<number, Uint8Array>();
  /** Counts the sectors written since it was made. */
  writes = 0;

  read(n: number): Uint8Array {
    return this.sectors.get(n) ?? new Uint8Array(SECTOR);
  }
  write(n: number, data: Uint8Array): void {
    this.sectors.set(n, data);
    this.writes++;
  }
  /** Takes what is on another card, as if it were swapped in. */
  load(from: CardImage): void {
    this.sectors.clear();
    for (const [n, d] of from.sectors) this.sectors.set(n, d);
    this.writes = 0;
  }
}

export interface CardFile {
  name: string;
  data: Uint8Array;
}

/** "8.3" as a directory has it. */
export function shortName(name: string): string {
  const clean = (s: string, n: number) => s.toUpperCase().replace(/[^A-Z0-9_~!#$%&'()@^{}-]/g, "_").slice(0, n).padEnd(n);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? clean(name.slice(0, dot), 8) + clean(name.slice(dot + 1), 3) : clean(name || "FILE", 11);
}

/** "LOG     TXT" as a person writes it: "LOG.TXT". */
function longName(raw: string): string {
  const base = raw.slice(0, 8).trimEnd();
  const ext = raw.slice(8).trimEnd();
  return ext ? `${base}.${ext}` : base;
}

export function blankCard(file: string, text: string): CardImage {
  return cardOf([{ name: file, data: new TextEncoder().encode(text) }]);
}

/** A freshly formatted card with these files on it. Files that do not fit, or names that come twice, are left off. */
export function cardOf(files: CardFile[]): CardImage {
  const card = new CardImage();
  const boot = new Uint8Array(SECTOR);
  const v = new DataView(boot.buffer);
  const ascii = (to: Uint8Array, at: number, s: string) => to.set(new TextEncoder().encode(s), at);
  boot.set([0xeb, 0x3c, 0x90]);
  ascii(boot, 3, "LIOSLAB ");
  v.setUint16(11, SECTOR, true);
  boot[13] = PER_CLUSTER;
  v.setUint16(14, 1, true);
  boot[16] = 2;
  v.setUint16(17, ROOT_ENTRIES, true);
  v.setUint16(19, COUNT, true);
  boot[21] = 0xf8;
  v.setUint16(22, FAT_SECTORS, true);
  v.setUint16(24, 63, true);
  v.setUint16(26, 255, true);
  boot[36] = 0x80;
  boot[38] = 0x29;
  v.setUint32(39, 0x4c494f53, true);
  ascii(boot, 43, "LIOSLAB    FAT16   ");
  boot.set([0x55, 0xaa], 510);
  card.write(0, boot);

  const fat = new Uint8Array(FAT_SECTORS * SECTOR);
  const f = new DataView(fat.buffer);
  f.setUint16(0, 0xfff8, true);
  f.setUint16(2, 0xffff, true);
  const dir = new Uint8Array((ROOT_ENTRIES * 32));
  const d = new DataView(dir.buffer);
  ascii(dir, 0, "LIOSLAB    ");
  dir[11] = 0x08;
  let entry = 1;
  let next = 2;
  const seen = new Set<string>();
  for (const file of files) {
    const name = shortName(file.name);
    const clusters = Math.ceil(file.data.length / CLUSTER);
    if (seen.has(name) || entry >= ROOT_ENTRIES || next + clusters > CLUSTERS) continue;
    seen.add(name);
    const at = entry++ * 32;
    ascii(dir, at, name);
    dir[at + 11] = 0x20;
    d.setUint16(at + 24, ((2026 - 1980) << 9) | (1 << 5) | 1, true);
    d.setUint16(at + 26, clusters ? next : 0, true);
    d.setUint32(at + 28, file.data.length, true);
    for (let i = 0; i < clusters; i++) f.setUint16((next + i) * 2, i + 1 < clusters ? next + i + 1 : 0xffff, true);
    for (let s = 0; s * SECTOR < file.data.length; s++) {
      const b = new Uint8Array(SECTOR);
      b.set(file.data.subarray(s * SECTOR, (s + 1) * SECTOR));
      card.write(DATA + (next - 2) * PER_CLUSTER + s, b);
    }
    next += clusters;
  }
  for (let s = 0; s < FAT_SECTORS; s++) {
    for (const copy of [0, 1]) card.write(1 + copy * FAT_SECTORS + s, fat.slice(s * SECTOR, (s + 1) * SECTOR));
  }
  for (let s = 0; s < (ROOT_ENTRIES * 32) / SECTOR; s++) card.write(ROOT + s, dir.slice(s * SECTOR, (s + 1) * SECTOR));
  card.writes = 0;
  return card;
}

/** The files in the root directory, as the sketch left them. */
export function filesOf(card: CardImage): CardFile[] {
  const boot = card.read(0);
  const b = new DataView(boot.buffer, boot.byteOffset);
  // The sketch may have formatted the card itself: read its own layout.
  const perCluster = boot[13] || PER_CLUSTER;
  const reserved = b.getUint16(14, true) || 1;
  const fats = boot[16] || 2;
  const rootEntries = b.getUint16(17, true) || ROOT_ENTRIES;
  const fatSectors = b.getUint16(22, true) || FAT_SECTORS;
  const root = reserved + fats * fatSectors;
  const data = root + Math.ceil((rootEntries * 32) / SECTOR);
  const fatEntry = (c: number) => {
    const s = card.read(reserved + Math.floor((c * 2) / SECTOR));
    return s[(c * 2) % SECTOR] | (s[((c * 2) % SECTOR) + 1] << 8);
  };
  const out: CardFile[] = [];
  for (let i = 0; i < rootEntries; i++) {
    const sector = card.read(root + Math.floor((i * 32) / SECTOR));
    const at = (i * 32) % SECTOR;
    if (sector[at] === 0) break;
    const attr = sector[at + 11];
    // Deleted, long-name pieces, the volume label and directories.
    if (sector[at] === 0xe5 || attr === 0x0f || attr & 0x18) continue;
    const e = new DataView(sector.buffer, sector.byteOffset + at, 32);
    const size = e.getUint32(28, true);
    const body = new Uint8Array(size);
    let cluster = e.getUint16(26, true);
    let got = 0;
    for (let guard = 0; got < size && cluster >= 2 && cluster < 0xfff8 && guard < CLUSTERS; guard++) {
      for (let s = 0; s < perCluster && got < size; s++) {
        const part = card.read(data + (cluster - 2) * perCluster + s);
        body.set(part.subarray(0, Math.min(SECTOR, size - got)), got);
        got += SECTOR;
      }
      cluster = fatEntry(cluster);
    }
    out.push({ name: longName(String.fromCharCode(...sector.subarray(at, at + 11))), data: body });
  }
  return out;
}
