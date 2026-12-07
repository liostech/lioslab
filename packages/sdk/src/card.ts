// SD cards. Writes go to an overlay in memory; the image is never changed.

export const SECTOR = 512;
const CHUNK = 128 * SECTOR;

export interface Card {
  readonly sectors: number;
  /** Fill `out` (whole sectors) from sector `lba`. Synchronous: the engine is waiting. */
  read(lba: number, out: Uint8Array): void;
  write(lba: number, data: Uint8Array): void;
}

/** A card whose chunks come from `load` the first time they are needed. */
class ChunkCard implements Card {
  readonly sectors: number;
  private readonly chunks = new Map<number, Uint8Array>();
  private readonly load: (start: number, end: number) => Uint8Array;

  constructor(bytes: number, load: (start: number, end: number) => Uint8Array) {
    this.sectors = Math.ceil(bytes / SECTOR);
    this.load = load;
  }

  private each(lba: number, length: number, fn: (chunk: Uint8Array, at: number, off: number, n: number) => void): void {
    for (let done = 0; done < length; ) {
      const pos = lba * SECTOR + done;
      const index = Math.floor(pos / CHUNK);
      let chunk = this.chunks.get(index);
      if (!chunk) {
        chunk = new Uint8Array(CHUNK);
        chunk.set(this.load(index * CHUNK, (index + 1) * CHUNK));
        this.chunks.set(index, chunk);
      }
      const at = pos - index * CHUNK;
      const n = Math.min(CHUNK - at, length - done);
      fn(chunk, at, done, n);
      done += n;
    }
  }

  read(lba: number, out: Uint8Array): void {
    this.each(lba, out.length, (c, at, off, n) => out.set(c.subarray(at, at + n), off));
  }

  write(lba: number, data: Uint8Array): void {
    this.each(lba, data.length, (c, at, off, n) => c.set(data.subarray(off, off + n), at));
  }
}

export function bytesCard(image: Uint8Array): Card {
  return new ChunkCard(image.length, (a, b) => image.subarray(a, b));
}

/** Reads the image as it is needed, so it may be larger than memory. Workers only. */
export function blobCard(image: Blob): Card {
  const reader = new FileReaderSync();
  return new ChunkCard(image.size, (a, b) => new Uint8Array(reader.readAsArrayBuffer(image.slice(a, b))));
}
