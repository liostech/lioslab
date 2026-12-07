//! Minimal GDB Remote Serial Protocol (RSP) TCP server over `dyn lio_core::Machine`.
//!
//! Designed around `GdbProfile` so any built-in or future custom CPU implementing
//! `lio_core::Machine` automatically works with `gdb` / VS Code Cortex-Debug / etc.

use lio_core::{Machine, Stop};
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

#[derive(Clone, Copy, Debug)]
pub struct GdbProfile {
    pub arch: &'static str,
    pub reg_count: u32,
    pub word_bytes: u8,
    pub pc_reg: u32,
}

fn hex_byte(b: u8) -> [u8; 2] {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    [HEX[(b >> 4) as usize], HEX[(b & 0xf) as usize]]
}

fn encode_hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        let h = hex_byte(b);
        s.push(h[0] as char);
        s.push(h[1] as char);
    }
    s
}

fn checksum(data: &str) -> u8 {
    data.bytes().fold(0u8, |acc, b| acc.wrapping_add(b))
}

fn send_packet(stream: &mut TcpStream, payload: &str) -> io::Result<()> {
    let c = checksum(payload);
    write!(stream, "${payload}#{:02x}", c)?;
    stream.flush()
}

/// Read one RSP packet (`$data#xx`), returning `Ok(None)` on clean EOF.
fn read_packet(stream: &mut TcpStream) -> io::Result<Option<String>> {
    let mut byte = [0u8; 1];
    loop {
        match stream.read(&mut byte) {
            Ok(0) => return Ok(None),
            Ok(_) => match byte[0] {
                b'$' => break,
                0x03 => return Ok(Some("\x03".into())), // Ctrl-C interrupt
                b'+' | b'-' => continue,
                _ => continue,
            },
            Err(e) if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::TimedOut => continue,
            Err(e) => return Err(e),
        }
    }
    let mut data = Vec::new();
    loop {
        if stream.read(&mut byte)? == 0 {
            return Ok(None);
        }
        if byte[0] == b'#' {
            break;
        }
        data.push(byte[0]);
    }
    let mut csum = [0u8; 2];
    stream.read_exact(&mut csum)?;
    let body = String::from_utf8_lossy(&data).into_owned();
    let expected = u8::from_str_radix(std::str::from_utf8(&csum).unwrap_or(""), 16).unwrap_or(0);
    if checksum(&body) == expected {
        stream.write_all(b"+")?;
        stream.flush()?;
        Ok(Some(body))
    } else {
        stream.write_all(b"-")?;
        stream.flush()?;
        Ok(Some(String::new()))
    }
}

fn encode_reg(val: u64, word_bytes: u8) -> String {
    let bytes = val.to_le_bytes();
    let n = (word_bytes as usize).clamp(1, 8);
    encode_hex(&bytes[..n])
}

fn sync_breakpoints(m: &mut dyn Machine, bps: &[u32]) {
    let table = m.breakpoints();
    table.clear();
    for &addr in bps {
        table.add(addr);
    }
}

fn read_memory(m: &mut dyn Machine, addr: u32, len: usize) -> String {
    let mut out = Vec::with_capacity(len);
    for i in 0..len {
        let a = addr.wrapping_add(i as u32);
        let word = m.peek32(a & !3);
        let shift = (a & 3) * 8;
        out.push(((word >> shift) & 0xff) as u8);
    }
    encode_hex(&out)
}

/// Handle a single connected GDB RSP client until detach (`D`), kill (`k`), or EOF.
pub fn handle_client(stream: &mut TcpStream, m: &mut dyn Machine, profile: GdbProfile) -> io::Result<()> {
    let mut bps: Vec<u32> = Vec::new();
    while let Some(pkt) = read_packet(stream)? {
        if pkt.is_empty() {
            continue;
        }
        if pkt == "\x03" {
            send_packet(stream, "S02")?;
            continue;
        }
        if pkt == "?" {
            send_packet(stream, "S05")?;
        } else if pkt.starts_with("qSupported") {
            send_packet(stream, "PacketSize=1000;swbreak+")?;
        } else if pkt == "qAttached" {
            send_packet(stream, "1")?;
        } else if pkt == "qC" {
            send_packet(stream, "QC1")?;
        } else if pkt == "qfThreadInfo" {
            send_packet(stream, "m1")?;
        } else if pkt == "qsThreadInfo" {
            send_packet(stream, "l")?;
        } else if pkt.starts_with("Hg") || pkt.starts_with("Hc") {
            send_packet(stream, "OK")?;
        } else if pkt == "g" {
            let mut all = String::new();
            for id in 0..profile.reg_count {
                all.push_str(&encode_reg(m.reg(id), profile.word_bytes));
            }
            send_packet(stream, &all)?;
        } else if let Some(rest) = pkt.strip_prefix('p') {
            if let Ok(id) = u32::from_str_radix(rest, 16) {
                send_packet(stream, &encode_reg(m.reg(id), profile.word_bytes))?;
            } else {
                send_packet(stream, "E01")?;
            }
        } else if let Some(rest) = pkt.strip_prefix('m') {
            let parsed = rest.split_once(',').and_then(|(a, l)| {
                Some((u32::from_str_radix(a, 16).ok()?, usize::from_str_radix(l, 16).ok()?))
            });
            if let Some((addr, len)) = parsed {
                let capped = len.min(2048);
                send_packet(stream, &read_memory(m, addr, capped))?;
            } else {
                send_packet(stream, "E01")?;
            }
        } else if let Some(rest) = pkt.strip_prefix("Z0,").or_else(|| pkt.strip_prefix("Z1,")) {
            let addr = rest.split(',').next().and_then(|a| u32::from_str_radix(a, 16).ok());
            if let Some(addr) = addr {
                if !bps.contains(&addr) {
                    bps.push(addr);
                }
                sync_breakpoints(m, &bps);
                send_packet(stream, "OK")?;
            } else {
                send_packet(stream, "E01")?;
            }
        } else if let Some(rest) = pkt.strip_prefix("z0,").or_else(|| pkt.strip_prefix("z1,")) {
            let addr = rest.split(',').next().and_then(|a| u32::from_str_radix(a, 16).ok());
            if let Some(addr) = addr {
                bps.retain(|&x| x != addr);
                sync_breakpoints(m, &bps);
                send_packet(stream, "OK")?;
            } else {
                send_packet(stream, "E01")?;
            }
        } else if pkt == "s" || pkt.starts_with("vCont;s") {
            let stop = m.step();
            let sig = if stop == Stop::Lockup { "S0b" } else { "S05" };
            send_packet(stream, sig)?;
        } else if pkt == "c" || pkt.starts_with("vCont;c") {
            let _ = stream.set_read_timeout(Some(Duration::from_millis(2)));
            let mut ctrl_c = false;
            let sig = loop {
                let stop = m.run(50_000);
                match stop {
                    Stop::Breakpoint | Stop::Bkpt => break "S05",
                    Stop::Lockup => break "S0b",
                    Stop::Budget | Stop::Reset => {
                        let mut peek = [0u8; 1];
                        match stream.read(&mut peek) {
                            Ok(1) if peek[0] == 0x03 => {
                                ctrl_c = true;
                                break "S02";
                            }
                            Ok(0) => return Ok(()),
                            _ => {}
                        }
                    }
                }
            };
            let _ = stream.set_read_timeout(None);
            let _ = ctrl_c;
            send_packet(stream, sig)?;
        } else if pkt == "D" {
            send_packet(stream, "OK")?;
            break;
        } else if pkt == "k" {
            break;
        } else {
            // Unsupported packets return empty reply per GDB RSP spec.
            send_packet(stream, "")?;
        }
    }
    Ok(())
}

/// Bind a TCP listener and serve GDB RSP sessions sequentially.
pub fn serve(addr: &str, m: &mut dyn Machine, profile: GdbProfile) -> io::Result<()> {
    let listener = TcpListener::bind(addr)?;
    eprintln!("GDB RSP server listening on {addr} (arch={}, regs={}, pc=r{})", profile.arch, profile.reg_count, profile.pc_reg);
    for incoming in listener.incoming() {
        let mut stream = incoming?;
        eprintln!("GDB client connected");
        handle_client(&mut stream, m, profile)?;
        eprintln!("GDB client disconnected");
        break;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use soc_avr::{chip::*, Avr};
    use std::thread;

    fn send_cmd(stream: &mut TcpStream, cmd: &str) -> String {
        send_packet(stream, cmd).unwrap();
        let mut ack = [0u8; 1];
        stream.read_exact(&mut ack).unwrap();
        assert_eq!(ack[0], b'+');
        read_packet(stream).unwrap().unwrap()
    }

    #[test]
    fn gdb_rsp_reads_regs_hits_breakpoint_and_steps() {
        // Minimal AVR program:
        // 0x00: nop (0x0000)
        // 0x02: nop (0x0000)
        // 0x04: ldi r16, 0x42 (0xE402)
        // 0x06: rjmp -1 (0xCFFF)
        let flash = Box::leak(vec![0xffu8; MAX_FLASH].into_boxed_slice());
        let code: &[u16] = &[0x0000, 0x0000, 0xE402, 0xCFFF];
        for (i, &w) in code.iter().enumerate() {
            let b = w.to_le_bytes();
            flash[i * 2] = b[0];
            flash[i * 2 + 1] = b[1];
        }
        let mut avr = Avr::new(0, flash, Box::leak(vec![0u8; MAX_SRAM].into_boxed_slice()), Box::leak(vec![0xffu8; MAX_EEPROM].into_boxed_slice()));
        let profile = GdbProfile { arch: "avr", reg_count: 35, word_bytes: 4, pc_reg: 32 };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap();

        let server = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            handle_client(&mut s, &mut avr, profile).unwrap();
        });

        let mut client = TcpStream::connect(port).unwrap();
        assert_eq!(send_cmd(&mut client, "?"), "S05");
        assert!(send_cmd(&mut client, "qSupported").contains("swbreak+"));
        // Initial PC (reg 32 = 0x20) is 0x00000000
        assert_eq!(send_cmd(&mut client, "p20"), "00000000");
        // Set breakpoint at byte address 0x04 (ldi r16, 0x42)
        assert_eq!(send_cmd(&mut client, "Z0,4,2"), "OK");
        // Continue until breakpoint hit
        assert_eq!(send_cmd(&mut client, "c"), "S05");
        assert_eq!(send_cmd(&mut client, "p20"), "04000000");
        // Step over `ldi r16, 0x42` -> PC becomes 0x06, r16 (reg 0x10) becomes 0x42!
        assert_eq!(send_cmd(&mut client, "s"), "S05");
        assert_eq!(send_cmd(&mut client, "p20"), "06000000");
        assert_eq!(send_cmd(&mut client, "p10"), "42000000");
        // Read memory (all 35 regs via `g` should have 35 * 8 = 280 hex chars)
        assert_eq!(send_cmd(&mut client, "g").len(), 35 * 8);
        // Remove breakpoint and detach cleanly
        assert_eq!(send_cmd(&mut client, "z0,4,2"), "OK");
        assert_eq!(send_cmd(&mut client, "D"), "OK");
        server.join().unwrap();
    }
}
