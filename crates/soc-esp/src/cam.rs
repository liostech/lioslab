//! ESP32-S3 LCD_CAM camera interface (0x6004_1000, IRQ 24, GDMA peripheral 5).
//! Emulates DVP camera VSYNC timing and GDMA RX frame delivery for `esp32-camera`
//! (OV2640 on Seeed XIAO ESP32-S3 Sense and ESP32-S3 DevKitC) in both JPEG and
//! raw pixel modes, supporting frame buffers in either internal DRAM or PSRAM.

/// Real 320×240 SMPTE color-bars baseline JFIF JPEG (`FF D8 FF E0 ... FF D9`).
const TEST_JPEG: &[u8] = include_bytes!("cam_frame.bin");

/// Maximum dynamic host-provided camera frame buffer size (64 KB).
pub const MAX_CAM_FRAME: usize = 65536;

/// GDMA RX peripheral selector for LCD_CAM on ESP32-S3 (`GDMA_TRIG_PERIPH_LCD0`).
pub const CAM_GDMA_PERI: u32 = 5;

/// Interrupt source number for LCD_CAM on ESP32-S3 (`ETS_LCD_CAM_INTR_SOURCE`).
pub const CAM_INTR_SRC: usize = 24;

/// 30 FPS VSYNC period at 240 MHz CPU clock (~33.3 ms).
const VSYNC_PERIOD_CYCLES: u64 = 8_000_000;
/// Short initial VSYNC delay after interrupt enable (~5 ms) for responsive first capture.
const VSYNC_FIRST_CYCLES: u64 = 1_200_000;
/// Per-DMA-half-buffer pacing (~2 ms at 240 MHz) so chunks arrive smoothly within one frame.
pub const DMA_CHUNK_CYCLES: u64 = 480_000;

pub struct Cam {
    pub regs: [u32; 32],
    pub int_raw: u32,
    pub int_ena: u32,

    pub capturing: bool,
    pub dma_active: bool,
    pub dma_desc: u32,
    pub dma_next_at: u64,
    pub vsync_next_at: u64,
    pub frame_offset: usize,
    pub frame_num: u32,
    /// Optional live host frame buffer (e.g. real webcam or uploaded JPEG from browser).
    frame_buf: Option<&'static [u8]>,
    frame_len: usize,
    frame_raw: bool,
}

impl Cam {
    pub const fn new() -> Self {
        Cam {
            regs: [0; 32],
            int_raw: 0,
            int_ena: 0,
            capturing: false,
            dma_active: false,
            dma_desc: 0,
            dma_next_at: u64::MAX,
            vsync_next_at: u64::MAX,
            frame_offset: 0,
            frame_num: 0,
            frame_buf: None,
            frame_len: 0,
            frame_raw: false,
        }
    }

    /// Reset peripheral registers/DMA state while keeping any active live host frame buffer.
    pub fn reset_keep_frame(&mut self) {
        let (buf, len, raw) = (self.frame_buf, self.frame_len, self.frame_raw);
        *self = Self::new();
        self.frame_buf = buf;
        self.frame_len = len;
        self.frame_raw = raw;
    }

    /// Update the live camera frame provided by the host (real webcam / uploaded image).
    /// Passing `len == 0` reverts to the built-in 320×240 SMPTE color-bars JPEG.
    pub fn set_frame(&mut self, data: &'static [u8], len: usize, fmt: u32) {
        let clamped = len.min(data.len()).min(MAX_CAM_FRAME);
        if clamped == 0 {
            self.frame_buf = None;
            self.frame_len = 0;
            self.frame_raw = false;
        } else {
            self.frame_buf = Some(data);
            self.frame_len = clamped;
            self.frame_raw = fmt != 0;
        }
    }

    fn active_frame(&self) -> &[u8] {
        match self.frame_buf {
            Some(buf) if self.frame_len > 0 => &buf[..self.frame_len],
            _ => TEST_JPEG,
        }
    }

    pub fn irq(&self) -> bool {
        (self.int_raw & self.int_ena) != 0
    }

    pub fn next_event(&self) -> u64 {
        let mut t = self.vsync_next_at;
        if self.capturing && self.dma_active {
            t = t.min(self.dma_next_at);
        }
        t
    }

    /// Configured `CAM_REC_DATA_BYTELEN + 1` (the driver's `dma_half_buffer_size`).
    pub fn rec_data_bytelen(&self) -> usize {
        ((self.regs[0x08 / 4] & 0xFFFF) as usize) + 1
    }

    pub fn jpeg_len(&self) -> usize {
        self.active_frame().len()
    }

    /// True when 8-bit camera mode is configured (JPEG / YUV / grayscale; `CAM_2BYTE_EN == 0`).
    pub fn is_8bit_mode(&self) -> bool {
        (self.regs[0x08 / 4] & (1 << 24)) == 0
    }

    pub fn read(&self, off: usize) -> u32 {
        match off {
            0x64 => self.int_ena,
            0x68 => self.int_raw,
            0x6C => self.int_raw & self.int_ena,
            0x70 => 0,
            _ => self.regs.get(off / 4).copied().unwrap_or(0),
        }
    }

    pub fn write(&mut self, off: usize, val: u32, now: u64) {
        match off {
            // LCD_CAM_CAM_CTRL_REG: bit 4 (CAM_UPDATE) is self-clearing.
            0x04 => {
                self.regs[0x04 / 4] = val & !(1 << 4);
            }
            // LCD_CAM_CAM_CTRL1_REG: bits 30 (CAM_RESET) & 31 (CAM_AFIFO_RESET) self-clear;
            // bit 29 = CAM_START; bits [15:0] = CAM_REC_DATA_BYTELEN.
            0x08 => {
                self.regs[0x08 / 4] = val & !(1 << 30 | 1 << 31);
                if val & (1 << 30 | 1 << 31) != 0 {
                    self.capturing = false;
                    self.frame_offset = 0;
                    self.dma_next_at = u64::MAX;
                }
                let want_start = val & (1 << 29) != 0;
                if want_start && !self.capturing {
                    self.capturing = true;
                    self.frame_offset = 0;
                    self.dma_next_at = now.saturating_add(DMA_CHUNK_CYCLES);
                } else if !want_start {
                    self.capturing = false;
                    self.dma_next_at = u64::MAX;
                }
            }
            // LCD_CAM_LC_DMA_INT_ENA_REG: bit 2 = CAM_VSYNC_INT_ENA.
            0x64 => {
                let was_vsync = self.int_ena & (1 << 2) != 0;
                self.int_ena = val;
                let now_vsync = val & (1 << 2) != 0;
                if now_vsync && !was_vsync {
                    self.vsync_next_at = now.saturating_add(VSYNC_FIRST_CYCLES);
                } else if !now_vsync {
                    self.vsync_next_at = u64::MAX;
                }
            }
            0x68 | 0x6C => {}
            // LCD_CAM_LC_DMA_INT_CLR_REG
            0x70 => {
                self.int_raw &= !val;
            }
            _ => {
                if let Some(slot) = self.regs.get_mut(off / 4) {
                    *slot = val;
                }
            }
        }
    }

    pub fn on_vsync(&mut self, now: u64) {
        self.int_raw |= 1 << 2;
        self.frame_num = self.frame_num.wrapping_add(1);
        self.vsync_next_at = now.saturating_add(VSYNC_PERIOD_CYCLES);
    }

    /// Fill `dst` with camera frame bytes starting at `offset`.
    /// Delivers the active live host JPEG (webcam / uploaded photo) or the built-in
    /// 320×240 baseline JPEG (`FF D8 ... FF D9`) at offset 0, followed by zero-padding
    /// up to the end of the JPEG chunk and deterministic RGB565/grayscale test-bar bytes
    /// if a raw-format driver reads further.
    pub fn fill_bytes(&self, offset: usize, dst: &mut [u8]) {
        let frame = self.active_frame();
        if offset < frame.len() {
            let take = (frame.len() - offset).min(dst.len());
            dst[..take].copy_from_slice(&frame[offset..offset + take]);
            if take < dst.len() {
                dst[take..].fill(0);
            }
        } else {
            // Raw pixel fallback (RGB565 / GRAYSCALE / YUV422): clean SMPTE bar ramp.
            let phase = (self.frame_num as usize).wrapping_mul(17);
            for (i, b) in dst.iter_mut().enumerate() {
                *b = (((offset + i + phase) >> 4) & 0xFF) as u8;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_jpeg_has_valid_soi_and_eoi_markers() {
        assert!(TEST_JPEG.len() > 100);
        assert_eq!(&TEST_JPEG[..4], &[0xFF, 0xD8, 0xFF, 0xE0]);
        assert_eq!(&TEST_JPEG[TEST_JPEG.len() - 2..], &[0xFF, 0xD9]);
    }

    #[test]
    fn vsync_interrupt_and_cam_start_lifecycle() {
        let mut cam = Cam::new();
        assert!(!cam.irq());
        assert_eq!(cam.vsync_next_at, u64::MAX);

        // Enable CAM_VSYNC_INT_ENA (bit 2)
        cam.write(0x64, 1 << 2, 1000);
        assert!(cam.vsync_next_at < u64::MAX);
        assert!(!cam.irq());

        // VSYNC fires -> raw & masked status bit 2 set
        cam.on_vsync(cam.vsync_next_at);
        assert!(cam.irq());
        assert_eq!(cam.read(0x6C), 1 << 2);

        // Clearing bit 2 drops IRQ
        cam.write(0x70, 1 << 2, 2000);
        assert!(!cam.irq());
        assert_eq!(cam.read(0x6C), 0);

        // Configure rec_data_bytelen = 4095 (4096 bytes) + CAM_START (bit 29)
        cam.write(0x08, 4095 | (1 << 29), 3000);
        assert_eq!(cam.rec_data_bytelen(), 4096);
        assert!(cam.capturing);
        assert!(cam.is_8bit_mode());
    }

    #[test]
    fn dynamic_host_frame_overrides_and_reverts_cleanly() {
        static LIVE: [u8; 8] = [0xFF, 0xD8, 0xFF, 0xE0, 0x12, 0x34, 0xFF, 0xD9];
        let mut cam = Cam::new();
        assert_eq!(cam.jpeg_len(), TEST_JPEG.len());

        cam.set_frame(&LIVE, LIVE.len(), 0);
        assert_eq!(cam.jpeg_len(), 8);
        let mut out = [0xAAu8; 10];
        cam.fill_bytes(0, &mut out);
        assert_eq!(&out[..8], &LIVE);
        assert_eq!(&out[8..], &[0, 0]);

        // Reset preserves active live host frame
        cam.reset_keep_frame();
        assert_eq!(cam.jpeg_len(), 8);

        // Passing len == 0 reverts back to built-in test pattern
        cam.set_frame(&LIVE, 0, 0);
        assert_eq!(cam.jpeg_len(), TEST_JPEG.len());
    }
}
