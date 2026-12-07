//! Image formats and chip construction for the native runner.

use crate::gdb::GdbProfile;
use crate::leak;
use lio_core::Machine;

#[derive(Clone, Copy, Debug)]
pub struct ChipSpec {
    pub name: &'static str,
    pub gdb: GdbProfile,
}

pub const SPECS: &[ChipSpec] = &[
    ChipSpec { name: "rp2040", gdb: GdbProfile { arch: "arm", reg_count: 21, word_bytes: 4, pc_reg: 15 } },
    ChipSpec { name: "rp2350", gdb: GdbProfile { arch: "arm", reg_count: 21, word_bytes: 4, pc_reg: 15 } },
    ChipSpec { name: "atmega328p", gdb: GdbProfile { arch: "avr", reg_count: 35, word_bytes: 4, pc_reg: 32 } },
    ChipSpec { name: "atmega2560", gdb: GdbProfile { arch: "avr", reg_count: 35, word_bytes: 4, pc_reg: 32 } },
    ChipSpec { name: "esp32c3", gdb: GdbProfile { arch: "riscv:rv32", reg_count: 37, word_bytes: 4, pc_reg: 32 } },
    ChipSpec { name: "esp32c6", gdb: GdbProfile { arch: "riscv:rv32", reg_count: 37, word_bytes: 4, pc_reg: 32 } },
    ChipSpec { name: "esp32h2", gdb: GdbProfile { arch: "riscv:rv32", reg_count: 37, word_bytes: 4, pc_reg: 32 } },
    ChipSpec { name: "esp32p4", gdb: GdbProfile { arch: "riscv:rv32", reg_count: 37, word_bytes: 4, pc_reg: 32 } },
    ChipSpec { name: "esp32", gdb: GdbProfile { arch: "xtensa", reg_count: 21, word_bytes: 4, pc_reg: 16 } },
    ChipSpec { name: "esp32s3", gdb: GdbProfile { arch: "xtensa", reg_count: 21, word_bytes: 4, pc_reg: 16 } },
    ChipSpec { name: "bcm2837", gdb: GdbProfile { arch: "aarch64", reg_count: 37, word_bytes: 8, pc_reg: 32 } },
    ChipSpec { name: "stm32f103", gdb: GdbProfile { arch: "arm", reg_count: 21, word_bytes: 4, pc_reg: 15 } },
];

pub const CHIPS: &[&str] = &[
    "rp2040", "rp2350", "atmega328p", "atmega2560",
    "esp32c3", "esp32c6", "esp32h2", "esp32p4", "esp32", "esp32s3",
    "bcm2837", "stm32f103",
];

pub fn spec(chip: &str) -> Option<ChipSpec> {
    SPECS.iter().copied().find(|s| s.name == chip)
}

/// Parse Intel HEX into (address, bytes) runs.
fn parse_hex(text: &str) -> Result<Vec<(u32, Vec<u8>)>, String> {
    let mut out = Vec::new();
    let mut base = 0u32;
    for (n, line) in text.lines().enumerate() {
        let Some(h) = line.trim().strip_prefix(':') else { continue };
        let b: Vec<u8> = (0..h.len() / 2)
            .map(|i| u8::from_str_radix(&h[i * 2..i * 2 + 2], 16))
            .collect::<Result<_, _>>()
            .map_err(|_| format!("bad HEX at line {}", n + 1))?;
        if b.len() < 5 || b.len() != b[0] as usize + 5 {
            return Err(format!("bad HEX record at line {}", n + 1));
        }
        let data = &b[4..b.len() - 1];
        match b[3] {
            0 => out.push((base + ((b[1] as u32) << 8 | b[2] as u32), data.to_vec())),
            1 => break,
            2 => base = (data[0] as u32) << 12 | (data[1] as u32) << 4,
            4 => base = (data[0] as u32) << 24 | (data[1] as u32) << 16,
            _ => {}
        }
    }
    Ok(out)
}

/// Universal images carry blocks for several chips; `family` picks ours.
fn parse_uf2(b: &[u8], family: u32) -> Vec<(u32, Vec<u8>)> {
    let w = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
    (0..b.len() / 512)
        .map(|i| i * 512)
        .filter(|&o| w(o + 8) & 1 == 0 && (w(o + 8) & 0x2000 == 0 || w(o + 28) == family))
        .map(|o| (w(o + 12), b[o + 32..o + 32 + w(o + 16).min(476) as usize].to_vec()))
        .collect()
}

fn place(flash: &mut [u8], base: u32, runs: Vec<(u32, Vec<u8>)>) -> Result<(), String> {
    for (addr, data) in runs {
        let o = addr.wrapping_sub(base) as usize;
        flash
            .get_mut(o..o + data.len())
            .ok_or_else(|| format!("image targets {addr:#x}, outside flash"))?
            .copy_from_slice(&data);
    }
    Ok(())
}

/// Parse little-endian 32-bit or 64-bit ELF `PT_LOAD` segments into (paddr, bytes) runs.
fn parse_elf(b: &[u8]) -> Result<Vec<(u32, Vec<u8>)>, String> {
    if b.len() < 52 || &b[..4] != b"\x7fELF" {
        return Err("not an ELF file".into());
    }
    if b[5] != 1 {
        return Err("big-endian ELF files are not supported".into());
    }
    let wide = b[4] == 2;
    let u16le = |o: usize| u16::from_le_bytes(b[o..o + 2].try_into().unwrap());
    let u32le = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
    let num = |o: usize| -> usize {
        if wide {
            u64::from_le_bytes(b[o..o + 8].try_into().unwrap()) as usize
        } else {
            u32le(o) as usize
        }
    };
    let phoff = num(if wide { 32 } else { 28 });
    let phsize = u16le(if wide { 54 } else { 42 }) as usize;
    let phnum = u16le(if wide { 56 } else { 44 }) as usize;
    let mut out = Vec::new();
    for i in 0..phnum {
        let o = phoff + i * phsize;
        if o + phsize > b.len() {
            return Err("ELF program header out of bounds".into());
        }
        if u32le(o) != 1 {
            continue;
        }
        let off = num(o + if wide { 8 } else { 4 });
        let paddr = num(o + if wide { 24 } else { 12 }) as u32;
        let filesz = num(o + if wide { 32 } else { 16 });
        if filesz == 0 {
            continue;
        }
        let slice = b.get(off..off + filesz).ok_or_else(|| "ELF segment out of bounds".to_string())?;
        // Skip AVR SRAM/EEPROM virtual load segments (>= 0x800000) when loading flash.
        if paddr >= 0x800000 && paddr < 0x0800_0000 {
            continue;
        }
        out.push((paddr, slice.to_vec()));
    }
    Ok(out)
}

fn load(flash: &mut [u8], base: u32, path: &str) -> Result<(), String> {
    let bytes = std::fs::read(path).map_err(|e| format!("cannot read {path}: {e}"))?;
    let runs = if bytes.starts_with(b":") {
        parse_hex(&String::from_utf8_lossy(&bytes))?
    } else if bytes.starts_with(b"UF2\n") {
        parse_uf2(&bytes, 0xE48B_FF56)
    } else if bytes.starts_with(b"\x7fELF") {
        parse_elf(&bytes)?
    } else {
        vec![(base, bytes)]
    };
    place(flash, base, runs)
}

pub fn boot(chip: &str, path: &str, rom: Option<&str>) -> Result<Box<dyn Machine>, String> {
    match chip {
        "rp2040" | "rp2350" => {
            use soc_rp2040::*;
            let is_2350 = chip == "rp2350";
            let flash = leak(if is_2350 { FLASH_SIZE_2350 } else { FLASH_SIZE }, 0xFF);
            let sram = leak(if is_2350 { SRAM_SIZE_2350 } else { SRAM_SIZE }, 0);
            load(flash, FLASH_BASE, path)?;
            let rom_mem = leak(ROM_SIZE, 0);
            if !is_2350 || rom.is_some() {
                let rom = rom.unwrap_or("apps/web/public/roms/rp2040.bin");
                match std::fs::read(rom) {
                    Ok(b) => rom_mem[..b.len().min(ROM_SIZE)].copy_from_slice(&b[..b.len().min(ROM_SIZE)]),
                    Err(e) => eprintln!("no boot ROM ({rom}: {e})"),
                }
            }
            Ok(Box::new(Rp2040::new_variant(is_2350 as u32, flash, sram, rom_mem)))
        }
        "atmega328p" | "atmega2560" => {
            use soc_avr::{chip::*, Avr};
            let flash = leak(MAX_FLASH, 0xFF);
            load(flash, 0, path)?;
            let variant = (chip == "atmega2560") as u32;
            Ok(Box::new(Avr::new(variant, flash, leak(MAX_SRAM, 0), leak(MAX_EEPROM, 0xFF))))
        }
        "esp32c3" | "esp32" | "esp32s3" => {
            use soc_esp::{c3::Esp32C3, sys::Mem, xtensa::EspXtensa, *};
            let id = match chip {
                "esp32" => Chip::Esp32,
                "esp32s3" => Chip::S3,
                _ => Chip::C3,
            };
            let flash = leak(FLASH_SIZE, 0xFF);
            load(flash, 0, path)?;
            let rom_mem = leak(0x70000, 0);
            let default = format!("apps/web/public/roms/{chip}.bin");
            let rom = rom.unwrap_or(&default);
            let b = std::fs::read(rom).map_err(|e| format!("no boot ROM ({rom}: {e})"))?;
            rom_mem[..b.len()].copy_from_slice(&b);
            let mem = Mem {
                flash,
                rom: rom_mem,
                ram: leak(id.ram_size(), 0),
                rtc: leak(16384, 0),
                psram: leak(if id == Chip::S3 { 8 << 20 } else { 0 }, 0),
            };
            let regs = Box::leak(vec![0u32; REG_WORDS].into_boxed_slice());
            if id == Chip::C3 {
                return Ok(Box::new(Esp32C3::new(mem, regs)));
            }
            Ok(Box::new(EspXtensa::new(id, mem, regs)))
        }
        "esp32c6" | "esp32h2" | "esp32p4" => {
            use soc_esp::{rv_next::{EspRvNext, NextChip}, FLASH_SIZE};
            let id = match chip {
                "esp32c6" => NextChip::C6,
                "esp32h2" => NextChip::H2,
                _ => NextChip::P4,
            };
            let flash = leak(FLASH_SIZE, 0xFF);
            load(flash, id.flash_base(), path)?;
            let rom_mem = leak(0x70000, 0);
            if let Some(rom_path) = rom {
                let b = std::fs::read(rom_path).map_err(|e| format!("no boot ROM ({rom_path}: {e})"))?;
                let n = b.len().min(rom_mem.len());
                rom_mem[..n].copy_from_slice(&b[..n]);
            }
            Ok(Box::new(EspRvNext::new(id, flash, rom_mem, leak(id.ram_size(), 0), leak(16384, 0))))
        }
        "stm32f103" => {
            use soc_stm32f1::*;
            let flash = leak(FLASH_SIZE, 0xFF);
            load(flash, FLASH_BASE, path)?;
            Ok(Box::new(Stm32::new(flash, leak(SRAM_SIZE, 0))))
        }
        "bcm2837" => {
            use soc_bcm2837::*;
            let kernel = leak(KERNEL_SIZE, 0);
            load(kernel, 0, path)?;
            let mut m: Box<std::mem::MaybeUninit<Bcm2837>> = Box::new_uninit();
            unsafe { Bcm2837::build(m.as_mut_ptr(), leak(RAM_SIZE, 0), kernel) };
            let mut m = unsafe { m.assume_init() };
            m.reset();
            Ok(m)
        }
        _ => Err(format!("unknown chip {chip}; known: {}", CHIPS.join(" "))),
    }
}
