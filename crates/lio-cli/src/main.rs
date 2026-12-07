//! Native runner for quick checks without a browser:
//!
//!     cargo run -p lio-cli -- rp2040 firmware/blink/blink.bin 2000
//!     cargo run -p lio-cli -- atmega328p sketch.hex 2000 --rx 500:hello --pin 2=0@100
//!
//! Runs the image for the given number of virtual milliseconds (default 1000)
//! and prints UART output and, with `--pins`, pin edges as they happen. An
//! acknowledging I2C device sits at 0x3C (reads 0xA1, 0xA2, ...) and SPI
//! devices answer with the inverse of what they receive.

mod gdb;
mod image;
mod vcd;

use lio_core::*;
use std::collections::HashSet;
use std::sync::atomic::{AtomicU32, Ordering};

pub fn leak(size: usize, fill: u8) -> &'static mut [u8] {
    Box::leak(vec![fill; size].into_boxed_slice())
}

static CARD: std::sync::Mutex<Vec<u8>> = std::sync::Mutex::new(Vec::new());

/// Writes stay in memory; the image file is never changed.
fn block(op: u32, lba: u32, buf: *mut u8, count: u32) -> u32 {
    let mut card = CARD.lock().unwrap();
    if op == BLOCK_SIZE {
        return (card.len() / 512) as u32;
    }
    let (at, n) = (lba as usize * 512, count as usize * 512);
    let Some(c) = card.get_mut(at..at + n) else { return 0 };
    // SAFETY: the engine passes a buffer of `count` sectors.
    let b = unsafe { std::slice::from_raw_parts_mut(buf, n) };
    if op == BLOCK_READ { b.copy_from_slice(c) } else { c.copy_from_slice(b) }
    count
}

static I2C_OK: AtomicU32 = AtomicU32::new(0);
static I2C_N: AtomicU32 = AtomicU32::new(0);

fn test_host() -> Host {
    Host {
        i2c: |_, op, data, _| match op {
            I2C_START => {
                let ok = (data >> 1 == 0x3C) as u32;
                I2C_OK.store(ok, Ordering::Relaxed);
                I2C_N.store(0, Ordering::Relaxed);
                ok
            }
            I2C_WRITE => I2C_OK.load(Ordering::Relaxed),
            I2C_READ => 0xA1 + I2C_N.fetch_add(1, Ordering::Relaxed),
            _ => 0,
        },
        spi: |_, mosi, bits, _| !mosi & if bits >= 32 { u32::MAX } else { (1 << bits) - 1 },
        block,
        net: |op, port, buf, len| {
            if op != NET_RECV && std::env::var_os("LIO_NET").is_some() {
                // SAFETY: the engine passes `len` bytes.
                let n = len as usize;
                let b = unsafe { std::slice::from_raw_parts(buf, if buf.is_null() { 0 } else { n }) };
                println!("net {op} port {port}: {b:02x?}");
            }
            0
        },
        ..Host::NONE
    }
}

fn fail(msg: String) -> ! {
    eprintln!("{msg}");
    std::process::exit(1)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 2 {
        eprintln!(
            "usage: lio-cli <chip> <image> [milliseconds] [--pins] [--rom file] [--sd image] [--rx ms:text]... [--uart n] [--pin n=level@ms]... [--regs] [--peek hex]... [--watch hex] [--dump base:len:file] [--expect-serial text]... [--fail-on-serial text]... [--expect-pin n=0|1]... [--vcd-out file.vcd] [--gdb host:port]\nchips: {}",
            image::CHIPS.join(" ")
        );
        std::process::exit(2);
    }
    let mut ms: u64 = 1000;
    let mut show_pins = false;
    let mut show_regs = false;
    let mut rom = None;
    let mut uart = 0u8;
    let mut peeks = Vec::new();
    let mut rx: Vec<(u64, String)> = Vec::new();
    let mut watch: Option<u32> = None;
    let mut dump: Option<String> = None;
    let mut pins: Vec<(u64, usize, u8)> = Vec::new();
    let mut expect_serial: Vec<String> = Vec::new();
    let mut fail_on_serial: Vec<String> = Vec::new();
    let mut expect_pin: Vec<(u8, u8)> = Vec::new();
    let mut vcd_out: Option<String> = None;
    let mut gdb_addr: Option<String> = None;
    let mut it = args[2..].iter();
    while let Some(a) = it.next() {
        let mut val = || it.next().cloned().unwrap_or_else(|| fail(format!("{a} needs a value")));
        match a.as_str() {
            "--pins" => show_pins = true,
            "--regs" => show_regs = true,
            "--sd" => {
                let p = val();
                *CARD.lock().unwrap() = std::fs::read(&p).unwrap_or_else(|e| fail(format!("cannot read {p}: {e}")));
            }
            "--rom" => rom = Some(val()),
            "--uart" => uart = val().parse().unwrap_or(0),
            "--peek" => peeks.push(
                u32::from_str_radix(val().trim_start_matches("0x"), 16).unwrap_or_else(|_| fail("--peek wants hex".into())),
            ),
            "--dump" => dump = Some(val()),
            "--expect-serial" => expect_serial.push(val()),
            "--fail-on-serial" => fail_on_serial.push(val()),
            "--expect-pin" => {
                let v = val();
                let parsed = v.split_once('=').and_then(|(p, l)| Some((p.parse::<u8>().ok()?, l.parse::<u8>().ok()?)));
                expect_pin.push(parsed.unwrap_or_else(|| fail("--expect-pin wants pin=0|1".into())));
            }
            "--vcd-out" => vcd_out = Some(val()),
            "--gdb" => gdb_addr = Some(val()),
            "--rx" => {
                let v = val();
                let (t, s) = v.split_once(':').unwrap_or_else(|| fail("--rx wants ms:text".into()));
                rx.push((t.parse().unwrap_or(0), s.replace("\\n", "\n").replace("\\r", "\r")));
            }
            "--watch" => {
                watch = Some(u32::from_str_radix(val().trim_start_matches("0x"), 16).unwrap_or_else(|_| fail("--watch wants hex".into())));
            }
            "--pin" => {
                let v = val();
                let parse = || -> Option<(u64, usize, u8)> {
                    let (p, rest) = v.split_once('=')?;
                    let (l, t) = rest.split_once('@')?;
                    let l = if l == "z" { EXT_NONE } else { l.parse().ok()? };
                    Some((t.parse().ok()?, p.parse().ok()?, l))
                };
                pins.push(parse().unwrap_or_else(|| fail("--pin wants n=level@ms".into())));
            }
            n => ms = n.parse().unwrap_or_else(|_| fail(format!("unknown option {n}"))),
        }
    }
    let mut m = image::boot(&args[0], &args[1], rom.as_deref()).unwrap_or_else(|e| fail(e));
    m.pads().host = test_host();
    if !CARD.lock().unwrap().is_empty() {
        m.reset();
    }

    if let Some(addr) = gdb_addr {
        let spec = image::spec(&args[0]).unwrap_or_else(|| fail(format!("no GDB profile for {}", args[0])));
        if let Err(e) = gdb::serve(&addr, m.as_mut(), spec.gdb) {
            fail(format!("GDB server failed: {e}"));
        }
        return;
    }

    let hz = m.clock_hz() as u64;
    let start = m.cycles();
    let mut cursor: u32 = m.pads().ring.head;
    let mut lines: Vec<String> = vec![String::new(); 8];
    let mut all_serial = String::new();
    let mut seen_pins: HashSet<(u8, u8)> = HashSet::new();
    let mut vcd_rec = vcd_out.as_ref().map(|_| vcd::VcdRecorder::new(&args[0], hz, start));
    let mut failed_serial: Option<String> = None;
    let started = std::time::Instant::now();
    'outer: for t in 0..ms {
        for (_, s) in rx.iter().filter(|r| r.0 == t) {
            for b in s.bytes() {
                m.pads().rx_push(uart, b);
            }
        }
        for &(_, p, l) in pins.iter().filter(|p| p.0 == t) {
            let mv = if l == EXT_HIGH { m.pads().vcc_mv } else { 0 };
            m.pads().set_ext(p, l, mv);
        }
        let target = start + (t + 1) * hz / 1000;
        let mut stop = Stop::Budget;
        let pc_reg = image::spec(&args[0]).map(|s| s.gdb.pc_reg).unwrap_or(15);
        while m.cycles() < target && stop == Stop::Budget {
            if let Some(a) = watch {
                // One instruction at a time, reporting changes of a word.
                let old = m.peek32(a);
                let pc = m.reg(pc_reg);
                stop = m.step();
                let new = m.peek32(a);
                if new != old {
                    println!("[{a:#x}] {old:#x} -> {new:#x} at pc {pc:#x}, cycle {}", m.cycles());
                }
            } else {
                stop = m.run((target - m.cycles()).min(200_000));
            }
            let pads = m.pads();
            while cursor != pads.ring.head {
                let e = pads.ring.events[cursor as usize & (RING_CAP - 1)];
                cursor = cursor.wrapping_add(1);
                let t = (e.cycle - start.min(e.cycle)) as f64 / hz as f64 * 1000.0;
                match e.kind {
                    EV_UART_TX => {
                        let line = &mut lines[e.a as usize & 7];
                        let c = e.data as u8 as char;
                        all_serial.push(c);
                        if c == '\n' {
                            println!("[{t:10.3} ms] uart{}: {}", e.a, line.trim_end());
                            line.clear();
                        } else {
                            line.push(c);
                        }
                        if let Some(bad) = fail_on_serial.iter().find(|pat| all_serial.contains(pat.as_str())) {
                            failed_serial = Some(bad.clone());
                            break 'outer;
                        }
                    }
                    EV_PIN => {
                        seen_pins.insert((e.a, e.b));
                        if let Some(rec) = vcd_rec.as_mut() {
                            rec.record(e.a, e.b, e.cycle);
                        }
                        if show_pins {
                            println!("[{t:10.3} ms] pin {} -> {}", e.a, e.b);
                        }
                    }
                    EV_FAULT => println!("[{t:10.3} ms] FAULT on pin {} (code {})", e.a, e.b),
                    _ => {}
                }
            }
        }
        match stop {
            Stop::Budget => {}
            Stop::Reset => println!("-- reset --"),
            _ => {
                println!("stopped: {stop:?}");
                show_regs = true;
                break;
            }
        }
    }
    for (i, l) in lines.iter().enumerate().filter(|l| !l.1.is_empty()) {
        println!("uart{i}: {l}");
    }
    for a in peeks {
        println!("[{a:#x}] = {:#x}", m.peek32(a));
    }
    if let Some(d) = dump {
        let mut it = d.splitn(3, ':');
        let mut hex = || u32::from_str_radix(it.next().unwrap_or(""), 16).unwrap_or_else(|_| fail("--dump wants hex:hex:file".into()));
        let (base, len) = (hex(), hex());
        let file = it.next().unwrap_or_else(|| fail("--dump wants hex:hex:file".into()));
        let data: Vec<u8> = (0..len / 4).flat_map(|i| m.peek32(base + i * 4).to_le_bytes()).collect();
        std::fs::write(file, data).unwrap_or_else(|e| fail(format!("cannot write {file}: {e}")));
    }
    if let (Some(path), Some(rec)) = (vcd_out.as_deref(), vcd_rec.as_ref()) {
        std::fs::write(path, rec.to_vcd()).unwrap_or_else(|e| fail(format!("cannot write {path}: {e}")));
        eprintln!("wrote VCD to {path}");
    }
    if show_regs {
        for i in 0..48 {
            print!("r{i}={:x} ", m.reg(i));
        }
        println!();
    }
    let wall = started.elapsed().as_secs_f64();
    let virt = (m.cycles() - start) as f64 / hz as f64;
    eprintln!(
        "{virt:.3} s virtual in {wall:.3} s wall ({:.1}x real time), {} unmodelled accesses (last {:#x})",
        virt / wall,
        m.stat(3),
        m.stat(4),
    );
    if let Some(bad) = failed_serial {
        fail(format!("FAIL: forbidden serial text matched: {bad:?}"));
    }
    for want in &expect_serial {
        if !all_serial.contains(want.as_str()) {
            fail(format!("FAIL: expected serial text not found: {want:?}"));
        }
    }
    let final_pins = m.pads().pins;
    for &(pin, level) in &expect_pin {
        let current = final_pins.get(pin as usize).map(|p| p.level).unwrap_or(LEVEL_Z);
        if current != level && !seen_pins.contains(&(pin, level)) {
            fail(format!("FAIL: expected pin {pin}={level} never observed (final={current})"));
        }
    }
}
