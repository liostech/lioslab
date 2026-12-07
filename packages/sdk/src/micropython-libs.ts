// Built-in curated MicroPython library catalog for LiosLab hardware parts & common IoT packages.
// Works offline in Labs, Learn, and Grader, and complements the official micropython.org/pi/v2 (`mip`) index.

export interface PythonLibFile {
  /** Module path relative to `lib/`, e.g. `"ssd1306.py"` or `"umqtt/simple.py"`. */
  path: string;
  text: string;
}

export interface PythonLib {
  name: string;
  version: string;
  about: string;
  author: string;
  category: string;
  /** Example import line inserted when clicking "Import". */
  importLine: string;
  /** Optional dependency package names from the catalog. */
  deps?: string[];
  files: PythonLibFile[];
}

export const MICROPYTHON_CATALOG: PythonLib[] = [
  {
    name: "lvgl_display",
    version: "1.0.0",
    about: "Universal LVGL 9 display & touch setup for ALL LiosLab screens: ESP32 CYD, ILI9341, ST7789, ST7735, SSD1306, SH1106, Nokia 5110 (PCD8544), and XPT2046.",
    author: "LiosLab",
    category: "Display",
    importLine: "import lvgl as lv\nimport lvgl_display",
    files: [
      {
        path: "lvgl_display.py",
        text: `import lvgl as lv
import time
from machine import Pin, SPI, SoftSPI

def _ensure_init():
    try:
        if not lv.is_initialized():
            lv.init()
    except Exception:
        try:
            lv.init()
        except Exception:
            pass

def _dummy_pin():
    class _P:
        OUT = 1
        def init(self, *a, **k): pass
        def value(self, *a): pass
        def __call__(self, *a): pass
    return _P()

def _spi_tft(spi, dc, cs, rst, bl, width, height, rotation, invert, buf_rows=20):
    _ensure_init()
    cs = cs if cs is not None else _dummy_pin()
    cs.init(cs.OUT, value=1)
    dc.init(dc.OUT, value=0)
    if rst is not None:
        rst.init(rst.OUT, value=1)
        rst.value(0)
        time.sleep_ms(10)
        rst.value(1)
        time.sleep_ms(10)
    if bl is not None:
        bl.init(bl.OUT, value=1)

    def cmd(c, d=None):
        cs.value(0)
        dc.value(0)
        spi.write(bytes([c]))
        if d:
            dc.value(1)
            spi.write(d)
        cs.value(1)

    cmd(0x01)
    time.sleep_ms(10)
    cmd(0x11)
    cmd(0x3A, b'\\x55')
    madctl = (0x48, 0x28, 0x88, 0xE8)[rotation & 3]
    cmd(0x36, bytes([madctl]))
    if invert:
        cmd(0x21)
    cmd(0x29)

    disp = lv.display_create(width, height)
    disp.set_color_format(lv.COLOR_FORMAT.RGB565)
    buf = bytearray(width * buf_rows * 2)
    disp.set_buffers(buf, None, len(buf), lv.DISPLAY_RENDER_MODE.PARTIAL)

    def flush_cb(d, area, px_map):
        x1, y1, x2, y2 = area.x1, area.y1, area.x2, area.y2
        w, h = x2 - x1 + 1, y2 - y1 + 1
        cmd(0x2A, bytes([x1 >> 8, x1 & 0xFF, x2 >> 8, x2 & 0xFF]))
        cmd(0x2B, bytes([y1 >> 8, y1 & 0xFF, y2 >> 8, y2 & 0xFF]))
        mv = px_map.__dereference__(w * h * 2)
        lv.draw_sw_rgb565_swap(mv, w * h)
        cs.value(0)
        dc.value(0)
        spi.write(b'\\x2c')
        dc.value(1)
        spi.write(mv)
        cs.value(1)
        d.flush_ready()

    disp.set_flush_cb(flush_cb)
    return disp

def ili9341(spi, dc, cs, rst=None, bl=None, width=320, height=240, rotation=1):
    return _spi_tft(spi, dc, cs, rst, bl, width, height, rotation, False, 20)

def st7789(spi, dc, cs=None, rst=None, bl=None, width=240, height=240, rotation=0):
    return _spi_tft(spi, dc, cs, rst, bl, width, height, rotation, True, 20)

def st7735(spi, dc, cs=None, rst=None, bl=None, width=128, height=160, rotation=0):
    return _spi_tft(spi, dc, cs, rst, bl, width, height, rotation, False, 20)

def _mono_oled(i2c, width, height, addr, sh1106_mode):
    _ensure_init()
    pages = height // 8
    fb = bytearray(pages * width)
    if sh1106_mode:
        i2c.writeto(addr, b'\\x00\\xAF')
    else:
        for c in (0xAE, 0x20, 0x00, 0x40, 0xA1, 0xA8, height - 1, 0xC8, 0xD3, 0x00, 0xDA, 0x12, 0x8D, 0x14, 0xAF):
            i2c.writeto(addr, bytes([0x80, c]))

    disp = lv.display_create(width, height)
    disp.set_color_format(lv.COLOR_FORMAT.RGB565)
    buf = bytearray(width * 16 * 2)
    disp.set_buffers(buf, None, len(buf), lv.DISPLAY_RENDER_MODE.PARTIAL)

    def flush_cb(d, area, px_map):
        x1, y1, x2, y2 = area.x1, area.y1, area.x2, area.y2
        w, h = x2 - x1 + 1, y2 - y1 + 1
        mv = px_map.__dereference__(w * h * 2)
        idx = 0
        for yy in range(y1, y2 + 1):
            page = yy >> 3
            bit = 1 << (yy & 7)
            row_off = page * width
            for xx in range(x1, x2 + 1):
                px = mv[idx] | (mv[idx + 1] << 8)
                idx += 2
                # RGB565 luminance threshold
                r = (px >> 11) & 31
                g = (px >> 5) & 63
                b = px & 31
                if (r * 2 + g + b * 2) > 64:
                    fb[row_off + xx] |= bit
                else:
                    fb[row_off + xx] &= ~bit
        if sh1106_mode:
            for p in range(y1 >> 3, (y2 >> 3) + 1):
                i2c.writeto(addr, bytes([0x00, 0xB0 | p, 0x02, 0x10]))
                s = p * width
                i2c.writeto(addr, b'\\x40' + fb[s:s + width])
        else:
            for c in (0x21, 0, width - 1, 0x22, 0, pages - 1):
                i2c.writeto(addr, bytes([0x80, c]))
            i2c.writeto(addr, b'\\x40' + fb)
        d.flush_ready()

    disp.set_flush_cb(flush_cb)
    return disp

def ssd1306(i2c, width=128, height=64, addr=0x3C):
    return _mono_oled(i2c, width, height, addr, False)

def sh1106(i2c, width=128, height=64, addr=0x3C):
    return _mono_oled(i2c, width, height, addr, True)

def pcd8544(spi, dc, cs, rst=None, bl=None):
    _ensure_init()
    width, height = 84, 48
    pages = height // 8
    fb = bytearray(pages * width)
    cs.init(cs.OUT, value=1)
    dc.init(dc.OUT, value=0)
    if rst is not None:
        rst.init(rst.OUT, value=1)
        rst.value(0); time.sleep_ms(5); rst.value(1)
    if bl is not None:
        bl.init(bl.OUT, value=1)
    cs.value(0); dc.value(0); spi.write(b'\\x21\\xB0\\x04\\x14\\x20\\x0C'); cs.value(1)

    disp = lv.display_create(width, height)
    disp.set_color_format(lv.COLOR_FORMAT.RGB565)
    buf = bytearray(width * 16 * 2)
    disp.set_buffers(buf, None, len(buf), lv.DISPLAY_RENDER_MODE.PARTIAL)

    def flush_cb(d, area, px_map):
        x1, y1, x2, y2 = area.x1, area.y1, area.x2, area.y2
        w, h = x2 - x1 + 1, y2 - y1 + 1
        mv = px_map.__dereference__(w * h * 2)
        idx = 0
        for yy in range(y1, y2 + 1):
            page = yy >> 3
            bit = 1 << (yy & 7)
            row_off = page * width
            for xx in range(x1, x2 + 1):
                px = mv[idx] | (mv[idx + 1] << 8)
                idx += 2
                r = (px >> 11) & 31
                g = (px >> 5) & 63
                b = px & 31
                if (r * 2 + g + b * 2) > 64:
                    fb[row_off + xx] |= bit
                else:
                    fb[row_off + xx] &= ~bit
        cs.value(0); dc.value(0); spi.write(b'\\x40\\x80'); dc.value(1); spi.write(fb); cs.value(1)
        d.flush_ready()

    disp.set_flush_cb(flush_cb)
    return disp

def xpt2046(spi, cs, int_pin=None, width=320, height=240, x_min=200, x_max=3900, y_min=200, y_max=3900):
    _ensure_init()
    cs.init(cs.OUT, value=1)
    if int_pin is not None:
        int_pin.init(int_pin.IN)
    tbuf = bytearray(3)

    def read_ch(c):
        cs.value(0)
        spi.write_readinto(bytes([c, 0, 0]), tbuf)
        cs.value(1)
        return ((tbuf[1] << 8) | tbuf[2]) >> 3

    def indev_cb(indev, data):
        pressed = (int_pin.value() == 0) if int_pin is not None else (read_ch(0xB0) > 100)
        if pressed:
            rx, ry = read_ch(0xD0), read_ch(0x90)
            data.point.x = max(0, min(width - 1, int((rx - x_min) * width / max(1, x_max - x_min))))
            data.point.y = max(0, min(height - 1, int((ry - y_min) * height / max(1, y_max - y_min))))
            data.state = lv.INDEV_STATE.PRESSED
        else:
            data.state = lv.INDEV_STATE.RELEASED

    indev = lv.indev_create()
    indev.set_type(lv.INDEV_TYPE.POINTER)
    indev.set_read_cb(indev_cb)
    return indev

def cyd(rotation=1):
    """One-line LVGL 9 setup for ESP32 Cheap Yellow Display (ILI9341 + XPT2046 Touch)."""
    spi = SPI(1, baudrate=20000000, sck=Pin(14), mosi=Pin(13), miso=Pin(12))
    w, h = (320, 240) if (rotation & 1) else (240, 320)
    disp = ili9341(spi, dc=Pin(2), cs=Pin(15), bl=Pin(21), width=w, height=h, rotation=rotation)
    tspi = SoftSPI(baudrate=1000000, sck=Pin(25), mosi=Pin(32), miso=Pin(39))
    indev = xpt2046(tspi, cs=Pin(33), int_pin=Pin(36), width=w, height=h)
    return disp, indev

def step(tick_ms=20):
    lv.tick_inc(tick_ms)
    lv.task_handler()

def loop(tick_ms=20):
    while True:
        lv.tick_inc(tick_ms)
        lv.task_handler()
        time.sleep_ms(tick_ms)
`,
      },
    ],
  },
  {
    name: "ili9341",
    version: "1.0.0",
    about: "SPI TFT 240x320 color display driver (ESP32 CYD & ILI9341 modules) with shapes and 5x7 text.",
    author: "LiosLab",
    category: "Display",
    importLine: "from ili9341 import Display, color565",
    files: [
      {
        path: "ili9341.py",
        text: `import time

def color565(r, g, b):
    return ((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3)

_FONT = {
    ' ': (0,0,0,0,0), '!': (0,0,95,0,0), '-': (8,8,8,8,8), '.': (0,96,96,0,0),
    '/': (32,16,8,4,2), ':': (0,54,54,0,0), '%': (35,19,8,100,98), ',': (0,80,48,0,0),
    '0': (62,81,73,69,62), '1': (0,66,127,64,0), '2': (66,97,81,73,70), '3': (33,65,69,75,49),
    '4': (24,20,18,127,16), '5': (39,69,69,69,57), '6': (60,74,73,73,48), '7': (1,113,9,5,3),
    '8': (54,73,73,73,54), '9': (6,73,73,41,30),
    'A': (126,17,17,17,126), 'B': (127,73,73,73,54), 'C': (62,65,65,65,34), 'D': (127,65,65,34,28),
    'E': (127,73,73,73,65), 'F': (127,9,9,9,1), 'G': (62,65,73,73,122), 'H': (127,8,8,8,127),
    'I': (0,65,127,65,0), 'J': (32,64,65,63,1), 'K': (127,8,20,34,65), 'L': (127,64,64,64,64),
    'M': (127,2,12,2,127), 'N': (127,4,8,16,127), 'O': (62,65,65,65,62), 'P': (127,9,9,9,6),
    'Q': (62,65,81,33,94), 'R': (127,9,25,41,70), 'S': (70,73,73,73,49), 'T': (1,1,127,1,1),
    'U': (63,64,64,64,63), 'V': (31,32,64,32,31), 'W': (63,64,56,64,63), 'X': (99,20,8,20,99),
    'Y': (7,8,112,8,7), 'Z': (97,81,73,69,67),
}

class Display:
    def __init__(self, spi, dc, cs, rst=None, bl=None, width=320, height=240, rotation=1):
        self.spi = spi
        self.dc = dc
        self.cs = cs
        self.rst = rst
        self.bl = bl
        self.width = width
        self.height = height
        self.cs.init(self.cs.OUT, value=1)
        self.dc.init(self.dc.OUT, value=0)
        if self.rst:
            self.rst.init(self.rst.OUT, value=1)
            self.rst.value(0)
            time.sleep_ms(10)
            self.rst.value(1)
            time.sleep_ms(10)
        if self.bl:
            self.bl.init(self.bl.OUT, value=1)
        self._cmd(0x01)
        time.sleep_ms(10)
        self._cmd(0x11)
        self._cmd(0x3A, b'\\x55')
        madctl = (0x48, 0x28, 0x88, 0xE8)[rotation & 3]
        self._cmd(0x36, bytes([madctl]))
        self._cmd(0x29)

    def _cmd(self, c, data=None):
        self.cs.value(0)
        self.dc.value(0)
        self.spi.write(bytes([c]))
        if data:
            self.dc.value(1)
            self.spi.write(data)
        self.cs.value(1)

    def _win(self, x0, y0, x1, y1):
        self._cmd(0x2A, bytes([x0 >> 8, x0 & 0xFF, x1 >> 8, x1 & 0xFF]))
        self._cmd(0x2B, bytes([y0 >> 8, y0 & 0xFF, y1 >> 8, y1 & 0xFF]))

    def fill_rect(self, x, y, w, h, color):
        if w <= 0 or h <= 0:
            return
        self._win(x, y, x + w - 1, y + h - 1)
        px = bytes([color >> 8, color & 0xFF])
        row = px * w
        self.cs.value(0)
        self.dc.value(0)
        self.spi.write(b'\\x2c')
        self.dc.value(1)
        for _ in range(h):
            self.spi.write(row)
        self.cs.value(1)

    def fill(self, color):
        self.fill_rect(0, 0, self.width, self.height, color)

    def pixel(self, x, y, color):
        self.fill_rect(x, y, 1, 1, color)

    def hline(self, x, y, w, color):
        self.fill_rect(x, y, w, 1, color)

    def vline(self, x, y, h, color):
        self.fill_rect(x, y, 1, h, color)

    def rect(self, x, y, w, h, color):
        self.hline(x, y, w, color)
        self.hline(x, y + h - 1, w, color)
        self.vline(x, y, h, color)
        self.vline(x + w - 1, y, h, color)

    def text(self, s, x, y, color=0xFFFF, bg=None, scale=2):
        cx = x
        for ch in str(s).upper():
            glyph = _FONT.get(ch, _FONT[' '])
            if bg is not None:
                self.fill_rect(cx, y, 6 * scale, 8 * scale, bg)
            for col in range(5):
                bits = glyph[col]
                for row in range(7):
                    if bits & (1 << row):
                        self.fill_rect(cx + col * scale, y + row * scale, scale, scale, color)
            cx += 6 * scale
`,
      },
    ],
  },
  {
    name: "xpt2046",
    version: "1.0.0",
    about: "XPT2046 / ADS7846 12-bit SPI resistive touchscreen controller driver (ESP32 CYD & ili9341-touch).",
    author: "LiosLab",
    category: "Input",
    importLine: "from xpt2046 import Touch",
    files: [
      {
        path: "xpt2046.py",
        text: `class Touch:
    def __init__(self, spi, cs, int_pin=None, width=320, height=240, x_min=200, x_max=3900, y_min=200, y_max=3900):
        self.spi = spi
        self.cs = cs
        self.int_pin = int_pin
        self.width = width
        self.height = height
        self.x_min, self.x_max = x_min, x_max
        self.y_min, self.y_max = y_min, y_max
        self.cs.init(self.cs.OUT, value=1)
        if self.int_pin:
            self.int_pin.init(self.int_pin.IN)
        self._buf = bytearray(3)

    def _read(self, cmd):
        self.cs.value(0)
        self.spi.write_readinto(bytes([cmd, 0, 0]), self._buf)
        self.cs.value(1)
        return ((self._buf[1] << 8) | self._buf[2]) >> 3

    def touched(self):
        if self.int_pin:
            return self.int_pin.value() == 0
        return self._read(0xB0) > 100

    def raw_touch(self):
        if not self.touched():
            return None
        return (self._read(0xD0), self._read(0x90))

    def get_touch(self):
        raw = self.raw_touch()
        if not raw:
            return None
        rx, ry = raw
        x = max(0, min(self.width - 1, int((rx - self.x_min) * self.width / max(1, self.x_max - self.x_min))))
        y = max(0, min(self.height - 1, int((ry - self.y_min) * self.height / max(1, self.y_max - self.y_min))))
        return (x, y)
`,
      },
    ],
  },
  {
    name: "st7789",
    version: "1.0.0",
    about: "ST7789 240x240 IPS SPI TFT color display driver with shapes and text.",
    author: "LiosLab",
    category: "Display",
    importLine: "from st7789 import ST7789, color565",
    deps: ["ili9341"],
    files: [
      {
        path: "st7789.py",
        text: `from ili9341 import Display, color565

class ST7789(Display):
    def __init__(self, spi, dc, cs=None, rst=None, bl=None, width=240, height=240, rotation=0):
        class _DummyPin:
            OUT = 1
            def init(self, *a, **k): pass
            def value(self, *a): pass
        super().__init__(spi, dc, cs or _DummyPin(), rst=rst, bl=bl, width=width, height=height, rotation=rotation)
        self._cmd(0x21)
`,
      },
    ],
  },
  {
    name: "ssd1306",
    version: "1.0.0",
    about: "SSD1306 128x64 / 128x32 OLED I2C & SPI display driver using framebuf.",
    author: "MicroPython",
    category: "Display",
    importLine: "from ssd1306 import SSD1306_I2C",
    files: [
      {
        path: "ssd1306.py",
        text: `import framebuf

class SSD1306(framebuf.FrameBuffer):
    def __init__(self, width, height, external_vcc):
        self.width = width
        self.height = height
        self.external_vcc = external_vcc
        self.pages = self.height // 8
        self.buffer = bytearray(self.pages * self.width)
        super().__init__(self.buffer, self.width, self.height, framebuf.MONO_VLSB)
        self.init_display()

    def init_display(self):
        for cmd in (
            0xAE, 0x20, 0x00, 0x40, 0xA1, 0xA8, self.height - 1, 0xC8, 0xD3, 0x00,
            0xDA, 0x02 if self.width > 2 * self.height else 0x12,
            0xD5, 0x80, 0xD9, 0x22 if self.external_vcc else 0xF1,
            0xDB, 0x30, 0x81, 0xFF, 0xA4, 0xA6, 0x8D, 0x10 if self.external_vcc else 0x14, 0xAF,
        ):
            self.write_cmd(cmd)
        self.fill(0)
        self.show()

    def poweroff(self): self.write_cmd(0xAE)
    def poweron(self): self.write_cmd(0xAF)
    def contrast(self, c): self.write_cmd(0x81); self.write_cmd(c)
    def invert(self, inv): self.write_cmd(0xA6 | (inv & 1))

    def show(self):
        self.write_cmd(0x21); self.write_cmd(0); self.write_cmd(self.width - 1)
        self.write_cmd(0x22); self.write_cmd(0); self.write_cmd(self.pages - 1)
        self.write_data(self.buffer)

class SSD1306_I2C(SSD1306):
    def __init__(self, width, height, i2c, addr=0x3C, external_vcc=False):
        self.i2c = i2c
        self.addr = addr
        self.temp = bytearray(2)
        super().__init__(width, height, external_vcc)

    def write_cmd(self, cmd):
        self.temp[0] = 0x80
        self.temp[1] = cmd
        self.i2c.writeto(self.addr, self.temp)

    def write_data(self, buf):
        self.i2c.writeto(self.addr, b'\\x40' + buf)

class SSD1306_SPI(SSD1306):
    def __init__(self, width, height, spi, dc, res, cs, external_vcc=False):
        self.spi, self.dc, self.res, self.cs = spi, dc, res, cs
        dc.init(dc.OUT, value=0); res.init(res.OUT, value=1); cs.init(cs.OUT, value=1)
        super().__init__(width, height, external_vcc)

    def write_cmd(self, cmd):
        self.cs(1); self.dc(0); self.cs(0); self.spi.write(bytearray([cmd])); self.cs(1)

    def write_data(self, buf):
        self.cs(1); self.dc(1); self.cs(0); self.spi.write(buf); self.cs(1)
`,
      },
    ],
  },
  {
    name: "sh1106",
    version: "1.0.0",
    about: "SH1106 1.3\" 128x64 OLED I2C display driver using framebuf.",
    author: "LiosLab",
    category: "Display",
    importLine: "from sh1106 import SH1106_I2C",
    files: [
      {
        path: "sh1106.py",
        text: `import framebuf

class SH1106_I2C(framebuf.FrameBuffer):
    def __init__(self, width, height, i2c, addr=0x3C):
        self.width, self.height, self.i2c, self.addr = width, height, i2c, addr
        self.pages = height // 8
        self.buffer = bytearray(self.pages * width)
        super().__init__(self.buffer, width, height, framebuf.MONO_VLSB)
        self.write_cmd(0xAF)
        self.fill(0)
        self.show()

    def write_cmd(self, cmd):
        self.i2c.writeto(self.addr, bytes([0x00, cmd]))

    def show(self):
        for p in range(self.pages):
            self.write_cmd(0xB0 | p)
            self.write_cmd(0x02)
            self.write_cmd(0x10)
            s = p * self.width
            self.i2c.writeto(self.addr, b'\\x40' + self.buffer[s:s + self.width])
`,
      },
    ],
  },
  {
    name: "i2c_lcd",
    version: "1.0.0",
    about: "PCF8574 I2C backpack driver for HD44780 16x2 / 20x4 character LCD displays.",
    author: "LiosLab",
    category: "Display",
    importLine: "from i2c_lcd import I2cLcd",
    files: [
      {
        path: "lcd_api.py",
        text: `class LcdApi:
    def __init__(self, num_lines, num_columns):
        self.num_lines = num_lines
        self.num_columns = num_columns
        self.cursor_x = 0
        self.cursor_y = 0
        self.backlight = True

    def clear(self):
        self.hal_write_command(0x01)
        self.cursor_x = 0
        self.cursor_y = 0

    def move_to(self, col, row):
        self.cursor_x = col
        self.cursor_y = row
        addr = col + (0x40 if row & 1 else 0) + (self.num_columns if row >= 2 else 0)
        self.hal_write_command(0x80 | addr)

    def putchar(self, ch):
        if ch == '\\n':
            self.cursor_x = 0
            self.cursor_y = (self.cursor_y + 1) % self.num_lines
            self.move_to(self.cursor_x, self.cursor_y)
            return
        self.hal_write_data(ord(ch))
        self.cursor_x += 1
        if self.cursor_x >= self.num_columns:
            self.cursor_x = 0
            self.cursor_y = (self.cursor_y + 1) % self.num_lines
            self.move_to(self.cursor_x, self.cursor_y)

    def putstr(self, s):
        for ch in str(s):
            self.putchar(ch)
`,
      },
      {
        path: "i2c_lcd.py",
        text: `from lcd_api import LcdApi

class I2cLcd(LcdApi):
    def __init__(self, i2c, addr, num_lines=2, num_columns=16):
        self.i2c = i2c
        self.addr = addr
        super().__init__(num_lines, num_columns)
        for nib in (0x30, 0x30, 0x30, 0x20):
            self._nibble(nib, 0)
        self.hal_write_command(0x28)
        self.hal_write_command(0x0C)
        self.hal_write_command(0x06)
        self.clear()

    def _nibble(self, hi, rs):
        bl = 0x08 if self.backlight else 0x00
        b = (hi & 0xF0) | bl | rs
        self.i2c.writeto(self.addr, bytes([b | 0x04, b]))

    def hal_write_command(self, cmd):
        self._nibble(cmd & 0xF0, 0)
        self._nibble((cmd << 4) & 0xF0, 0)

    def hal_write_data(self, data):
        self._nibble(data & 0xF0, 1)
        self._nibble((data << 4) & 0xF0, 1)

    def backlight_on(self):
        self.backlight = True
        self.i2c.writeto(self.addr, b'\\x08')

    def backlight_off(self):
        self.backlight = False
        self.i2c.writeto(self.addr, b'\\x00')
`,
      },
    ],
  },
  {
    name: "bme280",
    version: "1.0.0",
    about: "Bosch BME280 / BMP280 I2C temperature, humidity, and barometric pressure sensor driver.",
    author: "LiosLab",
    category: "Sensors",
    importLine: "from bme280 import BME280",
    files: [
      {
        path: "bme280.py",
        text: `import struct

class BME280:
    def __init__(self, i2c, addr=0x76):
        self.i2c = i2c
        self.addr = addr
        c1 = i2c.readfrom_mem(addr, 0x88, 26)
        self.T1, self.T2, self.T3 = struct.unpack("<Hhh", c1[0:6])
        self.P1, self.P2, self.P3, self.P4, self.P5, self.P6, self.P7, self.P8, self.P9 = struct.unpack("<Hhhhhhhhh", c1[6:24])
        self.H1 = c1[25]
        c2 = i2c.readfrom_mem(addr, 0xE1, 7)
        self.H2, self.H3 = struct.unpack("<hB", c2[0:3])
        self.H4 = (c2[3] << 4) | (c2[4] & 0x0F)
        if self.H4 > 2047: self.H4 -= 4096
        self.H5 = (c2[5] << 4) | (c2[4] >> 4)
        if self.H5 > 2047: self.H5 -= 4096
        self.H6 = struct.unpack("<b", c2[6:7])[0]
        i2c.writeto_mem(addr, 0xF2, b'\\x01')
        i2c.writeto_mem(addr, 0xF4, b'\\x27')

    def read_compensated(self):
        d = self.i2c.readfrom_mem(self.addr, 0xF7, 8)
        adc_p = (d[0] << 12) | (d[1] << 4) | (d[2] >> 4)
        adc_t = (d[3] << 12) | (d[4] << 4) | (d[5] >> 4)
        adc_h = (d[6] << 8) | d[7]
        v1 = (adc_t / 16384.0 - self.T1 / 1024.0) * self.T2
        v2 = ((adc_t / 131072.0 - self.T1 / 8192.0) ** 2) * self.T3
        t_fine = v1 + v2
        temp = t_fine / 5120.0
        p1 = t_fine / 2.0 - 64000.0
        p2 = p1 * p1 * self.P6 / 32768.0 + p1 * self.P5 * 2.0
        p2 = p2 / 4.0 + self.P4 * 65536.0
        p1 = (self.P3 * p1 * p1 / 524288.0 + self.P2 * p1) / 524288.0
        p1 = (1.0 + p1 / 32768.0) * self.P1
        pres = 0.0 if p1 == 0 else ((1048576.0 - adc_p - p2 / 4096.0) * 6250.0 / p1)
        p1 = self.P9 * pres * pres / 2147483648.0
        p2 = pres * self.P8 / 32768.0
        pres = (pres + (p1 + p2 + self.P7) / 16.0) / 100.0
        h = t_fine - 76800.0
        h = (adc_h - (self.H4 * 64.0 + self.H5 / 16384.0 * h)) * (self.H2 / 65536.0 * (1.0 + self.H6 / 67108864.0 * h * (1.0 + self.H3 / 67108864.0 * h)))
        hum = max(0.0, min(100.0, h * (1.0 - self.H1 * h / 524288.0)))
        return temp, pres, hum

    @property
    def temperature(self): return self.read_compensated()[0]
    @property
    def pressure(self): return self.read_compensated()[1]
    @property
    def humidity(self): return self.read_compensated()[2]
    @property
    def values(self):
        t, p, h = self.read_compensated()
        return ("{:.2f}C".format(t), "{:.2f}hPa".format(p), "{:.2f}%".format(h))
`,
      },
    ],
  },
  {
    name: "mpu6050",
    version: "1.0.0",
    about: "MPU-6050 6-axis IMU (accelerometer, gyroscope, temperature) I2C driver.",
    author: "LiosLab",
    category: "Sensors",
    importLine: "from mpu6050 import MPU6050",
    files: [
      {
        path: "mpu6050.py",
        text: `import struct

class MPU6050:
    def __init__(self, i2c, addr=0x68):
        self.i2c = i2c
        self.addr = addr
        i2c.writeto_mem(addr, 0x6B, b'\\x00')

    def read_raw(self):
        return struct.unpack(">hhhhhhh", self.i2c.readfrom_mem(self.addr, 0x3B, 14))

    def accel(self):
        ax, ay, az = self.read_raw()[0:3]
        return (ax / 16384.0, ay / 16384.0, az / 16384.0)

    def gyro(self):
        gx, gy, gz = self.read_raw()[4:7]
        return (gx / 131.0, gy / 131.0, gz / 131.0)

    def temperature(self):
        return self.read_raw()[3] / 340.0 + 36.53
`,
      },
    ],
  },
  {
    name: "ahtx0",
    version: "1.0.0",
    about: "AHT20 / AHT10 I2C temperature and relative humidity sensor driver.",
    author: "LiosLab",
    category: "Sensors",
    importLine: "from ahtx0 import AHT20",
    files: [
      {
        path: "ahtx0.py",
        text: `import time

class AHT20:
    def __init__(self, i2c, addr=0x38):
        self.i2c, self.addr = i2c, addr
        self._t, self._h = 0.0, 0.0
        i2c.writeto(addr, b'\\xBE\\x08\\x00')

    def _measure(self):
        self.i2c.writeto(self.addr, b'\\xAC\\x33\\x00')
        time.sleep_ms(10)
        d = self.i2c.readfrom(self.addr, 6)
        rh = ((d[1] << 12) | (d[2] << 4) | (d[3] >> 4))
        rt = (((d[3] & 0x0F) << 16) | (d[4] << 8) | d[5])
        self._h = rh * 100.0 / 1048576.0
        self._t = rt * 200.0 / 1048576.0 - 50.0

    @property
    def temperature(self):
        self._measure()
        return self._t

    @property
    def relative_humidity(self):
        self._measure()
        return self._h
`,
      },
    ],
  },
  {
    name: "max30102",
    version: "1.0.0",
    about: "MAX30102 I2C pulse oximeter and heart-rate sensor driver (RED/IR FIFO, BPM & SpO2).",
    author: "LiosLab",
    category: "Sensors",
    importLine: "from max30102 import MAX30102",
    files: [
      {
        path: "max30102.py",
        text: `class MAX30102:
    def __init__(self, i2c, addr=0x57):
        self.i2c, self.addr = i2c, addr
        i2c.writeto_mem(addr, 0x09, b'\\x03')
        i2c.writeto_mem(addr, 0x0C, b'\\x24')
        i2c.writeto_mem(addr, 0x0D, b'\\x24')

    def part_id(self):
        return self.i2c.readfrom_mem(self.addr, 0xFF, 1)[0]

    def read_fifo(self):
        d = self.i2c.readfrom_mem(self.addr, 0x07, 6)
        red = ((d[0] << 16) | (d[1] << 8) | d[2]) & 0x3FFFF
        ir = ((d[3] << 16) | (d[4] << 8) | d[5]) & 0x3FFFF
        return red, ir

    def temperature(self):
        t = self.i2c.readfrom_mem(self.addr, 0x1F, 2)
        return t[0] + t[1] * 0.0625
`,
      },
    ],
  },
  {
    name: "vl53l0x",
    version: "1.0.0",
    about: "VL53L0X I2C laser Time-of-Flight (ToF) millimeter distance sensor driver.",
    author: "LiosLab",
    category: "Sensors",
    importLine: "from vl53l0x import VL53L0X",
    files: [
      {
        path: "vl53l0x.py",
        text: `class VL53L0X:
    def __init__(self, i2c, addr=0x29):
        self.i2c, self.addr = i2c, addr

    def model_id(self):
        return self.i2c.readfrom_mem(self.addr, 0xC0, 1)[0]

    def read(self):
        self.i2c.writeto_mem(self.addr, 0x00, b'\\x01')
        d = self.i2c.readfrom_mem(self.addr, 0x14, 12)
        return (d[10] << 8) | d[11]
`,
      },
    ],
  },
  {
    name: "tm1637",
    version: "1.0.0",
    about: "TM1637 4-digit 7-segment display driver (numbers, clock colon, temperature).",
    author: "LiosLab",
    category: "Display",
    importLine: "from tm1637 import TM1637",
    files: [
      {
        path: "tm1637.py",
        text: `import time

_SEG = b'\\x3f\\x06\\x5b\\x4f\\x66\\x6d\\x7d\\x07\\x7f\\x6f\\x77\\x7c\\x39\\x5e\\x79\\x71'

class TM1637:
    def __init__(self, clk, dio, brightness=7):
        self.clk, self.dio = clk, dio
        self.clk.init(clk.OUT, value=0)
        self.dio.init(dio.OUT, value=0)
        self._br = brightness & 7

    def _start(self):
        self.dio(0); time.sleep_us(5); self.clk(0)

    def _stop(self):
        self.dio(0); self.clk(1); self.dio(1)

    def _byte(self, b):
        for i in range(8):
            self.dio((b >> i) & 1)
            self.clk(1); self.clk(0)
        self.clk(1); self.clk(0)

    def write(self, segs, pos=0):
        self._start(); self._byte(0x40); self._stop()
        self._start(); self._byte(0xC0 | (pos & 3))
        for s in segs:
            self._byte(s)
        self._stop()
        self._start(); self._byte(0x88 | self._br); self._stop()

    def number(self, n):
        s = "{:4d}".format(max(-999, min(9999, int(n))))
        self.write([0x40 if c == '-' else 0 if c == ' ' else _SEG[int(c)] for c in s])

    def numbers(self, a, b, colon=True):
        s = "{:02d}{:02d}".format(a % 100, b % 100)
        out = [_SEG[int(c)] for c in s]
        if colon: out[1] |= 0x80
        self.write(out)
`,
      },
    ],
  },
  {
    name: "max7219",
    version: "1.0.0",
    about: "MAX7219 8x8 LED matrix SPI driver using framebuf.",
    author: "LiosLab",
    category: "Display",
    importLine: "from max7219 import Matrix8x8",
    files: [
      {
        path: "max7219.py",
        text: `import framebuf

class Matrix8x8(framebuf.FrameBuffer):
    def __init__(self, spi, cs, num=1):
        self.spi, self.cs, self.num = spi, cs, num
        self.cs.init(cs.OUT, value=1)
        self.buffer = bytearray(8 * num)
        super().__init__(self.buffer, 8 * num, 8, framebuf.MONO_HLSB)
        for cmd, val in ((0x0F, 0), (0x0B, 7), (0x09, 0), (0x0A, 4), (0x0C, 1)):
            self._reg(cmd, val)

    def _reg(self, cmd, val):
        self.cs(0)
        for _ in range(self.num):
            self.spi.write(bytes([cmd, val]))
        self.cs(1)

    def brightness(self, v):
        self._reg(0x0A, v & 0x0F)

    def show(self):
        for y in range(8):
            self.cs(0)
            for m in range(self.num):
                self.spi.write(bytes([y + 1, self.buffer[y * self.num + m]]))
            self.cs(1)
`,
      },
    ],
  },
  {
    name: "hx711",
    version: "1.0.0",
    about: "HX711 24-bit load cell amplifier driver (raw reading, tare, scale).",
    author: "LiosLab",
    category: "Sensors",
    importLine: "from hx711 import HX711",
    files: [
      {
        path: "hx711.py",
        text: `class HX711:
    def __init__(self, d_out, pd_sck):
        self.d_out, self.pd_sck = d_out, pd_sck
        self.d_out.init(d_out.IN)
        self.pd_sck.init(pd_sck.OUT, value=0)
        self.offset = 0
        self.scale = 1.0

    def read(self):
        while self.d_out.value():
            pass
        val = 0
        for _ in range(24):
            self.pd_sck(1)
            val = (val << 1) | self.d_out.value()
            self.pd_sck(0)
        self.pd_sck(1); self.pd_sck(0)
        return val - 0x1000000 if val & 0x800000 else val

    def tare(self, times=4):
        self.offset = sum(self.read() for _ in range(times)) // times

    def get_units(self):
        return (self.read() - self.offset) / self.scale
`,
      },
    ],
  },
  {
    name: "ds3231",
    version: "1.0.0",
    about: "DS3231 / DS1307 I2C real-time clock driver.",
    author: "LiosLab",
    category: "Timing",
    importLine: "from ds3231 import DS3231",
    files: [
      {
        path: "ds3231.py",
        text: `def _bcd(b): return (b >> 4) * 10 + (b & 0x0F)
def _to_bcd(n): return ((n // 10) << 4) | (n % 10)

class DS3231:
    def __init__(self, i2c, addr=0x68):
        self.i2c, self.addr = i2c, addr

    def datetime(self, dt=None):
        if dt is None:
            d = self.i2c.readfrom_mem(self.addr, 0x00, 7)
            return (2000 + _bcd(d[6]), _bcd(d[5] & 0x1F), _bcd(d[4]), _bcd(d[3]), _bcd(d[2] & 0x3F), _bcd(d[1]), _bcd(d[0] & 0x7F), 0)
        y, mo, da, wd, h, mi, s = dt[0:7]
        self.i2c.writeto_mem(self.addr, 0x00, bytes([_to_bcd(s), _to_bcd(mi), _to_bcd(h), _to_bcd(wd), _to_bcd(da), _to_bcd(mo), _to_bcd(y % 100)]))
`,
      },
    ],
  },
  {
    name: "pca9685",
    version: "1.0.0",
    about: "PCA9685 16-channel 12-bit I2C PWM and servo driver.",
    author: "LiosLab",
    category: "Actuators",
    importLine: "from pca9685 import PCA9685",
    files: [
      {
        path: "pca9685.py",
        text: `import struct

class PCA9685:
    def __init__(self, i2c, addr=0x40):
        self.i2c, self.addr = i2c, addr
        i2c.writeto_mem(addr, 0x00, b'\\x20')

    def freq(self, hz=50):
        pre = max(3, min(255, int(round(25000000.0 / (4096.0 * hz)) - 1)))
        self.i2c.writeto_mem(self.addr, 0x00, b'\\x10')
        self.i2c.writeto_mem(self.addr, 0xFE, bytes([pre]))
        self.i2c.writeto_mem(self.addr, 0x00, b'\\x20')

    def duty(self, ch, val):
        val = max(0, min(4095, int(val)))
        self.i2c.writeto_mem(self.addr, 0x06 + 4 * ch, struct.pack("<HH", 0, val))

    def servo(self, ch, angle):
        self.duty(ch, int(102 + max(0, min(180, angle)) * 410 / 180))
`,
      },
    ],
  },
  {
    name: "lora_sx127x",
    version: "1.0.0",
    about: "SX1278 / RFM95 LoRa SPI transceiver driver for single & multi-board wireless packets.",
    author: "LiosLab",
    category: "Communication",
    importLine: "from lora_sx127x import SX1278",
    files: [
      {
        path: "lora_sx127x.py",
        text: `class SX1278:
    def __init__(self, spi, cs, rst=None, freq=433):
        self.spi, self.cs, self.rst = spi, cs, rst
        self.cs.init(cs.OUT, value=1)
        if rst:
            rst.init(rst.OUT, value=1)
        self._write(0x01, 0x80)
        self._write(0x01, 0x85)
        self.set_frequency(freq)

    def _read(self, reg):
        buf = bytearray(2)
        self.cs(0)
        self.spi.write_readinto(bytes([reg & 0x7F, 0]), buf)
        self.cs(1)
        return buf[1]

    def _write(self, reg, val):
        self.cs(0)
        self.spi.write(bytes([reg | 0x80, val & 0xFF]))
        self.cs(1)

    def version(self):
        return self._read(0x42)

    def set_frequency(self, mhz):
        frf = int((mhz * 1000000) / 61.03515625)
        self._write(0x06, (frf >> 16) & 0xFF)
        self._write(0x07, (frf >> 8) & 0xFF)
        self._write(0x08, frf & 0xFF)

    def send(self, payload):
        data = payload.encode() if isinstance(payload, str) else bytes(payload)
        self._write(0x01, 0x81)
        self._write(0x0D, 0x00)
        for b in data:
            self._write(0x00, b)
        self._write(0x22, len(data))
        self._write(0x01, 0x83)
        self._write(0x01, 0x85)

    def available(self):
        return (self._read(0x12) & 0x40) != 0

    def recv(self):
        if not self.available():
            return None
        n = self._read(0x13)
        self._write(0x0D, self._read(0x10))
        out = bytearray(n)
        for i in range(n):
            out[i] = self._read(0x00)
        self._write(0x12, 0xFF)
        return bytes(out)

    def rssi(self):
        return -157 + self._read(0x1A)
`,
      },
    ],
  },
  {
    name: "nrf24l01",
    version: "1.0.0",
    about: "nRF24L01+ 2.4 GHz SPI wireless transceiver driver for multi-board packets.",
    author: "LiosLab",
    category: "Communication",
    importLine: "from nrf24l01 import NRF24L01",
    files: [
      {
        path: "nrf24l01.py",
        text: `class NRF24L01:
    def __init__(self, spi, csn, ce=None, channel=76, payload_size=32):
        self.spi, self.csn, self.ce = spi, csn, ce
        self.payload_size = payload_size
        self.csn.init(csn.OUT, value=1)
        if ce: ce.init(ce.OUT, value=1)
        self._wreg(0x00, 0x0E)
        self._wreg(0x05, channel & 0x7F)
        self._wreg(0x11, payload_size)

    def _wreg(self, r, v):
        self.csn(0); self.spi.write(bytes([0x20 | (r & 0x1F), v & 0xFF])); self.csn(1)

    def _rreg(self, r):
        b = bytearray(2)
        self.csn(0); self.spi.write_readinto(bytes([r & 0x1F, 0]), b); self.csn(1)
        return b[1]

    def open_tx_pipe(self, addr):
        self.csn(0); self.spi.write(bytes([0x20 | 0x10]) + bytes(addr)[:5]); self.csn(1)

    def open_rx_pipe(self, pipe, addr):
        self.csn(0); self.spi.write(bytes([0x20 | (0x0A + pipe)]) + bytes(addr)[:5]); self.csn(1)

    def start_listening(self):
        self._wreg(0x00, 0x0F)

    def stop_listening(self):
        self._wreg(0x00, 0x0E)

    def send(self, payload):
        data = payload.encode() if isinstance(payload, str) else bytes(payload)
        padded = data[:self.payload_size] + bytes(max(0, self.payload_size - len(data)))
        self.csn(0); self.spi.write(b'\\xA0' + padded); self.csn(1)

    def any(self):
        return (self._rreg(0x17) & 0x01) == 0

    def recv(self):
        if not self.any():
            return None
        b = bytearray(1 + self.payload_size)
        self.csn(0); self.spi.write_readinto(b'\\x61' + bytes(self.payload_size), b); self.csn(1)
        return bytes(b[1:]).rstrip(b'\\x00')
`,
      },
    ],
  },
  {
    name: "mcp2515",
    version: "1.0.0",
    about: "MCP2515 SPI CAN bus controller driver (standard 11-bit frames, single & multi-board).",
    author: "LiosLab",
    category: "Communication",
    importLine: "from mcp2515 import MCP2515",
    files: [
      {
        path: "mcp2515.py",
        text: `class MCP2515:
    def __init__(self, spi, cs):
        self.spi, self.cs = spi, cs
        self.cs.init(cs.OUT, value=1)
        self.cs(0); self.spi.write(b'\\xC0'); self.cs(1)
        self._write(0x0F, 0x00)

    def _read(self, addr):
        b = bytearray(3)
        self.cs(0); self.spi.write_readinto(bytes([0x03, addr, 0]), b); self.cs(1)
        return b[2]

    def _write(self, addr, val):
        self.cs(0); self.spi.write(bytes([0x02, addr, val & 0xFF])); self.cs(1)

    def send(self, can_id, data):
        raw = data.encode() if isinstance(data, str) else bytes(data)
        raw = raw[:8]
        self._write(0x31, (can_id >> 3) & 0xFF)
        self._write(0x32, (can_id & 0x07) << 5)
        self._write(0x35, len(raw))
        for i, v in enumerate(raw):
            self._write(0x36 + i, v)
        self.cs(0); self.spi.write(b'\\x81'); self.cs(1)

    def available(self):
        return (self._read(0x2C) & 0x01) != 0

    def recv(self):
        if not self.available():
            return None
        sidh = self._read(0x61)
        sidl = self._read(0x62)
        dlc = self._read(0x65) & 0x0F
        data = bytes(self._read(0x66 + i) for i in range(min(8, dlc)))
        self._write(0x2C, 0x00)
        return (((sidh << 3) | (sidl >> 5)) & 0x7FF, data)
`,
      },
    ],
  },
  {
    name: "umqtt.simple",
    version: "1.4.0",
    about: "Official-compatible lightweight MQTT 3.1.1 client for MicroPython (publish & subscribe).",
    author: "MicroPython",
    category: "Communication",
    importLine: "from umqtt.simple import MQTTClient",
    files: [
      { path: "umqtt/__init__.py", text: "" },
      {
        path: "umqtt/simple.py",
        text: `import socket, struct

class MQTTClient:
    def __init__(self, client_id, server, port=1883, user=None, password=None, keepalive=0):
        self.client_id = client_id.encode() if isinstance(client_id, str) else client_id
        self.server, self.port = server, port
        self.user, self.pswd, self.keepalive = user, password, keepalive
        self.sock = None
        self.cb = None
        self.pid = 0

    def set_callback(self, f):
        self.cb = f

    def _str(self, s):
        b = s.encode() if isinstance(s, str) else s
        return struct.pack("!H", len(b)) + b

    def connect(self, clean_session=True):
        self.sock = socket.socket()
        addr = socket.getaddrinfo(self.server, self.port)[0][-1]
        self.sock.connect(addr)
        flags = 0x02 if clean_session else 0
        payload = self._str(self.client_id)
        if self.user:
            flags |= 0x80
            payload += self._str(self.user)
            if self.pswd:
                flags |= 0x40
                payload += self._str(self.pswd)
        body = b'\\x00\\x04MQTT\\x04' + bytes([flags]) + struct.pack("!H", self.keepalive) + payload
        self.sock.write(bytes([0x10, len(body)]) + body)
        self.sock.read(4)

    def disconnect(self):
        if self.sock:
            self.sock.write(b'\\xe0\\x00')
            self.sock.close()
            self.sock = None

    def publish(self, topic, msg, retain=False, qos=0):
        body = self._str(topic) + (msg.encode() if isinstance(msg, str) else msg)
        hdr = 0x30 | (retain & 1) | ((qos & 3) << 1)
        self.sock.write(bytes([hdr, len(body)]) + body)

    def subscribe(self, topic, qos=0):
        self.pid += 1
        body = struct.pack("!H", self.pid) + self._str(topic) + bytes([qos])
        self.sock.write(bytes([0x82, len(body)]) + body)
        self.sock.read(5)
`,
      },
    ],
  },
  {
    name: "urequests",
    version: "0.9.1",
    about: "Simple HTTP client library (GET, POST, JSON) for MicroPython.",
    author: "MicroPython",
    category: "Communication",
    importLine: "import urequests",
    files: [
      {
        path: "urequests.py",
        text: `import socket, json

class Response:
    def __init__(self, status, body):
        self.status_code = status
        self.content = body
    @property
    def text(self): return self.content.decode()
    def json(self): return json.loads(self.content)
    def close(self): pass

def request(method, url, data=None, json_data=None, headers=None):
    proto, _, host, *rest = url.split("/", 3)
    path = "/" + rest[0] if rest else "/"
    port = 443 if proto == "https:" else 80
    if ":" in host:
        host, p = host.split(":", 1)
        port = int(p)
    s = socket.socket()
    s.connect(socket.getaddrinfo(host, port)[0][-1])
    body = b""
    hdrs = dict(headers or {})
    if json_data is not None:
        body = json.dumps(json_data).encode()
        hdrs.setdefault("Content-Type", "application/json")
    elif data is not None:
        body = data.encode() if isinstance(data, str) else data
    req = "{} {} HTTP/1.0\\r\\nHost: {}\\r\\n".format(method, path, host)
    if body:
        req += "Content-Length: {}\\r\\n".format(len(body))
    for k, v in hdrs.items():
        req += "{}: {}\\r\\n".format(k, v)
    s.write((req + "\\r\\n").encode() + body)
    raw = b""
    while True:
        chunk = s.read(512)
        if not chunk: break
        raw += chunk
    s.close()
    head, _, content = raw.partition(b"\\r\\n\\r\\n")
    status = int(head.split(b" ", 2)[1]) if b" " in head else 0
    return Response(status, content)

def get(url, **kw): return request("GET", url, **kw)
def post(url, **kw): return request("POST", url, **kw)
`,
      },
    ],
  },
  {
    name: "sdcard",
    version: "1.0.0",
    about: "Official SPI microSD card block-device driver for os.mount(sd, '/sd') on ESP32, ESP32-S3, ESP32-C3, CYD, and RP2040.",
    author: "MicroPython",
    category: "Storage",
    importLine: "import sdcard",
    files: [
      {
        path: "sdcard.py",
        text: `from micropython import const
import time

_CMD_TIMEOUT = const(100)
_R1_IDLE_STATE = const(1 << 0)
_TOKEN_CMD25 = const(0xFC)
_TOKEN_STOP_TRAN = const(0xFD)
_TOKEN_DATA = const(0xFE)

class SDCard:
    def __init__(self, spi, cs, baudrate=1320000):
        self.spi = spi
        self.cs = cs
        self.cmdbuf = bytearray(6)
        self.tokenbuf = bytearray(1)
        self.init_card(baudrate)

    def init_spi(self, baudrate):
        # Keep caller-configured SPI bus as-is (avoids re-init crash on LVGL ESP32-S3 SPI)
        pass

    def init_card(self, baudrate):
        self.cs.init(self.cs.OUT, value=1)
        self.init_spi(100000)
        self.spi.write(b"\\xff" * 16)

        for _ in range(5):
            if self.cmd(0, 0, 0x95) == _R1_IDLE_STATE:
                break
        else:
            raise OSError("no SD card")

        r = self.cmd(8, 0x01AA, 0x87, 4)
        if r == _R1_IDLE_STATE:
            self.init_card_v2()
        elif r == (_R1_IDLE_STATE | 0x04):
            self.init_card_v1()
        else:
            raise OSError("couldn't determine SD card version")

        if self.cmd(9, 0, 0, 0, False) != 0:
            raise OSError("no response from SD card")
        csd = bytearray(16)
        self.readinto(csd)
        if csd[0] & 0xC0 == 0x40:
            self.sectors = ((csd[8] << 8 | csd[9]) + 1) * 1024
        elif csd[0] & 0xC0 == 0x00:
            c_size = (csd[6] & 0x03) << 10 | csd[7] << 2 | (csd[8] & 0xC0) >> 6
            c_size_mult = (csd[9] & 0x03) << 1 | (csd[10] & 0x80) >> 7
            read_bl_len = csd[5] & 0x0F
            capacity = (c_size + 1) * (2 ** (c_size_mult + 2)) * (2 ** read_bl_len)
            self.sectors = capacity // 512
        else:
            raise OSError("SD card CSD format not supported")

        if self.cmd(16, 512, 0) != 0:
            raise OSError("can't set 512 block size")
        self.init_spi(baudrate)

    def init_card_v1(self):
        for _ in range(_CMD_TIMEOUT):
            time.sleep_ms(5)
            self.cmd(55, 0, 0)
            if self.cmd(41, 0, 0) == 0:
                self.cdv = 512
                return
        raise OSError("timeout waiting for v1 card")

    def init_card_v2(self):
        for _ in range(_CMD_TIMEOUT):
            time.sleep_ms(5)
            self.cmd(58, 0, 0, 4)
            self.cmd(55, 0, 0)
            if self.cmd(41, 0x40000000, 0) == 0:
                self.cmd(58, 0, 0, -4)
                ocr = self.tokenbuf[0]
                self.cdv = 1 if (ocr & 0x40) else 512
                return
        raise OSError("timeout waiting for v2 card")

    def cmd(self, cmd, arg, crc, final=0, release=True, skip1=False):
        self.cs(0)
        buf = self.cmdbuf
        buf[0] = 0x40 | cmd
        buf[1] = arg >> 24
        buf[2] = arg >> 16
        buf[3] = arg >> 8
        buf[4] = arg
        buf[5] = crc
        self.spi.write(buf)
        if skip1:
            self.spi.readinto(self.tokenbuf, 0xFF)
        for _ in range(_CMD_TIMEOUT):
            self.spi.readinto(self.tokenbuf, 0xFF)
            response = self.tokenbuf[0]
            if not (response & 0x80):
                if final < 0:
                    self.spi.readinto(self.tokenbuf, 0xFF)
                    final = -1 - final
                for _ in range(final):
                    self.spi.write(b"\\xff")
                if release:
                    self.cs(1)
                    self.spi.write(b"\\xff")
                return response
        self.cs(1)
        self.spi.write(b"\\xff")
        return -1

    def readinto(self, buf):
        self.cs(0)
        for _ in range(_CMD_TIMEOUT):
            self.spi.readinto(self.tokenbuf, 0xFF)
            if self.tokenbuf[0] == _TOKEN_DATA:
                break
        else:
            self.cs(1)
            raise OSError("timeout waiting for response")
        self.spi.readinto(buf, 0xFF)
        self.spi.write(b"\\xff\\xff")
        self.cs(1)
        self.spi.write(b"\\xff")

    def write(self, token, buf):
        self.cs(0)
        self.spi.read(1, token)
        self.spi.write(buf)
        self.spi.write(b"\\xff\\xff")
        if (self.spi.read(1, 0xFF)[0] & 0x1F) != 0x05:
            self.cs(1)
            self.spi.write(b"\\xff")
            return
        while self.spi.read(1, 0xFF)[0] == 0:
            pass
        self.cs(1)
        self.spi.write(b"\\xff")

    def write_token(self, token):
        self.cs(0)
        self.spi.read(1, token)
        self.spi.write(b"\\xff")
        while self.spi.read(1, 0xFF)[0] == 0x00:
            pass
        self.cs(1)
        self.spi.write(b"\\xff")

    def readblocks(self, block_num, buf):
        nblocks = len(buf) // 512
        assert nblocks and not len(buf) % 512, "Buffer length is invalid"
        if nblocks == 1:
            if self.cmd(17, block_num * self.cdv, 0, release=False) != 0:
                self.cs(1)
                raise OSError(5)
            self.readinto(buf)
        else:
            if self.cmd(18, block_num * self.cdv, 0, release=False) != 0:
                self.cs(1)
                raise OSError(5)
            offset = 0
            mv = memoryview(buf)
            while nblocks:
                self.readinto(mv[offset:offset + 512])
                offset += 512
                nblocks -= 1
            if self.cmd(12, 0, 0xFF, skip1=True):
                raise OSError(5)

    def writeblocks(self, block_num, buf):
        nblocks, err = divmod(len(buf), 512)
        assert nblocks and not err, "Buffer length is invalid"
        if nblocks == 1:
            if self.cmd(24, block_num * self.cdv, 0) != 0:
                raise OSError(5)
            self.write(_TOKEN_DATA, buf)
        else:
            if self.cmd(25, block_num * self.cdv, 0) != 0:
                raise OSError(5)
            offset = 0
            mv = memoryview(buf)
            while nblocks:
                self.write(_TOKEN_CMD25, mv[offset:offset + 512])
                offset += 512
                nblocks -= 1
            self.write_token(_TOKEN_STOP_TRAN)

    def ioctl(self, op, arg):
        if op == 4:
            return self.sectors
        if op == 5:
            return 512
`,
      },
    ],
  },
];

export const MICROPYTHON_CATALOG_MAP = new Map(MICROPYTHON_CATALOG.map((lib) => [lib.name, lib]));
