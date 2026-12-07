//! Random instructions, against what QEMU printed for the same image. Sources
//! and the script that makes isa.bin and isa.txt are in firmware/isa.
//! `ISA_BIN=other.bin` prints an image's output instead, such as one built
//! with `ISA_FLAGS=-DTRACE=3`.

use cpu_avr::{AvrBus, Cpu, Step};

struct Board {
    flash: Vec<u8>,
    ram: Vec<u8>,
    out: String,
}

impl AvrBus for Board {
    fn fetch(&mut self, word: u32) -> u16 {
        let i = word as usize * 2;
        self.flash.get(i..i + 2).map_or(0xFFFF, |b| u16::from_le_bytes([b[0], b[1]]))
    }
    fn read(&mut self, a: u16) -> u8 {
        if a == 0xC0 { 0x20 } else { self.ram[a as usize] }
    }
    fn write(&mut self, a: u16, v: u8) {
        if a == 0xC6 {
            self.out.push(v as char);
        }
        self.ram[a as usize] = v;
    }
}

#[test]
fn matches_qemu() {
    let other = std::env::var("ISA_BIN").ok();
    let image = other.as_ref().map_or_else(|| include_bytes!("isa.bin").to_vec(), |p| std::fs::read(p).unwrap());
    let mut b = Board { flash: image, ram: vec![0; 0x10000], out: String::new() };
    let mut cpu = Cpu::new();

    cpu.wide_pc = true;
    cpu.pc_mask = 0x1FFFF;
    cpu.reset(0x21FF);
    while !b.out.ends_with('E') {
        assert_eq!(cpu.step(&mut b), Step::Ok, "at word {:#x}", cpu.pc);
        assert!(cpu.cycles < 3_000_000_000, "no end; at word {:#x} after {}", cpu.pc, b.out);
    }
    if other.is_some() {
        println!("{}", b.out);
        return;
    }
    let got: Vec<_> = b.out.trim_end_matches('E').lines().collect();
    assert_eq!(got, include_str!("isa.txt").lines().collect::<Vec<_>>());
}
