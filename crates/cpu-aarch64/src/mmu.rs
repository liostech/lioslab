//! Stage 1 translation with a direct-mapped TLB, tagged with the address space.

use crate::{Bus, Cpu, Res, Trap};

pub const READ: u32 = 0;
pub const WRITE: u32 = 1;
pub const EXEC: u32 = 2;

const ENTRIES: usize = 512;

#[derive(Clone, Copy)]
struct Entry {
    /// Full 52-bit virtual page (`va >> 12`), or `u64::MAX` when invalid.
    page: u64,
    space: u32,
    pa: u64,
    /// Bit `kind + 3 * (el > 0)` set when allowed.
    allow: u8,
}

pub struct Tlb {
    e: [Entry; ENTRIES],
    /// Address space of lower-half addresses: ASID + 1, or `SPACE_EL2`.
    space: u64,
    /// Entries that came from blocks, in the lower and upper half: invalidating
    /// one address may concern many entries.
    blocks: [bool; 2],
    /// Upper-half entries that are not global.
    private_upper: bool,
}

const SPACE_EL2: u64 = 0x1_FFFF;
/// Upper half of EL1: the same in every address space.
const SPACE_KERNEL: u64 = 0;

#[inline(always)]
fn slot(page: u64) -> usize {
    (page as usize ^ (page >> 9) as usize) & (ENTRIES - 1)
}

impl Tlb {
    pub const fn new() -> Tlb {
        Tlb { e: [Entry { page: u64::MAX, space: 0, pa: 0, allow: 0 }; ENTRIES], space: 1, blocks: [false; 2], private_upper: false }
    }
}

impl Cpu {
    pub(crate) fn flush_tlb(&mut self) {
        for e in &mut self.tlb.e {
            e.page = u64::MAX;
        }
        self.tlb.blocks = [false; 2];
        self.tlb.private_upper = false;
        self.fetch_page = u64::MAX;
    }

    /// Invalidate one page, given VA[55:12].
    pub(crate) fn flush_page(&mut self, arg: u64) {
        let page = arg & 0xFFF_FFFF_FFFF;
        if self.tlb.blocks[(page >> 43) as usize & 1] {
            return self.flush_tlb();
        }
        self.tlb.e[slot(page)].page = u64::MAX;
        self.fetch_page = u64::MAX;
    }

    /// The translation regime or address space changed.
    pub(crate) fn new_space(&mut self) {
        self.fetch_page = u64::MAX;
        let asid = if self.sr.tcr[1] >> 22 & 1 != 0 { self.sr.ttbr1 } else { self.sr.ttbr0[1] } >> 48;
        let space = if self.el == 2 { SPACE_EL2 } else { asid + 1 };
        if space != self.tlb.space && self.tlb.private_upper {
            self.flush_tlb();
        }
        self.tlb.space = space;
    }

    #[inline(always)]
    pub(crate) fn translate<B: Bus>(&mut self, bus: &mut B, va: u64, kind: u32) -> Res<u64> {
        let on = if self.el == 2 { self.sr.sctlr[2] & 1 } else { self.sr.sctlr[1] & 1 };
        if on == 0 {
            return Ok(va);
        }
        let page = va >> 12;
        let e = &self.tlb.e[slot(page)];
        let space = (if va >> 55 & 1 != 0 && self.el != 2 { SPACE_KERNEL } else { self.tlb.space }) as u32;
        let need = 1u8 << (kind + if self.el > 0 { 3 } else { 0 });
        if e.page == page && e.space == space && e.allow & need != 0 {
            return Ok(e.pa | va & 0xFFF);
        }
        self.walk(bus, va, kind)
    }

    fn fault(&self, va: u64, kind: u32, fsc: u32) -> Trap {
        if kind == EXEC { Trap::Fetch(va, fsc) } else { Trap::Data(va, fsc, kind == WRITE) }
    }

    #[cold]
    fn walk<B: Bus>(&mut self, bus: &mut B, va: u64, kind: u32) -> Res<u64> {
        let el2 = self.el == 2;
        let tcr = self.sr.tcr[if el2 { 2 } else { 1 }];
        let upper = !el2 && va >> 55 & 1 != 0;
        let tsz = (if upper { tcr >> 16 } else { tcr } & 63) as u32;
        let tbi = if el2 { tcr >> 20 } else if upper { tcr >> 38 } else { tcr >> 37 } & 1 != 0;
        let top = if tbi { 8 } else { 0 };
        let bits = 64 - tsz.clamp(16, 39);
        // Every bit above the input range must equal the range selector.
        let high = (va << top) as i64 >> (top + bits);
        if high != if upper { -1 } else { 0 } {
            return Err(self.fault(va, kind, 0x04));
        }
        if !el2 && tcr >> if upper { 23 } else { 7 } & 1 != 0 {
            return Err(self.fault(va, kind, 0x04));
        }
        let granule = if upper { [0, 14, 12, 16][(tcr >> 30 & 3) as usize] } else { [12, 16, 14, 12][(tcr >> 14 & 3) as usize] };
        let granule: u32 = if granule == 0 { 12 } else { granule };
        let stride = granule - 3;
        let levels = (bits - granule).div_ceil(stride);
        let ttbr = if el2 { self.sr.ttbr0[2] } else if upper { self.sr.ttbr1 } else { self.sr.ttbr0[1] };
        let mut table = ttbr & 0x0000_FFFF_FFFF_FFFE;
        // Attributes inherited from table descriptors.
        let (mut t_ap, mut t_uxn, mut t_pxn) = (0u64, false, false);
        for k in 0..levels {
            let level = 4 - levels + k;
            let shift = granule + stride * (3 - level);
            let width = if k == 0 { bits - shift } else { stride };
            let index = va >> shift & ((1u64 << width) - 1);
            let Some(d) = bus.read(table + index * 8, 8) else {
                return Err(self.fault(va, kind, 0x14 + level));
            };
            let block = d & 3 == 1 && level < 3 && level > 0;
            let page = d & 3 == 3 && level == 3;
            if d & 3 == 3 && level < 3 {
                table = d & 0x0000_FFFF_FFFF_F000 & !((1u64 << granule) - 1);
                t_ap |= d >> 61 & 3;
                t_uxn |= d >> 60 & 1 != 0;
                t_pxn |= d >> 59 & 1 != 0;
                continue;
            }
            if !block && !page {
                return Err(self.fault(va, kind, 0x04 + level));
            }
            if d >> 10 & 1 == 0 {
                return Err(self.fault(va, kind, 0x08 + level));
            }
            let ap = d >> 6 & 3;
            let (uxn, pxn) = (d >> 54 & 1 != 0 || t_uxn, d >> 53 & 1 != 0 || t_pxn);
            let ro = ap & 2 != 0 || t_ap & 2 != 0;
            let user = !el2 && ap & 1 != 0 && t_ap & 1 == 0;
            let mut allow = 0u8;
            if el2 {
                allow |= 0b01_1000 & !if ro { 0b1_0000 } else { 0 } | if uxn { 0 } else { 0b10_0000 };
            } else {
                if user {
                    allow |= 1 | if ro { 0 } else { 2 };
                }
                if !uxn {
                    allow |= 4;
                }
                allow |= 8 | if ro { 0 } else { 16 };
                // Memory writable from EL0 is never executable at EL1.
                if !pxn && !(user && !ro) {
                    allow |= 32;
                }
            }
            let need = 1u8 << (kind + if self.el > 0 { 3 } else { 0 });
            if allow & need == 0 {
                return Err(self.fault(va, kind, 0x0C + level));
            }
            let base = d & 0x0000_FFFF_FFFF_FFFF & !((1u64 << shift) - 1);
            let pa = base | va & ((1u64 << shift) - 1);
            let page = va >> 12;
            let space = if upper { SPACE_KERNEL } else { self.tlb.space };
            self.tlb.blocks[upper as usize] |= shift > 12;
            self.tlb.private_upper |= upper && d >> 11 & 1 != 0;
            self.tlb.e[slot(page)] = Entry { page, space: space as u32, pa: pa & !0xFFF, allow };
            return Ok(pa);
        }
        Err(self.fault(va, kind, 0x04))
    }

    /// AT S1E*: the PAR_EL1 value.
    pub(crate) fn address_translate<B: Bus>(&mut self, bus: &mut B, va: u64, el: u8, kind: u32) -> u64 {
        let old = self.el;
        self.el = el;
        self.new_space();
        let r = self.translate(bus, va, kind);
        self.el = old;
        self.new_space();
        match r {
            Ok(pa) => pa & 0x0000_FFFF_FFFF_F000,
            Err(Trap::Data(_, f, _) | Trap::Fetch(_, f)) => 1 | (f as u64) << 1 | 1 << 11,
            Err(_) => 1,
        }
    }
}
