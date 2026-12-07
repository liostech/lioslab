//! Unified core wrapper: Cortex-M0+ (`cpu_armv6m`) for RP2040 and
//! Cortex-M33 (`cpu_armv7m` with `m33 = true` + FPv5-SP FPU) for RP2350.

use lio_core::Bus;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CoreStep {
    Ok,
    Sleeping,
    Bkpt,
    Lockup,
}

pub enum Core {
    M0(cpu_armv6m::Cpu),
    M33(cpu_armv7m::Cpu),
}

impl Core {
    pub fn new_m0() -> Self {
        Core::M0(cpu_armv6m::Cpu::new())
    }

    pub fn new_m33() -> Self {
        let mut c = cpu_armv7m::Cpu::new();
        c.m33 = true;
        Core::M33(c)
    }

    #[inline]
    pub fn r(&self) -> &[u32; 16] {
        match self {
            Core::M0(c) => &c.r,
            Core::M33(c) => &c.r,
        }
    }

    #[inline]
    pub fn r_mut(&mut self) -> &mut [u32; 16] {
        match self {
            Core::M0(c) => &mut c.r,
            Core::M33(c) => &mut c.r,
        }
    }

    #[inline]
    pub fn cycles(&self) -> u64 {
        match self {
            Core::M0(c) => c.cycles,
            Core::M33(c) => c.cycles,
        }
    }

    #[inline]
    pub fn set_cycles(&mut self, v: u64) {
        match self {
            Core::M0(c) => c.cycles = v,
            Core::M33(c) => c.cycles = v,
        }
    }

    #[inline]
    pub fn sleeping(&self) -> bool {
        match self {
            Core::M0(c) => c.sleeping,
            Core::M33(c) => c.sleeping,
        }
    }

    #[inline]
    pub fn locked(&self) -> bool {
        match self {
            Core::M0(c) => c.locked,
            Core::M33(c) => c.locked(),
        }
    }

    #[inline]
    pub fn fault_pc(&self) -> u32 {
        match self {
            Core::M0(c) => c.fault_pc,
            Core::M33(c) => c.fault_pc,
        }
    }

    #[inline]
    pub fn reset_requested(&self) -> bool {
        match self {
            Core::M0(c) => c.reset_requested,
            Core::M33(c) => c.reset_requested,
        }
    }

    #[inline]
    pub fn sev(&self) -> bool {
        match self {
            Core::M0(c) => c.sev,
            Core::M33(c) => c.sev,
        }
    }

    #[inline]
    pub fn clear_sev(&mut self) {
        match self {
            Core::M0(c) => c.sev = false,
            Core::M33(c) => c.sev = false,
        }
    }

    #[inline]
    pub fn ipsr(&self) -> u32 {
        match self {
            Core::M0(c) => c.ipsr,
            Core::M33(c) => c.ipsr,
        }
    }

    #[inline]
    pub fn set_event(&mut self) {
        match self {
            Core::M0(c) => c.event = true,
            Core::M33(c) => c.event = true,
        }
    }

    #[inline]
    pub fn set_irq_lines(&mut self, lines: u32) {
        match self {
            Core::M0(c) => c.irq_lines = lines,
            Core::M33(c) => c.irq_lines = (lines as u128) << 16,
        }
    }

    #[inline]
    pub fn parked(&self, lines: u32) -> bool {
        match self {
            Core::M0(c) => c.parked(lines),
            Core::M33(c) => c.sleeping && !c.event && (c.pending | ((lines as u128) << 16)) & (u128::MAX << 16) == 0 && c.cycles_until_systick().is_none(),
        }
    }

    #[inline]
    pub fn cycles_until_systick(&self) -> Option<u64> {
        match self {
            Core::M0(c) => c.cycles_until_systick(),
            Core::M33(c) => c.cycles_until_systick(),
        }
    }

    #[inline]
    pub fn advance_idle(&mut self, n: u64) {
        match self {
            Core::M0(c) => c.advance_idle(n),
            Core::M33(c) => c.advance_idle(n),
        }
    }

    #[inline]
    pub fn fingerprint(&self) -> [u32; 4] {
        match self {
            Core::M0(c) => c.fingerprint(),
            Core::M33(c) => c.fingerprint(),
        }
    }

    pub fn reset<B: Bus>(&mut self, bus: &mut B, vector_base: u32) {
        match self {
            Core::M0(c) => c.reset(bus, vector_base),
            Core::M33(c) => c.reset(bus, vector_base),
        }
    }

    #[inline]
    pub fn step<B: Bus>(&mut self, bus: &mut B) -> CoreStep {
        match self {
            Core::M0(c) => match c.step(bus) {
                cpu_armv6m::Step::Ok => CoreStep::Ok,
                cpu_armv6m::Step::Sleeping => CoreStep::Sleeping,
                cpu_armv6m::Step::Bkpt => CoreStep::Bkpt,
                cpu_armv6m::Step::Lockup => CoreStep::Lockup,
            },
            Core::M33(c) => match c.step(bus) {
                cpu_armv7m::Step::Ok => CoreStep::Ok,
                cpu_armv7m::Step::Sleeping => CoreStep::Sleeping,
                cpu_armv7m::Step::Bkpt => CoreStep::Bkpt,
                cpu_armv7m::Step::Lockup => CoreStep::Lockup,
            },
        }
    }

    pub fn scs_peek(&self, addr: u32) -> u32 {
        match self {
            Core::M0(c) => c.scs_peek(addr),
            Core::M33(c) => c.scs_peek(addr),
        }
    }

    pub fn xpsr(&self) -> u32 {
        match self {
            Core::M0(c) => c.xpsr(),
            Core::M33(c) => c.xpsr(),
        }
    }

    pub fn primask(&self) -> bool {
        match self {
            Core::M0(c) => c.primask,
            Core::M33(c) => c.primask,
        }
    }

    pub fn msp(&self) -> u32 {
        match self {
            Core::M0(c) => c.msp(),
            Core::M33(c) => c.msp(),
        }
    }

    pub fn psp(&self) -> u32 {
        match self {
            Core::M0(c) => c.psp(),
            Core::M33(c) => c.psp(),
        }
    }

    pub fn control(&self) -> u32 {
        match self {
            Core::M0(c) => c.control,
            Core::M33(c) => c.control,
        }
    }

    pub fn fpu_s(&self, idx: usize) -> u32 {
        match self {
            Core::M0(_) => 0,
            Core::M33(c) => c.s.get(idx).map_or(0, |v| v.to_bits()),
        }
    }

    pub fn fpscr(&self) -> u32 {
        match self {
            Core::M0(_) => 0,
            Core::M33(c) => c.fpscr,
        }
    }
}
