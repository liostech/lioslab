// Byte layouts of the tables the engine exposes in WASM linear memory.
// These mirror the #[repr(C)] structs in crates/lio-core/src/lib.rs.
// If one side changes, bump ABI_VERSION on both.

export const ABI_VERSION = 6;

/** PinState: level u8, mode u8, pull u8, func u8, millivolts u16, fault u8, duty u8 */
export const PIN_SIZE = 8;
/** Event: cycle u64, kind u8, a u8, b u8, pad u8, data u32 */
export const EVENT_SIZE = 16;
/** Ring: head u32, cap u32, then cap events */
export const RING_HEADER = 8;

/** Mailbox field offsets. */
export const Mail = { Wake: 0, Dirty: 8, Watch: 20, Ext: 32, RxHead: 416, RxTail: 420, Rx: 424, RxCap: 1024 } as const;

export const Level = { Low: 0, High: 1, Z: 2 } as const;
export const Mode = { Input: 0, Output: 1, Alt: 2, Disabled: 3 } as const;
export const Pull = { None: 0, Up: 1, Down: 2 } as const;
export const Fault = { None: 0, Contention: 1, Overvoltage: 2 } as const;
export const Ext = { Low: 0, High: 1, PullDown: 2, PullUp: 3, Analog: 4, None: 0xff } as const;
export const EventKind = { Pin: 1, UartTx: 2, Fault: 3 } as const;
/** Region 0 is program memory and 1 is RAM on every chip. */
export const Region = { Flash: 0, Ram: 1, Rom: 2 } as const;
export const I2c = { Start: 0, Write: 1, Read: 2, Stop: 3 } as const;
/** Low byte of a `host_pin` state word: what the chip puts on the pad. */
export const Drive = { Low: 0, High: 1, None: 2, PullUp: 3, PullDown: 4 } as const;

export const Stop = { Budget: 0, Breakpoint: 1, Lockup: 2, Bkpt: 3, Reset: 4 } as const;
export type StopCode = (typeof Stop)[keyof typeof Stop];

export interface PinState {
  level: number;
  mode: number;
  pull: number;
  /** Raw function-select value; the meaning depends on the chip. */
  func: number;
  millivolts: number;
  fault: number;
  /** Duty cycle (0..255) of outputs too fast to report edge by edge. */
  duty: number;
}

export interface LioEvent {
  /** Virtual time of the event in CPU cycles. */
  cycle: number;
  kind: number;
  a: number;
  b: number;
  data: number;
}

export function decodePins(bytes: Uint8Array): PinState[] {
  return decodePinsInto(bytes, []);
}

/** Decode pin states in-place into an existing array (zero object allocations per 60fps frame). */
export function decodePinsInto(bytes: Uint8Array, out: PinState[]): PinState[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = Math.floor(bytes.byteLength / PIN_SIZE);
  for (let i = 0; i < count; i++) {
    const o = i * PIN_SIZE;
    const p = out[i];
    if (p) {
      p.level = view.getUint8(o);
      p.mode = view.getUint8(o + 1);
      p.pull = view.getUint8(o + 2);
      p.func = view.getUint8(o + 3);
      p.millivolts = view.getUint16(o + 4, true);
      p.fault = view.getUint8(o + 6);
      p.duty = view.getUint8(o + 7);
    } else {
      out.push({
        level: view.getUint8(o),
        mode: view.getUint8(o + 1),
        pull: view.getUint8(o + 2),
        func: view.getUint8(o + 3),
        millivolts: view.getUint16(o + 4, true),
        fault: view.getUint8(o + 6),
        duty: view.getUint8(o + 7),
      });
    }
  }
  if (out.length > count) out.length = count;
  return out;
}

export function decodeEvents(bytes: Uint8Array): LioEvent[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const events: LioEvent[] = [];
  for (let o = 0; o + EVENT_SIZE <= bytes.byteLength; o += EVENT_SIZE) {
    events.push({
      cycle: Number(view.getBigUint64(o, true)),
      kind: view.getUint8(o + 8),
      a: view.getUint8(o + 9),
      b: view.getUint8(o + 10),
      data: view.getUint32(o + 12, true),
    });
  }
  return events;
}
