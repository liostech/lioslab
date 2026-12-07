//! Per-chip register maps, vectors and pin routing.
//!
//! Pads are numbered `port * 8 + bit` in the order of `Chip::ports`, followed
//! by analog-only pads.

#[derive(Clone, Copy)]
pub struct PortDef {
    /// Data-space address of PINx; DDRx and PORTx follow.
    pub pin: u16,
}

#[derive(Clone, Copy)]
pub struct TimerDef {
    pub wide: bool,
    /// Timer 2's prescaler has extra taps.
    pub async_prescaler: bool,
    pub tccra: u16,
    pub tccrb: u16,
    pub tcnt: u16,
    pub ocr: [u16; 3],
    pub icr: u16,
    pub timsk: u16,
    pub tifr: u16,
    pub channels: u8,
    pub pins: [u8; 3],
    /// External clock and input capture pads.
    pub t: u8,
    pub icp: u8,
    /// Interrupt vectors: capture, compare A, B, C, overflow. 0 = none.
    pub vec: [u8; 5],
}

#[derive(Clone, Copy)]
pub struct UsartDef {
    /// UCSRnA; B, C, UBRRL, UBRRH, UDR sit at +1, +2, +4, +5, +6.
    pub base: u16,
    /// Clock, in SPI mode.
    pub xck: u8,
    pub tx_pin: u8,
    pub rx_pin: u8,
    /// RX complete; UDRE and TX complete follow.
    pub vec: u8,
}

pub struct Chip {
    pub id: u32,
    pub flash: usize,
    /// Bytes in a flash page, and where the boot section begins (as the
    /// boards' fuses have it).
    pub page: usize,
    pub boot: usize,
    pub sram_base: u16,
    pub sram: usize,
    pub eeprom: usize,
    pub ports: &'static [PortDef],
    pub pads: usize,
    pub timers: &'static [TimerDef],
    pub usarts: &'static [UsartDef],
    /// INTn: pad, vector.
    pub ext_ints: &'static [(u8, u8)],
    /// PCINT bank k: pads of its 8 bits (0xFF none), vector.
    pub pcints: &'static [([u8; 8], u8)],
    pub adc_pins: &'static [u8],
    /// SS, SCK, MOSI, MISO pads.
    pub spi_pins: [u8; 4],
    /// SCL, SDA pads.
    pub twi_pins: [u8; 2],
    pub vec_wdt: u8,
    pub vec_spi: u8,
    pub vec_adc: u8,
    pub vec_ee: u8,
    pub vec_twi: u8,
    pub vec_acomp: u8,
    /// Words per interrupt vector slot.
    pub vec_words: u32,
    pub vectors: u8,
}

const NOP: u8 = 0xFF;

const fn t8(tccra: u16, n: u16, t: u8, pins: [u8; 2], vec: [u8; 3]) -> TimerDef {
    TimerDef {
        wide: false,
        async_prescaler: tccra == 0xB0,
        tccra,
        tccrb: tccra + 1,
        tcnt: tccra + 2,
        ocr: [tccra + 3, tccra + 4, 0],
        icr: 0,
        timsk: 0x6E + n,
        tifr: 0x35 + n,
        channels: 2,
        pins: [pins[0], pins[1], NOP],
        t,
        icp: NOP,
        vec: [0, vec[0], vec[1], 0, vec[2]],
    }
}

const fn t16(tccra: u16, n: u16, [t, icp]: [u8; 2], channels: u8, pins: [u8; 3], vec: [u8; 5]) -> TimerDef {
    TimerDef {
        wide: true,
        async_prescaler: false,
        tccra,
        tccrb: tccra + 1,
        tcnt: tccra + 4,
        ocr: [tccra + 8, tccra + 10, tccra + 12],
        icr: tccra + 6,
        timsk: 0x6E + n,
        tifr: 0x35 + n,
        channels,
        pins,
        t,
        icp,
        vec,
    }
}

// Pads: B0.. = 0, C0.. = 8, D0.. = 16, ADC6/ADC7 = 24/25.
pub static ATMEGA328P: Chip = Chip {
    id: 0,
    flash: 32 * 1024,
    page: 128,
    boot: 0x7E00,
    sram_base: 0x100,
    sram: 2048,
    eeprom: 1024,
    ports: &[PortDef { pin: 0x23 }, PortDef { pin: 0x26 }, PortDef { pin: 0x29 }],
    pads: 26,
    timers: &[
        t8(0x44, 0, 20, [22, 21], [14, 15, 16]),
        t16(0x80, 1, [21, 0], 2, [1, 2, NOP], [10, 11, 12, 0, 13]),
        t8(0xB0, 2, NOP, [3, 19], [7, 8, 9]),
    ],
    usarts: &[UsartDef { base: 0xC0, xck: 20, tx_pin: 17, rx_pin: 16, vec: 18 }],
    ext_ints: &[(18, 1), (19, 2)],
    pcints: &[
        ([0, 1, 2, 3, 4, 5, 6, 7], 3),
        ([8, 9, 10, 11, 12, 13, 14, NOP], 4),
        ([16, 17, 18, 19, 20, 21, 22, 23], 5),
    ],
    adc_pins: &[8, 9, 10, 11, 12, 13, 24, 25],
    spi_pins: [2, 5, 3, 4],
    twi_pins: [13, 12],
    vec_wdt: 6,
    vec_spi: 17,
    vec_adc: 21,
    vec_ee: 22,
    vec_twi: 24,
    vec_acomp: 23,
    vec_words: 2,
    vectors: 26,
};

// Pads: A 0, B 8, C 16, D 24, E 32, F 40, G 48, H 56, J 64, K 72, L 80.
pub static ATMEGA2560: Chip = Chip {
    id: 1,
    flash: 256 * 1024,
    page: 256,
    boot: 0x3E000,
    sram_base: 0x200,
    sram: 8192,
    eeprom: 4096,
    ports: &[
        PortDef { pin: 0x20 },
        PortDef { pin: 0x23 },
        PortDef { pin: 0x26 },
        PortDef { pin: 0x29 },
        PortDef { pin: 0x2C },
        PortDef { pin: 0x2F },
        PortDef { pin: 0x32 },
        PortDef { pin: 0x100 },
        PortDef { pin: 0x103 },
        PortDef { pin: 0x106 },
        PortDef { pin: 0x109 },
    ],
    pads: 88,
    timers: &[
        t8(0x44, 0, 31, [15, 53], [21, 22, 23]),
        t16(0x80, 1, [30, 28], 3, [13, 14, 15], [16, 17, 18, 19, 20]),
        t8(0xB0, 2, NOP, [12, 62], [13, 14, 15]),
        t16(0x90, 3, [38, 39], 3, [35, 36, 37], [31, 32, 33, 34, 35]),
        t16(0xA0, 4, [63, 80], 3, [59, 60, 61], [41, 42, 43, 44, 45]),
        t16(0x120, 5, [82, 81], 3, [83, 84, 85], [46, 47, 48, 49, 50]),
    ],
    usarts: &[
        UsartDef { base: 0xC0, xck: 34, tx_pin: 33, rx_pin: 32, vec: 25 },
        UsartDef { base: 0xC8, xck: 29, tx_pin: 27, rx_pin: 26, vec: 36 },
        UsartDef { base: 0xD0, xck: 58, tx_pin: 57, rx_pin: 56, vec: 51 },
        UsartDef { base: 0x130, xck: 66, tx_pin: 65, rx_pin: 64, vec: 54 },
    ],
    ext_ints: &[(24, 1), (25, 2), (26, 3), (27, 4), (36, 5), (37, 6), (38, 7), (39, 8)],
    pcints: &[
        ([8, 9, 10, 11, 12, 13, 14, 15], 9),
        ([32, 64, 65, 66, 67, 68, 69, 70], 10),
        ([72, 73, 74, 75, 76, 77, 78, 79], 11),
    ],
    adc_pins: &[40, 41, 42, 43, 44, 45, 46, 47, 72, 73, 74, 75, 76, 77, 78, 79],
    spi_pins: [8, 9, 10, 11],
    twi_pins: [24, 25],
    vec_wdt: 12,
    vec_spi: 24,
    vec_adc: 29,
    vec_ee: 30,
    vec_twi: 39,
    vec_acomp: 28,
    vec_words: 2,
    vectors: 57,
};

// Pads: B0..B5 = 0..5.
pub static ATTINY85: Chip = Chip {
    id: 2,
    flash: 8 * 1024,
    page: 64,
    boot: 8 * 1024,
    sram_base: 0x60,
    sram: 512,
    eeprom: 512,
    ports: &[PortDef { pin: 0x36 }],
    pads: 6,
    timers: &[TimerDef {
        wide: false,
        async_prescaler: false,
        tccra: 0x4A,
        tccrb: 0x53,
        tcnt: 0x52,
        ocr: [0x49, 0x48, 0],
        icr: 0,
        timsk: 0x59,
        tifr: 0x58,
        channels: 2,
        pins: [0, 1, NOP],
        t: 2,
        icp: NOP,
        vec: [0, 10, 11, 0, 5],
    }],
    usarts: &[],
    ext_ints: &[(2, 1)],
    pcints: &[([0, 1, 2, 3, 4, 5, NOP, NOP], 2)],
    adc_pins: &[5, 2, 4, 3],
    spi_pins: [NOP, NOP, NOP, NOP],
    twi_pins: [NOP, NOP],
    vec_wdt: 12,
    vec_spi: 0,
    vec_adc: 8,
    vec_ee: 6,
    vec_twi: 0,
    vec_acomp: 7,
    vec_words: 1,
    vectors: 15,
};

pub static CHIPS: [&Chip; 3] = [&ATMEGA328P, &ATMEGA2560, &ATTINY85];
pub const MAX_FLASH: usize = 256 * 1024;
pub const MAX_SRAM: usize = 8192;
pub const MAX_EEPROM: usize = 4096;
