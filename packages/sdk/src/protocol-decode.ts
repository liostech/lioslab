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

function lowerBound(ts: readonly number[], time: number): number {
  let lo = 0;
  let hi = ts.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (ts[m] < time) lo = m + 1;
    else hi = m;
  }
  return lo;
}

function upperBound(ts: readonly number[], time: number): number {
  let lo = 0;
  let hi = ts.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (ts[m] <= time) lo = m + 1;
    else hi = m;
  }
  return lo;
}

function levelAt(tr: LogicTrace, time: number): number {
  const idx = upperBound(tr.t, time);
  return idx > 0 ? tr.v[idx - 1] : 1;
}

const HEX_BYTE = Array.from({ length: 256 }, (_, b) => `0x${b.toString(16).toUpperCase().padStart(2, "0")}`);

function fmtByte(b: number): string {
  const hex = HEX_BYTE[b & 0xff];
  if (b >= 32 && b <= 126) return `${hex} '${String.fromCharCode(b)}'`;
  return hex;
}

/** Decode I2C frames (START, 7-bit address + R/W, data bytes + ACK/NACK, STOP) in [tStart, tEnd]. */
export function decodeI2c(scl: LogicTrace, sda: LogicTrace, tStart: number, tEnd: number): DecodedFrame[] {
  // O(N+M) zero-allocation two-pointer merge over pre-sorted traces (replaces O((N+M) log(N+M)) copy+sort).
  const sclT = scl.t;
  const sclV = scl.v;
  const sdaT = sda.t;
  const sdaV = sda.v;
  let i = lowerBound(sclT, tStart);
  let j = lowerBound(sdaT, tStart);

  const out: DecodedFrame[] = [];
  let curScl = i > 0 ? (sclT[i] === tStart ? (i > 0 ? sclV[i - 1] : 1) : sclV[i - 1]) : 1;
  let curSda = j > 0 ? sdaV[j - 1] : 1;
  // Match exact `levelAt(tr, tStart)` initial state before replaying events at `t >= tStart`.
  curScl = levelAt(scl, tStart);
  curSda = levelAt(sda, tStart);
  let active = false;
  let expectAddr = false;
  let bits = 0;
  let byte = 0;
  let byteStart = tStart;

  while (true) {
    const hasI = i < sclT.length && sclT[i] <= tEnd;
    const hasJ = j < sdaT.length && sdaT[j] <= tEnd;
    if (!hasI && !hasJ) break;

    let isScl: boolean;
    let evT: number;
    let evV: number;
    if (hasI && (!hasJ || sclT[i] <= sdaT[j])) {
      isScl = true;
      evT = sclT[i];
      evV = sclV[i];
      i++;
    } else {
      isScl = false;
      evT = sdaT[j];
      evV = sdaV[j];
      j++;
    }

    const prevScl = curScl;
    const prevSda = curSda;
    if (isScl) curScl = evV;
    else curSda = evV;

    // START: SDA falls while SCL is HIGH
    if (!isScl && prevSda === 1 && curSda === 0 && curScl === 1) {
      active = true;
      expectAddr = true;
      bits = 0;
      byte = 0;
      byteStart = evT;
      out.push({ t0: evT, t1: evT, label: "S", kind: "start" });
      continue;
    }
    // STOP: SDA rises while SCL is HIGH
    if (!isScl && prevSda === 0 && curSda === 1 && curScl === 1) {
      active = false;
      out.push({ t0: evT, t1: evT, label: "P", kind: "stop" });
      continue;
    }
    // Sample on SCL rising edge
    if (active && isScl && prevScl === 0 && curScl === 1) {
      if (bits === 0) byteStart = evT;
      if (bits < 8) {
        byte = (byte << 1) | (curSda ? 1 : 0);
        bits++;
      } else {
        const ack = curSda === 0;
        if (expectAddr) {
          const addr = HEX_BYTE[(byte >> 1) & 0x7f];
          const rw = byte & 1 ? "R" : "W";
          out.push({ t0: byteStart, t1: evT, label: `${addr} ${rw}${ack ? "" : " NACK"}`, kind: ack ? "addr" : "nack" });
          expectAddr = false;
        } else {
          out.push({ t0: byteStart, t1: evT, label: `${HEX_BYTE[byte & 0xff]}${ack ? "" : "!"}`, kind: ack ? "data" : "nack" });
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
  const clkT = clk.t;
  const clkV = clk.v;
  const dataT = data.t;
  const dataV = data.v;
  const csT = cs?.t;
  const csV = cs?.v;

  let i = lowerBound(clkT, tStart);
  let prevClk = i > 0 ? clkV[i - 1] : levelAt(clk, tStart);
  let dataIdx = upperBound(dataT, tStart);
  let csIdx = csT ? upperBound(csT, tStart) : 0;
  let prevCs = csV ? (csIdx > 0 ? csV[csIdx - 1] : 1) : 0;

  for (; i < clkT.length; i++) {
    const t = clkT[i];
    if (t > tEnd) break;
    const v = clkV[i];
    let csNow = 0;
    if (csT && csV) {
      while (csIdx < csT.length && csT[csIdx] <= t) csIdx++;
      csNow = csIdx > 0 ? csV[csIdx - 1] : 1;
    }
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
      while (dataIdx < dataT.length && dataT[dataIdx] <= t) dataIdx++;
      const dBit = dataIdx > 0 ? dataV[dataIdx - 1] : 1;
      if (bits === 0) byteStart = t;
      byte = (byte << 1) | (dBit ? 1 : 0);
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
  const lineT = line.t;
  const lineV = line.v;
  let i = lowerBound(lineT, tStart);
  let sampleIdx = i;
  let nextAllowed = tStart;

  for (; i < lineT.length; i++) {
    const t = lineT[i];
    if (t > tEnd) break;
    if (t < nextAllowed) continue;
    const prev = i > 0 ? lineV[i - 1] : 1;
    // Start bit: falling edge 1 -> 0
    if (prev === 1 && lineV[i] === 0) {
      if (sampleIdx < i) sampleIdx = i;
      let byte = 0;
      for (let b = 0; b < 8; b++) {
        const sampleT = t + bitTime * (b + 1.5);
        while (sampleIdx < lineT.length && lineT[sampleIdx] <= sampleT) sampleIdx++;
        const lv = sampleIdx > 0 ? lineV[sampleIdx - 1] : 1;
        if (lv === 1) byte |= 1 << b;
      }
      const stopT = t + bitTime * 9.5;
      while (sampleIdx < lineT.length && lineT[sampleIdx] <= stopT) sampleIdx++;
      const stop = sampleIdx > 0 ? lineV[sampleIdx - 1] : 1;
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
