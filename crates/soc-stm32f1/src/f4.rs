//! STM32F411CEU6 (Black Pill) peripheral layer: GPIOA..D (MODER/OTYPER/PUPDR/AFRL/AFRH),
//! RCC (100 MHz PLL/HSE/HSI ready), FLASH ACR, SYSCFG, and STM32F4 APB1/APB2 routing.

use crate::gpio::{FUNC_I2C, FUNC_SPI, FUNC_TIM, FUNC_USART};
use crate::Soc;
use lio_core::*;

pub struct F4 {
    pub moder: [u32; 4],
    pub otyper: [u32; 4],
    pub ospeedr: [u32; 4],
    pub pupdr: [u32; 4],
    pub odr: [u32; 4],
    pub afrl: [u32; 4],
    pub afrh: [u32; 4],
    pub rcc: [u32; 32],
    pub flash_acr: u32,
    pub syscfg: [u32; 8],
}

impl F4 {
    pub const fn new() -> Self {
        let mut rcc = [0u32; 32];
        rcc[0] = 0x0000_0083; // CR: HSION | HSIRDY | HSITRIM=16
        Self {
            moder: [0xA800_0000, 0x0000_0280, 0, 0],
            otyper: [0; 4],
            ospeedr: [0; 4],
            pupdr: [0x6400_0000, 0x0000_0100, 0, 0],
            odr: [0; 4],
            afrl: [0; 4],
            afrh: [0; 4],
            rcc,
            flash_acr: 0,
            syscfg: [0; 8],
        }
    }
}

impl Soc {
    pub(crate) fn f4_resolve_pad(&mut self, pad: usize) {
        let port = pad >> 4;
        let bit = pad & 15;
        if port >= 4 {
            return;
        }
        let mode = (self.f4.moder[port] >> (bit * 2)) & 3;
        let pupd = (self.f4.pupdr[port] >> (bit * 2)) & 3;
        let od = (self.f4.otyper[port] >> bit) & 1 != 0;
        let out_hi = (self.f4.odr[port] >> bit) & 1 != 0;
        let pull = match pupd {
            1 => PULL_UP,
            2 => PULL_DOWN,
            _ => PULL_NONE,
        };
        let cfg = match mode {
            0 => PadCfg { driven: None, pull, mode: MODE_INPUT, func: 0, duty: 0 },
            1 => PadCfg {
                driven: if od && out_hi { None } else { Some(out_hi) },
                pull,
                mode: MODE_OUTPUT,
                func: 0,
                duty: 0,
            },
            2 => {
                let af = if bit < 8 {
                    (self.f4.afrl[port] >> (bit * 4)) & 0xF
                } else {
                    (self.f4.afrh[port] >> ((bit - 8) * 4)) & 0xF
                };
                let func = match af {
                    1 | 2 => FUNC_TIM,
                    4 => FUNC_I2C,
                    5 | 6 => FUNC_SPI,
                    7 | 8 => FUNC_USART,
                    _ => 0,
                };
                let driven = if func == FUNC_I2C || od { None } else { Some(true) };
                PadCfg { driven, pull, mode: MODE_ALT, func, duty: 0 }
            }
            _ => PadCfg { driven: None, pull: PULL_NONE, mode: MODE_DISABLED, func: 0, duty: 0 },
        };
        self.pads.set(pad, cfg);
    }

    pub(crate) fn f4_resolve_all(&mut self) {
        for p in 0..crate::PIN_COUNT {
            self.f4_resolve_pad(p);
        }
    }

    pub(crate) fn f4_gpio_read(&self, port: usize, off: u32) -> u32 {
        if port >= 4 {
            return 0;
        }
        match off {
            0x00 => self.f4.moder[port],
            0x04 => self.f4.otyper[port],
            0x08 => self.f4.ospeedr[port],
            0x0C => self.f4.pupdr[port],
            0x10 => (self.pads.mask(port / 2) >> ((port & 1) * 16)) & 0xFFFF,
            0x14 => self.f4.odr[port],
            0x20 => self.f4.afrl[port],
            0x24 => self.f4.afrh[port],
            _ => 0,
        }
    }

    pub(crate) fn f4_gpio_write(&mut self, port: usize, off: u32, v: u32) {
        if port >= 4 {
            return;
        }
        match off {
            0x00 => self.f4.moder[port] = v,
            0x04 => self.f4.otyper[port] = v & 0xFFFF,
            0x08 => self.f4.ospeedr[port] = v,
            0x0C => self.f4.pupdr[port] = v,
            0x14 => self.f4.odr[port] = v & 0xFFFF,
            0x18 => {
                // BSRR: [15:0] set, [31:16] reset (set wins on same bit per RM0383)
                self.f4.odr[port] = (self.f4.odr[port] & !(v >> 16)) | (v & 0xFFFF);
            }
            0x20 => self.f4.afrl[port] = v,
            0x24 => self.f4.afrh[port] = v,
            _ => return,
        }
        for bit in 0..16 {
            self.f4_resolve_pad(port * 16 + bit);
        }
    }

    pub(crate) fn f4_io_read(&mut self, a: u32) -> u32 {
        let off = a & 0x3FC;
        match a & !0x3FF {
            // GPIOA..GPIOD
            0x4002_0000..=0x4002_0FFF => self.f4_gpio_read(((a >> 10) & 3) as usize, off),
            // RCC
            0x4002_3800 => {
                let idx = (off / 4) as usize;
                let v = self.f4.rcc.get(idx).copied().unwrap_or(0);
                match off {
                    0x00 => {
                        let mut r = v;
                        if r & (1 << 0) != 0 { r |= 1 << 1; }   // HSIRDY
                        if r & (1 << 16) != 0 { r |= 1 << 17; } // HSERDY
                        if r & (1 << 24) != 0 { r |= 1 << 25; } // PLLRDY
                        if r & (1 << 26) != 0 { r |= 1 << 27; } // PLLI2SRDY
                        r
                    }
                    0x08 => (v & !0xC) | ((v & 3) << 2), // SWS = SW
                    0x70 => if v & 1 != 0 { v | 2 } else { v }, // LSERDY
                    0x74 => if v & 1 != 0 { v | 2 } else { v }, // LSIRDY
                    _ => v,
                }
            }
            // FLASH interface
            0x4002_3C00 => if off == 0 { self.f4.flash_acr } else { 0 },
            // SYSCFG & EXTI
            0x4001_3800 => self.f4.syscfg.get((off / 4) as usize).copied().unwrap_or(0),
            0x4001_3C00 => self.exti_read(off),
            // USART1 (APB2 0x4001_1000), USART6 (APB2 0x4001_1400), USART2 (APB1 0x4000_4400)
            0x4001_1000 => self.usart_read(0, off),
            0x4000_4400 => self.usart_read(1, off),
            0x4001_1400 => self.usart_read(2, off),
            // SPI1 / SPI2
            0x4001_3000 => self.spi_read(0, off),
            0x4000_3800 => self.spi_read(1, off),
            // I2C1 / I2C2
            0x4000_5400 => self.i2c_read(0, off),
            0x4000_5800 => self.i2c_read(1, off),
            // TIM1 / TIM2..TIM4
            0x4001_0000 => self.tim_read(0, off),
            0x4000_0000 => self.tim_read(1, off),
            0x4000_0400 => self.tim_read(2, off),
            0x4000_0800 => self.tim_read(3, off),
            // ADC1
            0x4001_2000 => self.adc_read(0, off),
            // PWR / RTC / WWDG / IWDG / CRC
            0x4000_7000 | 0x4000_2800 | 0x4000_2C00 | 0x4000_3000 | 0x4002_3000 => self.misc_read(a),
            _ => match a {
                0x1FFF_7A20 => 512 << 16, // F411 flash size (512 KB at 0x1FFF_7A22)
                0x1FFF_7A10 => 0x0041_1CE6,
                0x1FFF_7A14 => 0x5354_4D34,
                0x1FFF_7A18 => 0x424C_4B50,
                _ => {
                    self.missing(a);
                    0
                }
            },
        }
    }

    pub(crate) fn f4_io_write(&mut self, a: u32, v: u32) {
        let off = a & 0x3FC;
        match a & !0x3FF {
            0x4002_0000..=0x4002_0FFF => self.f4_gpio_write(((a >> 10) & 3) as usize, off, v),
            0x4002_3800 => {
                if let Some(slot) = self.f4.rcc.get_mut((off / 4) as usize) {
                    *slot = v;
                }
            }
            0x4002_3C00 => {
                if off == 0 {
                    self.f4.flash_acr = v;
                }
            }
            0x4001_3800 => {
                if let Some(slot) = self.f4.syscfg.get_mut((off / 4) as usize) {
                    *slot = v;
                }
            }
            0x4001_3C00 => self.exti_write(off, v),
            0x4001_1000 => self.usart_write(0, off, v),
            0x4000_4400 => self.usart_write(1, off, v),
            0x4001_1400 => self.usart_write(2, off, v),
            0x4001_3000 => self.spi_write(0, off, v),
            0x4000_3800 => self.spi_write(1, off, v),
            0x4000_5400 => self.i2c_write(0, off, v),
            0x4000_5800 => self.i2c_write(1, off, v),
            0x4001_0000 => self.tim_write(0, off, v),
            0x4000_0000 => self.tim_write(1, off, v),
            0x4000_0400 => self.tim_write(2, off, v),
            0x4000_0800 => self.tim_write(3, off, v),
            0x4001_2000 => self.adc_write(0, off, v),
            0x4000_7000 | 0x4000_2800 | 0x4000_2C00 | 0x4000_3000 | 0x4002_3000 => self.misc_write(a, v),
            _ => self.missing(a),
        }
    }
}
