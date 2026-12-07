//! Raspberry Pi 3 (BCM2837): four AArch64 cores running a bare-metal
//! `kernel8.img`, entered at EL2 the way the Pi's firmware does.
//!
//! Virtual time runs at a nominal 100 MHz with one instruction per cycle on
//! each core, which a browser can keep up with; timers keep their real rates.

#![no_std]

mod boot;
mod cprman;
mod dma;
mod emmc;
mod gpio;
mod irq;
mod mailbox;
mod pwm;
mod sd;
mod serial;
mod uart;
mod usb;

use cpu_aarch64::{Bus, Cpu};
use lio_core::*;

pub const RAM_SIZE: usize = 256 << 20;
/// RAM the ARM side owns; the rest belongs to the GPU.
pub const ARM_RAM: u32 = 240 << 20;
pub const KERNEL_SIZE: usize = 8 << 20;
pub const KERNEL_BASE: u64 = 0x80000;
pub const CLOCK_HZ: u64 = 100_000_000;
pub const PIN_COUNT: usize = 55;
const CYCLES_US: u64 = CLOCK_HZ / 1_000_000;
const NEVER: u64 = u64::MAX;

/// What the secondary cores run until their spin-table entry is set.
const SPIN_STUB: [u32; 12] = [
    0xD53800A6, // mrs x6, mpidr_el1
    0x924004C6, // and x6, x6, #3
    0xD2801B05, // mov x5, #0xd8
    0xD503205F, // wfe
    0xF86678A4, // ldr x4, [x5, x6, lsl #3]
    0xB4FFFFC4, // cbz x4, -8
    0xD2800000, // mov x0, #0
    0xD2800001,
    0xD2800002,
    0xD2800003,
    0xD61F0080, // br x4
    0,
];

pub struct Soc {
    ram: &'static mut [u8],
    kernel: &'static [u8],
    pub pads: Pads,
    /// Cycle of the access being made.
    now: u64,
    /// Peripheral state changed; leave the fast loop.
    brk: bool,
    reset_request: bool,
    unmodelled: u32,
    unmodelled_addr: u32,
    resv: [u64; 4],
    resv_any: bool,
    /// Something was written, or read with side effects.
    wrote: bool,
    /// Until when every value read since `wrote` was cleared stays the same.
    until: u64,
    broken: [bool; 4],
    gpio: gpio::Gpio,
    irq: irq::Irq,
    mbox: mailbox::Mbox,
    pwm: pwm::Pwm,
    uart: uart::Pl011,
    mini: uart::Mini,
    spi: serial::Spi,
    i2c: [serial::Bsc; 2],
    sd: sd::Sd,
    dma: dma::Dma,
    emmc: emmc::Emmc,
    usb: usb::Usb,
    bt: lio_core::hci::Hci,
    /// When the Bluetooth chip can hand over its next byte.
    bt_at: u64,
    cprman: cprman::Cprman,
    rstc: u32,
    rng: u64,
    /// When the watchdog fires.
    wdog_at: u64,
    wdog: u32,
}

#[inline(always)]
fn le(b: &[u8], p: usize, size: u32) -> u64 {
    let s = &b[p..p + size as usize];
    match size {
        1 => s[0] as u64,
        2 => u16::from_le_bytes([s[0], s[1]]) as u64,
        4 => u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as u64,
        _ => u64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]),
    }
}

impl Bus for Soc {
    #[inline(always)]
    fn read(&mut self, pa: u64, size: u32) -> Option<u64> {
        if pa <= (RAM_SIZE - 8) as u64 {
            return Some(le(self.ram, pa as usize, size));
        }
        self.io(pa, size, None)
    }

    #[inline(always)]
    fn write(&mut self, pa: u64, size: u32, val: u64) -> bool {
        if pa <= (RAM_SIZE - 8) as u64 {
            let p = pa as usize;
            self.wrote = true;
            let b = val.to_le_bytes();
            match size {
                1 => self.ram[p] = b[0],
                2 => self.ram[p..p + 2].copy_from_slice(&b[..2]),
                4 => self.ram[p..p + 4].copy_from_slice(&b[..4]),
                _ => self.ram[p..p + 8].copy_from_slice(&b),
            }
            if self.resv_any {
                self.break_reservations(pa);
            }
            return true;
        }
        self.io(pa, size, Some(val)).is_some()
    }

    #[inline(always)]
    fn fetch(&mut self, pa: u64) -> Option<u32> {
        if pa <= (RAM_SIZE - 8) as u64 {
            return Some(le(self.ram, pa as usize, 4) as u32);
        }
        None
    }

    #[inline(always)]
    fn tick(&mut self) -> bool {
        self.now += 1;
        self.brk
    }

    fn counter(&mut self) -> u64 {
        let n = self.count();
        self.until = self.until.min(((n + 1) * 1000).div_ceil(192));
        n
    }
}

impl Soc {
    fn break_reservations(&mut self, pa: u64) {
        for c in 0..4 {
            if self.resv[c] == pa >> 4 {
                self.broken[c] = true;
            }
        }
    }

    fn count(&self) -> u64 {
        self.now * 192 / 1000
    }

    /// A register read without side effects whose value holds for a while.
    fn pure_read(&mut self, a: u32) -> bool {
        let now = self.now;
        let until = match a {
            0x3F00_3004 | 0x3F00_3008 => (now / CYCLES_US + 1) * CYCLES_US,
            // Status that only the program or an event changes.
            0x3F20_0034 | 0x3F20_0038 | 0x3F00_B898 | 0x3F00_B8B8 | 0x3F20_2000 | 0x3F20_2020 | 0x3F20_2034 => NEVER,
            0x3F20_4000 => self.spi.change(now),
            0x3F20_5004 => self.i2c[0].change(now),
            0x3F80_4004 => self.i2c[1].change(now),
            0x3F20_1018 => self.uart.change(now),
            0x3F21_5054 | 0x3F21_5064 => self.mini.change(now),
            _ => return false,
        };
        self.until = self.until.min(until);
        true
    }

    fn us(&self) -> u64 {
        self.now / CYCLES_US
    }

    #[cold]
    fn io(&mut self, pa: u64, size: u32, val: Option<u64>) -> Option<u64> {
        // The Pi has 1 GB; beyond our RAM it reads as zero.
        if pa < 0x3F00_0000 {
            return Some(0);
        }
        if pa >= 0x4002_0000 {
            return None;
        }
        let a = pa as u32;
        // Registers are words; a double word is two of them.
        if size == 8 {
            let lo = self.io(pa, 4, val.map(|v| v & 0xFFFF_FFFF))?;
            let hi = self.io(pa + 4, 4, val.map(|v| v >> 32))?;
            return Some(lo | hi << 32);
        }
        let sh = (a & 3) * 8;
        match val {
            None => {
                if !self.pure_read(a & !3) {
                    self.wrote = true;
                }
                let v = self.reg_read(a & !3);
                Some((v >> sh) as u64 & ((1 << (size * 8)) - 1))
            }
            Some(v) => {
                self.brk = true;
                self.wrote = true;
                self.pads.now = self.now;
                self.reg_write(a & !3, (v as u32) << sh);
                Some(0)
            }
        }
    }

    fn missing(&mut self, a: u32) {
        self.unmodelled += 1;
        self.unmodelled_addr = a;
    }

    fn reg_read(&mut self, a: u32) -> u32 {
        let off = a & 0xFFF;
        if a >= 0x4000_0000 {
            return self.local_read(a & 0x1_FFFF);
        }
        match a & 0xFF_F000 {
            0x00_3000 => self.systimer_read(off),
            0x00_B000 => match off {
                0x200..0x300 => self.irq_read(off),
                0x400..0x500 => self.armtimer_read(off),
                0x880..0x900 => self.mbox_read(off),
                _ => {
                    self.missing(a);
                    0
                }
            },
            0x10_0000 => match off {
                0x1C => self.rstc,
                0x20 => 0x1000,
                0x24 => self.wdog,
                _ => 0,
            },
            0x10_1000 => match off {
                0x70..=0x84 | 0xA0..=0xA4 => self.pwm.clock_read(off),
                _ => self.cprman.read(off),
            },
            0x10_2000 => self.cprman.a2w_read(off),
            // Temperature sensor: 45 degrees.
            0x21_2000 => (off == 4) as u32 * (1 << 10 | 682),
            0x00_A000 => (off == 0x20) as u32 * 0x6272_6467,
            0x10_4000 => match off {
                // Always a word ready.
                0x4 => 1 << 24,
                0x8 => {
                    self.rng ^= self.rng << 13;
                    self.rng ^= self.rng >> 7;
                    self.rng ^= self.rng << 17;
                    (self.rng >> 16) as u32
                }
                _ => 0,
            },
            0x00_7000 => self.dma_read(off),
            0x20_2000 => self.sd_read(off),
            0x30_0000 => self.emmc_read(off),
            0x20_0000 => self.gpio_read(off),
            0x20_1000 => self.uart_read(off),
            0x20_4000 => self.spi_read(off),
            0x20_5000 => self.bsc_read(0, off),
            0x80_4000 => self.bsc_read(1, off),
            0x20_C000 => self.pwm.read(off),
            0x21_5000 => self.mini_read(off),
            0x98_0000 => self.usb_read(off),
            _ => {
                self.missing(a);
                0
            }
        }
    }

    fn reg_write(&mut self, a: u32, v: u32) {
        let off = a & 0xFFF;
        if a >= 0x4000_0000 {
            return self.local_write(a & 0x1_FFFF, v);
        }
        match a & 0xFF_F000 {
            0x00_3000 => self.systimer_write(off, v),
            0x00_B000 => match off {
                0x200..0x300 => self.irq_write(off, v),
                0x400..0x500 => self.armtimer_write(off, v),
                0x880..0x900 => self.mbox_write(off, v),
                _ => self.missing(a),
            },
            0x10_0000 => {
                if v >> 24 != 0x5A {
                    return;
                }
                match off {
                    0x1C => {
                        self.rstc = v & 0xFF_FFFF;
                        self.arm_watchdog();
                    }
                    0x24 => {
                        self.wdog = v & 0xF_FFFF;
                        self.arm_watchdog();
                    }
                    _ => {}
                }
            }
            0x10_1000 => {
                self.pwm.clock_write(off, v);
                self.cprman.write(off, v);
                self.pwm_update();
            }
            0x10_2000 => self.cprman.a2w_write(off, v),
            0x10_4000 | 0x21_2000 | 0x00_A000 => {}
            0x00_7000 => self.dma_write(off, v),
            0x20_2000 => self.sd_write(off, v),
            0x30_0000 => self.emmc_write(off, v),
            0x20_0000 => self.gpio_write(off, v),
            0x20_1000 => self.uart_write(off, v),
            0x20_4000 => self.spi_write(off, v),
            0x20_5000 => self.bsc_write(0, off, v),
            0x80_4000 => self.bsc_write(1, off, v),
            0x20_C000 => {
                self.pwm.write(off, v);
                self.pwm_update();
            }
            0x21_5000 => self.mini_write(off, v),
            0x98_0000 => self.usb_write(off, v),
            _ => self.missing(a),
        }
    }

    fn arm_watchdog(&mut self) {
        // Ticks of 16 µs; mode 2 is a full reset.
        self.wdog_at = if self.rstc & 0x30 == 0x20 { self.now + self.wdog as u64 * 16 * CYCLES_US + 1 } else { NEVER };
    }

    fn load_kernel(&mut self) {
        self.ram[..0x1000].fill(0);
        for (i, w) in SPIN_STUB.iter().enumerate() {
            self.ram[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
        let end = self.kernel.iter().rposition(|b| *b != 0).map_or(0, |p| p + 1);
        let base = KERNEL_BASE as usize;
        self.ram[base..base + end].copy_from_slice(&self.kernel[..end]);
    }
}

pub struct Bcm2837 {
    pub cpus: [Cpu; 4],
    pub soc: Soc,
    cycles: u64,
    bps: Breakpoints,
    probe: Probe,
}

/// A core at its last backward branch, for skipping loops that wait: coming
/// back unchanged means the loop repeats until a value it reads changes.
struct Probe {
    x: [u64; 32],
    sp: [u64; 4],
    nzcv: u32,
    pc: u64,
    at: u64,
    /// Backward branches to let pass before the next look, and the next such
    /// number.
    hold: u32,
    back: u32,
}

impl Probe {
    fn matches(&self, c: &Cpu) -> bool {
        self.pc == c.pc && self.nzcv == c.nzcv() && self.x.iter().zip(&c.x).all(|(a, b)| a == b) && self.sp == c.sp
    }

    /// After a backward branch at cycle `at`: cycles to skip, at most `room`.
    #[inline(never)]
    fn look(&mut self, cpu: &mut Cpu, soc: &mut Soc, at: u64, room: u64) -> u64 {
        let until = core::mem::replace(&mut soc.until, NEVER);
        if soc.wrote || cpu.effect {
            soc.wrote = false;
            cpu.effect = false;
            self.pc = u64::MAX;
            return 0;
        }
        if self.pc == u64::MAX && self.hold > 0 {
            self.hold -= 1;
            return 0;
        }
        if self.pc != u64::MAX && self.matches(cpu) {
            let period = at - self.at;
            let room = until.saturating_sub(at).min(room);
            let n = if period > 0 { room / period * period } else { 0 };
            cpu.cycles += n;
            self.at = at + n;
            self.back = 1;
            return n;
        }
        if self.pc == cpu.pc {
            // A loop that computes something, or a new value.
            self.hold = self.back - 1;
            self.back = (self.back * 2).min(64);
            if self.hold > 0 {
                self.pc = u64::MAX;
                return 0;
            }
        }
        (self.x, self.sp, self.nzcv, self.pc, self.at) = (cpu.x, cpu.sp, cpu.nzcv(), cpu.pc, at);
        0
    }
}

impl Bcm2837 {
    /// Build in place; the machine is too big for a wasm stack to move twice.
    ///
    /// # Safety
    /// `to` must be valid for writes.
    pub unsafe fn build(to: *mut Bcm2837, ram: &'static mut [u8], kernel: &'static [u8]) {
        let soc = Soc {
            ram,
            kernel,
            pads: Pads::new(PIN_COUNT, 3300, 3600),
            now: 0,
            brk: false,
            reset_request: false,
            unmodelled: 0,
            unmodelled_addr: 0,
            resv: [NEVER; 4],
            resv_any: false,
            wrote: true,
            until: NEVER,
            broken: [false; 4],
            gpio: gpio::Gpio::new(),
            irq: irq::Irq::new(),
            mbox: mailbox::Mbox::new(),
            pwm: pwm::Pwm::new(),
            uart: uart::Pl011::new(),
            mini: uart::Mini::new(),
            spi: serial::Spi::new(),
            i2c: [serial::Bsc::new(), serial::Bsc::new()],
            sd: sd::Sd::new(),
            dma: dma::Dma::new(),
            emmc: emmc::Emmc::new(),
            usb: usb::Usb::new(),
            bt: lio_core::hci::Hci::new(),
            bt_at: 0,
            cprman: cprman::Cprman::new(),
            rstc: 0x102,
            rng: 0x2545_F491_4F6C_DD1D,
            wdog_at: NEVER,
            wdog: 0,
        };
        to.write(Bcm2837 {
            cpus: [Cpu::new(0), Cpu::new(1), Cpu::new(2), Cpu::new(3)],
            soc,
            cycles: 0,
            bps: Breakpoints::new(),
            probe: Probe { x: [0; 32], sp: [0; 4], nzcv: 0, pc: u64::MAX, at: 0, hold: 0, back: 1 },
        });
        let m = &mut *to;
        m.soc.gpio_reset();
        m.soc.pads.clear_events();
    }

    /// Interrupt lines, due device work and the next time something happens.
    fn service(&mut self) -> u64 {
        let s = &mut self.soc;
        s.now = self.cycles;
        s.brk = false;
        if s.pads.needs_poll(self.cycles) {
            s.pads.poll(self.cycles);
        } else {
            s.pads.now = self.cycles;
        }
        while let Some((u, b)) = s.pads.rx_pop() {
            match u {
                0 => s.uart.receive(b),
                1 => s.mini.receive(b),
                usb::KEYS | usb::MOUSE => s.usb.input(u, b),
                _ => {}
            }
        }
        if self.cycles >= s.wdog_at {
            s.wdog_at = NEVER;
            s.reset_request = true;
        }
        s.pwm_run();
        s.gpio_changes();
        let mut next = s.pads.wake.min(s.wdog_at).min(s.pwm.next_edge()).min(s.device_events()).min(s.usb_service()).min(s.bt_service());
        let gpu = s.gpu_lines();
        let count = s.count();
        for (c, cpu) in self.cpus.iter_mut().enumerate() {
            let timers = [
                (1, cpu.cntp.line(count), cpu.cntp.cval, cpu.cntp.ctl),
                (2, cpu.cnthp.line(count), cpu.cnthp.cval, cpu.cnthp.ctl),
                (3, cpu.cntv.line(count.wrapping_sub(cpu.cntvoff)), cpu.cntv.cval.wrapping_add(cpu.cntvoff), cpu.cntv.ctl),
            ];
            let mut src = 0;
            for (bit, line, cval, ctl) in timers {
                if line {
                    src |= 1 << bit;
                } else if ctl & 3 == 1 && cval > count && cval < 1 << 48 {
                    next = next.min((cval * 1000).div_ceil(192));
                }
            }
            cpu.timers_changed = false;
            (cpu.irq, cpu.fiq) = s.local_lines(c, src, gpu);
            if s.broken[c] {
                s.broken[c] = false;
                cpu.clear_exclusive();
            }
        }
        next
    }

    fn runnable(c: &Cpu) -> bool {
        !c.sleeping || c.irq || c.fiq || (c.waiting_event && c.event)
    }

    fn advance(&mut self, max: u64, single: bool) -> Stop {
        let target = self.cycles.saturating_add(max.max(1));
        let mut first = true;
        while self.cycles < target {
            let next = self.service();
            if self.soc.reset_request {
                self.reset();
                return Stop::Reset;
            }
            let awake = self.cpus.iter().filter(|c| Self::runnable(c)).count();
            if awake == 0 {
                let to = next.max(self.cycles + 1);
                self.cycles = if single && next != NEVER { to } else { to.min(target) };
                if single && next == NEVER {
                    return Stop::Budget;
                }
                continue;
            }
            let slice = if awake > 1 { 64 } else { 4096 };
            let n = if single { 1 } else { next.max(self.cycles + 1).min(target).min(self.cycles + slice) - self.cycles };
            let mut done = n;
            let start = self.cycles;
            let check = self.bps.any();
            for c in 0..4 {
                let cpu = &mut self.cpus[c];
                if !Self::runnable(cpu) {
                    continue;
                }
                if awake > 1 {
                    self.soc.resv[c] = NEVER;
                    if self.soc.broken[c] {
                        self.soc.broken[c] = false;
                        cpu.clear_exclusive();
                    }
                }
                let limit = done;
                let mut k = 0;
                self.soc.now = start;
                while k < limit {
                    if check && c == 0 && !(first && k == 0) && self.bps.hit(cpu.pc as u32) {
                        self.cycles = start + k;
                        self.soc.now = self.cycles;
                        return Stop::Breakpoint;
                    }
                    let (n, back) = cpu.burst(&mut self.soc, if check { 1 } else { limit - k });
                    k += n;
                    if back && awake == 1 && !check && !single {
                        k += self.probe.look(cpu, &mut self.soc, start + k, limit - k);
                        self.soc.now = start + k;
                    }
                    if self.soc.brk || cpu.sleeping || cpu.timers_changed || cpu.shootdown.is_some() {
                        break;
                    }
                }
                if cpu.sleeping && awake > 1 && !self.soc.brk {
                    // The others use the whole slice.
                    k = limit;
                }
                if cpu.lockup {
                    self.cycles = start + k;
                    return Stop::Lockup;
                }
                // Cut the slice short only for the lowest core still running, so
                // that they stay in step.
                if k < done {
                    done = k;
                }
                if awake > 1 || cpu.sleeping {
                    self.soc.brk = false;
                    self.soc.resv[c] = cpu.reservation().map_or(NEVER, |a| a >> 4);
                    self.soc.resv_any = self.soc.resv.iter().any(|r| *r != NEVER);
                }
                first = false;
                if let Some(page) = self.cpus[c].shootdown.take() {
                    for (o, cpu) in self.cpus.iter_mut().enumerate() {
                        if o != c {
                            cpu.invalidate(page);
                        }
                    }
                }
                if core::mem::take(&mut self.cpus[c].sev) {
                    for o in &mut self.cpus {
                        o.event = true;
                    }
                }
            }
            self.cycles = start + done.max(1);
            if single {
                break;
            }
        }
        self.soc.now = self.cycles;
        self.service();
        Stop::Budget
    }
}

impl Machine for Bcm2837 {
    fn reset(&mut self) {
        let s = &mut self.soc;
        s.now = self.cycles;
        s.pads.now = self.cycles;
        s.reset_request = false;
        s.brk = false;
        s.unmodelled = 0;
        s.irq = irq::Irq::new();
        s.mbox = mailbox::Mbox::new();
        s.pwm = pwm::Pwm::new();
        s.uart = uart::Pl011::new();
        s.mini = uart::Mini::new();
        s.spi = serial::Spi::new();
        s.i2c = [serial::Bsc::new(), serial::Bsc::new()];
        s.sd = sd::Sd::new();
        s.sd.card.sectors = (s.pads.host.block)(BLOCK_SIZE, 0, core::ptr::null_mut(), 0);
        s.dma = dma::Dma::new();
        s.emmc = emmc::Emmc::new();
        s.usb_reset();
        s.bt.reset(&s.pads.host);
        s.bt_at = 0;
        s.cprman = cprman::Cprman::new();
        s.wdog_at = NEVER;
        s.rstc = 0x102;
        s.resv = [NEVER; 4];
        s.resv_any = false;
        s.broken = [false; 4];
        s.gpio = gpio::Gpio::new();
        s.gpio_reset();
        s.load_kernel();
        let boot = s.boot_card();
        if boot.is_some() {
            s.serial_console();
        }
        self.cpus[0].reset(boot.as_ref().map_or(KERNEL_BASE, |b| b.entry), 2);
        self.cpus[0].x[0] = boot.map_or(0, |b| b.dtb);
        for c in &mut self.cpus[1..] {
            c.reset(0, 2);
        }
    }
    fn run(&mut self, max: u64) -> Stop {
        self.advance(max, false)
    }
    fn step(&mut self) -> Stop {
        self.advance(1, true)
    }
    fn cycles(&self) -> u64 {
        self.cycles
    }
    fn clock_hz(&self) -> u32 {
        CLOCK_HZ as u32
    }
    fn pads(&mut self) -> &mut Pads {
        &mut self.soc.pads
    }
    fn breakpoints(&mut self) -> &mut Breakpoints {
        &mut self.bps
    }
    fn reg(&self, id: u32) -> u64 {
        let c = &self.cpus[0];
        let el = c.el.max(1) as usize;
        match id {
            0..=30 => c.x[id as usize],
            31 => c.rsp(31),
            32 => c.pc,
            33 => c.spsr() as u64,
            34 => c.elr(el),
            35 => c.esr(el),
            36 => c.far(el),
            37..=39 => self.cpus[id as usize - 36].pc,
            _ => 0,
        }
    }
    fn peek32(&mut self, addr: u32) -> u32 {
        if (addr as usize) <= RAM_SIZE - 4 { le(self.soc.ram, addr as usize, 4) as u32 } else { 0 }
    }
    fn stat(&self, id: u32) -> u32 {
        match id {
            0 => !self.cpus.iter().any(Self::runnable) as u32,
            1 => self.cpus.iter().any(|c| c.lockup) as u32,
            2 => self.cpus.iter().find(|c| c.lockup).unwrap_or(&self.cpus[0]).fault_pc as u32,
            3 => self.soc.unmodelled,
            4 => self.soc.unmodelled_addr,
            5 => self.cpus.iter().find(|c| c.bad_insn != 0).map_or(0, |c| c.bad_insn),
            16..=21 => self.soc.mbox.framebuffer(id - 16),
            _ => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    extern crate alloc;
    use super::*;
    use alloc::{boxed::Box, vec, vec::Vec};

    #[test]
    fn bcm2837_boots_pl011_uart_and_gpio() {
        let ram = Box::leak(vec![0u8; RAM_SIZE].into_boxed_slice());
        // Minimal AArch64 kernel at KERNEL_BASE (0x80000):
        //   movz x0, #0x3F20, lsl #16   -> x0 = 0x3F20_0000 (GPIO base)
        //   movz x1, #0x0020, lsl #16   -> x1 = 1 << 21 (GPIO17 output in GPFSEL1)
        //   str  w1, [x0, #4]           -> GPFSEL1 = 1 << 21
        //   movz x2, #0x0002, lsl #16   -> x2 = 1 << 17 (GPSET0 bit 17)
        //   str  w2, [x0, #0x1C]        -> GPSET0 = 1 << 17
        //   movz x3, #0x3F20, lsl #16
        //   movk x3, #0x1000            -> x3 = 0x3F20_1000 (PL011 UART0 base)
        //   movz w4, #'H'
        //   str  w4, [x3]               -> UART0 DR = 'H'
        //   movz w4, #'i'
        //   str  w4, [x3]               -> UART0 DR = 'i'
        //   wfi
        let code: [u32; 14] = [
            0xD2A7_E400, // movz x0, #0x3F20, lsl #16
            0xD2A0_0401, // movz x1, #0x0020, lsl #16 (1 << 21)
            0xB900_0401, // str  w1, [x0, #4]
            0xD2A0_0042, // movz x2, #0x0002, lsl #16 (1 << 17)
            0xB900_1C02, // str  w2, [x0, #0x1C]
            0xD2A7_E403, // movz x3, #0x3F20, lsl #16
            0xF282_0003, // movk x3, #0x1000
            0x5280_6024, // movz w4, #0x301 (UARTEN | TXE | RXE)
            0xB900_3064, // str  w4, [x3, #0x30]
            0x5280_0904, // movz w4, #0x48 ('H')
            0xB900_0064, // str  w4, [x3]
            0x5280_0D24, // movz w4, #0x69 ('i')
            0xB900_0064, // str  w4, [x3]
            0xD503_207F, // wfi
        ];
        let mut kernel_vec = vec![0u8; code.len() * 4];
        for (i, w) in code.iter().enumerate() {
            kernel_vec[i * 4..i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
        let kernel: &'static [u8] = Box::leak(kernel_vec.into_boxed_slice());
        let mut uninit = Box::<Bcm2837>::new_uninit();
        let mut m = unsafe {
            Bcm2837::build(uninit.as_mut_ptr(), ram, kernel);
            uninit.assume_init()
        };
        m.reset();
        m.run(10_000);
        assert_eq!(m.pads().pins[17].level, LEVEL_HIGH, "GPIO17 must be driven HIGH");
        let ring = &m.pads().ring;
        let tx: Vec<u8> = ring.events[..ring.head as usize]
            .iter()
            .filter(|e| e.kind == EV_UART_TX && e.a == 0)
            .map(|e| e.data as u8)
            .collect();
        assert_eq!(tx, b"Hi", "PL011 UART0 must emit 'Hi'");
    }
}
