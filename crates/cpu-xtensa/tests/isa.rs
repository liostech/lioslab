//! Random instructions, against what QEMU printed for the same image. Sources
//! and the script that makes isa.bin and isa.txt are in firmware/isa.
//! `ISA_BIN=other.bin` prints an image's output instead, such as one built
//! with `ISA_FLAGS=-DTRACE=3`.

use cpu_xtensa::{Cpu, Step};
use lio_core::Bus;

struct Board {
    code: Vec<u8>,
    ram: Vec<u8>,
    out: String,
}

impl Board {
    fn at(&mut self, a: u32) -> Option<&mut u8> {
        let (v, base) = if a >= 0xFE00_0000 && ((a - 0xFE00_0000) as usize) < self.code.len() { (&mut self.code, 0xFE00_0000) } else { (&mut self.ram, 0x10_0000) };
        v.get_mut(a.wrapping_sub(base) as usize)
    }
}

impl Bus for Board {
    fn read8(&mut self, a: u32) -> u8 {
        self.at(a).copied().unwrap_or_else(|| panic!("read at {a:#x}"))
    }
    fn read16(&mut self, a: u32) -> u16 {
        u16::from_le_bytes([self.read8(a), self.read8(a + 1)])
    }
    fn read32(&mut self, a: u32) -> u32 {
        self.read16(a) as u32 | (self.read16(a + 2) as u32) << 16
    }
    fn write8(&mut self, a: u32, v: u8) {
        *self.at(a).unwrap_or_else(|| panic!("write at {a:#x}")) = v
    }
    fn write16(&mut self, a: u32, v: u16) {
        for (i, b) in v.to_le_bytes().into_iter().enumerate() {
            self.write8(a + i as u32, b)
        }
    }
    fn write32(&mut self, a: u32, v: u32) {
        self.write16(a, v as u16);
        self.write16(a + 2, (v >> 16) as u16)
    }
}

#[test]
fn matches_qemu() {
    let other = std::env::var("ISA_BIN").ok();
    let image = other.as_ref().map_or_else(|| include_bytes!("isa.bin").to_vec(), |p| std::fs::read(p).unwrap());
    let mut b = Board { code: image, ram: vec![0; 0x20000], out: String::new() };
    let mut cpu = Cpu::new();
    cpu.reset();
    cpu.pc = 0xFE00_0000;
    while !b.out.ends_with('E') {
        // SIMCALL write(fd, buffer, length), QEMU's way out.
        if b.read32(cpu.pc) & 0xFF_FFFF == 0x5100 {
            let c = b.read8(cpu.a(4));
            b.out.push(c as char);
            cpu.pc += 3;
            continue;
        }
        assert_eq!(cpu.step(&mut b), Step::Ok, "at {:#x}", cpu.pc);
    }
    if other.is_some() {
        println!("{}", b.out);
        return;
    }
    let got: Vec<_> = b.out.trim_end_matches('E').lines().collect();
    assert_eq!(got, include_str!("isa.txt").lines().collect::<Vec<_>>());
}
