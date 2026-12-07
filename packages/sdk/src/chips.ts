// What the SDK needs to know about each chip: which engine module runs it,
// its registers, how firmware is addressed, and which bus a pad belongs to.

export interface BusRole {
  kind: "i2c" | "spi" | "uart";
  bus: number;
  role: "sda" | "scl" | "clk" | "mosi" | "miso" | "cs" | "tx" | "rx";
}

export type BuiltInFamily = "rp2040" | "avr" | "esp" | "stm32" | "bcm";

/** Serializable chip metadata so custom CPUs can be sent to Web Workers. */
export interface ChipDescriptor {
  id: string;
  name: string;
  /** Engine module: `<engineFile>` or `<family>.wasm`. */
  family: BuiltInFamily | (string & {});
  /** Optional custom engine wasm filename under `engines/` (defaults to `${family}.wasm`). */
  engineFile?: string;
  variant: number;
  /** Register names; the index is the engine's register id. */
  regs: string[];
  pc: number;
  sp: number;
  /** Guest address that program images (HEX, ELF, UF2) use for the start of flash. */
  flashBase: number;
  /** Default SPI flash size in bytes (ESP32 family supports 1/2/4/8/16 MB dynamically). */
  flashSize?: number;
  /** Where raw binaries go, relative to the start of program memory. */
  binOffset: number;
  vcc: number;
  romFile?: string;
  /** Loader blob placed at the start of flash when only an application is given. */
  bootFile?: string;
  uf2Family?: number | readonly number[];
  /** Expected ELF e_machine number (e.g. 40 ARM, 83 AVR, 183 AArch64, 243 RISC-V, 94 Xtensa). */
  elfMachine?: number;
  /** Architecture identifier for GDB RSP (e.g. "avr", "arm", "riscv:rv32", "xtensa", "aarch64"). */
  gdbArch?: string;
  uarts: string[];
  /** Prefix used by `hydrateChip` when a custom chip is sent to a worker (default "P"). */
  padPrefix?: string;
  wordBytes: 4 | 8;
  /** True for user- or plugin-registered CPUs rather than built-ins. */
  custom?: boolean;
}

export interface ChipDef extends ChipDescriptor {
  /** Name of a pad. */
  pad(pin: number): string;
  /** Bus role of a pad, given its current function select. */
  bus(pin: number, func: number): BusRole | null;
  /** Pads feeding peripheral inputs, for chips with a routing matrix. */
  inputs?(peek: (addr: number) => number): [pad: number, role: BusRole][];
}

const ARM = ["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10", "r11", "r12", "sp", "lr", "pc", "xpsr", "primask", "msp", "psp", "control"];
const ARM_FPU = [...Array.from({ length: 32 }, (_, i) => `s${i}`), "fpscr"];
const XT = [...Array.from({ length: 16 }, (_, i) => `a${i}`), "pc", "ps", "sar", "exccause", "winbase"];
const RV = [
  "zero", "ra", "sp", "gp", "tp", "t0", "t1", "t2", "s0", "s1", "a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7",
  "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "t3", "t4", "t5", "t6",
  "pc", "mstatus", "mcause", "mepc", "mtvec",
];
const RV_FPU = [...Array.from({ length: 32 }, (_, i) => `f${i}`), "fcsr"];
const A64 = [...Array.from({ length: 31 }, (_, i) => `x${i}`), "sp", "pc", "pstate", "elr", "esr", "far", "pc core1", "pc core2", "pc core3"];
const AVR = [...Array.from({ length: 32 }, (_, i) => `r${i}`), "pc", "sp", "sreg"];
const both = (names: string[]) => [...names, ...names.map((n) => `${n}′`)];

const gp = (pin: number) => `GP${pin}`;
const gpio = (pin: number) => `GPIO${pin}`;
const role = (kind: BusRole["kind"], bus: number, r: BusRole["role"]): BusRole => ({ kind, bus, role: r });

/** GPIO-matrix output signal → role, for ESP chips. */
function signals(table: Record<number, BusRole>): (pin: number, func: number) => BusRole | null {
  return (_pin, func) => table[func] ?? null;
}

/** AVR pads: fixed, except that a USART in SPI mode (function 5) is another bus. */
function avrBus(table: Record<number, BusRole>, usarts: [tx: number, rx: number, xck: number][]): (pin: number, func: number) => BusRole | null {
  return (pin, func) => {
    if (func !== 5) return table[pin] ?? null;
    for (const [n, [tx, rx, xck]] of usarts.entries()) {
      if (pin === tx || pin === rx || pin === xck) return role("spi", 1 + n, pin === tx ? "mosi" : pin === rx ? "miso" : "clk");
    }
    return null;
  };
}

function avrPort(ports: string): (pin: number) => string {
  return (pin) => (pin >> 3 < ports.length ? `P${ports[pin >> 3]}${pin & 7}` : `ADC${pin - ports.length * 8 + 6}`);
}

function rp2040Bus(pin: number, func: number): BusRole | null {
  switch (func) {
    case 1:
      return role("spi", (pin >> 3) & 1, (["miso", "cs", "clk", "mosi"] as const)[pin & 3]);
    case 2:
      return (pin & 3) < 2 ? role("uart", ((pin + 4) >> 3) & 1, (pin & 3) === 0 ? "tx" : "rx") : null;
    case 3:
      return role("i2c", (pin >> 1) & 1, (pin & 1) === 0 ? "sda" : "scl");
  }
  return null;
}

/** STM32F1 function numbers name the peripheral kind; the pad tells which one. */
function stm32Bus(pin: number, func: number): BusRole | null {
  const at = (table: Record<number, BusRole>) => table[pin] ?? null;
  switch (func) {
    case 1:
      return at({
        9: role("uart", 0, "tx"), 10: role("uart", 0, "rx"), 22: role("uart", 0, "tx"), 23: role("uart", 0, "rx"),
        2: role("uart", 1, "tx"), 3: role("uart", 1, "rx"), 53: role("uart", 1, "tx"), 54: role("uart", 1, "rx"),
        26: role("uart", 2, "tx"), 27: role("uart", 2, "rx"), 42: role("uart", 2, "tx"), 43: role("uart", 2, "rx"),
      });
    case 2:
      return at({
        4: role("spi", 0, "cs"), 5: role("spi", 0, "clk"), 6: role("spi", 0, "miso"), 7: role("spi", 0, "mosi"),
        15: role("spi", 0, "cs"), 19: role("spi", 0, "clk"), 20: role("spi", 0, "miso"), 21: role("spi", 0, "mosi"),
        28: role("spi", 1, "cs"), 29: role("spi", 1, "clk"), 30: role("spi", 1, "miso"), 31: role("spi", 1, "mosi"),
      });
    case 3:
      return at({
        22: role("i2c", 0, "scl"), 23: role("i2c", 0, "sda"), 24: role("i2c", 0, "scl"), 25: role("i2c", 0, "sda"),
        26: role("i2c", 1, "scl"), 27: role("i2c", 1, "sda"),
      });
  }
  return null;
}

function bcmBus(pin: number, func: number): BusRole | null {
  if (func === 4) {
    if (pin < 4) return role("i2c", pin >> 1, pin & 1 ? "scl" : "sda");
    if (pin >= 7 && pin <= 11) return role("spi", 0, (["cs", "cs", "miso", "mosi", "clk"] as const)[pin - 7]);
  }
  if ((pin === 14 || pin === 15) && (func === 4 || func === 2)) return role("uart", func === 4 ? 0 : 1, pin === 14 ? "tx" : "rx");
  return null;
}

/** Reads the ESP input matrix: which pad feeds a signal, or the direct IO-mux pad. */
const espInputs = (gpioBase: number, selBit: number, table: [signal: number, direct: number, role: BusRole][]) =>
  (peek: (addr: number) => number): [pad: number, role: BusRole][] =>
    table.map(([signal, direct, r]) => {
      const v = peek(gpioBase + signal * 4);
      return [v & (1 << selBit) ? v & ((1 << (selBit - 1)) - 1) : direct, r];
    });

const list: ChipDef[] = [
  {
    id: "rp2040", name: "RP2040", family: "rp2040", variant: 0,
    regs: both(ARM), pc: 15, sp: 13,
    flashBase: 0x1000_0000, binOffset: 0, vcc: 3300,
    romFile: "rp2040.bin", uf2Family: 0xe48bff56,
    elfMachine: 40, gdbArch: "arm",
    uarts: ["UART0", "UART1", "USB"],
    pad: gp, bus: rp2040Bus, wordBytes: 4,
  },
  {
    id: "rp2350", name: "RP2350", family: "rp2040", variant: 1,
    regs: [...both(ARM), ...ARM_FPU], pc: 15, sp: 13,
    flashBase: 0x1000_0000, binOffset: 0, vcc: 3300,
    uf2Family: [0xe48bff59, 0xe48bff57, 0xe48bff56],
    elfMachine: 40, gdbArch: "arm",
    uarts: ["UART0", "UART1", "USB"],
    pad: gp, bus: rp2040Bus, wordBytes: 4,
  },
  {
    id: "atmega328p", name: "ATmega328P", family: "avr", variant: 0,
    regs: AVR, pc: 32, sp: 33,
    flashBase: 0, binOffset: 0, vcc: 5000,
    elfMachine: 83, gdbArch: "avr",
    uarts: ["USART0"],
    pad: avrPort("BCD"),
    bus: avrBus({
      2: role("spi", 0, "cs"), 3: role("spi", 0, "mosi"), 4: role("spi", 0, "miso"), 5: role("spi", 0, "clk"),
      12: role("i2c", 0, "sda"), 13: role("i2c", 0, "scl"),
      16: role("uart", 0, "rx"), 17: role("uart", 0, "tx"),
    }, [[17, 16, 20]]),
    wordBytes: 4,
  },
  {
    id: "atmega2560", name: "ATmega2560", family: "avr", variant: 1,
    regs: AVR, pc: 32, sp: 33,
    flashBase: 0, binOffset: 0, vcc: 5000,
    elfMachine: 83, gdbArch: "avr",
    uarts: ["USART0", "USART1", "USART2", "USART3"],
    pad: avrPort("ABCDEFGHJKL"),
    bus: avrBus({
      8: role("spi", 0, "cs"), 9: role("spi", 0, "clk"), 10: role("spi", 0, "mosi"), 11: role("spi", 0, "miso"),
      24: role("i2c", 0, "scl"), 25: role("i2c", 0, "sda"),
      32: role("uart", 0, "rx"), 33: role("uart", 0, "tx"),
      26: role("uart", 1, "rx"), 27: role("uart", 1, "tx"),
      56: role("uart", 2, "rx"), 57: role("uart", 2, "tx"),
      64: role("uart", 3, "rx"), 65: role("uart", 3, "tx"),
    }, [[33, 32, 34], [27, 26, 29], [57, 56, 58], [65, 64, 66]]),
    wordBytes: 4,
  },
  {
    id: "attiny85", name: "ATtiny85", family: "avr", variant: 2,
    regs: AVR, pc: 32, sp: 33,
    flashBase: 0, binOffset: 0, vcc: 5000,
    elfMachine: 83, gdbArch: "avr",
    uarts: [],
    pad: avrPort("B"),
    bus: avrBus({
      0: role("i2c", 0, "sda"), 2: role("i2c", 0, "scl"),
    }, []),
    wordBytes: 4,
  },
  {
    id: "esp32", name: "ESP32", family: "esp", variant: 0,
    regs: both(XT), pc: 16, sp: 1,
    flashBase: 0, flashSize: 4 << 20, binOffset: 0, vcc: 3300,
    romFile: "esp32.bin", bootFile: "esp32.bin",
    elfMachine: 94, gdbArch: "xtensa",
    uarts: ["UART0", "UART1", "UART2"],
    pad: gpio,
    bus: signals({
      8: role("spi", 0, "clk"), 9: role("spi", 0, "miso"), 10: role("spi", 0, "mosi"), 11: role("spi", 0, "cs"),
      63: role("spi", 1, "clk"), 64: role("spi", 1, "miso"), 65: role("spi", 1, "mosi"), 68: role("spi", 1, "cs"),
      29: role("i2c", 0, "scl"), 30: role("i2c", 0, "sda"), 95: role("i2c", 1, "scl"), 96: role("i2c", 1, "sda"),
      14: role("uart", 0, "tx"), 17: role("uart", 1, "tx"), 198: role("uart", 2, "tx"),
    }),
    inputs: espInputs(0x3ff44130, 7, [[14, 3, role("uart", 0, "rx")], [17, 9, role("uart", 1, "rx")], [198, 16, role("uart", 2, "rx")], [9, 12, role("spi", 0, "miso")], [64, 19, role("spi", 1, "miso")]]),
    wordBytes: 4,
  },
  {
    id: "esp32c3", name: "ESP32-C3", family: "esp", variant: 1,
    regs: RV, pc: 32, sp: 2,
    flashBase: 0, flashSize: 4 << 20, binOffset: 0, vcc: 3300,
    romFile: "esp32c3.bin", bootFile: "esp32c3.bin",
    elfMachine: 243, gdbArch: "riscv:rv32",
    uarts: ["UART0", "UART1", "", "USB"],
    pad: gpio,
    bus: signals({
      63: role("spi", 0, "clk"), 64: role("spi", 0, "miso"), 65: role("spi", 0, "mosi"), 68: role("spi", 0, "cs"),
      53: role("i2c", 0, "scl"), 54: role("i2c", 0, "sda"),
      6: role("uart", 0, "tx"), 9: role("uart", 1, "tx"),
    }),
    inputs: espInputs(0x60004154, 6, [[6, 20, role("uart", 0, "rx")], [9, 255, role("uart", 1, "rx")], [64, 2, role("spi", 0, "miso")]]),
    wordBytes: 4,
  },
  {
    id: "esp32s3", name: "ESP32-S3", family: "esp", variant: 2,
    regs: both(XT), pc: 16, sp: 1,
    flashBase: 0, flashSize: 8 << 20, binOffset: 0, vcc: 3300,
    romFile: "esp32s3.bin", bootFile: "esp32s3.bin",
    elfMachine: 94, gdbArch: "xtensa",
    uarts: ["UART0", "UART1", "UART2", "USB"],
    pad: gpio,
    bus: signals({
      101: role("spi", 0, "clk"), 102: role("spi", 0, "miso"), 103: role("spi", 0, "mosi"), 110: role("spi", 0, "cs"),
      66: role("spi", 1, "clk"), 67: role("spi", 1, "miso"), 68: role("spi", 1, "mosi"), 71: role("spi", 1, "cs"),
      89: role("i2c", 0, "scl"), 90: role("i2c", 0, "sda"), 91: role("i2c", 1, "scl"), 92: role("i2c", 1, "sda"),
      12: role("uart", 0, "tx"), 15: role("uart", 1, "tx"), 18: role("uart", 2, "tx"),
    }),
    inputs: espInputs(0x60004154, 7, [[12, 44, role("uart", 0, "rx")], [15, 18, role("uart", 1, "rx")], [18, 255, role("uart", 2, "rx")], [102, 13, role("spi", 0, "miso")], [67, 255, role("spi", 1, "miso")]]),
    wordBytes: 4,
  },
  {
    id: "esp32c6", name: "ESP32-C6", family: "esp", variant: 3,
    regs: RV, pc: 32, sp: 2,
    flashBase: 0x4200_0000, flashSize: 4 << 20, binOffset: 0, vcc: 3300,
    elfMachine: 243, gdbArch: "riscv:rv32",
    uarts: ["UART0", "UART1"],
    pad: gpio,
    bus: signals({
      63: role("spi", 0, "clk"), 64: role("spi", 0, "miso"), 65: role("spi", 0, "mosi"), 68: role("spi", 0, "cs"),
      53: role("i2c", 0, "scl"), 54: role("i2c", 0, "sda"),
      6: role("uart", 0, "tx"), 9: role("uart", 1, "tx"),
    }),
    inputs: espInputs(0x60091154, 6, [[6, 17, role("uart", 0, "rx")], [9, 255, role("uart", 1, "rx")], [64, 2, role("spi", 0, "miso")]]),
    wordBytes: 4,
  },
  {
    id: "esp32h2", name: "ESP32-H2", family: "esp", variant: 4,
    regs: RV, pc: 32, sp: 2,
    flashBase: 0x4200_0000, flashSize: 4 << 20, binOffset: 0, vcc: 3300,
    elfMachine: 243, gdbArch: "riscv:rv32",
    uarts: ["UART0", "UART1"],
    pad: gpio,
    bus: signals({
      63: role("spi", 0, "clk"), 64: role("spi", 0, "miso"), 65: role("spi", 0, "mosi"), 68: role("spi", 0, "cs"),
      45: role("i2c", 0, "scl"), 46: role("i2c", 0, "sda"),
      47: role("i2c", 1, "scl"), 48: role("i2c", 1, "sda"),
      6: role("uart", 0, "tx"), 9: role("uart", 1, "tx"),
    }),
    inputs: espInputs(0x60091154, 6, [[6, 23, role("uart", 0, "rx")], [9, 255, role("uart", 1, "rx")], [64, 0, role("spi", 0, "miso")]]),
    wordBytes: 4,
  },
  {
    id: "esp32p4", name: "ESP32-P4", family: "esp", variant: 5,
    regs: [...both(RV), ...RV_FPU], pc: 32, sp: 2,
    flashBase: 0x4000_0000, flashSize: 16 << 20, binOffset: 0, vcc: 3300,
    elfMachine: 243, gdbArch: "riscv:rv32",
    uarts: ["UART0", "UART1"],
    pad: gpio,
    bus: signals({
      53: role("spi", 0, "clk"), 54: role("spi", 0, "miso"), 55: role("spi", 0, "mosi"), 58: role("spi", 0, "cs"),
      68: role("i2c", 0, "scl"), 69: role("i2c", 0, "sda"),
      70: role("i2c", 1, "scl"), 71: role("i2c", 1, "sda"),
      6: role("uart", 0, "tx"), 9: role("uart", 1, "tx"),
    }),
    inputs: espInputs(0x500E0154, 7, [[6, 38, role("uart", 0, "rx")], [9, 255, role("uart", 1, "rx")], [54, 255, role("spi", 0, "miso")]]),
    wordBytes: 4,
  },
  {
    id: "stm32f103", name: "STM32F103", family: "stm32", variant: 0,
    regs: ARM, pc: 15, sp: 13,
    flashBase: 0x0800_0000, binOffset: 0, vcc: 3300,
    elfMachine: 40, gdbArch: "arm",
    uarts: ["USART1", "USART2", "USART3", "USB"],
    pad: (pin) => `P${"ABCD"[pin >> 4]}${pin & 15}`, bus: stm32Bus, wordBytes: 4,
  },
  {
    id: "stm32f411", name: "STM32F411", family: "stm32", variant: 1,
    regs: [...ARM, ...ARM_FPU], pc: 15, sp: 13,
    flashBase: 0x0800_0000, binOffset: 0, vcc: 3300,
    elfMachine: 40, gdbArch: "arm",
    uarts: ["USART1", "USART2", "USART6", "USB"],
    pad: (pin) => `P${"ABCD"[pin >> 4]}${pin & 15}`, bus: stm32Bus, wordBytes: 4,
  },
  {
    id: "bcm2837", name: "BCM2837", family: "bcm", variant: 0,
    regs: A64, pc: 32, sp: 31,
    flashBase: 0x80000, binOffset: 0, vcc: 3300,
    elfMachine: 183, gdbArch: "aarch64",
    uarts: ["UART0 (PL011)", "UART1 (mini)"],
    pad: (pin) => (pin === 54 ? "ACT" : `GPIO${pin}`), bus: bcmBus, wordBytes: 8,
  },
  {
    id: "nrf52833", name: "nRF52833", family: "nrf52", variant: 0,
    regs: [...ARM, ...ARM_FPU], pc: 15, sp: 13,
    flashBase: 0, binOffset: 0, vcc: 3300,
    elfMachine: 40, gdbArch: "arm",
    uarts: ["UARTE0"],
    pad: (pin) => (pin < 32 ? `P0.${pin}` : `P1.${pin - 32}`),
    bus: (_pin, func) => {
      if (func === 1) return role("uart", 0, "tx");
      if (func === 2) return role("uart", 0, "rx");
      if (func === 10) return role("i2c", 0, "scl");
      if (func === 11) return role("i2c", 0, "sda");
      if (func === 12) return role("i2c", 1, "scl");
      if (func === 13) return role("i2c", 1, "sda");
      if (func === 20) return role("spi", 0, "clk");
      if (func === 21) return role("spi", 0, "mosi");
      if (func === 22) return role("spi", 0, "miso");
      return null;
    },
    wordBytes: 4,
  },
];

const BUILTIN_CHIPS = new Set(list.map((c) => c.id));

export const CHIP_LIST: ChipDef[] = [...list];
export const CHIPS: Record<string, ChipDef> = Object.fromEntries(list.map((c) => [c.id, c]));

/** Register a custom or plugin CPU definition at runtime. Built-ins cannot be overwritten. */
export function registerChip(def: ChipDef): void {
  if (!def.id || !/^[a-z0-9][a-z0-9_-]*$/i.test(def.id)) {
    throw new Error(`invalid chip id "${def.id}"`);
  }
  if (BUILTIN_CHIPS.has(def.id)) {
    throw new Error(`cannot overwrite built-in chip "${def.id}"`);
  }
  if (!def.regs.length || def.pc < 0 || def.pc >= def.regs.length) {
    throw new Error(`chip "${def.id}" must declare registers with a valid pc index`);
  }
  const entry: ChipDef = { ...def, custom: true };
  CHIPS[entry.id] = entry;
  const idx = CHIP_LIST.findIndex((c) => c.id === entry.id);
  if (idx >= 0) CHIP_LIST[idx] = entry;
  else CHIP_LIST.push(entry);
}

/** Remove a previously registered custom CPU. Returns false for built-in or unknown ids. */
export function unregisterChip(id: string): boolean {
  if (BUILTIN_CHIPS.has(id) || !(id in CHIPS)) return false;
  delete CHIPS[id];
  const idx = CHIP_LIST.findIndex((c) => c.id === id);
  if (idx >= 0) CHIP_LIST.splice(idx, 1);
  return true;
}

/** Extract the structured-cloneable fields of a ChipDef for passing into a Web Worker. */
export function serializeChip(def: ChipDef): ChipDescriptor {
  const { pad: _pad, bus: _bus, inputs: _inputs, ...desc } = def;
  return { ...desc, regs: [...def.regs], uarts: [...def.uarts] };
}

/** Reconstruct a usable ChipDef inside a worker from a ChipDescriptor. */
export function hydrateChip(desc: ChipDescriptor): ChipDef {
  const prefix = desc.padPrefix ?? "P";
  return {
    ...desc,
    pad: (pin: number) => `${prefix}${pin}`,
    bus: () => null,
  };
}
