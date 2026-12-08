// Thin, synchronous wrapper around the engine's C ABI. It has no dependency
// on workers or the DOM, so it runs the same in a worker, on the main thread,
// and in Node (which is how the tests use it).

import { SECTOR, type Card } from "./card.ts";
import type { ChipDef } from "./chips.ts";
import { detectEspFlashSize, parseFirmware, type Firmware } from "./firmware.ts";
import { NetOp } from "./net.ts";
import {
  ABI_VERSION, EVENT_SIZE, Ext, I2c, Mail, PIN_SIZE, RING_HEADER, Region,
  decodeEvents, decodePins,
  type LioEvent, type PinState, type StopCode,
} from "./layout.ts";

interface Exports {
  memory: WebAssembly.Memory;
  lio_abi_version(): number;
  lio_init(variant: number): void;
  lio_region_count(): number;
  lio_region_ptr(id: number): number;
  lio_region_len(id: number): number;
  lio_region_base(id: number): number;
  lio_set_flash_size?(bytes: number): number;
  lio_cam_buf?(): number;
  lio_cam_cap?(): number;
  lio_cam_commit?(len: number, fmt: number): void;
  lio_reset(): void;
  lio_run(maxCycles: number): number;
  lio_step(): number;
  lio_cycles(): number;
  lio_time_us(): number;
  lio_clock_hz(): number;
  lio_pin_count(): number;
  lio_pins_ptr(): number;
  lio_pin_high(pin: number): number;
  lio_pin_drive(pin: number): number;
  lio_vcc_mv(): number;
  lio_ring_ptr(): number;
  lio_mailbox_ptr(): number;
  lio_pin_ext(pin: number, level: number, millivolts: number): void;
  lio_reg(id: number): number;
  lio_reg_hi(id: number): number;
  lio_peek(addr: number): number;
  lio_bp_add(addr: number): number;
  lio_bp_clear(): void;
  lio_uart_rx(idx: number, byte: number): void;
  lio_stat(id: number): number;
  lio_spi_slave_xfer?(bus: number, mosi: number, bits: number): number;
  lio_i2c_slave_op?(bus: number, op: number, arg: number): number;
}

/**
 * What the engine calls while it runs. Handlers must not call the engine,
 * except for its mailbox methods (`mail*`).
 */
export interface EngineHost {
  pin(pin: number, state: number, cycle: number): void;
  wake(cycle: number): void;
  i2c(bus: number, op: number, data: number, cycle: number): number;
  spi(bus: number, mosi: number, bits: number, cycle: number): number;
  uart(uart: number, byte: number, cycle: number): void;
  audio?(op: number, bus: number, buf: Uint8Array): number;
}

const NO_HOST: EngineHost = {
  pin() {},
  wake() {},
  i2c: (_bus, op) => (op === I2c.Read ? 0xff : 0),
  spi: (_bus, _mosi, bits) => (bits >= 32 ? 0xffff_ffff : 2 ** bits - 1),
  uart() {},
};

export interface RegionInfo {
  /** Guest address the region is mapped at. */
  base: number;
  length: number;
}

export interface EngineStats {
  sleeping: boolean;
  lockedUp: boolean;
  faultPc: number;
  /** Accesses to peripherals the model does not implement yet. */
  unmodelledCount: number;
  unmodelledLast: number;
}

export interface LoadResult {
  format: Firmware["format"];
  bytes: number;
  symbols: Firmware["symbols"];
  lines?: Firmware["lines"];
  /** Active flash size in bytes (after auto-sizing for ESP binaries). */
  flashSize?: number;
  /** Why the program may not work. */
  note?: string;
}

export interface Screen {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface EngineFiles {
  /** Mask ROM image, for chips that need one. */
  rom?: Uint8Array;
  /** Boot loader blob for application-only images. */
  boot?: Uint8Array;
  /** Optional custom flash size in bytes (ESP32 family: 1/2/4/8/16 MB). */
  flashSize?: number;
}

function contains(data: Uint8Array, text: string): boolean {
  const want = new TextEncoder().encode(text);
  for (let i = data.indexOf(want[0]); i >= 0; i = data.indexOf(want[0], i + 1)) {
    if (want.every((b, k) => data[i + k] === b)) return true;
  }
  return false;
}

export class Engine {
  readonly chip: ChipDef;
  readonly pinCount: number;
  /** Cycles per second. Firmware may change it. */
  clockHz = 1;
  /** A moment whose cycle and time are known. */
  private fixCycle = 0;
  private fixUs = 0;
  readonly vcc: number;
  readonly regions: RegionInfo[];
  /** Attached parts. Replace before running. */
  host: EngineHost = NO_HOST;
  private card: Card | null = null;
  /** What the chip's radio is connected to. */
  bt: { handle(op: number, buf: Uint8Array): number } | null = null;
  net: { handle(op: number, port: number, buf: Uint8Array): number } | null = null;

  private readonly x: Exports;
  private readonly files: EngineFiles;
  private readonly regionPtr: number[] = [];
  private readonly pinTable: number;
  private readonly ring: number;
  private readonly ringCap: number;
  private readonly mail: DataView;
  private cursor = 0;
  private customFlashSize?: number;

  private constructor(x: Exports, chip: ChipDef, files: EngineFiles) {
    this.x = x;
    this.chip = chip;
    this.files = files;
    this.customFlashSize = files.flashSize;
    const abi = x.lio_abi_version();
    if (abi !== ABI_VERSION) {
      throw new Error(`engine ABI is v${abi}, SDK expects v${ABI_VERSION}; rebuild the wasm`);
    }
    x.lio_init(chip.variant);
    const initialFlash = files.flashSize ?? chip.flashSize;
    if (initialFlash && x.lio_set_flash_size) x.lio_set_flash_size(initialFlash);
    this.pinCount = x.lio_pin_count();
    this.clocked(0);
    this.vcc = x.lio_vcc_mv();
    this.regions = [];
    for (let id = 0; id < x.lio_region_count(); id++) {
      this.regionPtr.push(x.lio_region_ptr(id));
      this.regions.push({ base: x.lio_region_base(id) >>> 0, length: x.lio_region_len(id) });
    }
    this.pinTable = x.lio_pins_ptr();
    this.ring = x.lio_ring_ptr();
    this.ringCap = new DataView(x.memory.buffer).getUint32(this.ring + 4, true);
    this.mail = new DataView(x.memory.buffer, x.lio_mailbox_ptr());
    if (chip.romFile) {
      if (!files.rom) throw new Error(`${chip.name} needs its boot ROM image (${chip.romFile})`);
      this.regionView(Region.Rom).set(files.rom);
    }
  }

  static async instantiate(source: BufferSource | WebAssembly.Module, chip: ChipDef, files: EngineFiles = {}): Promise<Engine> {
    let engine: Engine | null = null;
    const host = () => engine?.host ?? NO_HOST;
    const imports = {
      env: {
        host_pin: (p: number, s: number, c: number) => host().pin(p, s, c),
        host_wake: (c: number) => host().wake(c),
        host_i2c: (b: number, o: number, d: number, c: number) => host().i2c(b, o, d, c),
        host_spi: (b: number, m: number, n: number, c: number) => host().spi(b, m >>> 0, n, c),
        host_uart: (u: number, b: number, c: number) => host().uart(u, b, c),
        host_block: (op: number, lba: number, ptr: number, count: number) => engine?.block(op, lba >>> 0, ptr >>> 0, count) ?? 0,
        host_bt: (op: number, ptr: number, len: number) => engine?.bt?.handle(op, new Uint8Array(engine.x.memory.buffer, ptr >>> 0, len)) ?? 0,
        host_net: (op: number, port: number, ptr: number, len: number) =>
          engine?.net?.handle(op, port, new Uint8Array(engine.x.memory.buffer, ptr >>> 0, len)) ?? 0,
        host_audio: (op: number, bus: number, ptr: number, len: number) =>
          engine ? (host().audio?.(op, bus, new Uint8Array(engine.x.memory.buffer, ptr >>> 0, len)) ?? 0) : 0,
      },
    };
    const instance =
      source instanceof WebAssembly.Module
        ? await WebAssembly.instantiate(source, imports)
        : (await WebAssembly.instantiate(source, imports)).instance;
    engine = new Engine(instance.exports as unknown as Exports, chip, files);
    return engine;
  }

  // ---- mailbox: safe to use from inside host calls ----

  /** Ask for `host.wake` at a cycle; `Infinity` cancels. */
  mailWake(cycle: number): void {
    if (cycle === Infinity) this.mail.setBigUint64(Mail.Wake, 0xffff_ffff_ffff_ffffn, true);
    else {
      this.mail.setUint32(Mail.Wake, cycle >>> 0, true);
      this.mail.setUint32(Mail.Wake + 4, Math.floor(cycle / 4294967296), true);
    }
  }

  mailWatch(pin: number, on: boolean): void {
    const o = Mail.Watch + (pin >> 5) * 4;
    const bit = 1 << (pin & 31);
    const v = this.mail.getUint32(o, true);
    this.mail.setUint32(o, on ? v | bit : v & ~bit, true);
  }

  /** Drive a pad from outside (`Ext.*`), from the engine's next instruction on. */
  mailExt(pin: number, level: number, millivolts: number): void {
    const o = Mail.Ext + pin * 4;
    this.mail.setUint8(o, level);
    this.mail.setUint16(o + 2, Math.max(0, Math.min(65535, Math.round(millivolts))), true);
    const d = Mail.Dirty + (pin >> 5) * 4;
    this.mail.setUint32(d, this.mail.getUint32(d, true) | (1 << (pin & 31)), true);
  }

  /** Queue a byte for a UART. Returns false when the queue is full. */
  mailUart(uart: number, byte: number): boolean {
    const head = this.mail.getUint32(Mail.RxHead, true);
    const tail = this.mail.getUint32(Mail.RxTail, true);
    if (((head - tail) >>> 0) >= Mail.RxCap) return false;
    this.mail.setUint16(Mail.Rx + (head % Mail.RxCap) * 2, (uart << 8) | byte, true);
    this.mail.setUint32(Mail.RxHead, (head + 1) >>> 0, true);
    return true;
  }

  /** What the chip puts on a pad right now, encoded as for `EngineHost.pin`. */
  pinDrive(pin: number): number {
    return this.x.lio_pin_drive(pin);
  }

  /** Cycles a pad has spent high since power-on. */
  pinHigh(pin: number): number {
    return this.x.lio_pin_high(pin);
  }

  /** Live view of a region. Valid until the next call into the engine grows memory (it never does today). */
  regionView(id: number): Uint8Array {
    return new Uint8Array(this.x.memory.buffer, this.regionPtr[id], this.regions[id].length);
  }

  /**
   * Set the emulated SPI flash size in bytes (ESP32 family supports 1/2/4/8/16 MB).
   * Returns the active flash size in bytes.
   */
  setFlashSize(bytes: number, persistCustom = true): number {
    if (persistCustom) this.customFlashSize = bytes;
    if (this.x.lio_set_flash_size) {
      const applied = this.x.lio_set_flash_size(bytes) >>> 0;
      if (this.regions[Region.Flash]) this.regions[Region.Flash].length = applied;
      return applied;
    }
    return this.regions[Region.Flash]?.length ?? 0;
  }

  /**
   * Push a live camera frame (JPEG bytes by default, fmt=0) into the WASM SoC camera
   * staging buffer (ESP32-S3 LCD_CAM). Passing `null` or empty reverts to built-in color bars.
   */
  setCameraFrame(data: Uint8Array | null, fmt = 0): void {
    if (!this.x.lio_cam_buf || !this.x.lio_cam_commit) return;
    if (!data || data.length === 0) {
      this.x.lio_cam_commit(0, 0);
      return;
    }
    const ptr = this.x.lio_cam_buf() >>> 0;
    const cap = this.x.lio_cam_cap?.() ?? 65536;
    if (!ptr || !cap) return;
    const n = Math.min(data.length, cap);
    new Uint8Array(this.x.memory.buffer, ptr, n).set(data.subarray(0, n));
    this.x.lio_cam_commit(n, fmt >>> 0);
  }

  /** Erase flash, write the image, and reset. */
  loadFirmware(image: Uint8Array): LoadResult {
    const fw = parseFirmware(image, this.chip);
    if (fw.format === "esp-app" && this.chip.bootFile) {
      if (!this.files.boot) throw new Error("application-only image: the chip's boot loader blob is missing; load a merged .bin");
      fw.segments.unshift({ address: 0, data: this.files.boot.subarray(0, 0x10000) });
    }
    if (this.chip.family === "esp" && this.x.lio_set_flash_size) {
      const detected = detectEspFlashSize(fw.segments, this.chip.flashBase);
      const want = Math.max(this.customFlashSize ?? this.chip.flashSize ?? 0, detected);
      if (want > 0) this.setFlashSize(want, false);
    }
    const write = (region: number, segs: Firmware["segments"], what: string) => {
      const view = this.regionView(region);
      for (const s of segs) {
        if (s.address < 0 || s.address + s.data.length > view.length) {
          throw new Error(`image does not fit: 0x${(s.address >>> 0).toString(16)}+${s.data.length} is outside ${this.chip.name}'s ${what} (${view.length} bytes)`);
        }
      }
      view.fill(this.chip.family === "bcm" ? 0 : 0xff);
      for (const s of segs) view.set(s.data, s.address);
    };
    write(Region.Flash, fw.segments, "flash");
    if (fw.eeprom.length) write(2, fw.eeprom, "EEPROM");
    this.reset();
    return {
      format: fw.format,
      bytes: fw.bytes,
      symbols: fw.symbols,
      lines: fw.lines,
      flashSize: this.regions[Region.Flash]?.length,
      note: this.note(fw),
    };
  }

  /** Something to know about an image before wondering why it does not work. */
  private note(fw: Firmware): string | undefined {
    if (this.chip.family !== "esp") return undefined;
    const has = (text: string) => fw.segments.some((s) => contains(s.data, text));
    // Only the stack's own start-up code carries this name.
    if (!has("esp_bt_controller_init") || has("lioslab_bt")) return undefined;
    return "This program uses Bluetooth but was built without lioslab's Bluetooth file. Compile it in the Sketch tab, or add firmware/lib/lioslab_bt.c.";
  }

  private block(op: number, lba: number, ptr: number, count: number): number {
    const card = this.card;
    if (!card) return 0;
    if (op === 0) return card.sectors;
    if (lba + count > card.sectors) return 0;
    const buf = new Uint8Array(this.x.memory.buffer, ptr, count * SECTOR);
    if (op === 1) card.read(lba, buf);
    else card.write(lba, buf);
    return count;
  }

  /** Put an SD card in the slot, or take it out, and restart from it. */
  insertCard(card: Card | null): void {
    this.card = card;
    this.reset();
  }

  reset(): void {
    this.x.lio_reset();
    this.clocked(0);
  }

  /** Run up to `cycles` of virtual time. A budget of 1 executes exactly one instruction. */
  run(cycles: number): StopCode {
    return this.clocked(this.x.lio_run(Math.max(1, Math.floor(cycles))) as StopCode);
  }

  /** Execute one instruction. If the CPU is asleep, time jumps to its next wake-up first. */
  step(): StopCode {
    return this.clocked(this.x.lio_step() as StopCode);
  }

  /** All there is to the engine's state, live. */
  memory(): Uint8Array {
    return new Uint8Array(this.x.memory.buffer);
  }

  /** `memory` was replaced by an earlier one. */
  restored(): void {
    this.clocked(0);
    this.cursor = new DataView(this.x.memory.buffer).getUint32(this.ring, true);
  }

  private clocked<T>(result: T): T {
    this.clockHz = this.x.lio_clock_hz();
    this.fixCycle = this.x.lio_cycles();
    this.fixUs = this.x.lio_time_us();
    return result;
  }

  /** Virtual time of a recent or coming cycle, in microseconds. */
  timeUs(cycle: number): number {
    return this.fixUs + ((cycle - this.fixCycle) / this.clockHz) * 1e6;
  }

  get cycles(): number {
    return this.x.lio_cycles();
  }

  /** Copy of the raw pin table (`pinCount * PIN_SIZE` bytes). */
  pinBytes(): Uint8Array {
    return new Uint8Array(this.x.memory.buffer, this.pinTable, this.pinCount * PIN_SIZE).slice();
  }

  pins(): PinState[] {
    return decodePins(this.pinBytes());
  }

  /** Drive a pad from outside, for use without a bench. `null` disconnects it. */
  setInput(pin: number, level: 0 | 1 | null): void {
    if (level === null) this.x.lio_pin_ext(pin, Ext.None, 0);
    else this.x.lio_pin_ext(pin, level ? Ext.High : Ext.Low, level ? this.vcc : 0);
  }

  /** Raw bytes of every event since the last drain, oldest first, plus how many were lost to overflow. */
  drainEventBytes(): { bytes: Uint8Array; dropped: number } {
    const mem = new Uint8Array(this.x.memory.buffer);
    const head = new DataView(this.x.memory.buffer).getUint32(this.ring, true);
    let count = (head - this.cursor) >>> 0;
    let dropped = 0;
    if (count > this.ringCap) {
      dropped = count - this.ringCap;
      this.cursor = (head - this.ringCap) >>> 0;
      count = this.ringCap;
    }
    const out = new Uint8Array(count * EVENT_SIZE);
    const events = this.ring + RING_HEADER;
    for (let i = 0; i < count; i++) {
      const slot = ((this.cursor + i) >>> 0) % this.ringCap;
      const src = events + slot * EVENT_SIZE;
      out.set(mem.subarray(src, src + EVENT_SIZE), i * EVENT_SIZE);
    }
    this.cursor = head;
    return { bytes: out, dropped };
  }

  /** What the chip shows on its display output, if it has one and it is on. */
  screen(): Screen | null {
    if (this.chip.family !== "bcm") return null;
    const addr = this.x.lio_stat(16) >>> 0;
    if (!addr) return null;
    const [width, height, pitch, depth, order] = [17, 18, 19, 20, 21].map((i) => this.x.lio_stat(i) >>> 0);
    const ram = this.regionView(Region.Ram);
    if (addr + pitch * height > ram.length) return null;
    const rgba = new Uint8Array(width * height * 4);
    const out = new Uint32Array(rgba.buffer);
    for (let y = 0, o = 0; y < height; y++) {
      const row = addr + y * pitch;
      if (depth === 32 && order === 0) {
        // Bytes in memory are blue, green, red.
        for (let i = row, end = row + width * 4; i < end; i += 4) out[o++] = 0xff00_0000 | (ram[i] << 16) | (ram[i + 1] << 8) | ram[i + 2];
      } else if (depth === 32) {
        for (let i = row, end = row + width * 4; i < end; i += 4) out[o++] = 0xff00_0000 | (ram[i + 2] << 16) | (ram[i + 1] << 8) | ram[i];
      } else if (depth === 24) {
        const [r, b] = order === 0 ? [2, 0] : [0, 2];
        for (let i = row, end = row + width * 3; i < end; i += 3) out[o++] = 0xff00_0000 | (ram[i + b] << 16) | (ram[i + 1] << 8) | ram[i + r];
      } else if (depth === 16) {
        for (let i = row, end = row + width * 2; i < end; i += 2) {
          const v = ram[i] | (ram[i + 1] << 8);
          out[o++] = 0xff00_0000 | ((v & 31) << 19) | ((v & 0x7e0) << 5) | ((v >> 11) << 3);
        }
      } else {
        for (let i = row; i < row + width; i++) out[o++] = 0xff00_0000 | (ram[i] * 0x10101);
      }
    }
    return { width, height, rgba };
  }

  drainEvents(): LioEvent[] {
    return decodeEvents(this.drainEventBytes().bytes);
  }

  /** Register values in `chip.regs` order. */
  regs(): BigUint64Array {
    const out = new BigUint64Array(this.chip.regs.length);
    for (let i = 0; i < out.length; i++) {
      const lo = this.x.lio_reg(i) >>> 0;
      out[i] = this.chip.wordBytes === 8 ? (BigInt(this.x.lio_reg_hi(i) >>> 0) << 32n) | BigInt(lo) : BigInt(lo);
    }
    return out;
  }

  /** Side-effect-free read of any guest address, peripheral registers included. */
  peek32(addr: number): number {
    return this.x.lio_peek(addr >>> 0) >>> 0;
  }

  /** Copy guest memory. RAM and flash are copied directly; anything else is peeked word by word. */
  readMemory(addr: number, length: number): Uint8Array {
    addr >>>= 0;
    for (let id = 0; id < this.regions.length; id++) {
      const { base, length: size } = this.regions[id];
      if (addr >= base && addr + length <= base + size) {
        return this.regionView(id).slice(addr - base, addr - base + length);
      }
    }
    const out = new Uint8Array(length);
    for (let i = 0; i < length; ) {
      const a = addr + i;
      const word = this.peek32(a & ~3);
      for (let k = a & 3; k < 4 && i < length; k++, i++) out[i] = (word >>> (k * 8)) & 0xff;
    }
    return out;
  }

  addBreakpoint(addr: number): boolean {
    // Function addresses on Cortex-M carry the Thumb bit.
    const thumb = this.chip.regs[16] === "xpsr";
    return this.x.lio_bp_add((thumb ? addr & ~1 : addr) >>> 0) !== 0;
  }

  clearBreakpoints(): void {
    this.x.lio_bp_clear();
  }

  /** Queue bytes for the firmware to receive on a UART. */
  uartReceive(index: number, data: Uint8Array): void {
    for (const byte of data) this.x.lio_uart_rx(index, byte);
  }

  /** Synchronous SPI slave exchange driven by a peer master. Returns 0xFFFF_FFFF if not in slave mode. */
  spiSlaveXfer(bus: number, mosi: number, bits: number): number {
    return this.x.lio_spi_slave_xfer ? (this.x.lio_spi_slave_xfer(bus, mosi, bits) >>> 0) : 0xffff_ffff;
  }

  /** Forward an external I2C master operation to this board's I2C peripheral in slave mode. */
  i2cSlaveOp(bus: number, op: number, arg: number): number {
    return this.x.lio_i2c_slave_op ? (this.x.lio_i2c_slave_op(bus, op, arg) >>> 0) : 0xffff_ffff;
  }

  stats(): EngineStats {
    return {
      sleeping: this.x.lio_stat(0) !== 0,
      lockedUp: this.x.lio_stat(1) !== 0,
      faultPc: this.x.lio_stat(2) >>> 0,
      unmodelledCount: this.x.lio_stat(3) >>> 0,
      unmodelledLast: this.x.lio_stat(4) >>> 0,
    };
  }
}
