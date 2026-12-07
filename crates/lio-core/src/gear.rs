//! A core that runs slower than the ticks virtual time is counted in.

#[derive(Clone, Copy)]
pub struct Gear {
    /// Ticks per core cycle, 16.16.
    ratio: u32,
    /// A tick, and the core cycle it was.
    tick: u64,
    core: u64,
    frac: u32,
}

const ONE: u32 = 1 << 16;

impl Gear {
    pub const fn new() -> Self {
        Gear { ratio: ONE, tick: 0, core: 0, frac: 0 }
    }

    /// `max` is the tick rate, `hz` what the core runs at.
    pub const fn ratio_of(max: u64, hz: u64) -> u32 {
        ((max << 16) / hz) as u32
    }

    #[inline]
    pub fn ratio(&self) -> u32 {
        self.ratio
    }

    #[inline]
    pub fn slow(&self) -> bool {
        self.ratio != ONE
    }

    pub fn shift(&mut self, now: u64, ratio: u32) {
        self.core = self.core_at(now);
        self.tick = now;
        self.ratio = ratio;
        self.frac = 0;
    }

    /// Core cycles until a tick.
    #[inline]
    pub fn core_at(&self, tick: u64) -> u64 {
        let d = tick.wrapping_sub(self.tick);
        self.core.wrapping_add(if self.ratio == ONE { d } else { ((d as u128) << 16).div_euclid(self.ratio as u128) as u64 })
    }

    /// Ticks that pass during some core cycles, rounded up.
    pub fn ticks(&self, cycles: u64) -> u64 {
        if self.ratio == ONE { cycles } else { ((cycles as u128 * self.ratio as u128 + 0xFFFF) >> 16) as u64 }
    }

    /// Ticks on top of `cycles` that the core took for something.
    #[inline]
    pub fn extra(&mut self, cycles: u64) -> u64 {
        let n = cycles * (self.ratio - ONE) as u64 + self.frac as u64;
        self.frac = n as u32 & (ONE - 1);
        n >> 16
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slower_and_back() {
        let mut g = Gear::new();
        assert_eq!(g.core_at(1000), 1000);
        g.shift(1000, Gear::ratio_of(240, 160));
        assert_eq!(g.core_at(1300), 1200);
        assert_eq!(g.ticks(200), 300);
        assert_eq!(g.ticks(1), 2);
        // Three cycles take four and a half ticks; nothing gets lost.
        let total: u64 = (0..1000).map(|_| 3 + g.extra(3)).sum();
        assert_eq!(total, 4500);
        g.shift(1300, Gear::ratio_of(240, 80));
        assert_eq!(g.core_at(1600), 1300);
        g.shift(1600, Gear::ratio_of(240, 240));
        assert!(!g.slow());
        assert_eq!(g.core_at(1601), 1301);
    }
}
