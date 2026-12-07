//! IEEE 1364 Value Change Dump (VCD) recorder for `lio-cli --vcd-out`.

use lio_core::{LEVEL_HIGH, LEVEL_LOW, LEVEL_Z};
use std::collections::BTreeMap;
use std::fmt::Write as _;

pub struct VcdRecorder {
    scope: String,
    hz: u64,
    start_cycle: u64,
    /// Ordered map of pin index -> (cycle, level) transitions.
    traces: BTreeMap<u8, Vec<(u64, u8)>>,
}

impl VcdRecorder {
    pub fn new(scope: impl Into<String>, hz: u64, start_cycle: u64) -> Self {
        Self { scope: sanitize_name(&scope.into()), hz: hz.max(1), start_cycle, traces: BTreeMap::new() }
    }

    pub fn record(&mut self, pin: u8, level: u8, cycle: u64) {
        self.traces.entry(pin).or_default().push((cycle, level));
    }

    pub fn to_vcd(&self) -> String {
        let mut out = String::new();
        out.push_str("$version\n  lioslab lio-cli\n$end\n");
        out.push_str("$timescale\n  1ns\n$end\n");
        let _ = writeln!(out, "$scope module {} $end", self.scope);

        let pins: Vec<u8> = self.traces.keys().copied().collect();
        let ids: Vec<String> = (0..pins.len()).map(vcd_id).collect();
        for (i, pin) in pins.iter().enumerate() {
            let _ = writeln!(out, "$var wire 1 {} P{} $end", ids[i], pin);
        }
        out.push_str("$upscope $end\n$enddefinitions $end\n$dumpvars\n");
        for id in &ids {
            let _ = writeln!(out, "0{id}");
        }
        out.push_str("$end\n");

        let mut events: Vec<(u64, usize, char)> = Vec::new();
        for (idx, pin) in pins.iter().enumerate() {
            if let Some(list) = self.traces.get(pin) {
                for &(cycle, level) in list {
                    let rel = cycle.saturating_sub(self.start_cycle);
                    let ns = ((rel as u128) * 1_000_000_000u128 / (self.hz as u128)) as u64;
                    events.push((ns, idx, level_char(level)));
                }
            }
        }
        events.sort_by_key(|&(ns, idx, _)| (ns, idx));

        let mut last_val = vec!['0'; pins.len()];
        let mut last_ns: Option<u64> = None;
        for (ns, idx, ch) in events {
            if last_val[idx] == ch {
                continue;
            }
            if last_ns != Some(ns) {
                let _ = writeln!(out, "#{ns}");
                last_ns = Some(ns);
            }
            let _ = writeln!(out, "{ch}{}", ids[idx]);
            last_val[idx] = ch;
        }
        out
    }
}

fn level_char(level: u8) -> char {
    match level {
        LEVEL_LOW => '0',
        LEVEL_HIGH => '1',
        LEVEL_Z => 'z',
        _ => 'x',
    }
}

pub fn vcd_id(mut index: usize) -> String {
    let mut chars = Vec::new();
    loop {
        chars.push((33u8 + (index % 94) as u8) as char);
        if index < 94 {
            break;
        }
        index = index / 94 - 1;
    }
    chars.into_iter().rev().collect()
}

fn sanitize_name(raw: &str) -> String {
    let s: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') { c } else { '_' })
        .collect();
    if s.is_empty() { "chip".into() } else { s }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vcd_ids_handle_more_than_94_channels() {
        assert_eq!(vcd_id(0), "!");
        assert_eq!(vcd_id(93), "~");
        assert_eq!(vcd_id(94), "!!");
    }

    #[test]
    fn vcd_output_is_monotonic_and_deduplicated() {
        let mut rec = VcdRecorder::new("atmega328p", 16_000_000, 0);
        rec.record(5, LEVEL_HIGH, 16_000); // 1ms = 1_000_000 ns
        rec.record(5, LEVEL_HIGH, 32_000); // duplicate level, skipped
        rec.record(5, LEVEL_LOW, 48_000);  // 3ms = 3_000_000 ns
        rec.record(2, LEVEL_Z, 16_000);
        let vcd = rec.to_vcd();
        assert!(vcd.contains("$scope module atmega328p $end"));
        assert!(vcd.contains("$var wire 1 ! P2 $end"));
        assert!(vcd.contains("$var wire 1 \" P5 $end"));
        assert!(vcd.contains("#1000000\nz!\n1\"\n"));
        assert!(vcd.contains("#3000000\n0\"\n"));
        assert!(!vcd.contains("#2000000"));
    }
}
