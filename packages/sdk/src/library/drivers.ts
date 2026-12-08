// Port expanders, logic, motor drivers and memory cards.

import type { PartApi, PartDef } from "../parts.ts";
import { look } from "./looks.ts";
import { regDevice } from "./helpers.ts";
import { blankCard, cardOf, filesOf, type CardFile } from "./fat.ts";

const P8 = ["P0", "P1", "P2", "P3", "P4", "P5", "P6", "P7"];

const GATES: Record<string, (a: number, b: number) => number> = {
  AND: (a, b) => a & b, OR: (a, b) => a | b, NAND: (a, b) => 1 - (a & b), NOR: (a, b) => 1 - (a | b), XOR: (a, b) => a ^ b, XNOR: (a, b) => 1 - (a ^ b), NOT: (a) => 1 - a, BUFFER: (a) => a,
};

/** Both halves of a bridge follow their inputs while enabled, in proportion to a pulse train. */
function bridge(part: PartApi, enable: string | null, ins: string[], outs: string[], supply: string, drop: number): void {
  // Deadband cache avoids triggering full analog MNA solves on every 976 Hz PWM edge when averaged duty is steady.
  let lastMv: (number | null)[] = outs.map(() => null);
  part.keep(() => [lastMv.slice()], (v) => { lastMv = v[0].slice(); });
  const update = () => {
    const powered = part.powered(3000);
    const vs = Math.max(0, part.pin(supply).mv() - drop);
    const en = enable === null ? 1 : part.pin(enable).duty();
    const active = powered && en > 0.01;
    ins.forEach((n, i) => {
      const o = part.pin(outs[i]);
      if (active) {
        const mv = Math.round(vs * part.pin(n).duty() * en);
        const prev = lastMv[i];
        if (prev === null || Math.abs(mv - prev) >= 15) {
          lastMv[i] = mv;
          o.analog(mv, 2, 2000);
        }
      } else if (lastMv[i] !== null) {
        lastMv[i] = null;
        o.release();
      }
    });
  };
  for (const n of [...ins, supply, ...(enable === null ? [] : [enable])]) part.pin(n).onVoltage(update);
  part.onPower(update);
}

// Virtual shared air/bus mediums so multiple LoRa, nRF24L01, or MCP2515 parts on the bench or across boards exchange packets live.
interface LoraNode { freq: () => number; receive: (payload: Uint8Array) => void; }
interface NrfNode { channel: () => number; rxAddr: () => string; listening: () => boolean; receive: (payload: Uint8Array) => void; }
interface CanNode { channel: () => number; receive: (id: number, data: Uint8Array) => void; }

const LORA_AIR = new Set<LoraNode>();
const NRF_AIR = new Set<NrfNode>();
const CAN_BUS = new Set<CanNode>();

function setupSdCard(part: PartApi): void {
  const card = blankCard(part.prop<string>("file") || "HELLO.TXT", part.prop<string>("text") || "Hello from the card");
  let cmd: number[] = [];
  let out: number[] = [];
  let idle = true;
  let app = false;
  let stream = -1;
  /** Receiving blocks: where to, what came so far; -1 at rest. */
  let writeAt = -1;
  let block: number[] | null = null;
  let many = false;
  let busyUntil = 0;
  part.keep(() => [card, cmd, out, idle, app, stream, writeAt, block, many, busyUntil], (v) => ([, cmd, out, idle, app, stream, writeAt, block, many, busyUntil] = v));
  const size = card.count;
  // A folder of the computer: its files come in, and what is written goes back once writing has stopped.
  let sent = 0;
  let lastWrite = 0;
  part.keep(() => [sent, lastWrite], (v) => ([sent, lastWrite] = v));
  part.onData((d) => {
    const files = (d as { files?: CardFile[] } | null)?.files;
    if (!Array.isArray(files)) return;
    card.load(cardOf(files.filter((f) => typeof f?.name === "string" && f.data instanceof Uint8Array)));
    [cmd, out, idle, app, stream, writeAt, block, many, busyUntil, sent] = [[], [], true, false, -1, -1, null, false, 0, 0];
  });
  // For tests: the names on the card, and each file's text (its first 4000 characters).
  const states = (files: CardFile[]) => {
    part.state("files", files.map((f) => f.name).join(","));
    for (const f of files) part.state(`file:${f.name}`, new TextDecoder().decode(f.data.subarray(0, 4000)));
  };
  states(filesOf(card));
  part.every(250_000, () => {
    if (card.writes === sent || part.now() - lastWrite < 200_000) return;
    sent = card.writes;
    const files = filesOf(card);
    part.send({ files });
    states(files);
  });
  const crc16 = (d: ArrayLike<number>): number[] => {
    let c = 0;
    for (let i = 0; i < d.length; i++) {
      c ^= d[i] << 8;
      for (let k = 0; k < 8; k++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
    }
    return [c >> 8, c & 255];
  };
  const packet = (d: ArrayLike<number>) => [0xff, 0xfe, ...Array.from(d), ...crc16(d)];
  const run = (c: number, arg: number): number[] => {
    const r1 = idle ? 1 : 0;
    const isApp = app;
    app = false;
    if (c === 12) {
      stream = -1;
      out = [];
      return [0xff, r1];
    }
    if (c === 0) {
      [idle, stream, writeAt, block] = [true, -1, -1, null];
      return [1];
    }
    if (c === 8) return [r1, 0, 0, 1, arg & 255];
    if (c === 55) {
      app = true;
      return [r1];
    }
    if (isApp && c === 41) {
      idle = false;
      return [0];
    }
    if (isApp && c === 13) return [r1, 0, ...packet(new Uint8Array(64))];
    if (isApp && c === 51) return [r1, ...packet([2, 0x35, 0x80, 0, 0, 0, 0, 0])];
    if (c === 58) return [r1, idle ? 0x40 : 0xc0, 0xff, 0x80, 0];
    if (c === 59 || c === 16 || (isApp && (c === 23 || c === 42))) return [r1];
    if (c === 13) return [r1, 0];
    if (c === 9) {
      const n = size / 1024 - 1;
      return [r1, ...packet([0x40, 0x0e, 0, 0x32, 0x5b, 0x59, 0, (n >> 16) & 63, (n >> 8) & 255, n & 255, 0x7f, 0x80, 0x0a, 0x40, 0, 1])];
    }
    if (c === 10) return [r1, ...packet([1, 0x4c, 0x49, 0x4c, 0x49, 0x4f, 0x53, 0x44, 0x10, 0, 0, 0, 1, 1, 0xa1, 1])];
    if (idle || (arg >= size && [17, 18, 24, 25].includes(c))) return [idle ? 5 : 0x40];
    if (c === 17) return [0, ...packet(card.read(arg))];
    if (c === 18) {
      stream = arg + 1;
      return [0, ...packet(card.read(arg))];
    }
    if (c === 24 || c === 25) {
      [writeAt, many, block] = [arg, c === 25, null];
      return [0];
    }
    return [4];
  };
  const next = () => {
    if (!out.length && stream >= 0 && stream < size) out.push(...packet(card.read(stream++)));
    return out.length ? out[0] : part.now() < busyUntil ? 0 : 0xff;
  };
  part.spi({
    clk: "SCK", mosi: "MOSI", miso: "MISO", cs: "CS",
    onSelect: (on) => {
      if (!on) cmd = [];
      part.show("led", "fill", on ? "#f33" : "#311");
    },
    onByte: (b) => {
      const reply = next();
      out.shift();
      if (block) {
        block.push(b);
        if (block.length === 514) {
          card.write(writeAt, Uint8Array.from(block.slice(0, 512)));
          lastWrite = part.now();
          block = null;
          if (many) writeAt++;
          else writeAt = -1;
          out = [0xe5];
          busyUntil = part.now() + 300;
        }
        return reply;
      }
      if (writeAt >= 0 && !cmd.length) {
        if (b === (many ? 0xfc : 0xfe)) {
          block = [];
          return reply;
        }
        if (many && b === 0xfd) {
          writeAt = -1;
          busyUntil = part.now() + 300;
          return reply;
        }
      }
      if (cmd.length || (b & 0xc0) === 0x40) {
        cmd.push(b);
        if (cmd.length === 6) {
          const arg = ((cmd[1] << 24) | (cmd[2] << 16) | (cmd[3] << 8) | cmd[4]) >>> 0;
          const c = cmd[0] & 63;
          cmd = [];
          const r = run(c, arg);
          out = [0xff, ...r];
        }
      }
      return reply;
    },
    reply: next,
  });
}

export const drivers: PartDef[] = [
  {
    type: "l298n", name: "Motor driver (L298N)", category: "Output", ...look("l298n"),
    description: "Two H-bridges. Motor supply at VS; the bridge takes 1.8 V of it. ENA and ENB have jumpers: unconnected means on.",
    setup(part) {
      for (const [en, a] of [["ENA", 1], ["ENB", 3]] as const) {
        bridge(part, part.pin(en).connected ? en : null, [`IN${a}`, `IN${a + 1}`], [`OUT${a}`, `OUT${a + 1}`], "VS", 1800);
      }
    },
  },
  {
    type: "drv8833", name: "Motor driver (DRV8833)", category: "Output", ...look("drv8833"),
    description: "Two H-bridges for 2.7 to 10.8 V motors.",
    setup(part) {
      for (const a of [1, 3]) bridge(part, null, [`IN${a}`, `IN${a + 1}`], [`OUT${a}`, `OUT${a + 1}`], "VCC", 0);
    },
  },
  {
    type: "a4988", name: "Stepper NEMA 17 + A4988", category: "Output", ...look("a4988"),
    description: "200 steps a turn. EN low or unconnected turns it on; MS1..MS3 choose microsteps.",
    setup(part) {
      let pos = 0; // in sixteenths of a step
      part.keep(() => [pos], (v) => ([pos] = v));
      const on = (n: string, unconnected: 0 | 1) => (part.pin(n).floating ? unconnected : part.pin(n).read());
      part.pin("STEP").onEdge((l) => {
        if (!l || !part.powered(3000) || on("EN", 0) || !on("RST", 1) || !on("SLP", 1)) return;
        const ms = on("MS1", 0) | (on("MS2", 0) << 1) | (on("MS3", 0) << 2);
        const size = [16, 8, 4, 2, 2, 2, 2, 1][ms];
        pos += on("DIR", 0) ? size : -size;
      });
      part.onFrame(() => {
        part.show("shaft", "transform", `rotate(${(((pos * 360) / 3200) % 360).toFixed(1)} 50 35)`);
        // Whole steps, 200 a turn, and the angle with whole turns counted.
        part.state("steps", pos / 16);
        part.state("angle", Math.round(((pos * 360) / 3200) * 10) / 10);
      });
    },
  },
  {
    type: "pca9685", name: "16-channel PWM (PCA9685)", category: "Output", ...look("pca9685"),
    description: "Up to 200 Hz the outputs pulse, for servos; above, they show the average voltage. Each channel has its own V+ and GND pins, joined to V+ and GND of the board, so sixteen servos plug in.",
    setup(part) {
      for (let i = 0; i < 16; i++) {
        part.switch("V+", `V+${i}`, true);
        part.switch("GND", `GND${i}`, true);
      }
      const regs = new Uint8Array(256);
      const timers: { cancel(): void }[] = [];
      part.keep(() => [regs, timers], () => {});
      regs[0] = 0x11;
      regs[1] = 0x04;
      regs[0xfe] = 0x1e;
      for (let i = 0; i < 16; i++) regs[9 + i * 4] = 0x10;
      const out = Array.from({ length: 16 }, (_, i) => part.pin(`CH${i}`));
      const period = () => ((regs[0xfe] + 1) * 4096) / 25;
      const channel = (i: number): void => {
        timers[i]?.cancel();
        const r = 6 + i * 4;
        const [on, off] = [regs[r] | ((regs[r + 1] & 31) << 8), regs[r + 2] | ((regs[r + 3] & 31) << 8)];
        // For tests: the share of each period the channel is high, and the pulse in µs.
        const dark = !part.powered(2300) || regs[0] & 0x10 || (part.pin("OE").connected && part.pin("OE").read()) || off & 0x1000;
        const duty = dark ? 0 : on & 0x1000 ? 1 : ((off - on) & 0xfff) / 4096;
        part.state(`ch${i}`, Math.round(duty * 1000) / 1000);
        part.state(`us${i}`, Math.round(duty * period()));
        part.state("hz", Math.round(1e6 / period()));
        if (!part.powered(2300) || regs[0] & 0x10 || (part.pin("OE").connected && part.pin("OE").read())) return out[i].drive(0);
        if (off & 0x1000) return out[i].drive(0);
        if (on & 0x1000) return out[i].drive(1);
        const width = (off - on) & 0xfff;
        const us = period();
        if (us < 5000) return out[i].analog((part.pin("VCC").mv() * width) / 4096, 100);
        if (!width) return out[i].drive(0);
        const now = part.now();
        const start = us - (now % us) + (on * us) / 4096;
        const rise = () => {
          out[i].drive(1);
          timers[i] = part.after((width * us) / 4096, () => {
            out[i].drive(0);
            timers[i] = part.after(((4096 - width) * us) / 4096, rise);
          });
        };
        timers[i] = part.after(start % us, rise);
      };
      const all = () => {
        for (let i = 0; i < 16; i++) channel(i);
      };
      // Four registers make one change.
      let first = true;
      let ptr = 0;
      part.keep(() => [first, ptr], (v) => ([first, ptr] = v));
      part.i2c({
        sda: "SDA", scl: "SCL",
        address: () => [0x40 + [0, 1, 2, 3, 4, 5].reduce((a, i) => a | (part.pin(`A${i}`).read() << i), 0), ...(regs[0] & 1 ? [0x70] : [])],
        onStart: (read) => {
          if (!read) first = true;
        },
        onWrite: (b) => {
          if (first) {
            first = false;
            ptr = b;
            return;
          }
          const r = ptr;
          if (regs[0] & 0x20) ptr = (ptr + 1) & 255;
          if (r === 0xfe && !(regs[0] & 0x10)) return;
          regs[r] = b;
          if (r >= 0xfa && r <= 0xfd) {
            for (let i = 0; i < 16; i++) regs[6 + i * 4 + r - 0xfa] = b;
            if (r === 0xfd) all();
          } else if (r >= 6 && r < 70) {
            if ((r - 6) % 4 === 3) channel((r - 6) >> 2);
          } else if (r === 0 || r === 0xfe) all();
        },
        onRead: () => {
          const v = regs[ptr];
          if (regs[0] & 0x20) ptr = (ptr + 1) & 255;
          return v;
        },
      });
      part.onPower(all);
      part.pin("OE").onEdge(all);
    },
  },
  {
    type: "mcp23017", name: "Port expander (MCP23017)", category: "Logic", ...look("mcp23017"),
    setup(part) {
      const regs = new Uint8Array(22);
      part.keep(() => [regs], () => {});
      const pins = [0, 1].map((p) => Array.from({ length: 8 }, (_, i) => part.pin(`P${"AB"[p]}${i}`)));
      const last = [0, 0];
      part.keep(() => [last], () => {});
      const input = (p: number) => pins[p].reduce((v, x, i) => v | (x.read() << i), 0);
      const irq = () => {
        const active = [regs[0x0e] !== 0, regs[0x0f] !== 0];
        const mirror = (regs[0x0a] & 0x40) !== 0;
        for (const p of [0, 1]) {
          const on = active[p] || (mirror && active[1 - p]);
          const o = part.pin(p ? "INTB" : "INTA");
          if (regs[0x0a] & 4 && !on) o.release();
          else o.drive(on === ((regs[0x0a] & 2) !== 0));
        }
      };
      const apply = () => {
        for (const p of [0, 1]) {
          pins[p].forEach((x, i) => {
            const on = part.powered(2000);
            if (on && !((regs[p] >> i) & 1)) x.drive((regs[0x14 + p] >> i) & 1);
            else x.release();
            x.pull(on && (regs[0x0c + p] >> i) & 1 ? "up" : null, 100000);
          });
        }
        irq();
      };
      const reset = () => {
        regs.fill(0);
        regs[0] = regs[1] = 0xff;
        apply();
      };
      const look = (p: number) => {
        const now = input(p);
        const diff = (regs[8 + p] & now ^ (regs[8 + p] & regs[6 + p])) | (~regs[8 + p] & (now ^ last[p]));
        last[p] = now;
        const hit = diff & regs[4 + p] & regs[p];
        if (hit && !regs[0x0e + p]) {
          regs[0x0e + p] = hit;
          regs[0x10 + p] = now;
        }
        irq();
      };
      for (const p of [0, 1]) for (const x of pins[p]) x.onEdge(() => look(p));
      regDevice(part, () => [0x20 + part.pin("A0").read() + part.pin("A1").read() * 2 + part.pin("A2").read() * 4], (r) => {
        const p = r & 1;
        if (r === 0x12 || r === 0x13) {
          regs[0x0e + p] = 0;
          irq();
          return input(p) ^ regs[2 + p];
        }
        if (r === 0x10 || r === 0x11) {
          regs[0x0e + p] = 0;
          irq();
        }
        return r === 0x0b ? regs[0x0a] : regs[r];
      }, (r, v) => {
        if (r === 0x12 || r === 0x13) regs[r + 2] = v;
        else if (r === 0x0b) regs[0x0a] = v;
        else if (r < 0x0e || r > 0x11) regs[r] = v;
        apply();
        for (const p of [0, 1]) last[p] = input(p);
      }, 22);
      part.pin("RST").onEdge((l) => l || reset());
      part.onPower(reset);
    },
  },
  {
    type: "pcf8574", name: "Port expander (PCF8574)", category: "Logic", ...look("pcf8574"),
    setup(part) {
      const pins = P8.map((n) => part.pin(n));
      const int = part.pin("INT");
      let port = 0xff;
      let seen = 0xff;
      part.keep(() => [port, seen], (v) => ([port, seen] = v));
      const input = () => pins.reduce((v, x, i) => v | (x.read() << i), 0);
      const apply = () => pins.forEach((x, i) => {
        const on = part.powered(2300);
        // High is a weak current source, so a pin can be an input at any time.
        if (on && !((port >> i) & 1)) x.drive(0);
        else x.release();
        x.pull(on && (port >> i) & 1 ? "up" : null, 40000);
      });
      for (const x of pins) x.onEdge(() => (input() !== seen && part.powered(2300) ? int.drive(0) : int.release()));
      const done = () => {
        seen = input();
        int.release();
      };
      part.i2c({
        sda: "SDA", scl: "SCL", address: () => [0x20 + part.pin("A0").read() + part.pin("A1").read() * 2 + part.pin("A2").read() * 4],
        onWrite: (b) => {
          port = b;
          apply();
          done();
        },
        onRead: () => {
          done();
          return seen;
        },
      });
      part.onPower(() => {
        port = 0xff;
        apply();
        done();
      });
    },
  },
  {
    type: "74hc165", name: "Shift register, inputs (74HC165)", category: "Logic", ...look("74hc165"),
    setup(part) {
      const inputs = Array.from({ length: 8 }, (_, i) => part.pin(`D${i}`));
      const pl = part.pin("PL");
      let v = 0;
      let edge = -1;
      part.keep(() => [v, edge], (x) => ([v, edge] = x));
      const show = () => {
        part.pin("Q7").drive(v >> 7);
        part.pin("Q7N").drive(1 - (v >> 7));
      };
      const load = () => {
        if (pl.read()) return;
        v = inputs.reduce((s, p, i) => s | (p.read() << i), 0);
        show();
      };
      pl.onEdge(load);
      for (const p of inputs) p.onEdge(load);
      part.pin("CP").onEdge((l) => {
        edge = part.now();
        if (!l || !pl.read() || part.pin("CE").read()) return;
        v = ((v << 1) | part.pin("DS").read()) & 255;
        show();
      });
      // The SPI peripheral does not move pads; edges were dealt with above.
      part.spi({
        clk: "CP", miso: "Q7",
        onByte: () => {
          if (edge === part.now()) return 0xff;
          const r = v;
          v = part.pin("DS").read() ? 255 : 0;
          show();
          return r;
        },
      });
      part.onPower(load);
    },
  },
  {
    type: "4051", name: "Analog multiplexer (CD4051)", category: "Logic", ...look("4051"),
    description: "Connects Z to one of Y0..Y7, chosen by A, B and C while E is low.",
    setup(part) {
      const ways = Array.from({ length: 8 }, (_, i) => part.switch(`Y${i}`, "Z"));
      let at = -1;
      part.keep(() => [at], (v) => ([at] = v));
      const update = () => {
        const n = !part.powered(2300) || part.pin("E").read() ? -1 : part.pin("A").read() | (part.pin("B").read() << 1) | (part.pin("C").read() << 2);
        if (n === at) return;
        if (at >= 0) ways[at].set(false);
        if (n >= 0) ways[n].set(true);
        at = n;
      };
      for (const n of ["A", "B", "C", "E"]) part.pin(n).onEdge(update);
      part.onPower(update);
    },
  },
  {
    type: "gate", name: "Logic gate", category: "Logic", width: 60, height: 40,
    description: "One gate, powered by itself. NOT and BUFFER use input A only.",
    pins: [{ name: "A", x: 0, y: 10 }, { name: "B", x: 0, y: 30 }, { name: "Y", x: 60, y: 20 }],
    props: [{ key: "kind", label: "Function", type: "select", default: "AND", options: Object.keys(GATES) }],
    svg: `<path d="M0 10H14M0 30H14M46 20H60" stroke="#999" stroke-width="2"/><path d="M12 3h18a17 17 0 0 1 0 34H12z" fill="#334155"/><text x="28" y="23" font-size="8" text-anchor="middle" fill="#fff">{{kind}}</text>`,
    setup(part) {
      const f = GATES[part.prop<string>("kind")] ?? GATES.AND;
      const [a, b, y] = ["A", "B", "Y"].map((n) => part.pin(n));
      const update = () => y.drive(f(a.read(), b.read()));
      a.onEdge(update);
      b.onEdge(update);
      update();
    },
  },
  {
    type: "lm358", name: "Op-amp LM358 (two)", category: "Logic", ...look("lm358"),
    description: "Two op-amps. Its output reaches down to GND but stops about 1.5 V below VCC; supply 3 to 32 V.",
    setup(part) {
      const a = part.opamp("OUT1", "IN1+", "IN1-", "VCC", "GND");
      const b = part.opamp("OUT2", "IN2+", "IN2-", "VCC", "GND");
      part.onFrame(() => {
        const ma = Math.max(Math.abs(a.out()), Math.abs(b.out()));
        part.warn(ma > 40 ? `${Math.round(ma)} mA from an output: it gives about 40 at most` : null);
      });
    },
  },
  {
    type: "regulator", name: "Voltage regulator 78xx", category: "Passive", ...look("regulator"),
    description: "Holds its output steady while the input is at least 2 V higher. What it drops turns into heat: (input − output) × current.",
    props: [{ key: "volts", label: "Output", type: "select", default: "05", options: ["05", "09", "12"] }],
    setup(part) {
      const out = Number(part.prop<string>("volts"));
      const r = part.regulator("IN", "GND", "OUT", out * 1000);
      part.onFrame(() => {
        const watts = ((part.pin("IN").mv() - part.pin("OUT").mv()) * r.out()) / 1e6;
        part.warn(r.out() > 1500 ? `${(r.out() / 1000).toFixed(1)} A: more than the 1.5 A it can give` : watts > 2 ? `${watts.toFixed(1)} W of heat: it needs a heat sink` : null);
      });
    },
  },
  {
    type: "ne555", name: "Timer 555", category: "Logic", ...look("ne555"),
    setup(part) {
      const dis = part.switch("DIS", "GND", true);
      let q = 0;
      part.keep(() => [q], (v) => ([q] = v));
      const update = () => {
        const vcc = part.pin("VCC").mv();
        const ctl = part.pin("CTL").floating ? (vcc * 2) / 3 : part.pin("CTL").mv();
        const rst = part.pin("RST");
        if (!rst.floating && rst.mv() < 700) q = 0;
        else if (!part.pin("TRG").floating && part.pin("TRG").mv() < ctl / 2) q = 1;
        else if (part.pin("THR").mv() > ctl) q = 0;
        const on = part.powered(4000);
        if (on) part.pin("OUT").drive(q);
        else part.pin("OUT").release();
        dis.set(!on || !q);
      };
      for (const n of ["TRG", "THR", "RST", "CTL"]) part.pin(n).onVoltage(update);
      part.onPower(update);
    },
  },
  {
    type: "w25q32", name: "Flash memory (W25Q32)", category: "Logic", ...look("w25q32"),
    setup(part) {
      const pages = new Map<number, Uint8Array>();
      part.keep(() => [pages], () => {});
      let cmd: number[] = [];
      let write = false;
      let data: number[] = [];
      let addr = 0;
      let pending = 0xff;
      part.keep(() => [cmd, write, data, addr, pending], (v) => ([cmd, write, data, addr, pending] = v));
      const get = (a: number) => pages.get((a & 0x3fffff) >> 8)?.[a & 255] ?? 0xff;
      const erase = (size: number) => {
        const from = addr & ~(size - 1) & 0x3fffff;
        for (let p = from >> 8; p < (from + size) >> 8; p++) pages.delete(p);
      };
      part.spi({
        clk: "CLK", mosi: "DI", miso: "DO", cs: "CS",
        onSelect: (on) => {
          if (on) {
            [cmd, data, pending] = [[], [], 0xff];
            return;
          }
          const op = cmd[0];
          if (op === 0x06) write = true;
          else if (op === 0x04) write = false;
          else if (write && cmd.length >= 4 && op === 0x02) {
            const p = addr >> 8;
            let page = pages.get(p);
            if (!page) pages.set(p, (page = new Uint8Array(256).fill(255)));
            data.forEach((b, i) => (page[(addr + i) & 255] &= b));
            write = false;
          } else if (write && cmd.length >= 4 && (op === 0x20 || op === 0x52 || op === 0xd8)) {
            erase(op === 0x20 ? 4096 : op === 0x52 ? 32768 : 65536);
            write = false;
          } else if (write && (op === 0xc7 || op === 0x60)) {
            pages.clear();
            write = false;
          }
        },
        onByte: (b) => {
          const reply = pending;
          const head = cmd[0] === 0x03 || cmd[0] === 0x02 || cmd[0] === 0x20 || cmd[0] === 0x52 || cmd[0] === 0xd8 || cmd[0] === 0x90 ? 4 : cmd[0] === 0x0b || cmd[0] === 0x4b ? 5 : 1;
          if (cmd.length < head || !cmd.length) {
            cmd.push(b);
            if (cmd.length === 4) addr = ((cmd[1] << 16) | (cmd[2] << 8) | cmd[3]) & 0x3fffff;
          } else if (cmd[0] === 0x02) data.push(b);
          else cmd.push(b);
          const n = cmd.length;
          const op = cmd[0];
          pending = 0xff;
          if (op === 0x9f) pending = [0xef, 0x40, 0x16][n - 1] ?? 0xff;
          else if (op === 0x05) pending = write ? 2 : 0;
          else if (op === 0x35 || op === 0x15) pending = 0;
          else if (op === 0x90 && n >= 4) pending = n & 1 ? 0x15 : 0xef;
          else if (op === 0xab && n >= 4) pending = 0x15;
          else if (op === 0x4b && n >= 5) pending = 0xd0 + n;
          else if ((op === 0x03 && n >= 4) || (op === 0x0b && n >= 5)) pending = get(addr++);
          return reply;
        },
        reply: () => pending,
      });
    },
  },
  {
    type: "sdcard", name: "microSD card", category: "Logic", ...look("sdcard"),
    description: "A 16 MB card, FAT16, with one text file on it. It starts over with the circuit, unless it is linked to a folder of the computer: then the folder's files are on it, and what the sketch writes is saved there.",
    props: [{ key: "file", label: "File name (8.3)", type: "text", default: "HELLO.TXT" }, { key: "text", label: "File content", type: "text", default: "Hello from the card" }],
    setup: setupSdCard,
  },
  {
    type: "cyd-sdcard", name: "CYD microSD slot", category: "",
    width: 34, height: 24,
    svg: `<rect x="0" y="0" width="34" height="24" rx="1.5" fill="#c3c8cd" stroke="#858c94" stroke-width=".8"/>`
      + `<rect x="4" y="3" width="22" height="18" rx="1" fill="#1b1d20" stroke="#444" stroke-width=".6"/>`
      + `<text x="15" y="13.5" font-size="4.4" font-weight="600" text-anchor="middle" fill="#dfe3e6">SD</text>`
      + `<circle id="led" cx="30" cy="5" r="1.8" fill="#311"/>`,
    pins: [
      { name: "VCC", x: 0, y: 0, kind: "vcc", hidden: true },
      { name: "GND", x: 0, y: 0, kind: "gnd", hidden: true },
      { name: "MISO", x: 0, y: 0, hidden: true },
      { name: "MOSI", x: 0, y: 0, hidden: true },
      { name: "SCK", x: 0, y: 0, hidden: true },
      { name: "CS", x: 0, y: 0, hidden: true },
    ],
    props: [{ key: "file", label: "File name (8.3)", type: "text", default: "HELLO.TXT" }, { key: "text", label: "File content", type: "text", default: "Hello from CYD SD" }],
    setup: setupSdCard,
  },
  {
    type: "lora-sx1278", name: "LoRa transceiver (SX1278 / RFM95)", category: "Communication", ...look("lora-sx1278"),
    description: "SPI LoRa transceiver (433/868/915 MHz). Two or more SX1278 modules tuned to the same frequency exchange packets live over the virtual air medium.",
    props: [{ key: "freq", label: "Default MHz", type: "number", default: 433, min: 137, max: 1020 }],
    setup(part) {
      const regs = new Uint8Array(128);
      const fifo = new Uint8Array(256);
      const reset = () => {
        regs.fill(0);
        regs[0x01] = 0x81; // LoRa standby
        regs[0x42] = 0x12; // SX1278 Version ID
        regs[0x1a] = 97;   // RSSI ≈ -60 dBm
        const mhz = part.prop<number>("freq") || 433;
        const frf = Math.round((mhz * 1e6) / 61.03515625);
        regs[0x06] = (frf >> 16) & 0xff;
        regs[0x07] = (frf >> 8) & 0xff;
        regs[0x08] = frf & 0xff;
      };
      reset();
      let addr = -1;
      let writeMode = false;
      let pending = 0;
      let txFlash = 0;
      let rxFlash = 0;
      let txCount = 0;
      let rxCount = 0;
      part.keep(() => [regs, fifo, addr, writeMode, pending, txCount, rxCount], (v) => ([, , addr, writeMode, pending, txCount, rxCount] = v));

      const dio0 = part.pin("DIO0");
      part.pin("RST").onEdge((l) => !l && reset());

      const curFreq = () => Math.round((((regs[0x06] << 16) | (regs[0x07] << 8) | regs[0x08]) * 61.03515625) / 1e6);

      const node: LoraNode = {
        freq: curFreq,
        receive: (payload) => {
          if (!part.powered(2400)) return;
          const n = Math.min(255, payload.length);
          const rxBase = regs[0x0f];
          for (let i = 0; i < n; i++) fifo[(rxBase + i) & 0xff] = payload[i];
          regs[0x10] = rxBase; // RegFifoRxCurrentAddr
          regs[0x13] = n;      // RegRxNbBytes
          regs[0x12] |= 0x40;  // RxDone IRQ
          rxFlash = 6;
          rxCount++;
          dio0.drive(1);
          part.state("rx", new TextDecoder().decode(payload));
          part.state("rxCount", rxCount);
        },
      };
      LORA_AIR.add(node);
      part.onDispose?.(() => LORA_AIR.delete(node));

      part.onFrame(() => {
        if (txFlash > 0) txFlash--;
        if (rxFlash > 0) rxFlash--;
        part.show("tx", "fill", txFlash ? "#22c55e" : "#1f3a29");
        part.show("rx", "fill", rxFlash ? "#38bdf8" : "#1e2e3d");
      });

      const peekReg = (r: number): number => (r === 0x00 ? fifo[regs[0x0d]] : regs[r & 0x7f]);

      const writeReg = (r: number, v: number): void => {
        const reg = r & 0x7f;
        if (reg === 0x00) {
          fifo[regs[0x0d]] = v;
          regs[0x0d] = (regs[0x0d] + 1) & 0xff;
          return;
        }
        if (reg === 0x12) {
          // Writing 1 bits clears IRQ flags
          regs[0x12] &= ~v;
          if (!(regs[0x12] & 0x48)) dio0.drive(0);
          return;
        }
        regs[reg] = v;
        // Mode switch to TX (bits 2:0 === 3)
        if (reg === 0x01 && (v & 7) === 3) {
          const len = Math.min(255, regs[0x22] || 0);
          const txBase = regs[0x0e];
          const payload = new Uint8Array(len);
          for (let i = 0; i < len; i++) payload[i] = fifo[(txBase + i) & 0xff];
          txFlash = 6;
          txCount++;
          part.state("tx", new TextDecoder().decode(payload));
          part.state("txCount", txCount);
          const f = curFreq();
          for (const peer of LORA_AIR) {
            if (peer !== node && Math.abs(peer.freq() - f) <= 1) peer.receive(payload);
          }
          regs[0x12] |= 0x08; // TxDone
          regs[0x01] = (v & 0xf8) | 1; // Return to standby
          dio0.drive(1);
        }
      };

      part.spi({
        clk: "SCK", mosi: "MOSI", miso: "MISO", cs: "NSS",
        onSelect: (on) => { if (!on) addr = -1; },
        reply: () => pending,
        onByte: (b) => {
          const out = pending;
          pending = 0;
          if (addr < 0) {
            writeMode = (b & 0x80) !== 0;
            addr = b & 0x7f;
            if (!writeMode) pending = peekReg(addr);
            return out;
          }
          if (writeMode) {
            writeReg(addr, b);
            if (addr !== 0x00) addr = (addr + 1) & 0x7f;
          } else {
            if (addr === 0x00) regs[0x0d] = (regs[0x0d] + 1) & 0xff;
            else addr = (addr + 1) & 0x7f;
            pending = peekReg(addr);
          }
          return out;
        },
      });
    },
  },
  {
    type: "nrf24l01", name: "2.4 GHz radio (nRF24L01+)", category: "Communication", ...look("nrf24l01"),
    description: "SPI 2.4 GHz wireless transceiver. Multiple nRF24L01+ modules on the same channel and pipe address exchange payloads live.",
    setup(part) {
      const regs = new Uint8Array(32);
      regs[0x00] = 0x08; // CONFIG
      regs[0x05] = 0x02; // RF_CH
      regs[0x07] = 0x0e; // STATUS
      regs[0x17] = 0x11; // FIFO_STATUS (TX_EMPTY | RX_EMPTY)
      let txAddr = [0xe7, 0xe7, 0xe7, 0xe7, 0xe7];
      let rxAddr0 = [0xe7, 0xe7, 0xe7, 0xe7, 0xe7];
      let rxAddr1 = [0xc2, 0xc2, 0xc2, 0xc2, 0xc2];
      const rxQueue: Uint8Array[] = [];
      let cmd = -1;
      let pos = 0;
      let txBuf: number[] = [];
      let rxCur: Uint8Array | null = null;
      let pending = 0x0e;
      let txFlash = 0;
      let rxFlash = 0;
      let txCount = 0;
      let rxCount = 0;
      part.keep(
        () => [regs, txAddr, rxAddr0, rxAddr1, rxQueue, cmd, pos, txBuf, rxCur, pending, txCount, rxCount],
        (v) => ([, txAddr, rxAddr0, rxAddr1, , cmd, pos, txBuf, rxCur, pending, txCount, rxCount] = v),
      );

      const irq = part.pin("IRQ");
      irq.drive(1);

      const syncStatus = () => {
        if (rxQueue.length) {
          regs[0x17] &= ~0x01; // RX not empty
          regs[0x07] = (regs[0x07] & ~0x0e) | 0x40; // RX_DR, pipe 0
          irq.drive(0);
        } else {
          regs[0x17] |= 0x01;
          regs[0x07] = (regs[0x07] & ~0x40) | 0x0e;
          irq.drive(1);
        }
      };

      const addrKey = (a: number[]) => a.map((x) => x.toString(16).padStart(2, "0")).join("");

      const node: NrfNode = {
        channel: () => regs[0x05] & 0x7f,
        rxAddr: () => `${addrKey(rxAddr0)}|${addrKey(rxAddr1)}`,
        listening: () => (regs[0x00] & 0x03) === 0x03, // PWR_UP + PRIM_RX
        receive: (payload) => {
          if (!part.powered(1900)) return;
          if (rxQueue.length < 3) rxQueue.push(payload);
          rxFlash = 6;
          rxCount++;
          syncStatus();
          part.state("rx", new TextDecoder().decode(payload).replace(/\0+$/, ""));
          part.state("rxCount", rxCount);
        },
      };
      NRF_AIR.add(node);
      part.onDispose?.(() => NRF_AIR.delete(node));

      part.onFrame(() => {
        if (txFlash > 0) txFlash--;
        if (rxFlash > 0) rxFlash--;
        part.show("tx", "fill", txFlash ? "#22c55e" : "#1f3a29");
        part.show("rx", "fill", rxFlash ? "#38bdf8" : "#1e2e3d");
      });

      const transmit = (payload: Uint8Array) => {
        txFlash = 6;
        txCount++;
        regs[0x07] |= 0x20; // TX_DS
        part.state("tx", new TextDecoder().decode(payload).replace(/\0+$/, ""));
        part.state("txCount", txCount);
        const ch = regs[0x05] & 0x7f;
        const target = addrKey(txAddr);
        for (const peer of NRF_AIR) {
          if (peer !== node && peer.channel() === ch && peer.listening() && peer.rxAddr().includes(target)) {
            peer.receive(payload);
          }
        }
      };

      part.spi({
        clk: "SCK", mosi: "MOSI", miso: "MISO", cs: "CSN",
        onSelect: (on) => {
          if (!on) {
            if (cmd === 0xa0 && txBuf.length) transmit(Uint8Array.from(txBuf));
            if (cmd === 0x61 && rxCur) {
              rxQueue.shift();
              rxCur = null;
              syncStatus();
            }
            cmd = -1;
            pos = 0;
            txBuf = [];
          } else {
            pending = regs[0x07];
          }
        },
        reply: () => pending,
        onByte: (b) => {
          const out = pending;
          if (cmd < 0) {
            cmd = b;
            pos = 0;
            txBuf = [];
            if ((b & 0xe0) === 0x00) {
              const r = b & 0x1f;
              pending = r === 0x0a ? rxAddr0[0] : r === 0x0b ? rxAddr1[0] : r === 0x10 ? txAddr[0] : regs[r];
            } else if (b === 0x61) {
              rxCur = rxQueue[0] ?? new Uint8Array(32);
              pending = rxCur[0] ?? 0;
            } else if (b === 0xe2) {
              rxQueue.length = 0;
              syncStatus();
              pending = regs[0x07];
            } else {
              pending = regs[0x07];
            }
            return out;
          }
          if ((cmd & 0xe0) === 0x00) {
            const r = cmd & 0x1f;
            pos++;
            pending = r === 0x0a ? (rxAddr0[pos] ?? 0) : r === 0x0b ? (rxAddr1[pos] ?? 0) : r === 0x10 ? (txAddr[pos] ?? 0) : regs[r];
          } else if ((cmd & 0xe0) === 0x20) {
            const r = cmd & 0x1f;
            if (r === 0x0a && pos < 5) rxAddr0[pos] = b;
            else if (r === 0x0b && pos < 5) rxAddr1[pos] = b;
            else if (r === 0x10 && pos < 5) txAddr[pos] = b;
            else if (r === 0x07) regs[0x07] &= ~(b & 0x70);
            else regs[r] = b;
            pos++;
            pending = regs[0x07];
          } else if (cmd === 0xa0) {
            txBuf.push(b);
            pending = regs[0x07];
          } else if (cmd === 0x61) {
            pos++;
            pending = rxCur?.[pos] ?? 0;
          }
          return out;
        },
      });
    },
  },
  {
    type: "mcp2515", name: "CAN bus controller (MCP2515)", category: "Communication", ...look("mcp2515"),
    description: "SPI CAN 2.0B controller + transceiver. Multiple MCP2515 modules on the same virtual CAN bus ID exchange frames live.",
    props: [{ key: "bus", label: "CAN bus ID", type: "number", default: 0, min: 0, max: 7 }],
    setup(part) {
      const regs = new Uint8Array(128);
      const reset = () => {
        regs.fill(0);
        regs[0x0f] = 0x80; // CANCTRL config mode
        regs[0x0e] = 0x80; // CANSTAT
      };
      reset();
      const irq = part.pin("INT");
      irq.drive(1);
      let cmd = -1;
      let addr = -1;
      let bitMask = -1;
      let pending = 0;
      let txFlash = 0;
      let rxFlash = 0;
      let txCount = 0;
      let rxCount = 0;
      let rxReadFlag = 0;
      part.keep(
        () => [regs, cmd, addr, bitMask, pending, txCount, rxCount, rxReadFlag],
        (v) => ([, cmd, addr, bitMask, pending, txCount, rxCount, rxReadFlag] = v),
      );

      const node: CanNode = {
        channel: () => part.prop<number>("bus") || 0,
        receive: (id, data) => {
          if (!part.powered(2700)) return;
          regs[0x61] = (id >> 3) & 0xff;
          regs[0x62] = (id & 7) << 5;
          regs[0x65] = Math.min(8, data.length);
          for (let i = 0; i < Math.min(8, data.length); i++) regs[0x66 + i] = data[i];
          regs[0x2c] |= 0x01; // RX0IF
          irq.drive(0);
          rxFlash = 6;
          rxCount++;
          part.state("rxId", id);
          part.state("rx", Array.from(data).map((x) => x.toString(16).padStart(2, "0")).join(" "));
          part.state("rxCount", rxCount);
        },
      };
      CAN_BUS.add(node);
      part.onDispose?.(() => CAN_BUS.delete(node));

      part.onFrame(() => {
        if (txFlash > 0) txFlash--;
        if (rxFlash > 0) rxFlash--;
        part.show("tx", "fill", txFlash ? "#22c55e" : "#1f3a29");
        part.show("rx", "fill", rxFlash ? "#38bdf8" : "#1e2e3d");
      });

      const sendTxb0 = () => {
        const id = ((regs[0x31] << 3) | (regs[0x32] >> 5)) & 0x7ff;
        const dlc = Math.min(8, regs[0x35] & 0x0f);
        const data = regs.slice(0x36, 0x36 + dlc);
        txFlash = 6;
        txCount++;
        part.state("txId", id);
        part.state("tx", Array.from(data).map((x) => x.toString(16).padStart(2, "0")).join(" "));
        part.state("txCount", txCount);
        const ch = node.channel();
        // Loopback mode (REQOP == 2) delivers to self; normal mode delivers to peers on same CAN bus
        const loopback = ((regs[0x0f] >> 5) & 7) === 2;
        if (loopback) {
          node.receive(id, data);
        } else {
          for (const peer of CAN_BUS) {
            if (peer !== node && peer.channel() === ch) peer.receive(id, data);
          }
        }
        regs[0x2c] |= 0x04; // TX0IF
      };

      part.spi({
        clk: "SCK", mosi: "SI", miso: "SO", cs: "CS",
        onSelect: (on) => {
          if (!on) {
            if (rxReadFlag) {
              regs[0x2c] &= ~rxReadFlag;
              if (!(regs[0x2c] & 0x03)) irq.drive(1);
              rxReadFlag = 0;
            }
            [cmd, addr, bitMask] = [-1, -1, -1];
          }
        },
        reply: () => pending,
        onByte: (b) => {
          const out = pending;
          pending = 0;
          if (cmd < 0) {
            cmd = b;
            if (b === 0xc0) reset();
            else if (b >= 0x40 && b <= 0x45) { // LOAD TX BUFFER
              addr = [0x31, 0x36, 0x41, 0x46, 0x51, 0x56][b - 0x40];
            } else if (b >= 0x90 && b <= 0x97) { // READ RX BUFFER
              const idx = (b - 0x90) >> 1;
              addr = [0x61, 0x66, 0x71, 0x76][idx];
              rxReadFlag = idx < 2 ? 0x01 : 0x02;
              pending = regs[addr];
            } else if (b >= 0x80 && b <= 0x87) {
              if (b & 1) sendTxb0();
            } else if (b === 0xa0) {
              pending = (regs[0x2c] & 0x03) | ((regs[0x2c] & 0x04) << 1);
            } else if (b === 0xb0) {
              pending = (regs[0x2c] & 0x01) ? 0x40 : 0;
            }
            return out;
          }
          if (cmd === 0x03) { // READ
            if (addr < 0) {
              addr = b & 0x7f;
              pending = regs[addr];
            } else {
              addr = (addr + 1) & 0x7f;
              pending = regs[addr];
            }
          } else if (cmd >= 0x90 && cmd <= 0x97) { // READ RX BUFFER continuation
            addr = (addr + 1) & 0x7f;
            pending = regs[addr];
          } else if (cmd >= 0x40 && cmd <= 0x45) { // LOAD TX BUFFER continuation
            regs[addr] = b;
            addr = (addr + 1) & 0x7f;
          } else if (cmd === 0x02) { // WRITE
            if (addr < 0) addr = b & 0x7f;
            else {
              regs[addr] = b;
              if (addr === 0x0f) regs[0x0e] = b & 0xe0; // reflect REQOP in CANSTAT
              if (addr === 0x30 && (b & 0x08)) {
                regs[0x30] &= ~0x08;
                sendTxb0();
              }
              if (addr === 0x2c && !(regs[0x2c] & 0x03)) irq.drive(1);
              addr = (addr + 1) & 0x7f;
            }
          } else if (cmd === 0x05) { // BIT_MODIFY
            if (addr < 0) addr = b & 0x7f;
            else if (bitMask < 0) bitMask = b;
            else {
              regs[addr] = (regs[addr] & ~bitMask) | (b & bitMask);
              if (addr === 0x0f) regs[0x0e] = regs[addr] & 0xe0;
              if (addr === 0x30 && (regs[0x30] & 0x08)) {
                regs[0x30] &= ~0x08;
                sendTxb0();
              }
              if (addr === 0x2c && !(regs[0x2c] & 0x03)) irq.drive(1);
            }
          }
          return out;
        },
      });
    },
  },
];
