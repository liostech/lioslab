use super::*;


const BLINK: &[u8] = include_bytes!("../../../firmware/blink/blink.bin");

fn machine(image: &[u8]) -> Rp2040 {
    let flash: &'static mut [u8] = Box::leak(vec![0xFFu8; FLASH_SIZE].into_boxed_slice());
    let sram: &'static mut [u8] = Box::leak(vec![0u8; SRAM_SIZE].into_boxed_slice());
    flash[..image.len()].copy_from_slice(image);
    let rom: &'static mut [u8] = Box::leak(include_bytes!("../../../apps/web/public/roms/rp2040.bin").to_vec().into_boxed_slice());
    Rp2040::new(flash, sram, rom)
}

fn events(m: &Rp2040) -> Vec<Event> {
    let r = &m.bus.pads.ring;
    assert!(r.head as usize <= RING_CAP, "ring overflowed in test");
    r.events[..r.head as usize].to_vec()
}

#[test]
fn blink_toggles_led_every_500ms_and_prints() {
    let mut m = machine(BLINK);
    assert_eq!(m.run(CLK_SYS_HZ * 2 + CLK_SYS_HZ / 10), Stop::Budget);

    let evs = events(&m);
    let led: Vec<&Event> = evs.iter().filter(|e| e.kind == EV_PIN && e.a == 25).collect();
    // One toggle per 500 ms: 0.5 s, 1.0 s, 1.5 s, 2.0 s.
    assert_eq!(led.len(), 4, "{led:?}");
    assert_eq!(led[0].b, LEVEL_HIGH);
    assert_eq!(led[1].b, LEVEL_LOW);
    assert!(led[0].cycle.abs_diff(CLK_SYS_HZ / 2) < CLK_SYS_HZ / 2000);
    for pair in led.windows(2) {
        let dt = pair[1].cycle - pair[0].cycle;
        let err = dt.abs_diff(CLK_SYS_HZ / 2);
        assert!(err < CLK_SYS_HZ / 2000, "toggle period off by {err} cycles");
    }

    let text: String =
        evs.iter().filter(|e| e.kind == EV_UART_TX).map(|e| e.data as u8 as char).collect();
    assert!(text.starts_with("lioslab blink\r\n"), "{text:?}");
    assert!(text.contains("tick 1\r\n") && text.contains("tick 4\r\n"), "{text:?}");

    assert_eq!(m.bus.pads.pins[25].mode, MODE_OUTPUT);
    assert_eq!(m.bus.pads.pins[0].mode, MODE_ALT);
    assert_eq!(m.bus.unimpl_count, 0, "unmodelled access at {:#x}", m.bus.unimpl_last);
}

#[test]
fn button_input_is_mirrored_and_contention_is_flagged() {
    let mut m = machine(BLINK);
    m.run(CLK_SYS_HZ / 100);
    // GP15 has a pull-up; the firmware drives GP16 high while GP15 is low.
    assert_eq!(m.bus.pads.pins[15].level, LEVEL_HIGH);
    assert_eq!(m.bus.pads.pins[15].pull, PULL_UP);
    assert_eq!(m.bus.pads.pins[16].level, LEVEL_LOW);

    m.bus.pads.set_ext(15, EXT_LOW, 0);
    m.run(CLK_SYS_HZ / 100);
    assert_eq!(m.bus.pads.pins[16].level, LEVEL_HIGH);

    m.bus.pads.set_ext(15, EXT_NONE, 0);
    m.run(CLK_SYS_HZ / 100);
    assert_eq!(m.bus.pads.pins[16].level, LEVEL_LOW);

    // Shorting an output that is driving low to 3V3 is a fault.
    m.bus.pads.set_ext(16, EXT_HIGH, 3300);
    assert_eq!(m.bus.pads.pins[16].fault, FAULT_CONTENTION);
    assert!(events(&m).iter().any(|e| e.kind == EV_FAULT && e.a == 16));
}

#[test]
fn timer_alarm_raises_irq_line() {
    let mut m = machine(BLINK);
    m.bus.pads.now = m.cpu[0].cycles();
    let now = m.bus.peek32(0x4005_4028);
    m.bus.write32(0x4005_4038, 1); // INTE alarm 0
    m.bus.write32(0x4005_4010, now + 1000); // ALARM0 in 1 ms
    assert_eq!(m.bus.peek32(0x4005_4020), 1);
    m.run(DEFAULT_MHZ * 999);
    assert_eq!(m.bus.irq[0] & 1, 0);
    m.run(DEFAULT_MHZ * 2);
    assert_eq!(m.bus.irq[0] & 1, 1);
    assert_eq!(m.bus.peek32(0x4005_4020), 0);
    m.bus.write32(0x4005_4034, 1); // INTR write-1-to-clear
    m.bus.refresh();
    assert_eq!(m.bus.irq[0] & 1, 0);
}

#[test]
fn breakpoint_stops_and_resumes() {
    let mut m = machine(BLINK);
    let handler = m.bus.peek32(FLASH_BASE + 15 * 4);
    m.breakpoints().add(handler & !1);
    assert_eq!(m.run(CLK_SYS_HZ), Stop::Breakpoint);
    assert_eq!(m.cpu[0].r()[15], handler & !1);
    assert_eq!(m.cpu[0].ipsr(), 15);
    let at = m.cpu[0].cycles();
    // Resuming steps over the breakpoint and stops at the next tick, 1 ms later.
    assert_eq!(m.run(CLK_SYS_HZ), Stop::Breakpoint);
    assert!((m.cpu[0].cycles() - at).abs_diff(CLK_SYS_HZ / 1000) < 200);
}

#[test]
fn stepping_through_wfi_lands_in_the_handler() {
    let mut m = machine(BLINK);
    m.run(CLK_SYS_HZ / 100);
    while !m.cpu[0].sleeping() {
        m.step();
    }
    let before = m.cpu[0].cycles();
    assert_eq!(m.step(), Stop::Budget);
    assert_eq!(m.cpu[0].ipsr(), 15);
    assert!(m.cpu[0].cycles() - before <= CLK_SYS_HZ / 1000 + 20);
}

#[test]
fn atomic_register_aliases() {
    let mut m = machine(BLINK);
    m.bus.write32(0x4000_C000, 0x01FF_FFFF);
    m.bus.write32(0x4000_C000 + 0x3000, 1 << 5);
    assert_eq!(m.bus.peek32(0x4000_C008), 1 << 5);
    m.bus.write32(0x4000_C000 + 0x2000, 1 << 5);
    assert_eq!(m.bus.peek32(0x4000_C008), 0);
}

#[test]
fn reset_clears_timer_counter_and_alarms() {
    let mut m = machine(BLINK);
    m.run(DEFAULT_MHZ * 200_000); // 200 ms
    m.bus.pads.now = m.cpu[0].cycles();
    let before = m.bus.peek32(0x4005_4028);
    assert!(before >= 190_000, "expected timer to advance, got {before}");
    m.bus.write32(0x4005_4038, 1 << 3);
    m.bus.write32(0x4005_401C, before + 500_000); // ALARM3 in the future
    assert_eq!(m.bus.peek32(0x4005_401C), before + 500_000);
    assert_eq!(m.bus.peek32(0x4005_4020), 1 << 3);

    m.reset();
    assert_eq!(m.bus.peek32(0x4005_4028), 0, "TIMELR must reset to 0");
    assert_eq!(m.bus.peek32(0x4005_4024), 0, "TIMEHR must reset to 0");
    assert_eq!(m.bus.peek32(0x4005_401C), 0, "ALARM3 must reset to 0");
    assert_eq!(m.bus.peek32(0x4005_4020), 0, "ARMED must reset to 0");

    // Re-arming ALARM3 after reset must fire at the expected offset.
    m.bus.write32(0x4005_4038, 1 << 3);
    m.bus.write32(0x4005_401C, 5000); // 5 ms after reset
    m.run(DEFAULT_MHZ * 4900);
    assert_eq!(m.bus.irq[0] & (1 << 3), 0);
    m.run(DEFAULT_MHZ * 200);
    assert_eq!(m.bus.irq[0] & (1 << 3), 1 << 3);
}

fn machine_2350(image: &[u8]) -> Rp2040 {
    let flash: &'static mut [u8] = Box::leak(vec![0xFFu8; FLASH_SIZE_2350].into_boxed_slice());
    let sram: &'static mut [u8] = Box::leak(vec![0u8; SRAM_SIZE_2350].into_boxed_slice());
    flash[..image.len()].copy_from_slice(image);
    let rom: &'static mut [u8] = Box::leak(vec![0u8; ROM_SIZE].into_boxed_slice());
    Rp2040::new_variant(1, flash, sram, rom)
}

#[test]
fn rp2350_cortex_m33_fpu_and_peripherals() {
    // Minimal RP2350 native image with vector table at 0x1000_0000:
    // SP = 0x2008_0000, Reset_Handler = 0x1000_0041 (Thumb)
    let mut img = vec![0u8; 0x100];
    img[0..4].copy_from_slice(&0x2008_0000u32.to_le_bytes());
    img[4..8].copy_from_slice(&0x1000_0041u32.to_le_bytes());

    // Emit Thumb-2 + FPv5-SP machine code at offset 0x40:
    // 1. Enable CP10/CP11 in CPACR (0xE000_ED88 = 0x00F0_0000)
    // 2. VMOV s0, r0 (3.0f = 0x4040_0000)
    // 3. VMOV s1, r1 (4.0f = 0x4080_0000)
    // 4. VMUL.F32 s0, s0, s0 (9.0f)
    // 5. VMUL.F32 s1, s1, s1 (16.0f)
    // 6. VADD.F32 s2, s0, s1 (25.0f)
    // 7. VSQRT.F32 s3, s2 (5.0f)
    // 8. VMOV r2, s3
    // 9. BKPT #0
    let mut pc = 0x40usize;
    let emit16 = |img: &mut [u8], pc: &mut usize, w: u16| {
        img[*pc..*pc + 2].copy_from_slice(&w.to_le_bytes());
        *pc += 2;
    };
    let emit32 = |img: &mut [u8], pc: &mut usize, hw1: u16, hw2: u16| {
        emit16(img, pc, hw1);
        emit16(img, pc, hw2);
    };
    // MOVW r4, #0xED88 ; MOVT r4, #0xE000
    emit32(&mut img, &mut pc, 0xF64E, 0x5488); // MOVW r4, #0xED88
    emit32(&mut img, &mut pc, 0xF2CE, 0x0400); // MOVT r4, #0xE000
    // MOVW r5, #0x0000 ; MOVT r5, #0x00F0
    emit32(&mut img, &mut pc, 0xF240, 0x0500);
    emit32(&mut img, &mut pc, 0xF2C0, 0x05F0);
    // STR r5, [r4]
    emit16(&mut img, &mut pc, 0x6025);
    // MOVW r0, #0x0000 ; MOVT r0, #0x4040 (3.0f)
    emit32(&mut img, &mut pc, 0xF240, 0x0000);
    emit32(&mut img, &mut pc, 0xF2C4, 0x0040);
    // MOVW r1, #0x0000 ; MOVT r1, #0x4080 (4.0f)
    emit32(&mut img, &mut pc, 0xF240, 0x0100);
    emit32(&mut img, &mut pc, 0xF2C4, 0x0180);
    // VMOV s0, r0 (EE00 0A10)
    emit32(&mut img, &mut pc, 0xEE00, 0x0A10);
    // VMOV s1, r1 (EE00 1A90)
    emit32(&mut img, &mut pc, 0xEE00, 0x1A90);
    // VMUL.F32 s0, s0, s0 (EE20 0A00)
    emit32(&mut img, &mut pc, 0xEE20, 0x0A00);
    // VMUL.F32 s1, s1, s1 (EE60 0AA0)
    emit32(&mut img, &mut pc, 0xEE60, 0x0AA0);
    // VADD.F32 s2, s0, s1 (EE30 1A20)
    emit32(&mut img, &mut pc, 0xEE30, 0x1A20);
    // VSQRT.F32 s3, s2 (EEF1 1AC1)
    emit32(&mut img, &mut pc, 0xEEF1, 0x1AC1);
    // VMOV r2, s3 (EE11 2A90)
    emit32(&mut img, &mut pc, 0xEE11, 0x2A90);
    // BKPT #0
    emit16(&mut img, &mut pc, 0xBE00);

    let mut m = machine_2350(&img);
    // Verify Cortex-M33 CPUID
    assert_eq!(m.peek32(0xE000_ED00), 0x410F_D214);
    // Verify RP2350 native memory map & SYSINFO CHIP_ID
    assert!(m.bus.rp2350_map);
    assert_eq!(m.peek32(0x4000_0000), 0x0004_0927);

    // Run until BKPT and verify sqrt(3^2 + 4^2) == 5.0f!
    assert_eq!(m.run(1000), Stop::Bkpt);
    let r2_bits = m.reg(2) as u32;
    assert_eq!(f32::from_bits(r2_bits), 5.0f32, "expected 5.0f, got {r2_bits:#x}");

    // Verify PIO2 at 0x5040_0000, TIMER1 at 0x400B_8000, TICKS, POWMAN, TRNG
    m.bus.write32(0x5040_0000, 1); // PIO2 CTRL enable SM0
    assert_eq!(m.bus.peek32(0x5040_0000) & 1, 1);
    let r1 = m.bus.read32(0x400F_0114); // TRNG EHR_DATA0
    let r2 = m.bus.read32(0x400F_0114);
    assert_ne!(r1, r2, "TRNG should produce varying entropy");
    m.bus.write32(0x4010_8000, 1); // TICKS PROC0_CTRL enable
    assert_eq!(m.bus.peek32(0x4010_8000) & 3, 3);
}

#[test]
fn rp2040_i2c_slave_op_roundtrip() {
    let mut m = machine(BLINK);
    // Release I2C0 reset & configure as slave at 0x42
    m.bus.write32(0x4000_C000 + 0x3000, 1 << 3); // CLR RESET I2C0
    m.bus.write32(0x4004_406C, 0); // IC_ENABLE = 0
    m.bus.write32(0x4004_4000, 0x02); // IC_CON: slave enabled (bit 6 = 0, bit 0 = 0)
    m.bus.write32(0x4004_4008, 0x42); // IC_SAR = 0x42
    m.bus.write32(0x4004_406C, 1); // IC_ENABLE = 1

    // External master addresses 0x42 for write (op=0, arg=(0x42<<1)|0)
    assert_eq!(m.i2c_slave_op(0, 0, 0x42 << 1), 1);
    // External master writes 0xAB (op=1)
    assert_eq!(m.i2c_slave_op(0, 1, 0xAB), 1);
    assert_eq!(m.bus.read32(0x4004_4010) & 0xFF, 0xAB);
    // Slave queues 0x5A for read back; verify it stays queued (doesn't fire master tx) even after running cycles
    m.bus.write32(0x4004_4010, 0x5A);
    m.run(200_000);
    assert_eq!(m.i2c_slave_op(0, 0, (0x42 << 1) | 1), 1);
    assert_eq!(m.i2c_slave_op(0, 2, 0), 0x5A);
    assert_eq!(m.i2c_slave_op(0, 3, 0), 0); // STOP
}

#[test]
fn rp2350_resets_done_and_timer_latch_and_timer1_alarm() {
    let mut img = vec![0u8; 0x80];
    img[0..4].copy_from_slice(&0x2008_0000u32.to_le_bytes());
    img[4..8].copy_from_slice(&0x1000_0041u32.to_le_bytes());
    // WFI loop at 0x40: WFI (0xBF30), B -2 (0xE7FD)
    img[0x40..0x42].copy_from_slice(&0xBF30u16.to_le_bytes());
    img[0x42..0x44].copy_from_slice(&0xE7FDu16.to_le_bytes());

    let mut m = machine_2350(&img);
    // RP2350 RESETS_DONE exposes bits 0..=28 (0x1FFF_FFFF) when RESETS=0
    m.bus.write32(0x4002_0000, 0);
    assert_eq!(m.bus.read32(0x4002_0008), 0x1FFF_FFFF);

    // RP2350 TIMER0 TIMELR (0x400B_000C) latches TIMEHR (0x400B_0008)
    m.bus.write32(0x400B_0004, 0x1234_5678); // TIMEWL
    m.bus.write32(0x400B_0000, 0x0000_0002); // TIMEWH -> commits 64-bit time
    let lo = m.bus.read32(0x400B_000C);
    let hi = m.bus.read32(0x400B_0008);
    assert_eq!(hi, 2, "RP2350 TIMER0 TIMELR must latch TIMEHR");
    assert!(lo >= 0x1234_5678);

    // RP2350 TIMER1 alarm0 (0x400B_8010) fires after 100 us
    let now_lo = m.bus.read32(0x400B_800C);
    let hi1 = m.bus.read32(0x400B_8008);
    assert_eq!(hi1, 2, "RP2350 TIMER1 TIMELR must latch TIMEHR");
    m.bus.write32(0x400B_8010, now_lo.wrapping_add(100));
    assert_eq!(m.bus.read32(0x400B_8020) & 1, 1);
    m.run(200 * 150); // 200 us at 150 MHz
    assert_eq!(m.bus.read32(0x400B_8020) & 1, 0, "TIMER1 alarm0 must disarm when fired");
    assert_eq!(m.bus.read32(0x400B_8034) & 1, 1, "TIMER1 INTR bit 0 must be set");
}
