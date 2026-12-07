extern crate std;
use super::*;
use std::vec::Vec;

/// 64 KB of RAM at 0.
struct Ram(Vec<u8>);

impl Bus for Ram {
    fn read(&mut self, pa: u64, size: u32) -> Option<u64> {
        let p = pa as usize;
        let s = self.0.get(p..p.checked_add(size as usize)?)?;
        let mut b = [0; 8];
        b[..s.len()].copy_from_slice(s);
        Some(u64::from_le_bytes(b))
    }
    fn write(&mut self, pa: u64, size: u32, val: u64) -> bool {
        let p = pa as usize;
        match self.0.get_mut(p..p.wrapping_add(size as usize)) {
            Some(s) => {
                s.copy_from_slice(&val.to_le_bytes()[..size as usize]);
                true
            }
            None => false,
        }
    }
    fn fetch(&mut self, pa: u64) -> Option<u32> {
        self.read(pa, 4).map(|v| v as u32)
    }
    fn tick(&mut self) -> bool {
        false
    }
    fn counter(&mut self) -> u64 {
        0
    }
}

fn run(code: &[u32], steps: usize) -> (Cpu, Ram) {
    let mut ram = Ram(std::vec![0; 1 << 16]);
    for (i, w) in code.iter().enumerate() {
        ram.write(i as u64 * 4, 4, *w as u64);
    }
    let mut cpu = Cpu::new(0);
    cpu.sp[2] = 0x8000;
    for _ in 0..steps {
        cpu.step(&mut ram);
    }
    (cpu, ram)
}

#[test]
fn arithmetic_and_branches() {
    // mov x0,#10; mov x1,#0; loop: add x1,x1,x0; subs x0,x0,#1; b.ne loop
    let (cpu, _) = run(&[0xD2800140, 0xD2800001, 0x8B000021, 0xF1000400, 0x54FFFFC1], 2 + 30);
    assert_eq!(cpu.x[1], 55);
}

#[test]
fn exceptions_and_eret() {
    // EL2 sets up EL1 and drops to it, EL1 does SVC, the handler at VBAR_EL1
    // marks x5 and returns.
    let mut code = std::vec![0xD503201Fu32; 0x400];
    let prog = [
        0xD2820000u32, // mov x0, #0x1000 ... vector base is 0x800 below
        0xD2810000,    // mov x0, #0x800
        0xD518C000,    // msr vbar_el1, x0
        0xD28078A1,    // mov x1, #0x3c5
        0xD51C4001,    // msr spsr_el2, x1
        0x10000062,    // adr x2, .+12
        0xD51C4022,    // msr elr_el2, x2
        0xD69F03E0,    // eret
        0xD4000541,    // svc #42
        0xD2800EE6,    // mov x6, #0x77
        0x14000000,    // b .
    ];
    code[..prog.len()].copy_from_slice(&prog);
    let handler = 0x800 / 4 + 0x200 / 4;
    code[handler] = 0xD5385205; // mrs x5, esr_el1
    code[handler + 1] = 0xD69F03E0; // eret
    let (cpu, _) = run(&code, 14);
    assert_eq!(cpu.x[5], 0x15 << 26 | 1 << 25 | 42);
    assert_eq!((cpu.x[6], cpu.el), (0x77, 1));
}

/// Random data-processing instructions against this machine's own CPU.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
mod native {
    use super::*;
    use std::ffi::c_void;

    extern "C" {
        fn mmap(a: *mut c_void, n: usize, prot: i32, flags: i32, fd: i32, off: i64) -> *mut c_void;
        fn pthread_jit_write_protect_np(on: i32);
        fn sys_icache_invalidate(p: *mut c_void, n: usize);
        fn sigaction(sig: i32, act: *const SigAction, old: *mut SigAction) -> i32;
    }
    #[repr(C)]
    struct SigAction {
        handler: usize,
        mask: u32,
        flags: i32,
    }

    #[repr(C, align(16))]
    #[derive(Clone, Copy, PartialEq, Debug)]
    struct State {
        v: [u128; 8],
        x: [u64; 8],
        nzcv: u64,
        illegal: u64,
    }

    /// Illegal instructions: skip over the instruction and set x9.
    extern "C" fn on_sigill(_sig: i32, _info: *mut c_void, ctx: *mut c_void) {
        unsafe {
            // ucontext_t.uc_mcontext at offset 48; its __ss at 16: x[29], fp, lr, sp, pc.
            let mc = *((ctx as *const u8).add(48) as *const *mut u64);
            let ss = mc.add(2);
            *ss.add(9) = 1;
            *ss.add(32) += 4;
        }
    }

    struct Jit(*mut u32);

    impl Jit {
        fn new() -> Jit {
            unsafe {
                let p = mmap(std::ptr::null_mut(), 16384, 7, 0x1802, -1, 0);
                assert!(p as isize != -1);
                let sa = SigAction { handler: on_sigill as *const () as usize, mask: 0, flags: 0x40 };
                sigaction(4, &sa, std::ptr::null_mut());
                pthread_jit_write_protect_np(0);
                // x8 = state. Load, execute, store.
                let code: [u32; 28] = [
                    0xAD400500, // ldp q0,q1,[x8]
                    0xAD410D02, // ldp q2,q3,[x8,#32]
                    0xAD421504, // ldp q4,q5,[x8,#64]
                    0xAD431D06, // ldp q6,q7,[x8,#96]
                    0xF9406109, // ldr x9,[x8,#192]
                    0xD51B4209, // msr nzcv,x9
                    0xD2800009, // mov x9,#0
                    0xA9480500, // ldp x0,x1,[x8,#128]
                    0xA9490D02, // ldp x2,x3,[x8,#144]
                    0xA94A1504, // ldp x4,x5,[x8,#160]
                    0xA94B1D06, // ldp x6,x7,[x8,#176]
                    0xD503201F, // the instruction
                    0xA9080500, // stp x0,x1,[x8,#128]
                    0xA9090D02,
                    0xA90A1504,
                    0xA90B1D06,
                    0xAD000500, // stp q0,q1,[x8]
                    0xAD010D02,
                    0xAD021504,
                    0xAD031D06,
                    0xF9006509, // str x9,[x8,#200]
                    0xD53B4209, // mrs x9,nzcv
                    0xF9006109, // str x9,[x8,#192]
                    0xD65F03C0, // ret
                    0, 0, 0, 0,
                ];
                std::ptr::copy_nonoverlapping(code.as_ptr(), p as *mut u32, code.len());
                pthread_jit_write_protect_np(1);
                sys_icache_invalidate(p, 256);
                Jit(p as *mut u32)
            }
        }

        fn run(&self, insn: u32, s: &mut State) {
            unsafe {
                pthread_jit_write_protect_np(0);
                *self.0.add(11) = insn;
                pthread_jit_write_protect_np(1);
                sys_icache_invalidate(self.0.add(11) as *mut c_void, 4);
                std::arch::asm!(
                    "blr {f}", f = in(reg) self.0, in("x8") s as *mut State, clobber_abi("C"),
                    out("x9") _, out("x10") _,
                    out("v8") _, out("v9") _, out("v10") _, out("v11") _,
                );
            }
        }
    }

    fn rng(s: &mut u64) -> u64 {
        *s ^= *s << 13;
        *s ^= *s >> 7;
        *s ^= *s << 17;
        *s
    }

    /// Instruction classes as (fixed bits, mask of fixed bits). Register fields
    /// are limited to 0..7 afterwards.
    const CLASSES: &[(u32, u32, &str)] = &[
        (0x11000000, 0x1F800000, "add/sub imm"),
        (0x12000000, 0x1F800000, "logical imm"),
        (0x12800000, 0x1F800000, "mov wide"),
        (0x13000000, 0x1F800000, "bitfield"),
        (0x13800000, 0x1F800000, "extract"),
        (0x0A000000, 0x1F000000, "logical reg"),
        (0x0B000000, 0x1F200000, "add shifted"),
        (0x0B200000, 0x1F200000, "add extended"),
        (0x1A000000, 0x1FE00000, "adc"),
        (0x1A400000, 0x1FE00000, "ccmp"),
        (0x1A800000, 0x1FE00000, "csel"),
        (0x1AC00000, 0x5FE08000, "dp2"),
        (0x5AC00000, 0x5FFFC000, "dp1"),
        (0x1B000000, 0x1F000000, "dp3"),
        (0x1E200000, 0x5F200000, "fp scalar"),
        (0x1E000000, 0x5F200000, "fp fixed"),
        (0x1F000000, 0xFF000000, "fmadd"),
        (0x0E200400, 0x9F200400, "three same"),
        (0x0E200000, 0x9F200C00, "three diff"),
        (0x0E200800, 0x9F3E0C00, "misc"),
        (0x0E300800, 0x9F3E0C00, "across"),
        (0x0E000400, 0x9FE08400, "copy"),
        (0x0E000000, 0xBFE08C00, "tbl"),
        (0x0E000800, 0xBF208C00, "permute"),
        (0x2E000000, 0xBFE08400, "ext"),
        (0x0F000400, 0x9FF80C00, "mod imm"),
        (0x0F000400, 0x9F800400, "shift imm"),
        (0x0F000000, 0x9F000400, "by element"),
        (0x5E200400, 0xDF200400, "scalar three same"),
        (0x5E200000, 0xDF200C00, "scalar three diff"),
        (0x5E200800, 0xDF3E0C00, "scalar misc"),
        (0x5E300800, 0xDF3E0C00, "scalar pairwise"),
        (0x5E000400, 0xFFE0FC00, "scalar copy"),
        (0x5F000400, 0xDF800400, "scalar shift"),
        (0x5F000000, 0xDF000400, "scalar by element"),
    ];

    fn value(r: u64, k: u64) -> u64 {
        match k % 7 {
            0 => r,
            1 => r >> 40,
            2 => [0, 1, u64::MAX, 1 << 63, 0x7FFF_FFFF_FFFF_FFFF, 0x8000_0000, 0xFFFF_FFFF, 0x7FF0_0000_0000_0000][r as usize & 7],
            3 => (r as u32 as f32 / 1000.0).to_bits() as u64 | ((r >> 32) as u32 as i32 as f32).to_bits() as u64 * (1 << 32),
            4 => ((r as i64 >> 34) as f64 / 64.0).to_bits(),
            5 => [0x7F80_0000_FF80_0000, 0x7FC0_0000_3F80_0000, 0x8000_0000_0000_0001, 0x3F00_0000_BF00_0000][r as usize & 3],
            _ => r & 0x7F00_FF80_0001_00FF,
        }
    }

    #[test]
    fn fuzz() {
        let jit = Jit::new();
        let rounds = std::env::var("FUZZ").ok().and_then(|v| v.parse().ok()).unwrap_or(30_000);
        let mut seed = 0x9E37_79B9_7F4A_7C15u64;
        let mut bad: Vec<std::string::String> = Vec::new();
        for (base, mask, name) in CLASSES {
            let mut fails = 0;
            let mut tried = 0;
            for _ in 0..rounds {
                let r = rng(&mut seed) as u32;
                // Limit every register field; several classes use other fields
                // at 14..10, which stay random.
                let mut insn = base | r & !mask & !(0x18 | 0x18 << 5);
                insn &= !(0x18 << 16) | if matches!(*name, "copy" | "shift imm" | "scalar shift" | "mod imm" | "scalar copy" | "bitfield" | "logical imm" | "add/sub imm" | "mov wide" | "fp scalar" | "fp fixed" | "misc" | "scalar misc" | "dp1" | "across" | "by element" | "scalar by element" | "scalar pairwise") { 0x18 << 16 } else { 0 };
                insn |= base & mask;
                if matches!(*name, "fp scalar") && insn >> 10 & 3 != 0 || matches!(*name, "by element" | "scalar by element") {
                    insn &= !(0x18 << 16);
                }
                if matches!(*name, "dp3" | "fmadd") {
                    insn &= !(0x18 << 10);
                }
                let mut s = State { v: [0; 8], x: [0; 8], nzcv: rng(&mut seed) & 0xF000_0000, illegal: 0 };
                for k in 0..8 {
                    let (a, b, c) = (rng(&mut seed), rng(&mut seed), rng(&mut seed));
                    s.x[k] = value(a, a >> 57);
                    s.v[k] = value(b, b >> 57) as u128 | (value(c, c >> 57) as u128) << 64;
                }
                let mut cpu = Cpu::new(0);
                for k in 0..8 {
                    cpu.x[k] = s.x[k];
                    cpu.v[k] = s.v[k];
                }
                cpu.set_nzcv(s.nzcv as u32);
                let mut ram = Ram(Vec::new());
                let ours = cpu.exec(&mut ram, insn, 0);
                if ours.is_err() {
                    continue;
                }
                let before = s;
                jit.run(insn, &mut s);
                tried += 1;
                let mut got = State { v: [0; 8], x: [0; 8], nzcv: cpu.nzcv() as u64, illegal: 0 };
                got.x.copy_from_slice(&cpu.x[..8]);
                got.v.copy_from_slice(&cpu.v[..8]);
                if got != s {
                    fails += 1;
                    if fails <= 2 {
                        let d = (0..8).find(|&k| got.v[k] != s.v[k] || got.x[k] != s.x[k]).unwrap_or(0);
                        bad.push(std::format!(
                            "{name}: {insn:08x} reg {d}: got {:032x}/{:x}/{:x} want {:032x}/{:x}/{:x} ill {} from n={:032x} m={:032x}",
                            got.v[d], got.x[d], got.nzcv, s.v[d], s.x[d], s.nzcv, s.illegal,
                            before.v[(insn >> 5 & 7) as usize], before.v[(insn >> 16 & 7) as usize],
                        ));
                    }
                }
            }
            if fails > 0 {
                bad.push(std::format!("{name}: {fails} of {tried}"));
            }
            assert!(tried > 100, "{name}: only {tried} accepted");
        }
        assert!(bad.is_empty(), "\n{}", bad.join("\n"));
    }
}

/// Every bit-field instruction against the architecture's pseudocode.
#[test]
fn bit_fields_match_the_manual() {
    let (src, old) = (0x9ABC_DEF0_1234_8765u64, 0x5555_AAAA_F0F0_3C3Cu64);
    for sf in [false, true] {
        let w = if sf { 64 } else { 32 };
        for opc in 0..3u32 {
            for immr in 0..w {
                for imms in 0..w {
                    let i = (sf as u32) << 31 | opc << 29 | 0x13 << 24 | (sf as u32) << 22 | immr << 16 | imms << 10 | 1 << 5;
                    let mut ram = Ram(i.to_le_bytes().iter().chain(&[0; 16]).copied().collect());
                    let mut cpu = Cpu::new(0);
                    (cpu.x[0], cpu.x[1]) = (old, src);
                    cpu.step(&mut ram);
                    let (wmask, tmask) = bit_masks(sf as u32, imms, immr, false, sf).unwrap();
                    let a = trim(src, sf);
                    let rot = if sf { a.rotate_right(immr) } else { (a as u32).rotate_right(immr) as u64 };
                    let want = match opc {
                        0 => (if a >> imms & 1 != 0 { u64::MAX } else { 0 }) & !tmask | rot & wmask & tmask,
                        1 => old & !tmask | (old & !wmask | rot & wmask) & tmask,
                        _ => rot & wmask & tmask,
                    };
                    assert_eq!(cpu.x[0], trim(want, sf), "{sf} {opc} {immr} {imms}");
                }
            }
        }
    }
}
