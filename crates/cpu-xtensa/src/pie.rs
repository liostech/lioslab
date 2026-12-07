//! ESP32-S3 PIE (Processor Instruction Extensions) 128-bit SIMD / vector unit.
//!
//! Implements the Xtensa LX7 PIE register file (`Q0`–`Q7`, 40-bit `ACCX`,
//! 320-bit `QACC`, `SAR_BYTE`, `UA_STATE`, `FFT_BIT_WIDTH`, `GPIO_OUT`),
//! `RUR`/`WUR` bindings (`0..=18`), 24-bit (`x24`) PIE instructions, and
//! 32-bit (`format_32`) fused load/store + MAC/ALU instructions.

use crate::{Cpu, Step, EXC_ILLEGAL};
use lio_core::Bus;

/// ESP32-S3 PIE architectural state.
#[derive(Clone, Copy)]
pub struct Pie {
    pub q: [[u8; 16]; 8],
    /// 40-bit signed scalar accumulator (sign-extended to i64).
    pub accx: i64,
    /// 160-bit lower vector accumulator (QACC_L_0..4 = 5 x u32).
    pub qacc_l: [u32; 5],
    /// 160-bit upper vector accumulator (QACC_H_0..4 = 5 x u32).
    pub qacc_h: [u32; 5],
    pub gpio_out: u32,
    pub sar_byte: u8,
    pub fft_bit_width: u8,
    pub ua_state: [u8; 16],
}

impl Pie {
    pub const fn new() -> Self {
        Pie {
            q: [[0; 16]; 8],
            accx: 0,
            qacc_l: [0; 5],
            qacc_h: [0; 5],
            gpio_out: 0,
            sar_byte: 0,
            fft_bit_width: 0,
            ua_state: [0; 16],
        }
    }

    pub fn rur(&self, n: u32) -> Option<u32> {
        Some(match n {
            0 => self.accx as u32,
            1 => ((self.accx >> 32) & 0xFF) as u32,
            2..=6 => self.qacc_h[(n - 2) as usize],
            7..=11 => self.qacc_l[(n - 7) as usize],
            12 => self.gpio_out,
            13 => self.sar_byte as u32,
            14 => self.fft_bit_width as u32,
            15..=18 => {
                let i = ((n - 15) * 4) as usize;
                u32::from_le_bytes([
                    self.ua_state[i],
                    self.ua_state[i + 1],
                    self.ua_state[i + 2],
                    self.ua_state[i + 3],
                ])
            }
            _ => return None,
        })
    }

    pub fn wur(&mut self, n: u32, v: u32) -> bool {
        match n {
            0 => {
                let hi = self.accx & !0xFFFF_FFFF;
                self.accx = sext40(hi | v as i64);
            }
            1 => {
                let lo = self.accx & 0xFFFF_FFFF;
                self.accx = sext40(lo | ((v as i64 & 0xFF) << 32));
            }
            2..=6 => self.qacc_h[(n - 2) as usize] = v,
            7..=11 => self.qacc_l[(n - 7) as usize] = v,
            12 => self.gpio_out = v,
            13 => self.sar_byte = (v & 0xF) as u8,
            14 => self.fft_bit_width = (v & 0xF) as u8,
            15..=18 => {
                let i = ((n - 15) * 4) as usize;
                self.ua_state[i..i + 4].copy_from_slice(&v.to_le_bytes());
            }
            _ => return false,
        }
        true
    }

    fn qacc_read_40(&self, lane: usize) -> i64 {
        let (arr, idx) = if lane < 4 { (&self.qacc_l, lane) } else { (&self.qacc_h, lane - 4) };
        let bit = idx * 40;
        let w = bit / 32;
        let sh = bit % 32;
        let lo = arr[w] as u64;
        let hi = arr.get(w + 1).copied().unwrap_or(0) as u64;
        let raw = if sh == 0 {
            lo | ((hi & 0xFF) << 32)
        } else {
            (lo >> sh) | (hi << (32 - sh))
        };
        sext40((raw & 0xFF_FFFF_FFFF) as i64)
    }

    fn qacc_write_40(&mut self, lane: usize, val: i64) {
        let v = (val as u64) & 0xFF_FFFF_FFFF;
        let (arr, idx) = if lane < 4 { (&mut self.qacc_l, lane) } else { (&mut self.qacc_h, lane - 4) };
        let bit = idx * 40;
        let w = bit / 32;
        let sh = bit % 32;
        if sh == 0 {
            arr[w] = v as u32;
            arr[w + 1] = (arr[w + 1] & !0xFF) | ((v >> 32) as u32 & 0xFF);
        } else {
            let mask_lo = !0u32 << sh;
            arr[w] = (arr[w] & !mask_lo) | ((v as u32) << sh);
            let hi_bits = 40 - (32 - sh);
            let mask_hi = if hi_bits >= 32 { !0u32 } else { (1u32 << hi_bits) - 1 };
            arr[w + 1] = (arr[w + 1] & !mask_hi) | (((v >> (32 - sh)) as u32) & mask_hi);
            if hi_bits > 32 && w + 2 < 5 {
                let top_bits = hi_bits - 32;
                let mask_top = (1u32 << top_bits) - 1;
                arr[w + 2] = (arr[w + 2] & !mask_top) | (((v >> (64 - sh)) as u32) & mask_top);
            }
        }
    }

    fn qacc_read_20(&self, lane: usize) -> i32 {
        let (arr, idx) = if lane < 8 { (&self.qacc_l, lane) } else { (&self.qacc_h, lane - 8) };
        let bit = idx * 20;
        let w = bit / 32;
        let sh = bit % 32;
        let lo = arr[w] as u64;
        let hi = arr.get(w + 1).copied().unwrap_or(0) as u64;
        let raw = ((lo | (hi << 32)) >> sh) & 0xF_FFFF;
        ((raw << 12) as i32) >> 12
    }

    fn qacc_write_20(&mut self, lane: usize, val: i32) {
        let v = (val as u32) & 0xF_FFFF;
        let (arr, idx) = if lane < 8 { (&mut self.qacc_l, lane) } else { (&mut self.qacc_h, lane - 8) };
        let bit = idx * 20;
        let w = bit / 32;
        let sh = bit % 32;
        let lo_bits = (32 - sh).min(20);
        let mask_lo = if lo_bits == 32 { !0u32 } else { ((1u32 << lo_bits) - 1) << sh };
        arr[w] = (arr[w] & !mask_lo) | ((v << sh) & mask_lo);
        if lo_bits < 20 {
            let hi_bits = 20 - lo_bits;
            let mask_hi = (1u32 << hi_bits) - 1;
            arr[w + 1] = (arr[w + 1] & !mask_hi) | ((v >> lo_bits) & mask_hi);
        }
    }
}

#[inline]
fn sext40(v: i64) -> i64 {
    (v << 24) >> 24
}

#[inline]
fn sext(v: u32, bits: u32) -> i32 {
    let sh = 32 - bits;
    ((v << sh) as i32) >> sh
}

/// Extract the 29-bit slot word from an ESP32-S3 32-bit (`format_32`) instruction.
#[inline]
pub fn format32_slot(op: u32) -> u32 {
    ((op & 0xFF0) >> 4)
        | (((op & 0xF0_0000) >> 20) << 8)
        | (op & 0xF000)
        | ((op & 1) << 16)
        | (((op & 0xF_0000) >> 16) << 17)
        | (((op & 0xFF00_0000) >> 24) << 21)
}

#[inline]
fn q_hi(op: u32) -> usize {
    (((op >> 20 & 3) << 1) | (op >> 15 & 1)) as usize
}

#[inline]
fn q_xy(op: u32) -> (usize, usize) {
    let qx = (op >> 8 & 7) as usize;
    let qy = (((op >> 14 & 1) << 2) | (op >> 11 & 3)) as usize;
    (qx, qy)
}

#[inline]
fn x24_imm8(op: u32) -> i32 {
    sext(((op >> 22 & 1) << 7) | (op >> 8 & 0x7F), 8)
}

fn read128<B: Bus>(bus: &mut B, addr: u32) -> [u8; 16] {
    let a = addr & !15;
    let mut out = [0u8; 16];
    for i in 0..4 {
        out[i * 4..i * 4 + 4].copy_from_slice(&bus.read32(a.wrapping_add((i * 4) as u32)).to_le_bytes());
    }
    out
}

fn write128<B: Bus>(bus: &mut B, addr: u32, data: &[u8; 16]) {
    let a = addr & !15;
    for i in 0..4 {
        let w = u32::from_le_bytes([data[i * 4], data[i * 4 + 1], data[i * 4 + 2], data[i * 4 + 3]]);
        bus.write32(a.wrapping_add((i * 4) as u32), w);
    }
}

fn read64<B: Bus>(bus: &mut B, addr: u32) -> [u8; 8] {
    let a = addr & !7;
    let mut out = [0u8; 8];
    out[0..4].copy_from_slice(&bus.read32(a).to_le_bytes());
    out[4..8].copy_from_slice(&bus.read32(a.wrapping_add(4)).to_le_bytes());
    out
}

fn write64<B: Bus>(bus: &mut B, addr: u32, data: &[u8; 8]) {
    let a = addr & !7;
    bus.write32(a, u32::from_le_bytes([data[0], data[1], data[2], data[3]]));
    bus.write32(a.wrapping_add(4), u32::from_le_bytes([data[4], data[5], data[6], data[7]]));
}

#[derive(Clone, Copy)]
enum AluOp {
    AddS8, AddS16, AddS32,
    SubS8, SubS16, SubS32,
    MinS8, MinS16, MinS32,
    MaxS8, MaxS16, MaxS32,
    MulS8, MulS16, MulU8, MulU16,
    CmpEqS8, CmpEqS16, CmpEqS32,
    CmpGtS8, CmpGtS16, CmpGtS32,
    CmpLtS8, CmpLtS16, CmpLtS32,
}

#[derive(Clone, Copy)]
enum MacKind {
    S8, S16, U8, U16,
}

impl Cpu {
    fn pie_alu(&mut self, kind: AluOp, qa: usize, qx: usize, qy: usize) {
        let x = self.pie_state.q[qx];
        let y = self.pie_state.q[qy];
        let sar = self.sar.min(31);
        let mut out = [0u8; 16];
        match kind {
            AluOp::AddS8 => {
                for i in 0..16 {
                    out[i] = (x[i] as i8).saturating_add(y[i] as i8) as u8;
                }
            }
            AluOp::SubS8 => {
                for i in 0..16 {
                    out[i] = (x[i] as i8).saturating_sub(y[i] as i8) as u8;
                }
            }
            AluOp::MinS8 => {
                for i in 0..16 {
                    out[i] = (x[i] as i8).min(y[i] as i8) as u8;
                }
            }
            AluOp::MaxS8 => {
                for i in 0..16 {
                    out[i] = (x[i] as i8).max(y[i] as i8) as u8;
                }
            }
            AluOp::CmpEqS8 | AluOp::CmpGtS8 | AluOp::CmpLtS8 => {
                for i in 0..16 {
                    let (a, b) = (x[i] as i8, y[i] as i8);
                    let c = match kind {
                        AluOp::CmpEqS8 => a == b,
                        AluOp::CmpGtS8 => a > b,
                        _ => a < b,
                    };
                    out[i] = if c { 0xFF } else { 0 };
                }
            }
            AluOp::MulS8 => {
                for i in 0..16 {
                    let p = (x[i] as i8 as i32 * y[i] as i8 as i32) >> sar;
                    out[i] = p.clamp(-128, 127) as i8 as u8;
                }
            }
            AluOp::MulU8 => {
                for i in 0..16 {
                    let p = (x[i] as u32 * y[i] as u32) >> sar;
                    out[i] = p.min(255) as u8;
                }
            }
            AluOp::AddS16 | AluOp::SubS16 | AluOp::MinS16 | AluOp::MaxS16
            | AluOp::MulS16 | AluOp::MulU16
            | AluOp::CmpEqS16 | AluOp::CmpGtS16 | AluOp::CmpLtS16 => {
                for i in 0..8 {
                    let ax = i16::from_le_bytes([x[2 * i], x[2 * i + 1]]);
                    let ay = i16::from_le_bytes([y[2 * i], y[2 * i + 1]]);
                    let r: u16 = match kind {
                        AluOp::AddS16 => ax.saturating_add(ay) as u16,
                        AluOp::SubS16 => ax.saturating_sub(ay) as u16,
                        AluOp::MinS16 => ax.min(ay) as u16,
                        AluOp::MaxS16 => ax.max(ay) as u16,
                        AluOp::MulS16 => ((ax as i32 * ay as i32) >> sar).clamp(-32768, 32767) as i16 as u16,
                        AluOp::MulU16 => (((ax as u16 as u32) * (ay as u16 as u32)) >> sar).min(65535) as u16,
                        AluOp::CmpEqS16 => if ax == ay { 0xFFFF } else { 0 },
                        AluOp::CmpGtS16 => if ax > ay { 0xFFFF } else { 0 },
                        _ => if ax < ay { 0xFFFF } else { 0 },
                    };
                    out[2 * i..2 * i + 2].copy_from_slice(&r.to_le_bytes());
                }
            }
            AluOp::AddS32 | AluOp::SubS32 | AluOp::MinS32 | AluOp::MaxS32
            | AluOp::CmpEqS32 | AluOp::CmpGtS32 | AluOp::CmpLtS32 => {
                for i in 0..4 {
                    let ax = i32::from_le_bytes([x[4 * i], x[4 * i + 1], x[4 * i + 2], x[4 * i + 3]]);
                    let ay = i32::from_le_bytes([y[4 * i], y[4 * i + 1], y[4 * i + 2], y[4 * i + 3]]);
                    let r: u32 = match kind {
                        AluOp::AddS32 => ax.saturating_add(ay) as u32,
                        AluOp::SubS32 => ax.saturating_sub(ay) as u32,
                        AluOp::MinS32 => ax.min(ay) as u32,
                        AluOp::MaxS32 => ax.max(ay) as u32,
                        AluOp::CmpEqS32 => if ax == ay { 0xFFFF_FFFF } else { 0 },
                        AluOp::CmpGtS32 => if ax > ay { 0xFFFF_FFFF } else { 0 },
                        _ => if ax < ay { 0xFFFF_FFFF } else { 0 },
                    };
                    out[4 * i..4 * i + 4].copy_from_slice(&r.to_le_bytes());
                }
            }
        }
        self.pie_state.q[qa] = out;
    }

    fn pie_mac(&mut self, kind: MacKind, to_qacc: bool, qx: usize, qy: usize) {
        let x = self.pie_state.q[qx];
        let y = self.pie_state.q[qy];
        match (kind, to_qacc) {
            (MacKind::S8, false) => {
                let mut sum = self.pie_state.accx;
                for i in 0..16 {
                    sum += (x[i] as i8 as i64) * (y[i] as i8 as i64);
                }
                self.pie_state.accx = sext40(sum);
            }
            (MacKind::U8, false) => {
                let mut sum = self.pie_state.accx;
                for i in 0..16 {
                    sum += (x[i] as i64) * (y[i] as i64);
                }
                self.pie_state.accx = sext40(sum);
            }
            (MacKind::S16, false) => {
                let mut sum = self.pie_state.accx;
                for i in 0..8 {
                    let ax = i16::from_le_bytes([x[2 * i], x[2 * i + 1]]) as i64;
                    let ay = i16::from_le_bytes([y[2 * i], y[2 * i + 1]]) as i64;
                    sum += ax * ay;
                }
                self.pie_state.accx = sext40(sum);
            }
            (MacKind::U16, false) => {
                let mut sum = self.pie_state.accx;
                for i in 0..8 {
                    let ax = u16::from_le_bytes([x[2 * i], x[2 * i + 1]]) as i64;
                    let ay = u16::from_le_bytes([y[2 * i], y[2 * i + 1]]) as i64;
                    sum += ax * ay;
                }
                self.pie_state.accx = sext40(sum);
            }
            (MacKind::S8, true) => {
                for i in 0..16 {
                    let v = self.pie_state.qacc_read_20(i) + (x[i] as i8 as i32) * (y[i] as i8 as i32);
                    self.pie_state.qacc_write_20(i, v);
                }
            }
            (MacKind::U8, true) => {
                for i in 0..16 {
                    let v = self.pie_state.qacc_read_20(i) + (x[i] as i32) * (y[i] as i32);
                    self.pie_state.qacc_write_20(i, v);
                }
            }
            (MacKind::S16, true) => {
                for i in 0..8 {
                    let ax = i16::from_le_bytes([x[2 * i], x[2 * i + 1]]) as i64;
                    let ay = i16::from_le_bytes([y[2 * i], y[2 * i + 1]]) as i64;
                    let v = self.pie_state.qacc_read_40(i) + ax * ay;
                    self.pie_state.qacc_write_40(i, v);
                }
            }
            (MacKind::U16, true) => {
                for i in 0..8 {
                    let ax = u16::from_le_bytes([x[2 * i], x[2 * i + 1]]) as i64;
                    let ay = u16::from_le_bytes([y[2 * i], y[2 * i + 1]]) as i64;
                    let v = self.pie_state.qacc_read_40(i) + ax * ay;
                    self.pie_state.qacc_write_40(i, v);
                }
            }
        }
    }

    fn pie_src_q(&self, qs0: usize, qs1: usize) -> [u8; 16] {
        let mut cat = [0u8; 32];
        cat[..16].copy_from_slice(&self.pie_state.q[qs0]);
        cat[16..].copy_from_slice(&self.pie_state.q[qs1]);
        let off = (self.pie_state.sar_byte & 0xF) as usize;
        let mut out = [0u8; 16];
        out.copy_from_slice(&cat[off..off + 16]);
        out
    }

    fn pie_vsmulas(&mut self, s16: bool, qx: usize, qy: usize, sel: usize) {
        let x = self.pie_state.q[qx];
        let y = self.pie_state.q[qy];
        if s16 {
            let s = i16::from_le_bytes([y[2 * (sel & 7)], y[2 * (sel & 7) + 1]]) as i64;
            for i in 0..8 {
                let ax = i16::from_le_bytes([x[2 * i], x[2 * i + 1]]) as i64;
                let v = self.pie_state.qacc_read_40(i) + ax * s;
                self.pie_state.qacc_write_40(i, v);
            }
        } else {
            let s = y[sel & 15] as i8 as i32;
            for i in 0..16 {
                let v = self.pie_state.qacc_read_20(i) + (x[i] as i8 as i32) * s;
                self.pie_state.qacc_write_20(i, v);
            }
        }
    }

    fn pie_cmul_s16(&mut self, qz: usize, qx: usize, qy: usize, sel4: u32) {
        let x = self.pie_state.q[qx];
        let y = self.pie_state.q[qy];
        let sh = self.sar.min(31);
        let mut out = self.pie_state.q[qz];
        let start = if sel4 & 1 != 0 { 4 } else { 0 };
        let conj = sel4 & 2 != 0;
        for i in 0..2 {
            let k = start + i * 2;
            let xr = i16::from_le_bytes([x[2 * k], x[2 * k + 1]]) as i32;
            let xi = i16::from_le_bytes([x[2 * (k + 1)], x[2 * (k + 1) + 1]]) as i32;
            let yr = i16::from_le_bytes([y[2 * k], y[2 * k + 1]]) as i32;
            let yi = i16::from_le_bytes([y[2 * (k + 1)], y[2 * (k + 1) + 1]]) as i32;
            let re = if conj { xr * yr + xi * yi } else { xr * yr - xi * yi };
            let im = if conj { xi * yr - xr * yi } else { xr * yi + xi * yr };
            let r0 = (re >> sh).clamp(-32768, 32767) as i16;
            let r1 = (im >> sh).clamp(-32768, 32767) as i16;
            out[2 * k..2 * k + 2].copy_from_slice(&r0.to_le_bytes());
            out[2 * (k + 1)..2 * (k + 1) + 2].copy_from_slice(&r1.to_le_bytes());
        }
        self.pie_state.q[qz] = out;
    }

    /// Execute `op0 == 0, op1 == 6 | 7` (`EE.LDF.64.XP`, `EE.STF.64.XP`) on ESP32-S3.
    pub(crate) fn pie_op0_64<B: Bus>(&mut self, bus: &mut B, op: u32) -> Option<Step> {
        let op1 = op >> 16 & 15;
        let as_ = op >> 4 & 15;
        let ad = op >> 8 & 15;
        let f1 = (op >> 12 & 15) as usize;
        let f0 = (op >> 20 & 15) as usize;
        if as_ >= self.limit || ad >= self.limit {
            return Some(self.window_overflow());
        }
        let addr = self.a(as_);
        let next = addr.wrapping_add(self.a(ad));
        if op1 == 6 {
            let b = read64(bus, addr);
            self.f[f0] = f32::from_bits(u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
            self.f[f1] = f32::from_bits(u32::from_le_bytes([b[4], b[5], b[6], b[7]]));
            self.exact[f0] = None;
            self.exact[f1] = None;
        } else {
            let mut b = [0u8; 8];
            b[0..4].copy_from_slice(&self.f[f0].to_bits().to_le_bytes());
            b[4..8].copy_from_slice(&self.f[f1].to_bits().to_le_bytes());
            write64(bus, addr, &b);
        }
        self.set(as_, next);
        None
    }

    /// Execute a 24-bit (`x24`, `op0 == 4`) ESP32-S3 PIE instruction.
    pub(crate) fn pie_x24<B: Bus>(&mut self, bus: &mut B, op: u32) -> Option<Step> {
        let op = op & 0xFF_FFFF;
        let as_ = op >> 4 & 15;
        let ad = op >> 8 & 15;
        let qu = q_hi(op);
        let imm8 = x24_imm8(op);

        macro_rules! chk {
            ($($n:expr),*) => {
                if false $(|| $n >= self.limit)* {
                    return Some(self.window_overflow());
                }
            };
        }

        // Exact zero/gpio/misc instructions
        if op == 0x250804 {
            // ee.zero.accx
            self.pie_state.accx = 0;
            return None;
        }
        if op == 0x250844 {
            // ee.zero.qacc
            self.pie_state.qacc_l = [0; 5];
            self.pie_state.qacc_h = [0; 5];
            return None;
        }
        if op & 0xFFFF0F == 0x650804 {
            // ee.get_gpio_in au(7:4)
            chk!(as_);
            self.set(as_, 0);
            return None;
        }
        if op & 0xFFF00F == 0x724004 {
            // ee.wr_mask_gpio_out value(7:4), mask(11:8)
            chk!(as_, ad);
            let m = self.a(ad);
            self.pie_state.gpio_out = (self.pie_state.gpio_out & !m) | (self.a(as_) & m);
            return None;
        }
        if op & 0xFFF00F == 0x754004 {
            // ee.set_bit_gpio_out mask(11:4)
            self.pie_state.gpio_out |= op >> 4 & 0xFF;
            return None;
        }
        if op & 0xFFF00F == 0x764004 {
            // ee.clr_bit_gpio_out clear(11:4)
            self.pie_state.gpio_out &= !(op >> 4 & 0xFF);
            return None;
        }
        if op & 0xFFB00F == 0x7E1004 {
            // ee.srs.accx au(11:8), as(7:4), sel2(14)
            chk!(as_, ad);
            let sh = self.a(as_) & 31;
            let round = (op >> 14 & 1) != 0;
            let mut v = self.pie_state.accx;
            if round && sh > 0 {
                v += 1i64 << (sh - 1);
            }
            let r = (v >> sh).clamp(i32::MIN as i64, i32::MAX as i64) as i32;
            self.set(ad, r as u32);
            return None;
        }

        // 128-bit & 64-bit IP loads/stores (mask 0x8F000F)
        match op & 0x8F000F {
            0x830004 => {
                // ee.vld.128.ip qu, as, imm16
                chk!(as_);
                let addr = self.a(as_);
                self.pie_state.q[qu] = read128(bus, addr);
                self.set(as_, addr.wrapping_add((imm8 << 4) as u32));
                return None;
            }
            0x810004 => {
                // ee.ld.128.usar.ip qu, as, imm16
                chk!(as_);
                let addr = self.a(as_);
                self.pie_state.sar_byte = (addr & 0xF) as u8;
                self.pie_state.q[qu] = read128(bus, addr);
                self.set(as_, addr.wrapping_add((imm8 << 4) as u32));
                return None;
            }
            0x8A0004 => {
                // ee.vst.128.ip qv, as, imm16
                chk!(as_);
                let addr = self.a(as_);
                let data = self.pie_state.q[qu];
                write128(bus, addr, &data);
                self.set(as_, addr.wrapping_add((imm8 << 4) as u32));
                return None;
            }
            0x880004 => {
                // ee.vld.h.64.ip qu, as, imm8
                chk!(as_);
                let addr = self.a(as_);
                let b = read64(bus, addr);
                self.pie_state.q[qu][8..16].copy_from_slice(&b);
                self.set(as_, addr.wrapping_add((imm8 << 3) as u32));
                return None;
            }
            0x890004 => {
                // ee.vld.l.64.ip qu, as, imm8
                chk!(as_);
                let addr = self.a(as_);
                let b = read64(bus, addr);
                self.pie_state.q[qu][0..8].copy_from_slice(&b);
                self.set(as_, addr.wrapping_add((imm8 << 3) as u32));
                return None;
            }
            0x8B0004 => {
                // ee.vst.h.64.ip qv, as, imm8
                chk!(as_);
                let addr = self.a(as_);
                let mut b = [0u8; 8];
                b.copy_from_slice(&self.pie_state.q[qu][8..16]);
                write64(bus, addr, &b);
                self.set(as_, addr.wrapping_add((imm8 << 3) as u32));
                return None;
            }
            0x840004 => {
                // ee.vst.l.64.ip qv, as, imm8
                chk!(as_);
                let addr = self.a(as_);
                let mut b = [0u8; 8];
                b.copy_from_slice(&self.pie_state.q[qu][0..8]);
                write64(bus, addr, &b);
                self.set(as_, addr.wrapping_add((imm8 << 3) as u32));
                return None;
            }
            0x820004 => {
                // ee.vldbc.32.ip qu, as, imm4
                chk!(as_);
                let addr = self.a(as_);
                let w = bus.read32(addr & !3).to_le_bytes();
                for i in 0..4 {
                    self.pie_state.q[qu][i * 4..i * 4 + 4].copy_from_slice(&w);
                }
                self.set(as_, addr.wrapping_add((imm8 << 2) as u32));
                return None;
            }
            _ => {}
        }

        // Broadcast IP loads (imm1/imm2, mask 0xCF000F)
        match op & 0xCF000F {
            0x850004 => {
                // ee.vldbc.16.ip qu, as, imm2(14:8)<<1 (signed 7-bit stride)
                chk!(as_);
                let addr = self.a(as_);
                let h = bus.read16(addr & !1).to_le_bytes();
                for i in 0..8 {
                    self.pie_state.q[qu][i * 2..i * 2 + 2].copy_from_slice(&h);
                }
                self.set(as_, addr.wrapping_add((sext(op >> 8 & 0x7F, 7) << 1) as u32));
                return None;
            }
            0xC50004 => {
                // ee.vldbc.8.ip qu, as, imm1(14:8) (signed 7-bit stride)
                chk!(as_);
                let addr = self.a(as_);
                let b = bus.read8(addr);
                self.pie_state.q[qu].fill(b);
                self.set(as_, addr.wrapping_add(sext(op >> 8 & 0x7F, 7) as u32));
                return None;
            }
            0x860004 | 0xC60004 => {
                // ee.slcxxp.2q / ee.srcxxp.2q qs1, qs0, as, ad
                chk!(as_, ad);
                let qs0 = (op >> 12 & 7) as usize;
                let sh = (self.a(as_) & 0xF) as usize;
                let mut cat = [0u8; 32];
                cat[..16].copy_from_slice(&self.pie_state.q[qs0]);
                cat[16..].copy_from_slice(&self.pie_state.q[qu]);
                if op & 0xCF000F == 0x860004 {
                    // shift left by sh bytes
                    let mut n0 = [0u8; 16];
                    let mut n1 = [0u8; 16];
                    for i in 0..16 {
                        n0[i] = if i >= sh { cat[i - sh] } else { 0 };
                        n1[i] = cat[16 + i - sh];
                    }
                    self.pie_state.q[qs0] = n0;
                    self.pie_state.q[qu] = n1;
                } else {
                    // shift right by sh bytes
                    let mut n0 = [0u8; 16];
                    let mut n1 = [0u8; 16];
                    n0.copy_from_slice(&cat[sh..sh + 16]);
                    for i in 0..16 {
                        n1[i] = if 16 + i + sh < 32 { cat[16 + i + sh] } else { 0 };
                    }
                    self.pie_state.q[qs0] = n0;
                    self.pie_state.q[qu] = n1;
                }
                let next = self.a(as_).wrapping_add(self.a(ad));
                self.set(as_, next);
                return None;
            }
            _ => {}
        }

        // Accumulator / UA_STATE / LDQA IP loads/stores (mask 0xBF800F)
        match op & 0xBF800F {
            0x0E0004 => {
                // ee.ld.accx.ip
                chk!(as_);
                let addr = self.a(as_);
                let b = read64(bus, addr);
                self.pie_state.accx = sext40(i64::from_le_bytes(b));
                self.set(as_, addr.wrapping_add((imm8 << 3) as u32));
                return None;
            }
            0x020004 => {
                // ee.st.accx.ip
                chk!(as_);
                let addr = self.a(as_);
                let b = (self.pie_state.accx as u64 & 0xFF_FFFF_FFFF).to_le_bytes();
                write64(bus, addr, &b);
                self.set(as_, addr.wrapping_add((imm8 << 3) as u32));
                return None;
            }
            0x000004 | 0x060004 => {
                // ee.ld.qacc_l/h.l.128.ip
                chk!(as_);
                let addr = self.a(as_);
                let b = read128(bus, addr);
                let arr = if op & 0xBF800F == 0x000004 { &mut self.pie_state.qacc_l } else { &mut self.pie_state.qacc_h };
                for i in 0..4 {
                    arr[i] = u32::from_le_bytes([b[i * 4], b[i * 4 + 1], b[i * 4 + 2], b[i * 4 + 3]]);
                }
                self.set(as_, addr.wrapping_add((imm8 << 4) as u32));
                return None;
            }
            0x160004 | 0x1E0004 => {
                // ee.ld.qacc_l/h.h.32.ip
                chk!(as_);
                let addr = self.a(as_);
                let w = bus.read32(addr & !3);
                if op & 0xBF800F == 0x160004 {
                    self.pie_state.qacc_l[4] = w;
                } else {
                    self.pie_state.qacc_h[4] = w;
                }
                self.set(as_, addr.wrapping_add((imm8 << 2) as u32));
                return None;
            }
            0x0C0004 | 0x0D0004 => {
                // ee.st.qacc_l/h.l.128.ip
                chk!(as_);
                let addr = self.a(as_);
                let arr = if op & 0xBF800F == 0x0C0004 { self.pie_state.qacc_l } else { self.pie_state.qacc_h };
                let mut b = [0u8; 16];
                for i in 0..4 {
                    b[i * 4..i * 4 + 4].copy_from_slice(&arr[i].to_le_bytes());
                }
                write128(bus, addr, &b);
                self.set(as_, addr.wrapping_add((imm8 << 4) as u32));
                return None;
            }
            0x1D0004 | 0x120004 => {
                // ee.st.qacc_l/h.h.32.ip
                chk!(as_);
                let addr = self.a(as_);
                let w = if op & 0xBF800F == 0x1D0004 { self.pie_state.qacc_l[4] } else { self.pie_state.qacc_h[4] };
                bus.write32(addr & !3, w);
                self.set(as_, addr.wrapping_add((imm8 << 2) as u32));
                return None;
            }
            0x100004 => {
                // ee.ld.ua_state.ip
                chk!(as_);
                let addr = self.a(as_);
                self.pie_state.ua_state = read128(bus, addr);
                self.set(as_, addr.wrapping_add((imm8 << 4) as u32));
                return None;
            }
            0x1C0004 => {
                // ee.st.ua_state.ip
                chk!(as_);
                let addr = self.a(as_);
                let b = self.pie_state.ua_state;
                write128(bus, addr, &b);
                self.set(as_, addr.wrapping_add((imm8 << 4) as u32));
                return None;
            }
            0x010004 | 0x110004 | 0x050004 | 0x150004 => {
                // ee.ldqa.{s16,s8,u16,u8}.128.ip
                chk!(as_);
                let addr = self.a(as_);
                let b = read128(bus, addr);
                self.pie_load_qacc(op & 0xBF800F, &b);
                self.set(as_, addr.wrapping_add((imm8 << 4) as u32));
                return None;
            }
            _ => {}
        }

        // LDQA XP variants (mask 0xFFF00F)
        match op & 0xFFF00F {
            0x7E4004 | 0x714004 | 0x7A4004 | 0x704004 => {
                chk!(as_, ad);
                let addr = self.a(as_);
                let b = read128(bus, addr);
                let tag = match op & 0xFFF00F {
                    0x7E4004 => 0x010004,
                    0x714004 => 0x110004,
                    0x7A4004 => 0x050004,
                    _ => 0x150004,
                };
                self.pie_load_qacc(tag, &b);
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            _ => {}
        }

        // XP loads/stores + VRELU (mask 0xCF700F)
        match op & 0xCF700F {
            0x8D2004 => {
                // ee.vld.128.xp
                chk!(as_, ad);
                let addr = self.a(as_);
                self.pie_state.q[qu] = read128(bus, addr);
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            0x8D0004 => {
                // ee.ld.128.usar.xp
                chk!(as_, ad);
                let addr = self.a(as_);
                self.pie_state.sar_byte = (addr & 0xF) as u8;
                self.pie_state.q[qu] = read128(bus, addr);
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            0x8D7004 => {
                // ee.vst.128.xp
                chk!(as_, ad);
                let addr = self.a(as_);
                let data = self.pie_state.q[qu];
                write128(bus, addr, &data);
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            0x8D6004 => {
                // ee.vld.h.64.xp
                chk!(as_, ad);
                let addr = self.a(as_);
                let b = read64(bus, addr);
                self.pie_state.q[qu][8..16].copy_from_slice(&b);
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            0x8D3004 => {
                // ee.vld.l.64.xp
                chk!(as_, ad);
                let addr = self.a(as_);
                let b = read64(bus, addr);
                self.pie_state.q[qu][0..8].copy_from_slice(&b);
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            0xCD0004 => {
                // ee.vst.h.64.xp
                chk!(as_, ad);
                let addr = self.a(as_);
                let mut b = [0u8; 8];
                b.copy_from_slice(&self.pie_state.q[qu][8..16]);
                write64(bus, addr, &b);
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            0xCD4004 => {
                // ee.vst.l.64.xp
                chk!(as_, ad);
                let addr = self.a(as_);
                let mut b = [0u8; 8];
                b.copy_from_slice(&self.pie_state.q[qu][0..8]);
                write64(bus, addr, &b);
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            0x8D1004 => {
                // ee.vldbc.32.xp
                chk!(as_, ad);
                let addr = self.a(as_);
                let w = bus.read32(addr & !3).to_le_bytes();
                for i in 0..4 {
                    self.pie_state.q[qu][i * 4..i * 4 + 4].copy_from_slice(&w);
                }
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            0x8D4004 => {
                // ee.vldbc.16.xp
                chk!(as_, ad);
                let addr = self.a(as_);
                let h = bus.read16(addr & !1).to_le_bytes();
                for i in 0..8 {
                    self.pie_state.q[qu][i * 2..i * 2 + 2].copy_from_slice(&h);
                }
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            0x8D5004 => {
                // ee.vldbc.8.xp
                chk!(as_, ad);
                let addr = self.a(as_);
                let b = bus.read8(addr);
                self.pie_state.q[qu].fill(b);
                self.set(as_, addr.wrapping_add(self.a(ad)));
                return None;
            }
            0xCD1004 => {
                // ee.vrelu.s16 qs, ax(11:8), ay(7:4)
                chk!(as_, ad);
                let slope = self.a(ad) as i16 as i32;
                let sh = self.a(as_) & 31;
                for i in 0..8 {
                    let v = i16::from_le_bytes([self.pie_state.q[qu][2 * i], self.pie_state.q[qu][2 * i + 1]]);
                    if v < 0 {
                        let r = ((v as i32 * slope) >> sh).clamp(-32768, 32767) as i16;
                        self.pie_state.q[qu][2 * i..2 * i + 2].copy_from_slice(&r.to_le_bytes());
                    }
                }
                return None;
            }
            0xCD5004 => {
                // ee.vrelu.s8 qs, ax(11:8), ay(7:4)
                chk!(as_, ad);
                let slope = self.a(ad) as i8 as i32;
                let sh = self.a(as_) & 31;
                for i in 0..16 {
                    let v = self.pie_state.q[qu][i] as i8;
                    if v < 0 {
                        let r = ((v as i32 * slope) >> sh).clamp(-128, 127) as i8;
                        self.pie_state.q[qu][i] = r as u8;
                    }
                }
                return None;
            }
            _ => {}
        }

        // Vector ALU / compare / multiply / vsmulas (mask 0xCF20FF)
        let (qx, qy) = q_xy(op);
        match op & 0xCF20FF {
            0x8E0064 => { self.pie_alu(AluOp::AddS16, qu, qx, qy); return None; }
            0x8E0074 => { self.pie_alu(AluOp::AddS32, qu, qx, qy); return None; }
            0x8E0084 => { self.pie_alu(AluOp::AddS8, qu, qx, qy); return None; }
            0x8E0094 => { self.pie_alu(AluOp::CmpEqS16, qu, qx, qy); return None; }
            0x8E00A4 => { self.pie_alu(AluOp::CmpEqS32, qu, qx, qy); return None; }
            0x8E00B4 => { self.pie_alu(AluOp::CmpEqS8, qu, qx, qy); return None; }
            0x8E00C4 => { self.pie_alu(AluOp::CmpGtS16, qu, qx, qy); return None; }
            0x8E00D4 => { self.pie_alu(AluOp::CmpGtS32, qu, qx, qy); return None; }
            0x8E00E4 => { self.pie_alu(AluOp::CmpGtS8, qu, qx, qy); return None; }
            0x8E00F4 => { self.pie_alu(AluOp::CmpLtS16, qu, qx, qy); return None; }
            0x8E2004 => { self.pie_alu(AluOp::CmpLtS32, qu, qx, qy); return None; }
            0x8E2014 => { self.pie_alu(AluOp::CmpLtS8, qu, qx, qy); return None; }
            0x8E2024 => { self.pie_alu(AluOp::MaxS16, qu, qx, qy); return None; }
            0x8E2034 => { self.pie_alu(AluOp::MaxS32, qu, qx, qy); return None; }
            0x8E2044 => { self.pie_alu(AluOp::MaxS8, qu, qx, qy); return None; }
            0x8E2054 => { self.pie_alu(AluOp::MinS16, qu, qx, qy); return None; }
            0x8E2064 => { self.pie_alu(AluOp::MinS32, qu, qx, qy); return None; }
            0x8E2074 => { self.pie_alu(AluOp::MinS8, qu, qx, qy); return None; }
            0x8E2084 => { self.pie_alu(AluOp::MulS16, qu, qx, qy); return None; }
            0x8E2094 => { self.pie_alu(AluOp::MulS8, qu, qx, qy); return None; }
            0x8E20A4 => { self.pie_alu(AluOp::MulU16, qu, qx, qy); return None; }
            0x8E20B4 => { self.pie_alu(AluOp::MulU8, qu, qx, qy); return None; }
            0x8E20C4 => { self.pie_vsmulas(true, qx, qy, qu); return None; }
            0x8E20D4 => { self.pie_alu(AluOp::SubS16, qu, qx, qy); return None; }
            0x8E20E4 => { self.pie_alu(AluOp::SubS32, qu, qx, qy); return None; }
            0x8E20F4 => { self.pie_alu(AluOp::SubS8, qu, qx, qy); return None; }
            _ => {}
        }
        if op & 0xCF20EF == 0x8E0044 {
            // ee.vsmulas.s8.qacc qx, qy, sel16(21:20,15,4)
            let sel = (qu << 1) | ((op >> 4 & 1) as usize);
            self.pie_vsmulas(false, qx, qy, sel);
            return None;
        }
        if op & 0xCF20CF == 0x8E0004 {
            // ee.cmul.s16 qz, qx, qy, sel4(5:4)
            self.pie_cmul_s16(qu, qx, qy, op >> 4 & 3);
            return None;
        }
        if op & 0xCF200F == 0x8C0004 || op & 0xCF200F == 0x8C2004 {
            // ee.vprelu.s16 / s8 qz, qx, qy, ay(7:4)
            chk!(as_);
            let sh = self.a(as_) & 31;
            let x = self.pie_state.q[qx];
            let y = self.pie_state.q[qy];
            let mut out = [0u8; 16];
            if op & 0xCF200F == 0x8C0004 {
                for i in 0..8 {
                    let vx = i16::from_le_bytes([x[2 * i], x[2 * i + 1]]);
                    let vy = i16::from_le_bytes([y[2 * i], y[2 * i + 1]]);
                    let r = if vx < 0 { ((vx as i32 * vy as i32) >> sh).clamp(-32768, 32767) as i16 } else { vx };
                    out[2 * i..2 * i + 2].copy_from_slice(&r.to_le_bytes());
                }
            } else {
                for i in 0..16 {
                    let vx = x[i] as i8;
                    let vy = y[i] as i8;
                    let r = if vx < 0 { ((vx as i32 * vy as i32) >> sh).clamp(-128, 127) as i8 } else { vx };
                    out[i] = r as u8;
                }
            }
            self.pie_state.q[qu] = out;
            return None;
        }

        // VMULAS (non-fused x24, mask 0xFFA0FF)
        match op & 0xFFA0FF {
            0x1A0084 => { self.pie_mac(MacKind::S16, false, qx, qy); return None; }
            0x1A2084 => { self.pie_mac(MacKind::S16, true, qx, qy); return None; }
            0x1A00C4 => { self.pie_mac(MacKind::S8, false, qx, qy); return None; }
            0x1A20C4 => { self.pie_mac(MacKind::S8, true, qx, qy); return None; }
            0x0A0084 => { self.pie_mac(MacKind::U16, false, qx, qy); return None; }
            0x0A2084 => { self.pie_mac(MacKind::U16, true, qx, qy); return None; }
            0x0A00C4 => { self.pie_mac(MacKind::U8, false, qx, qy); return None; }
            0x0A20C4 => { self.pie_mac(MacKind::U8, true, qx, qy); return None; }
            _ => {}
        }

        // VMULAS.*.QACC.LDBC.INCP (mask 0xEF000F)
        match op & 0xEF000F {
            0x870004 | 0xA70004 | 0xC70004 | 0xE70004 => {
                chk!(as_);
                let kind = match op & 0xEF000F {
                    0x870004 => MacKind::S16,
                    0xA70004 => MacKind::S8,
                    0xC70004 => MacKind::U16,
                    _ => MacKind::U8,
                };
                self.pie_mac(kind, true, qx, qy);
                let dst = (((op >> 20 & 1) << 2) | ((op >> 15 & 1) << 1) | (op >> 13 & 1)) as usize;
                let addr = self.a(as_);
                match kind {
                    MacKind::S16 | MacKind::U16 => {
                        let h = bus.read16(addr & !1).to_le_bytes();
                        for i in 0..8 {
                            self.pie_state.q[dst][i * 2..i * 2 + 2].copy_from_slice(&h);
                        }
                        self.set(as_, addr.wrapping_add(2));
                    }
                    MacKind::S8 | MacKind::U8 => {
                        let b = bus.read8(addr);
                        self.pie_state.q[dst].fill(b);
                        self.set(as_, addr.wrapping_add(1));
                    }
                }
                return None;
            }
            _ => {}
        }

        // Bitwise logic, MOVI.32.A/Q (mask 0xCF730F)
        match op & 0xCF730F {
            0xCD3004 | 0xCD7004 | 0xCD3104 => {
                let lx = (((op >> 6 & 3) << 1) | (op >> 4 & 1)) as usize;
                let ly = (((op >> 10 & 3) << 1) | (op >> 5 & 1)) as usize;
                let tag = op & 0xCF730F;
                for i in 0..16 {
                    let a = self.pie_state.q[lx][i];
                    let b = self.pie_state.q[ly][i];
                    self.pie_state.q[qu][i] = match tag {
                        0xCD3004 => a & b,
                        0xCD7004 => a | b,
                        _ => a ^ b,
                    };
                }
                return None;
            }
            0xCD7104 => {
                // ee.movi.32.a qs, au(7:4), sel4(11:10)
                chk!(as_);
                let lane = ((op >> 10 & 3) as usize) * 4;
                let q = self.pie_state.q[qu];
                let w = u32::from_le_bytes([q[lane], q[lane + 1], q[lane + 2], q[lane + 3]]);
                self.set(as_, w);
                return None;
            }
            0xCD3204 => {
                // ee.movi.32.q qu, as(7:4), sel4(11:10)
                chk!(as_);
                let lane = ((op >> 10 & 3) as usize) * 4;
                let w = self.a(as_).to_le_bytes();
                self.pie_state.q[qu][lane..lane + 4].copy_from_slice(&w);
                return None;
            }
            _ => {}
        }

        // NOTQ / ZERO.Q / MOV.*.QACC / VLDBC / BITREV / SRCMB / VSL / VSR
        if op & 0xCF7F2F == 0xCD7F04 {
            let lx = (((op >> 6 & 3) << 1) | (op >> 4 & 1)) as usize;
            for i in 0..16 {
                self.pie_state.q[qu][i] = !self.pie_state.q[lx][i];
            }
            return None;
        }
        match op & 0xCF7FFF {
            0xCD7FA4 => { self.pie_state.q[qu] = [0; 16]; return None; }
            0xCD7F24 => { let b = self.pie_state.q[qu]; self.pie_load_qacc(0x010004, &b); return None; }
            0xCD7F34 => { let b = self.pie_state.q[qu]; self.pie_load_qacc(0x110004, &b); return None; }
            0xCD7F64 => { let b = self.pie_state.q[qu]; self.pie_load_qacc(0x050004, &b); return None; }
            0xCD7F74 => { let b = self.pie_state.q[qu]; self.pie_load_qacc(0x150004, &b); return None; }
            _ => {}
        }
        match op & 0xCF7F0F {
            0xCD7304 => {
                chk!(as_);
                let h = bus.read16(self.a(as_) & !1).to_le_bytes();
                for i in 0..8 { self.pie_state.q[qu][i * 2..i * 2 + 2].copy_from_slice(&h); }
                return None;
            }
            0xCD7704 => {
                chk!(as_);
                let w = bus.read32(self.a(as_) & !3).to_le_bytes();
                for i in 0..4 { self.pie_state.q[qu][i * 4..i * 4 + 4].copy_from_slice(&w); }
                return None;
            }
            0xCD3B04 => {
                chk!(as_);
                let b = bus.read8(self.a(as_));
                self.pie_state.q[qu].fill(b);
                return None;
            }
            0xCD7B04 => {
                // ee.bitrev qa, ax(7:4)
                chk!(as_);
                let w = self.pie_state.fft_bit_width.clamp(1, 15) as u32;
                let x = self.a(as_);
                let mut rev = 0u32;
                for i in 0..w {
                    if (x >> i) & 1 != 0 {
                        rev |= 1 << (w - 1 - i);
                    }
                }
                self.set(as_, rev);
                return None;
            }
            _ => {}
        }
        match op & 0xCF7B0F {
            0xCD7204 => {
                // ee.srcmb.s16.qacc qu, as(7:4), sel2(10)
                chk!(as_);
                let sh = self.a(as_) & 31;
                let round = (op >> 10 & 1) != 0;
                let mut out = [0u8; 16];
                for i in 0..8 {
                    let mut v = self.pie_state.qacc_read_40(i);
                    if round && sh > 0 { v += 1i64 << (sh - 1); }
                    let r = (v >> sh).clamp(-32768, 32767) as i16;
                    out[2 * i..2 * i + 2].copy_from_slice(&r.to_le_bytes());
                }
                self.pie_state.q[qu] = out;
                return None;
            }
            0xCD7A04 => {
                // ee.srcmb.s8.qacc qu, as(7:4), sel2(10)
                chk!(as_);
                let sh = self.a(as_) & 31;
                let round = (op >> 10 & 1) != 0;
                let mut out = [0u8; 16];
                for i in 0..16 {
                    let mut v = self.pie_state.qacc_read_20(i) as i64;
                    if round && sh > 0 { v += 1i64 << (sh - 1); }
                    out[i] = (v >> sh).clamp(-128, 127) as i8 as u8;
                }
                self.pie_state.q[qu] = out;
                return None;
            }
            0xCD3304 => {
                // ee.fft.vst.r32.decp qv, as(7:4), sar2(10)
                chk!(as_);
                let addr = self.a(as_);
                let q = self.pie_state.q[qu];
                write128(bus, addr, &q);
                self.set(as_, addr.wrapping_sub(16));
                return None;
            }
            _ => {}
        }
        match op & 0xCF7F8F {
            0xCD3F04 | 0xCD3F84 => {
                // ee.vsl.32 / ee.vsr.32 qa(6:4), qs(21:20,15)
                let qa = (op >> 4 & 7) as usize;
                let sh = self.sar.min(31);
                let src = self.pie_state.q[qu];
                let mut out = [0u8; 16];
                for i in 0..4 {
                    let w = u32::from_le_bytes([src[4 * i], src[4 * i + 1], src[4 * i + 2], src[4 * i + 3]]);
                    let r = if op & 0xCF7F8F == 0xCD3F04 { w << sh } else { ((w as i32) >> sh) as u32 };
                    out[4 * i..4 * i + 4].copy_from_slice(&r.to_le_bytes());
                }
                self.pie_state.q[qa] = out;
                return None;
            }
            _ => {}
        }

        // SRC.Q / SRC.Q.QUP (mask 0xCF0F8F)
        match op & 0xCF0F8F {
            0xCC0304 | 0xCC0704 => {
                let qa = (op >> 4 & 7) as usize;
                let qs0 = (op >> 12 & 7) as usize;
                let q1 = self.pie_state.q[qu];
                let out = self.pie_src_q(qs0, qu);
                self.pie_state.q[qa] = out;
                if op & 0xCF0F8F == 0xCC0704 {
                    self.pie_state.q[qs0] = q1;
                }
                return None;
            }
            _ => {}
        }

        // VZIP / VUNZIP (mask 0xCF0FFF)
        match op & 0xCF0FFF {
            0xCC0384 | 0xCC0394 | 0xCC03A4 | 0xCC03B4 | 0xCC03C4 | 0xCC03D4 => {
                let qs0 = (op >> 12 & 7) as usize;
                let a = self.pie_state.q[qs0];
                let b = self.pie_state.q[qu];
                let mut o0 = [0u8; 16];
                let mut o1 = [0u8; 16];
                let (zip, sz) = match op & 0xCF0FFF {
                    0xCC03A4 => (false, 1usize),
                    0xCC0384 => (false, 2),
                    0xCC0394 => (false, 4),
                    0xCC03D4 => (true, 1),
                    0xCC03B4 => (true, 2),
                    _ => (true, 4),
                };
                let n = 16 / sz;
                if zip {
                    for i in 0..n / 2 {
                        o0[2 * i * sz..(2 * i + 1) * sz].copy_from_slice(&a[i * sz..(i + 1) * sz]);
                        o0[(2 * i + 1) * sz..(2 * i + 2) * sz].copy_from_slice(&b[i * sz..(i + 1) * sz]);
                        let j = i + n / 2;
                        o1[2 * i * sz..(2 * i + 1) * sz].copy_from_slice(&a[j * sz..(j + 1) * sz]);
                        o1[(2 * i + 1) * sz..(2 * i + 2) * sz].copy_from_slice(&b[j * sz..(j + 1) * sz]);
                    }
                } else {
                    for i in 0..n / 2 {
                        o0[i * sz..(i + 1) * sz].copy_from_slice(&a[2 * i * sz..(2 * i + 1) * sz]);
                        o1[i * sz..(i + 1) * sz].copy_from_slice(&a[(2 * i + 1) * sz..(2 * i + 2) * sz]);
                        let j = i + n / 2;
                        o0[j * sz..(j + 1) * sz].copy_from_slice(&b[2 * i * sz..(2 * i + 1) * sz]);
                        o1[j * sz..(j + 1) * sz].copy_from_slice(&b[(2 * i + 1) * sz..(2 * i + 2) * sz]);
                    }
                }
                self.pie_state.q[qs0] = o0;
                self.pie_state.q[qu] = o1;
                return None;
            }
            _ => {}
        }

        // SLCI.2Q / SRCI.2Q / SRCQ.128.ST.INCP / VLDHBC.16.INCP (mask 0xCF0F0F)
        match op & 0xCF0F0F {
            0xCC0604 | 0xCC0A04 => {
                let qs0 = (op >> 12 & 7) as usize;
                let sh = (op >> 4 & 0xF) as usize;
                let mut cat = [0u8; 32];
                cat[..16].copy_from_slice(&self.pie_state.q[qs0]);
                cat[16..].copy_from_slice(&self.pie_state.q[qu]);
                let mut n0 = [0u8; 16];
                let mut n1 = [0u8; 16];
                if op & 0xCF0F0F == 0xCC0604 {
                    for i in 0..16 {
                        n0[i] = if i >= sh { cat[i - sh] } else { 0 };
                        n1[i] = cat[16 + i - sh];
                    }
                } else {
                    n0.copy_from_slice(&cat[sh..sh + 16]);
                    for i in 0..16 {
                        n1[i] = if 16 + i + sh < 32 { cat[16 + i + sh] } else { 0 };
                    }
                }
                self.pie_state.q[qs0] = n0;
                self.pie_state.q[qu] = n1;
                return None;
            }
            0xCC0E04 => {
                // ee.srcq.128.st.incp qs0(14:12), qs1(21:20,15), as(7:4)
                chk!(as_);
                let qs0 = (op >> 12 & 7) as usize;
                let out = self.pie_src_q(qs0, qu);
                let addr = self.a(as_);
                write128(bus, addr, &out);
                self.set(as_, addr.wrapping_add(16));
                return None;
            }
            0xCC0204 => {
                // ee.vldhbc.16.incp qu, qu1(14:12), as(7:4)
                chk!(as_);
                let qu1 = (op >> 12 & 7) as usize;
                let addr = self.a(as_);
                let h0 = bus.read16(addr & !1).to_le_bytes();
                let h1 = bus.read16((addr & !1).wrapping_add(2)).to_le_bytes();
                for i in 0..8 {
                    self.pie_state.q[qu][i * 2..i * 2 + 2].copy_from_slice(&h0);
                    self.pie_state.q[qu1][i * 2..i * 2 + 2].copy_from_slice(&h1);
                }
                self.set(as_, addr.wrapping_add(4));
                return None;
            }
            _ => {}
        }

        // EE.FFT.R2BF.S16 (mask 0xCF020F)
        if op & 0xCF020F == 0xCC0004 {
            let qa0 = qu;
            let qa1 = (op >> 12 & 7) as usize;
            let lx = (((op >> 6 & 3) << 1) | (op >> 4 & 1)) as usize;
            let ly = (((op >> 10 & 3) << 1) | (op >> 5 & 1)) as usize;
            let sh = ((op >> 8 & 1) as u32) + 1;
            let x = self.pie_state.q[lx];
            let y = self.pie_state.q[ly];
            let mut o0 = [0u8; 16];
            let mut o1 = [0u8; 16];
            for i in 0..8 {
                let a = i16::from_le_bytes([x[2 * i], x[2 * i + 1]]) as i32;
                let b = i16::from_le_bytes([y[2 * i], y[2 * i + 1]]) as i32;
                let s0 = ((a + b) >> sh).clamp(-32768, 32767) as i16;
                let s1 = ((a - b) >> sh).clamp(-32768, 32767) as i16;
                o0[2 * i..2 * i + 2].copy_from_slice(&s0.to_le_bytes());
                o1[2 * i..2 * i + 2].copy_from_slice(&s1.to_le_bytes());
            }
            self.pie_state.q[qa0] = o0;
            self.pie_state.q[qa1] = o1;
            return None;
        }

        // ESP32-S3 implements both PIE and standard Xtensa MAC16 in the op0 == 4 space.
        self.mac16(bus, op)
    }

    fn pie_load_qacc(&mut self, tag: u32, b: &[u8; 16]) {
        self.pie_state.qacc_l = [0; 5];
        self.pie_state.qacc_h = [0; 5];
        match tag {
            0x010004 => {
                for i in 0..8 {
                    let v = i16::from_le_bytes([b[2 * i], b[2 * i + 1]]) as i64;
                    self.pie_state.qacc_write_40(i, v);
                }
            }
            0x050004 => {
                for i in 0..8 {
                    let v = u16::from_le_bytes([b[2 * i], b[2 * i + 1]]) as i64;
                    self.pie_state.qacc_write_40(i, v);
                }
            }
            0x110004 => {
                for i in 0..16 {
                    self.pie_state.qacc_write_20(i, b[i] as i8 as i32);
                }
            }
            _ => {
                for i in 0..16 {
                    self.pie_state.qacc_write_20(i, b[i] as i32);
                }
            }
        }
    }

    /// Execute a 32-bit (`format_32`) ESP32-S3 PIE instruction.
    pub(crate) fn pie_f32<B: Bus>(&mut self, bus: &mut B, slot: u32) -> Option<Step> {
        let as_ = slot & 15;
        let ad = slot >> 4 & 15;

        macro_rules! chk {
            ($($n:expr),*) => {
                if false $(|| $n >= self.limit)* {
                    return Some(self.window_overflow());
                }
            };
        }

        // 1. Fused VMULAS.*.LD.IP.QUP (mask 0x1E00_0000, top nibble 0..7 -> vals 0x00..0x0E)
        let top5 = slot >> 24 & 0x1F;
        if top5 < 16 {
            // ee.vmulas.{s16,s8,u16,u8}.{accx,qacc}.ld.ip.qup
            chk!(as_);
            let sub = (slot >> 25) & 7;
            let (kind, to_qacc) = decode_vmulas_sub(sub);
            let qu = (slot >> 20 & 7) as usize;
            let qs1 = (slot >> 17 & 7) as usize;
            let qx = (slot >> 14 & 7) as usize;
            let qy = (slot >> 11 & 7) as usize;
            let qs0 = (slot >> 8 & 7) as usize;
            let imm = sext(((slot >> 23 & 3) << 4) | (slot >> 4 & 15), 6) << 4;
            let addr = self.a(as_);
            self.pie_mac(kind, to_qacc, qx, qy);
            let shifted = self.pie_src_q(qs0, qs1);
            self.pie_state.q[qs0] = shifted;
            self.pie_state.q[qu] = read128(bus, addr);
            self.set(as_, addr.wrapping_add(imm as u32));
            return None;
        }

        // 2. Fused VMULAS.*.LD.XP.QUP (mask 0x1F80_0000, vals 0x160..0x198)
        let top6 = slot >> 23 & 0x3F;
        if (0x2C..=0x33).contains(&top6) {
            chk!(as_, ad);
            let sub = top6 - 0x2C;
            let (kind, to_qacc) = decode_vmulas_sub(sub);
            let qu = (slot >> 20 & 7) as usize;
            let qs1 = (slot >> 17 & 7) as usize;
            let qx = (slot >> 14 & 7) as usize;
            let qy = (slot >> 11 & 7) as usize;
            let qs0 = (slot >> 8 & 7) as usize;
            let addr = self.a(as_);
            self.pie_mac(kind, to_qacc, qx, qy);
            let shifted = self.pie_src_q(qs0, qs1);
            self.pie_state.q[qs0] = shifted;
            self.pie_state.q[qu] = read128(bus, addr);
            self.set(as_, addr.wrapping_add(self.a(ad)));
            return None;
        }

        // 3. Fused VMULAS.*.LD.IP (mask 0x1E00_0700, bits 28:25 = 0xF, bit 8 = 0)
        //    and VMULAS.*.LD.XP (mask 0x1F80_0700, bits 28:23 = 0x3C, bit 8 = 1)
        if slot & 0x1E00_0700 == 0x1E00_0000 {
            chk!(as_);
            let sub = (slot >> 17) & 7;
            let (kind, to_qacc) = decode_vmulas_sub(sub);
            let qu = (slot >> 20 & 7) as usize;
            let qx = (slot >> 14 & 7) as usize;
            let qy = (slot >> 11 & 7) as usize;
            let imm = sext(((slot >> 23 & 3) << 4) | (slot >> 4 & 15), 6) << 4;
            let addr = self.a(as_);
            self.pie_mac(kind, to_qacc, qx, qy);
            self.pie_state.q[qu] = read128(bus, addr);
            self.set(as_, addr.wrapping_add(imm as u32));
            return None;
        }
        if slot & 0x1F80_0700 == 0x1E00_0100 {
            chk!(as_, ad);
            let sub = (slot >> 17) & 7;
            let (kind, to_qacc) = decode_vmulas_sub(sub);
            let qu = (slot >> 20 & 7) as usize;
            let qx = (slot >> 14 & 7) as usize;
            let qy = (slot >> 11 & 7) as usize;
            let addr = self.a(as_);
            self.pie_mac(kind, to_qacc, qx, qy);
            self.pie_state.q[qu] = read128(bus, addr);
            self.set(as_, addr.wrapping_add(self.a(ad)));
            return None;
        }

        // 4. LDF.128.IP/XP & STF.128.IP/XP (mask 0x1F00_0000)
        match slot & 0x1F00_0000 {
            0x1000_0000 | 0x1100_0000 => {
                let xp = slot & 0x1F00_0000 == 0x1100_0000;
                if xp { chk!(as_, ad); } else { chk!(as_); }
                let addr = self.a(as_);
                let b = read128(bus, addr);
                let fs = [(slot >> 8 & 15), (slot >> 12 & 15), (slot >> 16 & 15), (slot >> 20 & 15)];
                for (i, &f) in fs.iter().enumerate() {
                    let w = u32::from_le_bytes([b[i * 4], b[i * 4 + 1], b[i * 4 + 2], b[i * 4 + 3]]);
                    self.f[f as usize] = f32::from_bits(w);
                    self.exact[f as usize] = None;
                }
                let delta = if xp { self.a(ad) } else { (sext(slot >> 4 & 15, 4) << 4) as u32 };
                self.set(as_, addr.wrapping_add(delta));
                return None;
            }
            0x1200_0000 | 0x1300_0000 => {
                let xp = slot & 0x1F00_0000 == 0x1300_0000;
                if xp { chk!(as_, ad); } else { chk!(as_); }
                let addr = self.a(as_);
                let fs = [(slot >> 8 & 15), (slot >> 12 & 15), (slot >> 16 & 15), (slot >> 20 & 15)];
                let mut b = [0u8; 16];
                for (i, &f) in fs.iter().enumerate() {
                    b[i * 4..i * 4 + 4].copy_from_slice(&self.f[f as usize].to_bits().to_le_bytes());
                }
                write128(bus, addr, &b);
                let delta = if xp { self.a(ad) } else { (sext(slot >> 4 & 15, 4) << 4) as u32 };
                self.set(as_, addr.wrapping_add(delta));
                return None;
            }
            _ => {}
        }

        // 5. LDF.64.IP / STF.64.IP (mask 0x1F80_00E0)
        match slot & 0x1F80_00E0 {
            0x1C00_0040 | 0x1C00_0060 => {
                chk!(as_);
                let f0 = (slot >> 8 & 15) as usize;
                let f1 = (slot >> 12 & 15) as usize;
                let imm = sext(((slot >> 16 & 0x7F) << 1) | (slot >> 4 & 1), 8) << 3;
                let addr = self.a(as_);
                if slot & 0x1F80_00E0 == 0x1C00_0040 {
                    let b = read64(bus, addr);
                    self.f[f0] = f32::from_bits(u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
                    self.f[f1] = f32::from_bits(u32::from_le_bytes([b[4], b[5], b[6], b[7]]));
                    self.exact[f0] = None;
                    self.exact[f1] = None;
                } else {
                    let mut b = [0u8; 8];
                    b[0..4].copy_from_slice(&self.f[f0].to_bits().to_le_bytes());
                    b[4..8].copy_from_slice(&self.f[f1].to_bits().to_le_bytes());
                    write64(bus, addr, &b);
                }
                self.set(as_, addr.wrapping_add(imm as u32));
                return None;
            }
            _ => {}
        }

        // 6. SRC.Q.LD.IP / SRC.Q.LD.XP
        if slot & 0x1F80_00C0 == 0x1C00_0000 {
            chk!(as_);
            let qu = (slot >> 17 & 7) as usize;
            let qs0 = (slot >> 14 & 7) as usize;
            let qs1 = (slot >> 8 & 7) as usize;
            let imm = sext(((slot >> 20 & 7) << 5) | ((slot >> 11 & 7) << 2) | (slot >> 4 & 3), 8) << 4;
            let addr = self.a(as_);
            let out = self.pie_src_q(qs0, qs1);
            self.pie_state.q[qs0] = out;
            self.pie_state.q[qu] = read128(bus, addr);
            self.set(as_, addr.wrapping_add(imm as u32));
            return None;
        }
        if slot & 0x1FF0_3800 == 0x1D00_0000 {
            chk!(as_, ad);
            let qu = (slot >> 17 & 7) as usize;
            let qs0 = (slot >> 14 & 7) as usize;
            let qs1 = (slot >> 8 & 7) as usize;
            let addr = self.a(as_);
            let out = self.pie_src_q(qs0, qs1);
            self.pie_state.q[qs0] = out;
            self.pie_state.q[qu] = read128(bus, addr);
            self.set(as_, addr.wrapping_add(self.a(ad)));
            return None;
        }

        // 7. VMULAS.*.QACC.LDBC.INCP.QUP (mask 0x1F80_00F0)
        match slot & 0x1F80_00F0 {
            0x1C00_0080 | 0x1C00_0090 | 0x1C00_00A0 | 0x1C00_00B0 => {
                chk!(as_);
                let kind = match slot & 0x1F80_00F0 {
                    0x1C00_0080 => MacKind::S16,
                    0x1C00_0090 => MacKind::S8,
                    0x1C00_00A0 => MacKind::U16,
                    _ => MacKind::U8,
                };
                let qu = (slot >> 20 & 7) as usize;
                let qs1 = (slot >> 17 & 7) as usize;
                let qx = (slot >> 14 & 7) as usize;
                let qy = (slot >> 11 & 7) as usize;
                let qs0 = (slot >> 8 & 7) as usize;
                let addr = self.a(as_);
                self.pie_mac(kind, true, qx, qy);
                let out = self.pie_src_q(qs0, qs1);
                self.pie_state.q[qs0] = out;
                match kind {
                    MacKind::S16 | MacKind::U16 => {
                        let h = bus.read16(addr & !1).to_le_bytes();
                        for i in 0..8 { self.pie_state.q[qu][i * 2..i * 2 + 2].copy_from_slice(&h); }
                        self.set(as_, addr.wrapping_add(2));
                    }
                    MacKind::S8 | MacKind::U8 => {
                        let b = bus.read8(addr);
                        self.pie_state.q[qu].fill(b);
                        self.set(as_, addr.wrapping_add(1));
                    }
                }
                return None;
            }
            _ => {}
        }

        // 8. Fused ALU.LD.INCP & VSMULAS.LD.INCP (mask 0x1F80_07F0)
        let qu = (slot >> 20 & 7) as usize;
        let qa = (slot >> 17 & 7) as usize;
        let qx = (slot >> 14 & 7) as usize;
        let qy = (slot >> 11 & 7) as usize;
        let alu_ld = match slot & 0x1F80_07F0 {
            0x1C00_01C0 => Some(AluOp::AddS8),
            0x1C00_02D0 => Some(AluOp::AddS16),
            0x1C00_03D0 => Some(AluOp::AddS32),
            0x1C00_06D0 => Some(AluOp::SubS8),
            0x1C00_04D0 => Some(AluOp::SubS16),
            0x1C00_05D0 => Some(AluOp::SubS32),
            0x1C00_01F0 => Some(AluOp::MaxS8),
            0x1C00_01D0 => Some(AluOp::MaxS16),
            0x1C00_01E0 => Some(AluOp::MaxS32),
            0x1C00_02F0 => Some(AluOp::MinS8),
            0x1C00_02E0 => Some(AluOp::MinS16),
            0x1C00_03E0 => Some(AluOp::MinS32),
            0x1C00_04C0 => Some(AluOp::MulS8),
            0x1C00_03F0 => Some(AluOp::MulS16),
            0x1C00_06C0 => Some(AluOp::MulU8),
            0x1C00_05C0 => Some(AluOp::MulU16),
            _ => None,
        };
        if let Some(op_kind) = alu_ld {
            chk!(as_);
            let addr = self.a(as_);
            self.pie_alu(op_kind, qa, qx, qy);
            self.pie_state.q[qu] = read128(bus, addr);
            self.set(as_, addr.wrapping_add(16));
            return None;
        }
        if slot & 0x1F80_07F0 == 0x1C00_07C0 {
            // ee.vsmulas.s16.qacc.ld.incp
            chk!(as_);
            let addr = self.a(as_);
            self.pie_vsmulas(true, qx, qy, qa);
            self.pie_state.q[qu] = read128(bus, addr);
            self.set(as_, addr.wrapping_add(16));
            return None;
        }
        if slot & 0x1F80_06F0 == 0x1C00_02C0 {
            // ee.vsmulas.s8.qacc.ld.incp
            chk!(as_);
            let addr = self.a(as_);
            let sel = (qa << 1) | ((slot >> 8 & 1) as usize);
            self.pie_vsmulas(false, qx, qy, sel);
            self.pie_state.q[qu] = read128(bus, addr);
            self.set(as_, addr.wrapping_add(16));
            return None;
        }
        if slot & 0x1F80_07C0 == 0x1C00_00C0 {
            // ee.cmul.s16.ld.incp
            chk!(as_);
            let addr = self.a(as_);
            self.pie_cmul_s16(qa, qx, qy, slot >> 4 & 3);
            self.pie_state.q[qu] = read128(bus, addr);
            self.set(as_, addr.wrapping_add(16));
            return None;
        }

        // 9. Fused ALU.ST.INCP (mask 0x1FF0_00F0)
        let qv = (slot >> 8 & 7) as usize;
        let alu_st = match slot & 0x1FF0_00F0 {
            0x1C90_0000 => Some(AluOp::AddS16),
            0x1C90_0010 => Some(AluOp::AddS32),
            0x1C90_0020 => Some(AluOp::AddS8),
            0x1C90_0030 => Some(AluOp::MaxS16),
            0x1CA0_0000 => Some(AluOp::MaxS32),
            0x1CB0_0000 => Some(AluOp::MaxS8),
            0x1CA0_0010 => Some(AluOp::MinS16),
            0x1CB0_0010 => Some(AluOp::MinS32),
            0x1CA0_0020 => Some(AluOp::MinS8),
            0x1CB0_0020 => Some(AluOp::MulS16),
            0x1CA0_0030 => Some(AluOp::MulS8),
            0x1CB0_0030 => Some(AluOp::MulU16),
            0x1D10_0000 => Some(AluOp::MulU8),
            0x1D10_0010 => Some(AluOp::SubS16),
            0x1D10_0020 => Some(AluOp::SubS32),
            0x1D10_0030 => Some(AluOp::SubS8),
            _ => None,
        };
        if let Some(op_kind) = alu_st {
            chk!(as_);
            let addr = self.a(as_);
            let st_data = self.pie_state.q[qv];
            write128(bus, addr, &st_data);
            self.set(as_, addr.wrapping_add(16));
            self.pie_alu(op_kind, qa, qx, qy);
            return None;
        }
        if slot & 0x1FF0_00C0 == 0x1C80_0000 {
            // ee.cmul.s16.st.incp
            chk!(as_);
            let addr = self.a(as_);
            let st_data = self.pie_state.q[qv];
            write128(bus, addr, &st_data);
            self.set(as_, addr.wrapping_add(16));
            self.pie_cmul_s16(qa, qx, qy, slot >> 4 & 3);
            return None;
        }
        if slot & 0x1FC0_07F0 == 0x1C00_07D0 {
            // ee.ldxq.32 qu(19:17), qs(16:14), as(3:0), sel4(21:20), sel8(13:11)
            chk!(as_);
            let sel4 = (slot >> 20 & 3) as usize;
            let sel8 = (slot >> 11 & 7) as usize;
            let off = u16::from_le_bytes([self.pie_state.q[qx][2 * sel8], self.pie_state.q[qx][2 * sel8 + 1]]) as u32;
            let w = bus.read32(self.a(as_).wrapping_add(off << 2) & !3);
            self.pie_state.q[qa][4 * sel4..4 * sel4 + 4].copy_from_slice(&w.to_le_bytes());
            return None;
        }
        if slot & 0x1FCE_00F0 == 0x1CC0_0000 {
            // ee.stxq.32 qv(10:8), qs(16:14), as(3:0), sel4(21:20), sel8(13:11)
            chk!(as_);
            let sel4 = (slot >> 20 & 3) as usize;
            let sel8 = (slot >> 11 & 7) as usize;
            let off = u16::from_le_bytes([self.pie_state.q[qx][2 * sel8], self.pie_state.q[qx][2 * sel8 + 1]]) as u32;
            let q = self.pie_state.q[qv];
            let w = u32::from_le_bytes([q[4 * sel4], q[4 * sel4 + 1], q[4 * sel4 + 2], q[4 * sel4 + 3]]);
            bus.write32(self.a(as_).wrapping_add(off << 2) & !3, w);
            return None;
        }

        Some(self.exception(EXC_ILLEGAL))
    }
}

#[inline]
fn decode_vmulas_sub(sub: u32) -> (MacKind, bool) {
    match sub & 7 {
        0 => (MacKind::S16, false),
        1 => (MacKind::S16, true),
        2 => (MacKind::S8, false),
        3 => (MacKind::S8, true),
        4 => (MacKind::U16, false),
        5 => (MacKind::U16, true),
        6 => (MacKind::U8, false),
        _ => (MacKind::U8, true),
    }
}
