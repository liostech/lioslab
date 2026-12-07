//! System registers, exceptions and barriers.

use crate::{mmu, Bus, Cpu, Res, Trap};

const OTHER: usize = 256;

pub struct SysRegs {
    pub sctlr: [u64; 4],
    pub ttbr0: [u64; 4],
    pub ttbr1: u64,
    pub tcr: [u64; 4],
    pub vbar: [u64; 4],
    pub esr: [u64; 4],
    pub far: [u64; 4],
    pub elr: [u64; 4],
    pub spsr: [u64; 4],
    pub hcr: u64,
    pub cpacr: u64,
    pub par: u64,
    /// Registers that only store what is written.
    other: [(u32, u64); OTHER],
}

impl SysRegs {
    pub const fn new() -> SysRegs {
        SysRegs {
            sctlr: [0, 0x30D0_0800, 0x30C5_0830, 0],
            ttbr0: [0; 4],
            ttbr1: 0,
            tcr: [0; 4],
            vbar: [0; 4],
            esr: [0; 4],
            far: [0; 4],
            elr: [0; 4],
            spsr: [0; 4],
            hcr: 0x8000_0000,
            cpacr: 0,
            par: 0,
            other: [(0, 0); OTHER],
        }
    }
}

const fn key(op0: u32, op1: u32, crn: u32, crm: u32, op2: u32) -> u32 {
    op0 << 14 | op1 << 11 | crn << 7 | crm << 3 | op2
}

impl Cpu {
    pub fn elr(&self, el: usize) -> u64 {
        self.sr.elr[el & 3]
    }
    pub fn esr(&self, el: usize) -> u64 {
        self.sr.esr[el & 3]
    }
    pub fn far(&self, el: usize) -> u64 {
        self.sr.far[el & 3]
    }
    pub fn vbar(&self, el: usize) -> u64 {
        self.sr.vbar[el & 3]
    }

    fn enter(&mut self, target: usize, offset: u64, ret: u64) {
        let from = self.el as usize;
        self.effect = true;
        self.stop = true;
        let spsr = self.spsr() as u64;
        self.sr.spsr[target] = spsr;
        self.sr.elr[target] = ret;
        let group = if from < target { 0x400 } else if self.spsel { 0x200 } else { 0 };
        self.el = target as u8;
        self.spsel = true;
        self.daif = 0x3C0;
        self.pc = (self.sr.vbar[target] & !0x7FF) + group + offset;
        self.clear_exclusive();
        self.new_space();
    }

    /// Returns whether an interrupt was taken.
    pub(crate) fn take_interrupt(&mut self) -> bool {
        for (line, mask, route, offset) in [(self.fiq, 0x40, 8u64, 0x100u64), (self.irq, 0x80, 16, 0x80)] {
            if !line {
                continue;
            }
            let target = if self.sr.hcr & (route | 1 << 27) != 0 { 2 } else { 1 };
            if (self.el as usize) > target {
                continue;
            }
            // Masks apply at the target level itself; from below, EL2 always wins.
            let masked = self.daif & mask != 0 && !(target == 2 && self.el < 2);
            if masked {
                continue;
            }
            self.sleeping = false;
            let pc = self.pc;
            self.enter(target, offset, pc);
            self.last_vector = self.pc;
            return true;
        }
        false
    }

    pub(crate) fn trap(&mut self, t: Trap) {
        let pc = self.pc;
        if pc == self.last_vector && !matches!(t, Trap::Svc(_) | Trap::Hvc(_)) {
            self.lockup = true;
            return;
        }
        self.fault_pc = pc;
        let mut target = (self.el as usize).max(1);
        if self.el == 0 && self.sr.hcr >> 27 & 1 != 0 {
            target = 2;
        }
        let same = self.el as usize == target;
        let mut ret = pc;
        let (ec, iss) = match t {
            Trap::Undefined => (0, 0),
            Trap::Svc(n) => {
                ret = pc + 4;
                (0x15, n as u32)
            }
            Trap::Hvc(n) => {
                ret = pc + 4;
                target = 2;
                (0x16, n as u32)
            }
            Trap::Smc(n) => {
                // No EL3 firmware: treated as undefined, as QEMU does without one.
                let _ = n;
                (0, 0)
            }
            Trap::Brk(n) => (0x3C, n as u32),
            Trap::Data(va, fsc, write) => {
                self.sr.far[target] = va;
                (0x24 + same as u32, fsc | (write as u32) << 6)
            }
            Trap::Fetch(va, fsc) => {
                self.sr.far[target] = va;
                (0x20 + same as u32, fsc)
            }
            Trap::PcAlign => {
                self.sr.far[target] = pc;
                (0x22, 0)
            }
        };
        self.sr.esr[target] = (ec << 26 | 1 << 25 | iss) as u64;
        self.enter(target, 0, ret);
        self.last_vector = self.pc;
    }

    pub(crate) fn eret(&mut self) {
        let el = self.el as usize;
        self.effect = true;
        self.stop = true;
        let spsr = self.sr.spsr[el] as u32;
        self.pc = self.sr.elr[el];
        self.set_nzcv(spsr);
        self.daif = spsr & 0x3C0;
        let to = (spsr >> 2 & 3) as u8;
        // Returning upwards or to AArch32 is illegal; stay put.
        if to <= self.el && spsr & 16 == 0 {
            self.el = to;
            self.spsel = spsr & 1 != 0;
        }
        self.clear_exclusive();
        self.event = true;
        self.new_space();
    }

    pub(crate) fn system<B: Bus>(&mut self, bus: &mut B, i: u32) -> Res {
        let (l, op0, op1, crn, crm, op2, rt) =
            (i >> 21 & 1, i >> 19 & 3, i >> 16 & 7, i >> 12 & 15, i >> 8 & 15, i >> 5 & 7, i & 31);
        if i >> 22 & 7 != 4 {
            return self.undef(i);
        }
        // YIELD and barriers change nothing; counter reads report themselves.
        self.effect |= l == 0 && (op0 != 0 || crn == 4 || crn == 2 && crm == 0 && op2 > 1) || l == 1 && crn == 9;
        self.stop |= self.effect;
        if op0 == 0 {
            match (op1, crn) {
                (3, 2) => match (crm, op2) {
                    (0, 2) => {
                        // WFE
                        if self.event {
                            self.event = false;
                        } else {
                            self.sleeping = true;
                            self.waiting_event = true;
                        }
                    }
                    (0, 3) => {
                        self.sleeping = true;
                        self.waiting_event = false;
                    }
                    (0, 4) => {
                        self.sev = true;
                        self.event = true;
                    }
                    (0, 5) => self.event = true,
                    _ => {}
                },
                (3, 3) => {
                    if op2 == 2 {
                        self.clear_exclusive();
                    }
                }
                (_, 4) => {
                    if self.el == 0 && (op1 != 3 || (self.sr.sctlr[1] & (1 << 9)) == 0) {
                        return self.undef(i);
                    }
                    match (op1, op2) {
                        (0, 5) => self.spsel = crm & 1 != 0,
                        (3, 6) => self.daif |= crm << 6,
                        (3, 7) => self.daif &= !(crm << 6),
                        _ => return self.undef(i),
                    }
                }
                _ => return self.undef(i),
            }
            return Ok(());
        }
        if op0 == 1 {
            let min = match op1 {
                0..=2 => 1,
                3 => 0,
                4 => 2,
                5 => 1,
                _ => 3,
            };
            if self.el < min {
                return self.undef(i);
            }
            return self.sys_op(bus, i, op1, crn, crm, op2, rt);
        }
        let k = key(op0, op1, crn, crm, op2);
        // Privilege is encoded in op1.
        let min = match op1 {
            0..=2 => 1,
            3 => 0,
            4 => 2,
            5 => 1,
            _ => 3,
        };
        if self.el < min {
            return self.undef(i);
        }
        if l == 1 {
            let v = match self.sys_read(bus, k) {
                Some(v) => v,
                None => return self.undef(i),
            };
            self.set(rt, v);
        } else {
            let v = self.r(rt);
            if !self.sys_write(bus, k, v) {
                return self.undef(i);
            }
        }
        Ok(())
    }

    fn sys_op<B: Bus>(&mut self, bus: &mut B, i: u32, op1: u32, crn: u32, crm: u32, op2: u32, rt: u32) -> Res {
        match (crn, crm) {
            // DC ZVA
            (7, 4) if op1 == 3 && op2 == 1 => {
                let va = self.r(rt) & !63;
                for k in 0..8 {
                    self.st(bus, va + k * 8, 8, 0)?;
                }
            }
            (7, 8) => {
                let va = self.r(rt);
                let (el, kind) = match (op1, op2) {
                    (0, 0) => (1, mmu::READ),
                    (0, 1) => (1, mmu::WRITE),
                    (0, 2) => (0, mmu::READ),
                    (0, 3) => (0, mmu::WRITE),
                    (4, 0) => (2, mmu::READ),
                    (4, 1) => (2, mmu::WRITE),
                    (4, 4 | 6) => (1, mmu::READ),
                    _ => (1, mmu::WRITE),
                };
                self.sr.par = self.address_translate(bus, va, el, kind);
            }
            // Cache maintenance: there is no cache.
            (7, _) => {}
            (8, _) => {
                // By address: VAE1, VAAE1 and their last-level forms.
                let one = op1 == 0 && op2 & 1 != 0;
                let page = if one { self.r(rt) & 0xFFF_FFFF_FFFF } else { u64::MAX };
                self.invalidate(page);
                if crm == 3 {
                    self.shootdown = Some(page);
                }
            }
            _ => return self.undef(i),
        }
        Ok(())
    }

    fn sys_read<B: Bus>(&mut self, bus: &mut B, k: u32) -> Option<u64> {
        let el = match k >> 11 & 7 {
            4 => 2,
            _ => 1usize,
        };
        Some(match k {
            _ if k == key(3, 0, 4, 2, 2) => (self.el as u64) << 2,
            _ if k == key(3, 0, 4, 2, 0) => self.spsel as u64,
            _ if k == key(3, 3, 4, 2, 0) => self.nzcv() as u64,
            _ if k == key(3, 3, 4, 2, 1) => self.daif as u64,
            _ if k == key(3, 3, 4, 4, 0) => self.fpcr as u64,
            _ if k == key(3, 3, 4, 4, 1) => self.fpsr as u64,
            _ if k == key(3, 0, 4, 1, 0) => self.sp[0],
            _ if k == key(3, 4, 4, 1, 0) => self.sp[1],
            _ if k == key(3, 0, 0, 0, 0) => 0x410F_D034,
            _ if k == key(3, 0, 0, 0, 5) => 0x8000_0000 | self.id as u64,
            _ if k == key(3, 0, 0, 0, 6) => 0,
            // PFR0: EL0..EL2 AArch64, FP and SIMD.
            _ if k == key(3, 0, 0, 4, 0) => 0x0222,
            _ if k == key(3, 0, 0, 5, 0) => 0x6,
            // ISAR0: CRC32.
            _ if k == key(3, 0, 0, 6, 0) => 0x1_0000,
            // MMFR0: 40-bit PA, 4K and 64K granules.
            _ if k == key(3, 0, 0, 7, 0) => 0x0000_1122,
            _ if k >> 7 == key(3, 0, 0, 0, 0) >> 7 => 0,
            _ if k == key(3, 3, 0, 0, 1) => 0x8444_8004,
            _ if k == key(3, 3, 0, 0, 7) => 4,
            _ if k == key(3, 1, 0, 0, 0) => 0x700F_E01A,
            _ if k == key(3, 1, 0, 0, 1) => 0x0A20_0023,
            _ if k == key(3, 0, 12, 1, 0) => (self.irq as u64) << 7 | (self.fiq as u64) << 6,
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 1, 0, 0) => self.sr.sctlr[el],
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 2, 0, 0) => self.sr.ttbr0[el],
            _ if k == key(3, 0, 2, 0, 1) => self.sr.ttbr1,
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 2, 0, 2) => self.sr.tcr[el],
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 4, 0, 0) => self.sr.spsr[el],
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 4, 0, 1) => self.sr.elr[el],
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 5, 2, 0) => self.sr.esr[el],
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 6, 0, 0) => self.sr.far[el],
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 12, 0, 0) => self.sr.vbar[el],
            _ if k == key(3, 0, 1, 0, 2) => self.sr.cpacr,
            _ if k == key(3, 4, 1, 1, 0) => self.sr.hcr,
            _ if k == key(3, 0, 7, 4, 0) => self.sr.par,
            _ if k == key(3, 3, 14, 0, 0) => 19_200_000,
            _ if k == key(3, 3, 14, 0, 1) => bus.counter(),
            _ if k == key(3, 3, 14, 0, 2) => bus.counter().wrapping_sub(self.cntvoff),
            _ if k == key(3, 4, 14, 0, 3) => self.cntvoff,
            _ if k == key(3, 3, 9, 13, 0) => self.cycles,
            _ if k >> 7 == key(3, 3, 14, 0, 0) >> 7 || k >> 3 == key(3, 4, 14, 2, 0) >> 3 => {
                let hyp = k >> 11 & 7 == 4;
                let virt = !hyp && k >> 3 & 15 == 3;
                let count = bus.counter().wrapping_sub(if virt { self.cntvoff } else { 0 });
                let t = if hyp { self.cnthp } else if virt { self.cntv } else { self.cntp };
                match k & 7 {
                    0 => t.cval.wrapping_sub(count) as u32 as u64,
                    1 => t.ctl as u64 | (t.pending(count) as u64) << 2,
                    _ => t.cval,
                }
            }
            _ => self.sr.other.iter().find(|o| o.0 == k).map_or(0, |o| o.1),
        })
    }

    fn sys_write<B: Bus>(&mut self, bus: &mut B, k: u32, v: u64) -> bool {
        let el = match k >> 11 & 7 {
            4 => 2,
            _ => 1usize,
        };
        match k {
            _ if k == key(3, 0, 4, 2, 0) => self.spsel = v & 1 != 0,
            _ if k == key(3, 3, 4, 2, 0) => self.set_nzcv(v as u32),
            _ if k == key(3, 3, 4, 2, 1) => self.daif = v as u32 & 0x3C0,
            _ if k == key(3, 3, 4, 4, 0) => self.fpcr = v as u32,
            _ if k == key(3, 3, 4, 4, 1) => self.fpsr = v as u32,
            _ if k == key(3, 0, 4, 1, 0) => self.sp[0] = v,
            _ if k == key(3, 4, 4, 1, 0) => self.sp[1] = v,
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 1, 0, 0) => {
                self.sr.sctlr[el] = v;
                self.flush_tlb();
            }
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 2, 0, 0) => {
                self.sr.ttbr0[el] = v;
                self.new_space();
            }
            _ if k == key(3, 0, 2, 0, 1) => {
                self.sr.ttbr1 = v;
                self.new_space();
            }
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 2, 0, 2) => {
                self.sr.tcr[el] = v;
                self.flush_tlb();
                self.new_space();
            }
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 4, 0, 0) => self.sr.spsr[el] = v,
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 4, 0, 1) => self.sr.elr[el] = v,
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 5, 2, 0) => self.sr.esr[el] = v,
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 6, 0, 0) => self.sr.far[el] = v,
            _ if matches!(k >> 11 & 7, 0 | 4) && k & !(7 << 11) == key(3, 0, 12, 0, 0) => self.sr.vbar[el] = v,
            _ if k == key(3, 0, 1, 0, 2) => self.sr.cpacr = v,
            _ if k == key(3, 4, 1, 1, 0) => self.sr.hcr = v,
            _ if k == key(3, 0, 7, 4, 0) => self.sr.par = v,
            _ if k == key(3, 4, 14, 0, 3) => {
                self.cntvoff = v;
                self.timers_changed = true;
            }
            _ if k >> 7 == key(3, 3, 14, 0, 0) >> 7 && k >> 3 & 15 >= 2 || k >> 3 == key(3, 4, 14, 2, 0) >> 3 => {
                self.timers_changed = true;
                let hyp = k >> 11 & 7 == 4;
                let virt = !hyp && k >> 3 & 15 == 3;
                let count = bus.counter().wrapping_sub(if virt { self.cntvoff } else { 0 });
                let t = if hyp { &mut self.cnthp } else if virt { &mut self.cntv } else { &mut self.cntp };
                match k & 7 {
                    0 => t.cval = count.wrapping_add(v as i32 as i64 as u64),
                    1 => t.ctl = v as u32 & 3,
                    _ => t.cval = v,
                }
            }
            _ if k >> 7 == key(3, 0, 0, 0, 0) >> 7 => return false,
            _ => {
                if let Some(o) = self.sr.other.iter_mut().find(|o| o.0 == k || o.0 == 0) {
                    *o = (k, v);
                }
            }
        }
        true
    }
}
