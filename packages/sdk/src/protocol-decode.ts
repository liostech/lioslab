// Digital protocol decoders (I2C, SPI, UART) operating on { t, v } logic analyzer traces.

export interface LogicTrace {
  t: number[];
  v: number[];
}

export interface DecodedFrame {
  t0: number;
  t1: number;
  label: string;
  kind: "start" | "stop" | "addr" | "data" | "nack";
}

function levelAt(tr: LogicTrace, time: number): number {
  let lo = 0;
  let hi = tr.t.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (tr.t[m] <= time) lo = m + 1;
    else hi = m;
  }
  return lo > 0 ? tr.v[lo - 1] : 1;
}

function fmtByte(b: number): string {
  const hex = `0x${b.toString(16).toUpperCase().padStart(2, "0")}`;
  if (b >= 32 && b <= 126) return `${hex} '${String.fromCharCode(b)}'`;
  return hex;
}

/** Decode I2C frames (START, 7-bit address + R/W, data bytes + ACK/NACK, STOP) in [tStart, tEnd]. */
export function decodeI2c(scl: LogicTrace, sda: LogicTrace, tStart: number, tEnd: number): DecodedFrame[] {
  const events: { t: number; pin: "scl" | "sda"; v: number }[] = [];
  for (let i = 0; i < scl.t.length; i++) {
    if (scl.t[i] >= tStart && scl.t[i] <= tEnd) events.push({ t: scl.t[i], pin: "scl", v: scl.v[i] });
  }
  for (let i = 0; i < sda.t.length; i++) {
    if (sda.t[i] >= tStart && sda.t[i] <= tEnd) events.push({ t: sda.t[i], pin: "sda", v: sda.v[i] });
  }
  events.sort((a, b) => a.t - b.t);

  const out: DecodedFrame[] = [];
  let curScl = levelAt(scl, tStart);
  let curSda = levelAt(sda, tStart);
  let active = false;
  let expectAddr = false;
  let bits = 0;
  let byte = 0;
  let byteStart = tStart;

  for (const ev of events) {
    const prevScl = curScl;
    const prevSda = curSda;
    if (ev.pin === "scl") curScl = ev.v;
    else curSda = ev.v;

    // START: SDA falls while SCL is HIGH
    if (ev.pin === "sda" && prevSda === 1 && curSda === 0 && curScl === 1) {
      active = true;
      expectAddr = true;
      bits = 0;
      byte = 0;
      byteStart = ev.t;
      out.push({ t0: ev.t, t1: ev.t, label: "S", kind: "start" });
      continue;
    }
    // STOP: SDA rises while SCL is HIGH
    if (ev.pin === "sda" && prevSda === 0 && curSda === 1 && curScl === 1) {
      active = false;
      out.push({ t0: ev.t, t1: ev.t, label: "P", kind: "stop" });
      continue;
    }
    // Sample on SCL rising edge
    if (active && ev.pin === "scl" && prevScl === 0 && curScl === 1) {
      if (bits === 0) byteStart = ev.t;
      if (bits < 8) {
        byte = (byte << 1) | (curSda ? 1 : 0);
        bits++;
      } else {
        const ack = curSda === 0;
        if (expectAddr) {
          const addr = (byte >> 1).toString(16).toUpperCase().padStart(2, "0");
          const rw = byte & 1 ? "R" : "W";
          out.push({ t0: byteStart, t1: ev.t, label: `0x${addr} ${rw}${ack ? "" : " NACK"}`, kind: ack ? "addr" : "nack" });
          expectAddr = false;
        } else {
          out.push({ t0: byteStart, t1: ev.t, label: `0x${byte.toString(16).toUpperCase().padStart(2, "0")}${ack ? "" : "!"}`, kind: ack ? "data" : "nack" });
        }
        bits = 0;
        byte = 0;
      }
    }
  }
  return out;
}

/** Decode SPI bytes sampled on CLK rising edge (mode 0/3) or falling edge (mode 1/2), optionally gated by active-LOW CS. */
export function decodeSpi(clk: LogicTrace, data: LogicTrace, cs: LogicTrace | null, tStart: number, tEnd: number, sampleOn = 1): DecodedFrame[] {
  const out: DecodedFrame[] = [];
  let bits = 0;
  let byte = 0;
  let byteStart = tStart;
  let prevClk = levelAt(clk, tStart);
  let prevCs = cs ? levelAt(cs, tStart) : 0;

  for (let i = 0; i < clk.t.length; i++) {
    const t = clk.t[i];
    if (t < tStart) {
      prevClk = clk.v[i];
      continue;
    }
    if (t > tEnd) break;
    const v = clk.v[i];
    const csNow = cs ? levelAt(cs, t) : 0;
    if (csNow !== 0) {
      bits = 0;
      byte = 0;
      prevClk = v;
      prevCs = csNow;
      continue;
    }
    if (prevCs !== 0 && csNow === 0) {
      bits = 0;
      byte = 0;
    }
    prevCs = csNow;
    if (prevClk !== sampleOn && v === sampleOn) {
      if (bits === 0) byteStart = t;
      byte = (byte << 1) | (levelAt(data, t) ? 1 : 0);
      if (++bits === 8) {
        out.push({ t0: byteStart, t1: t, label: fmtByte(byte), kind: "data" });
        bits = 0;
        byte = 0;
      }
    }
    prevClk = v;
  }
  return out;
}

/** Decode 8N1 UART frames on a single TX/RX line at `baud` bps in [tStart, tEnd]. */
export function decodeUart(line: LogicTrace, tStart: number, tEnd: number, baud = 115200): DecodedFrame[] {
  const out: DecodedFrame[] = [];
  const bitTime = 1 / Math.max(300, baud);
  let i = 0;
  while (i < line.t.length && line.t[i] < tStart) i++;
  let nextAllowed = tStart;

  for (; i < line.t.length; i++) {
    const t = line.t[i];
    if (t > tEnd) break;
    if (t < nextAllowed) continue;
    const prev = i > 0 ? line.v[i - 1] : 1;
    // Start bit: falling edge 1 -> 0
    if (prev === 1 && line.v[i] === 0) {
      let byte = 0;
      for (let b = 0; b < 8; b++) {
        if (levelAt(line, t + bitTime * (b + 1.5)) === 1) byte |= 1 << b;
      }
      const stop = levelAt(line, t + bitTime * 9.5);
      const tEndFrame = t + bitTime * 10;
      out.push({
        t0: t,
        t1: tEndFrame,
        label: byte === 10 ? "\\n" : byte === 13 ? "\\r" : fmtByte(byte),
        kind: stop === 1 ? "data" : "nack",
      });
      nextAllowed = t + bitTime * 9.2;
    }
  }
  return out;
}
