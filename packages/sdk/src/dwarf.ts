// Lightweight DWARF .debug_line parser (v2/v3/v4/v5) for mapping source lines <-> machine PCs.
// Works across AVR, ARM, RISC-V, Xtensa, AArch64, and custom CPUs that emit standard ELF files.

export interface SourceLine {
  /** File path or basename from the DWARF file table. */
  file: string;
  /** 1-based line number in `file`. */
  line: number;
  /** Machine byte address (PC). */
  address: number;
  /** True when the compiler marked this row as a recommended breakpoint location. */
  isStmt: boolean;
  /** True on the synthetic row marking the end of a contiguous address sequence. */
  endSequence?: boolean;
}

class Reader {
  pos: number;
  readonly end: number;
  readonly b: Uint8Array;
  readonly v: DataView;

  constructor(b: Uint8Array, start: number, end: number) {
    this.b = b;
    this.v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    this.pos = start;
    this.end = Math.min(end, b.length);
  }

  left(): number {
    return this.end - this.pos;
  }

  u8(): number {
    return this.pos < this.end ? this.b[this.pos++] : 0;
  }

  i8(): number {
    const x = this.u8();
    return x > 127 ? x - 256 : x;
  }

  u16(): number {
    if (this.pos + 2 > this.end) return 0;
    const x = this.v.getUint16(this.pos, true);
    this.pos += 2;
    return x;
  }

  u32(): number {
    if (this.pos + 4 > this.end) return 0;
    const x = this.v.getUint32(this.pos, true);
    this.pos += 4;
    return x;
  }

  u64(): number {
    if (this.pos + 8 > this.end) return 0;
    const x = Number(this.v.getBigUint64(this.pos, true));
    this.pos += 8;
    return x;
  }

  uleb(): number {
    let result = 0;
    let shift = 0;
    while (this.pos < this.end && shift < 35) {
      const byte = this.b[this.pos++];
      result += (byte & 0x7f) * (2 ** shift);
      if (!(byte & 0x80)) break;
      shift += 7;
    }
    return result;
  }

  sleb(): number {
    let result = 0;
    let shift = 0;
    let byte = 0;
    while (this.pos < this.end && shift < 35) {
      byte = this.b[this.pos++];
      result |= (byte & 0x7f) << shift;
      shift += 7;
      if (!(byte & 0x80)) break;
    }
    if (shift < 32 && (byte & 0x40)) result |= -(1 << shift);
    return result;
  }

  cstr(): string {
    const start = this.pos;
    while (this.pos < this.end && this.b[this.pos] !== 0) this.pos++;
    const s = new TextDecoder().decode(this.b.subarray(start, this.pos));
    if (this.pos < this.end) this.pos++;
    return s;
  }

  skip(n: number): void {
    this.pos = Math.min(this.end, this.pos + Math.max(0, n));
  }
}

function readFormValue(r: Reader, form: number, strTab?: Uint8Array): string | number {
  switch (form) {
    case 0x08: // DW_FORM_string
      return r.cstr();
    case 0x0e: // DW_FORM_strp
    case 0x1f: // DW_FORM_line_strp
    {
      const off = r.u32();
      if (!strTab || off >= strTab.length) return "";
      let end = off;
      while (end < strTab.length && strTab[end] !== 0) end++;
      return new TextDecoder().decode(strTab.subarray(off, end));
    }
    case 0x0b: // DW_FORM_data1
      return r.u8();
    case 0x05: // DW_FORM_data2
      return r.u16();
    case 0x06: // DW_FORM_data4
      return r.u32();
    case 0x07: // DW_FORM_data8
      return r.u64();
    case 0x0f: // DW_FORM_udata
      return r.uleb();
    case 0x0d: // DW_FORM_sdata
      return r.sleb();
    case 0x1e: // DW_FORM_data16 (MD5)
      r.skip(16);
      return 0;
    default:
      return 0;
  }
}

/** Find a named ELF section's byte slice. Returns null if absent or malformed. */
export function findElfSection(elf: Uint8Array, targetName: string): Uint8Array | null {
  if (elf.length < 52 || elf[0] !== 0x7f || elf[1] !== 0x45 || elf[2] !== 0x4c || elf[3] !== 0x46) return null;
  if (elf[5] !== 1) return null; // little-endian only
  const wide = elf[4] === 2;
  const v = new DataView(elf.buffer, elf.byteOffset, elf.byteLength);
  const num = (o: number) => (wide ? Number(v.getBigUint64(o, true)) : v.getUint32(o, true));
  const shoff = num(wide ? 40 : 32);
  const shsize = v.getUint16(wide ? 58 : 46, true);
  const shnum = v.getUint16(wide ? 60 : 48, true);
  const shstrndx = v.getUint16(wide ? 62 : 50, true);
  if (!shoff || !shnum || shstrndx >= shnum) return null;
  const strHdr = shoff + shstrndx * shsize;
  if (strHdr + shsize > elf.length) return null;
  const strOff = num(strHdr + (wide ? 24 : 16));
  const strLen = num(strHdr + (wide ? 32 : 20));
  if (strOff + strLen > elf.length) return null;
  const dec = new TextDecoder();

  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shsize;
    if (o + shsize > elf.length) break;
    const nameOff = v.getUint32(o, true);
    let end = strOff + nameOff;
    while (end < strOff + strLen && elf[end] !== 0) end++;
    const name = dec.decode(elf.subarray(strOff + nameOff, end));
    if (name !== targetName) continue;
    const secOff = num(o + (wide ? 24 : 16));
    const secLen = num(o + (wide ? 32 : 20));
    if (secOff + secLen > elf.length) return null;
    return elf.subarray(secOff, secOff + secLen);
  }
  return null;
}

/** Parse DWARF `.debug_line` from an ELF image into sorted source-line entries. */
export function parseDwarfLines(elf: Uint8Array): SourceLine[] {
  const sec = findElfSection(elf, ".debug_line");
  if (!sec || !sec.length) return [];
  const lineStr = findElfSection(elf, ".debug_line_str") ?? findElfSection(elf, ".debug_str") ?? undefined;
  const out: SourceLine[] = [];
  let offset = 0;

  while (offset + 4 <= sec.length) {
    const hdr = new Reader(sec, offset, sec.length);
    const unitLen = hdr.u32();
    if (unitLen === 0 || unitLen === 0xffff_ffff) break; // DWARF64 or terminator
    const unitEnd = hdr.pos + unitLen;
    if (unitEnd > sec.length) break;
    const r = new Reader(sec, hdr.pos, unitEnd);

    const version = r.u16();
    if (version < 2 || version > 5) {
      offset = unitEnd;
      continue;
    }

    let addrSize = elf[4] === 2 ? 8 : 4;
    if (version >= 5) {
      addrSize = r.u8();
      r.u8(); // segment_selector_size
    }
    const headerLen = r.u32();
    const progStart = r.pos + headerLen;
    if (progStart > unitEnd) {
      offset = unitEnd;
      continue;
    }

    const minInstLen = Math.max(1, r.u8());
    const maxOpsPerInst = version >= 4 ? Math.max(1, r.u8()) : 1;
    const defaultIsStmt = r.u8() !== 0;
    const lineBase = r.i8();
    const lineRange = Math.max(1, r.u8());
    const opcodeBase = r.u8();
    const stdLengths: number[] = [0];
    for (let i = 1; i < opcodeBase; i++) stdLengths.push(r.u8());

    const files: string[] = [];

    if (version < 5) {
      const dirs: string[] = [""];
      while (r.pos < progStart) {
        const d = r.cstr();
        if (!d) break;
        dirs.push(d);
      }
      files.push(""); // DWARF v2-v4 file index is 1-based
      while (r.pos < progStart) {
        const name = r.cstr();
        if (!name) break;
        const dirIdx = r.uleb();
        r.uleb(); // mtime
        r.uleb(); // size
        const dir = dirs[dirIdx] ?? "";
        files.push(dir && !name.startsWith("/") ? `${dir}/${name}` : name);
      }
    } else {
      // DWARF v5 directories & file_names tables
      const dirFmtCount = r.u8();
      const dirFmts: [number, number][] = [];
      for (let i = 0; i < dirFmtCount; i++) dirFmts.push([r.uleb(), r.uleb()]);
      const dirCount = r.uleb();
      const dirs: string[] = [];
      for (let i = 0; i < dirCount; i++) {
        let path = "";
        for (const [content, form] of dirFmts) {
          const val = readFormValue(r, form, lineStr);
          if (content === 1 && typeof val === "string") path = val;
        }
        dirs.push(path);
      }
      const fileFmtCount = r.u8();
      const fileFmts: [number, number][] = [];
      for (let i = 0; i < fileFmtCount; i++) fileFmts.push([r.uleb(), r.uleb()]);
      const fileCount = r.uleb();
      for (let i = 0; i < fileCount; i++) {
        let name = "";
        let dirIdx = 0;
        for (const [content, form] of fileFmts) {
          const val = readFormValue(r, form, lineStr);
          if (content === 1 && typeof val === "string") name = val;
          else if (content === 2 && typeof val === "number") dirIdx = val;
        }
        const dir = dirs[dirIdx] ?? "";
        files.push(dir && name && !name.startsWith("/") ? `${dir}/${name}` : name);
      }
    }

    r.pos = progStart;

    let address = 0;
    let opIndex = 0;
    let fileIdx = version >= 5 ? 0 : 1;
    let line = 1;
    let isStmt = defaultIsStmt;

    const resetRegs = () => {
      address = 0;
      opIndex = 0;
      fileIdx = version >= 5 ? 0 : 1;
      line = 1;
      isStmt = defaultIsStmt;
    };

    const advanceOp = (opAdv: number) => {
      address += minInstLen * Math.floor((opIndex + opAdv) / maxOpsPerInst);
      opIndex = (opIndex + opAdv) % maxOpsPerInst;
    };

    const emit = (endSequence = false) => {
      const f = files[fileIdx] ?? "";
      if (f && line > 0) out.push({ file: f, line, address, isStmt, ...(endSequence ? { endSequence: true } : {}) });
    };

    while (r.pos < unitEnd) {
      const op = r.u8();
      if (op === 0) {
        const len = r.uleb();
        const extEnd = r.pos + len;
        if (len === 0 || extEnd > unitEnd) break;
        const sub = r.u8();
        if (sub === 1) {
          // DW_LNE_end_sequence
          emit(true);
          resetRegs();
        } else if (sub === 2) {
          // DW_LNE_set_address
          const rem = extEnd - r.pos;
          address = rem === 8 || addrSize === 8 ? r.u64() : rem === 2 ? r.u16() : r.u32();
          opIndex = 0;
        } else if (sub === 3) {
          // DW_LNE_define_file
          const name = r.cstr();
          r.uleb();
          r.uleb();
          r.uleb();
          files.push(name);
        }
        r.pos = extEnd;
      } else if (op < opcodeBase) {
        switch (op) {
          case 1: emit(); break; // DW_LNS_copy
          case 2: advanceOp(r.uleb()); break; // DW_LNS_advance_pc
          case 3: line += r.sleb(); break; // DW_LNS_advance_line
          case 4: fileIdx = r.uleb(); break; // DW_LNS_set_file
          case 5: r.uleb(); break; // DW_LNS_set_column
          case 6: isStmt = !isStmt; break; // DW_LNS_negate_stmt
          case 7: break; // DW_LNS_set_basic_block
          case 8: advanceOp(Math.floor((255 - opcodeBase) / lineRange)); break; // DW_LNS_const_add_pc
          case 9: address += r.u16(); opIndex = 0; break; // DW_LNS_fixed_advance_pc
          case 10: break; // DW_LNS_set_prologue_end
          case 11: break; // DW_LNS_set_epilogue_begin
          case 12: r.uleb(); break; // DW_LNS_set_isa
          default:
            for (let k = 0; k < (stdLengths[op] ?? 0); k++) r.uleb();
        }
      } else {
        const adj = op - opcodeBase;
        advanceOp(Math.floor(adj / lineRange));
        line += lineBase + (adj % lineRange);
        emit();
      }
    }

    offset = unitEnd;
  }

  out.sort((a, b) => a.address - b.address);
  return out;
}

function baseName(p: string): string {
  const clean = p.replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function fileMatches(dwarfFile: string, query: string): boolean {
  const a = dwarfFile.replace(/\\/g, "/");
  const b = query.replace(/\\/g, "/");
  if (a === b || a.endsWith(`/${b}`) || baseName(a) === baseName(b)) return true;
  // Arduino merged sketch (`sketch.ino.cpp` / `sketch.ino`)
  if (baseName(a) === `${baseName(b)}.cpp`) return true;
  return false;
}

/** Find the machine address for a source `(file, line)` breakpoint (exact line or nearest statement within +3 lines). */
export function addressForLine(lines: readonly SourceLine[], file: string, line: number): number | null {
  let best: SourceLine | null = null;
  for (const row of lines) {
    if (row.endSequence) continue;
    if (!fileMatches(row.file, file)) continue;
    if (row.line === line) {
      if (!best || (row.isStmt && !best.isStmt) || row.address < best.address) best = row;
    } else if (row.line > line && row.line <= line + 3) {
      if (!best || (best.line !== line && (row.line < best.line || (row.line === best.line && row.address < best.address)))) {
        best = row;
      }
    }
  }
  return best ? best.address : null;
}

/** Find the source line corresponding to a machine PC (ignoring Thumb bit 0 when needed). */
export function lineForAddress(lines: readonly SourceLine[], pc: number): SourceLine | null {
  if (!lines.length) return null;
  const target = pc >>> 0;
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].address <= target) lo = mid + 1;
    else hi = mid;
  }
  const idx = lo - 1;
  if (idx < 0) return null;
  const row = lines[idx];
  return row.endSequence ? null : row;
}

export type WatchFormat = "u8" | "i8" | "u16" | "i16" | "u32" | "i32" | "hex";

/** Format raw little-endian bytes read from guest memory for a watch expression. */
export function formatWatchValue(bytes: Uint8Array, format: WatchFormat): string {
  if (!bytes.length) return "?";
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  switch (format) {
    case "u8": return String(v.getUint8(0));
    case "i8": return String(v.getInt8(0));
    case "u16": return bytes.length >= 2 ? String(v.getUint16(0, true)) : "?";
    case "i16": return bytes.length >= 2 ? String(v.getInt16(0, true)) : "?";
    case "u32": return bytes.length >= 4 ? String(v.getUint32(0, true)) : "?";
    case "i32": return bytes.length >= 4 ? String(v.getInt32(0, true)) : "?";
    case "hex": {
      const n = Math.min(bytes.length, 4);
      let val = 0;
      for (let i = n - 1; i >= 0; i--) val = val * 256 + bytes[i];
      return `0x${val.toString(16).padStart(n * 2, "0")}`;
    }
  }
}

/** Byte width needed for a watch format. */
export function watchWidth(format: WatchFormat, symbolSize = 0): number {
  if (format === "u8" || format === "i8") return 1;
  if (format === "u16" || format === "i16") return 2;
  if (format === "u32" || format === "i32") return 4;
  return symbolSize === 1 || symbolSize === 2 || symbolSize === 4 ? symbolSize : 4;
}

/** Map an ELF symbol address to the guest readMemory address (AVR SRAM lives at 0x800000 in ELF). */
export function resolveWatchAddress(addr: number, chipFamily: string): number {
  if (chipFamily === "avr" && addr >= 0x800000 && addr < 0x810000) return addr - 0x800000;
  return addr >>> 0;
}
