//! RCC, flash controller, PWR, BKP, RTC, watchdogs and CRC.

use crate::{Soc, CLOCK_HZ, FLASH_SIZE, NEVER};

pub struct Misc {
    cr: u32,
    pub cfgr: u32,
    /// CIR, APB2RSTR, APB1RSTR, AHBENR, APB2ENR, APB1ENR, BDCR, CSR.
    rcc: [u32; 8],
    acr: u32,
    key: u8,
    flash_cr: u32,
    flash_sr: u32,
    flash_ar: u32,
    pwr: [u32; 2],
    bkp: [u32; 32],
    rtc_crh: u32,
    rtc_prl: u32,
    rtc_base: u64,
    rtc_count: u32,
    rtc_alarm: u32,
    rtc_flags: u32,
    rtc_last_sec: u32,
    rtc_alarm_fired: bool,
    iwdg_rlr: u32,
    iwdg_pr: u32,
    iwdg_at: u64,
    iwdg_on: bool,
    crc: u32,
    crc_idr: u32,
}

impl Misc {
    pub const fn new() -> Misc {
        Misc {
            cr: 0x83,
            cfgr: 0,
            rcc: [0, 0, 0, 0x14, 0, 0, 0, 0x0C00_0000],
            acr: 0x30,
            key: 0,
            flash_cr: 0x80,
            flash_sr: 0,
            flash_ar: 0,
            pwr: [0; 2],
            bkp: [0; 32],
            rtc_crh: 0,
            rtc_prl: 0x8000,
            rtc_base: 0,
            rtc_count: 0,
            rtc_alarm: u32::MAX,
            rtc_flags: 0x20,
            rtc_last_sec: 0,
            rtc_alarm_fired: false,
            iwdg_rlr: 0xFFF,
            iwdg_pr: 0,
            iwdg_at: NEVER,
            iwdg_on: false,
            crc: u32::MAX,
            crc_idr: 0,
        }
    }

    /// Backup registers and the RTC survive a reset.
    pub fn reset(&mut self) {
        let old = core::mem::replace(self, Misc::new());
        self.bkp = old.bkp;
        self.rcc[6] = old.rcc[6];
        self.rcc[7] = old.rcc[7];
        self.rtc_prl = old.rtc_prl;
        self.rtc_base = old.rtc_base;
        self.rtc_count = old.rtc_count;
        self.rtc_alarm = old.rtc_alarm;
        self.rtc_last_sec = old.rtc_last_sec;
        // Preserve PWR_CSR standby/wakeup flags (WUF, SBF) across standby reset.
        self.pwr[1] = old.pwr[1] & 3;
    }

    pub fn power_on(&mut self) {
        self.bkp = [0; 32];
        self.rcc[6] = 0;
        self.rcc[7] = 0x0C00_0000;
        self.pwr = [0; 2];
    }

    pub fn pwr_standby(&self) -> bool {
        self.pwr[0] & 2 != 0
    }

    pub fn pwr_ewup(&self) -> bool {
        self.pwr[1] & (1 << 8) != 0
    }

    pub fn set_standby_wakeup(&mut self) {
        self.pwr[1] |= 3; // WUF | SBF
    }

    fn rtc_step_ticks(&self) -> u64 {
        ((self.rtc_prl as u64 + 1).max(1) * CLOCK_HZ / 32768).max(1)
    }

    pub fn rtc_now_at(&self, now: u64) -> u32 {
        let ticks = (now.saturating_sub(self.rtc_base)) * 32768 / CLOCK_HZ;
        self.rtc_count.wrapping_add((ticks / (self.rtc_prl as u64 + 1).max(1)) as u32)
    }

    pub fn next(&self, now: u64) -> u64 {
        let mut best = self.iwdg_at;
        let rtc_on = self.rcc[6] & (1 << 15) != 0;
        if rtc_on || (self.rtc_crh & 3 != 0) {
            let step = self.rtc_step_ticks();
            let cur = self.rtc_now_at(now);
            let elapsed_steps = cur.wrapping_sub(self.rtc_count) as u64;
            if self.rtc_crh & 1 != 0 {
                // Next RTC second interrupt
                let next_sec = self.rtc_base.saturating_add((elapsed_steps + 1).saturating_mul(step));
                best = best.min(next_sec.max(now + 1));
            }
            if (self.rtc_crh & 2 != 0 || self.pwr_standby()) && !self.rtc_alarm_fired {
                let delta = self.rtc_alarm.wrapping_sub(cur) as u64;
                if delta > 0 && delta < 86_400 {
                    let at = self.rtc_base.saturating_add((elapsed_steps + delta).saturating_mul(step));
                    best = best.min(at.max(now + 1));
                }
            }
        }
        best
    }

    pub fn irq(&self) -> u128 {
        let rtc = ((self.rtc_flags & self.rtc_crh & 7 != 0) as u128) << 3;
        let alarm = ((self.rtc_flags & 2 != 0 && self.rtc_crh & 2 != 0) as u128) << 41;
        rtc | alarm
    }
}

impl Soc {
    /// Recompute the core clock from the RCC.
    pub fn clocks(&mut self) {
        let m = &self.misc;
        let pll_src = if m.cfgr >> 16 & 1 == 0 {
            4_000_000
        } else if m.cfgr >> 17 & 1 != 0 {
            4_000_000
        } else {
            8_000_000
        };
        let mul = (m.cfgr >> 18 & 15).min(14) as u64 + 2;
        let sys: u64 = if m.cfgr & 3 == 2 { pll_src * mul } else { 8_000_000 };
        let h = m.cfgr >> 4 & 15;
        let div = if h < 8 { 1 } else { [2, 4, 8, 16, 64, 128, 256, 512][h as usize - 8] };
        let ratio = (CLOCK_HZ << 16) * div / sys;
        if ratio != self.ratio {
            self.ratio = ratio;
        }
        self.tim_clocks();
    }

    fn rtc_now(&self) -> u32 {
        self.misc.rtc_now_at(self.now)
    }

    pub fn misc_service(&mut self) {
        if self.now >= self.misc.iwdg_at {
            self.misc.iwdg_at = NEVER;
            self.misc.rcc[7] |= 1 << 29;
            self.reset_request = true;
        }
        let cur = self.rtc_now();
        let prev = self.misc.rtc_last_sec;
        if cur != prev {
            self.misc.rtc_last_sec = cur;
            self.misc.rtc_flags |= 1; // SECF
            if cur == 0 {
                self.misc.rtc_flags |= 4; // OWF
            }
        }
        if !self.misc.rtc_alarm_fired {
            let passed = cur == self.misc.rtc_alarm
                || (cur != prev && cur.wrapping_sub(prev) >= self.misc.rtc_alarm.wrapping_sub(prev) && self.misc.rtc_alarm != prev);
            if passed {
                self.misc.rtc_alarm_fired = true;
                self.misc.rtc_flags |= 2; // ALRF
            }
        }
    }

    fn iwdg_kick(&mut self) {
        if self.misc.iwdg_on {
            let t = (self.misc.iwdg_rlr as u64 + 1) * (4 << self.misc.iwdg_pr) * CLOCK_HZ / 40_000;
            self.misc.iwdg_at = self.now + t;
        }
    }

    pub fn flash_program(&mut self, off: u32, v: u16) {
        if self.misc.flash_cr & 0x81 != 1 {
            return;
        }
        let o = off as usize & !1;
        let old = u16::from_le_bytes([self.flash[o], self.flash[o + 1]]);
        if old != 0xFFFF && v != 0 {
            self.misc.flash_sr |= 4;
            return;
        }
        self.flash[o..o + 2].copy_from_slice(&v.to_le_bytes());
        self.misc.flash_sr |= 0x20;
    }

    pub fn misc_read(&mut self, a: u32) -> u32 {
        let off = a & 0x3FC;
        let m = &self.misc;
        match a & !0x3FF {
            0x4002_1000 => match off {
                0x00 => m.cr,
                0x04 => m.cfgr & !0xC | (m.cfgr & 3) << 2,
                0x08..=0x24 => {
                    let v = m.rcc[(off - 8) as usize / 4];
                    // LSE and LSI are ready once enabled.
                    if off >= 0x20 { v | (v & 1) << 1 } else { v }
                }
                _ => 0,
            },
            0x4002_2000 => match off {
                0x00 => m.acr,
                0x0C => m.flash_sr,
                0x10 => m.flash_cr,
                0x14 => m.flash_ar,
                0x1C => 0x03FF_FFFC,
                0x20 => u32::MAX,
                _ => 0,
            },
            0x4000_7000 => m.pwr.get(off as usize / 4).copied().unwrap_or(0),
            0x4000_6C00 => m.bkp.get(off as usize / 4).copied().unwrap_or(0),
            0x4000_2800 => {
                let n = self.rtc_now();
                let m = &self.misc;
                match off {
                    0x00 => m.rtc_crh,
                    // Always synchronised and idle.
                    0x04 => m.rtc_flags | 0x28,
                    0x10 => 0,
                    0x14 => ((m.rtc_prl as u64) - (self.now - m.rtc_base) * 32768 / CLOCK_HZ % (m.rtc_prl as u64 + 1)) as u32,
                    0x18 => n >> 16,
                    0x1C => n & 0xFFFF,
                    0x20 => m.rtc_alarm >> 16,
                    0x24 => m.rtc_alarm & 0xFFFF,
                    _ => 0,
                }
            }
            0x4000_3000 => match off {
                0x04 => m.iwdg_pr,
                0x08 => m.iwdg_rlr,
                _ => 0,
            },
            0x4002_3000 => match off {
                0 => m.crc,
                4 => m.crc_idr,
                _ => 0,
            },
            _ => 0,
        }
    }

    pub fn misc_write(&mut self, a: u32, v: u32) {
        let off = a & 0x3FC;
        let now = self.now;
        let m = &mut self.misc;
        match a & !0x3FF {
            0x4002_1000 => match off {
                0x00 => {
                    // Oscillators and the PLL are ready at once.
                    let on = v & 0x0105_0001;
                    m.cr = v & 0x010D_00F9 | (on & 0x0101_0001) << 1;
                }
                0x04 => {
                    m.cfgr = v;
                    self.clocks();
                }
                0x24 => {
                    let clear = v >> 24 & 1 != 0;
                    let keep = if clear { 0 } else { m.rcc[7] & 0xFC00_0000 };
                    m.rcc[7] = keep | v & 1;
                }
                0x08..=0x20 => m.rcc[(off - 8) as usize / 4] = v,
                _ => {}
            },
            0x4002_2000 => match off {
                0x00 => m.acr = v & 0x1F | (v & 0x10) << 1,
                0x04 => {
                    m.key = match (m.key, v) {
                        (0, 0x4567_0123) => 1,
                        (1, 0xCDEF_89AB) => {
                            m.flash_cr &= !0x80;
                            0
                        }
                        _ => 0,
                    };
                }
                0x0C => m.flash_sr &= !v,
                0x10 => {
                    m.flash_cr = v & !0x40 | m.flash_cr & v & 0x80;
                    if v & 0x40 != 0 && m.flash_cr & 0x80 == 0 {
                        let o = (m.flash_ar & 0x1_FC00) as usize;
                        m.flash_sr |= 0x20;
                        if v & 4 != 0 {
                            self.flash.fill(0xFF);
                        } else if v & 2 != 0 && o < FLASH_SIZE {
                            self.flash[o..o + 1024].fill(0xFF);
                        }
                    }
                }
                0x14 => m.flash_ar = v,
                _ => {}
            },
            0x4000_7000 => match off {
                0x00 => {
                    if v & 4 != 0 {
                        m.pwr[1] &= !1; // CWUF clears WUF
                    }
                    if v & 8 != 0 {
                        m.pwr[1] &= !2; // CSBF clears SBF
                    }
                    m.pwr[0] = v & !0x0C;
                }
                0x04 => {
                    m.pwr[1] = (m.pwr[1] & 7) | (v & !7);
                }
                _ => {}
            },
            0x4000_6C00 => {
                if let Some(r) = m.bkp.get_mut(off as usize / 4) {
                    *r = v & 0xFFFF;
                }
            }
            0x4000_2800 => {
                let n = self.rtc_now();
                let m = &mut self.misc;
                match off {
                    0x00 => m.rtc_crh = v,
                    0x04 => m.rtc_flags &= v | !7,
                    0x08 => m.rtc_prl = m.rtc_prl & 0xFFFF | (v & 15) << 16,
                    0x0C => m.rtc_prl = m.rtc_prl & 0xF_0000 | v & 0xFFFF,
                    0x18 | 0x1C => {
                        m.rtc_count = if off == 0x18 { n & 0xFFFF | v << 16 } else { n & 0xFFFF_0000 | v & 0xFFFF };
                        m.rtc_last_sec = m.rtc_count;
                        m.rtc_base = now;
                    }
                    0x20 => {
                        m.rtc_alarm = m.rtc_alarm & 0xFFFF | v << 16;
                        m.rtc_alarm_fired = false;
                    }
                    0x24 => {
                        m.rtc_alarm = m.rtc_alarm & 0xFFFF_0000 | v & 0xFFFF;
                        m.rtc_alarm_fired = false;
                    }
                    _ => {}
                }
            }
            0x4000_3000 => {
                match off {
                    0x00 if v & 0xFFFF == 0xCCCC => m.iwdg_on = true,
                    0x00 if v & 0xFFFF == 0xAAAA => {}
                    0x04 => {
                        m.iwdg_pr = (v & 7).min(6);
                        return;
                    }
                    0x08 => {
                        m.iwdg_rlr = v & 0xFFF;
                        return;
                    }
                    _ => return,
                }
                self.iwdg_kick();
            }
            0x4002_3000 => match off {
                0 => {
                    let mut c = m.crc ^ v;
                    for _ in 0..32 {
                        c = c << 1 ^ if c >> 31 != 0 { 0x04C1_1DB7 } else { 0 };
                    }
                    m.crc = c;
                }
                4 => m.crc_idr = v & 0xFF,
                8 => m.crc = u32::MAX,
                _ => {}
            },
            _ => {}
        }
    }
}
