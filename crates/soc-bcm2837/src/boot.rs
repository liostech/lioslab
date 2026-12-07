//! What the GPU's boot loader does with an SD card: read `config.txt` from the
//! FAT partition, load kernel, initramfs and device tree, and fill in the
//! device tree. Damaged cards only ever make it give up.

use crate::{Soc, ARM_RAM, RAM_SIZE};
use lio_core::{BLOCK_READ, BLOCK_SIZE};

/// Scratch area for file contents, at the top of the ARM's memory.
const STAGE: usize = ARM_RAM as usize - (96 << 20);
const DTB_MAX: usize = 1 << 20;
const DTB_AT: usize = STAGE - (4 << 20);
const KERNEL_AT: usize = 0x20_0000;

/// Text that fits in a few hundred bytes.
#[derive(Clone, Copy)]
struct Text<const N: usize> {
    b: [u8; N],
    n: usize,
}

impl<const N: usize> Text<N> {
    const fn new() -> Self {
        Text { b: [0; N], n: 0 }
    }
    fn from(s: &[u8]) -> Self {
        let mut t = Self::new();
        t.push(s);
        t
    }
    fn push(&mut self, s: &[u8]) {
        let k = s.len().min(N - self.n);
        self.b[self.n..self.n + k].copy_from_slice(&s[..k]);
        self.n += k;
    }
    fn get(&self) -> &[u8] {
        &self.b[..self.n]
    }
}

#[derive(Clone, Copy)]
struct Fat {
    cluster: u32,
    fat: u32,
    data: u32,
    root: u32,
    root_sectors: u32,
    wide: bool,
    clusters: u32,
}

#[derive(Clone, Copy)]
struct File {
    cluster: u32,
    size: u32,
    dir: bool,
}

struct Config {
    kernel: Text<128>,
    initrd: Text<128>,
    dtb: Text<128>,
    cmdline: Text<128>,
    prefix: Text<64>,
}

pub struct Boot {
    /// Where the first core starts and what it gets in x0.
    pub entry: u64,
    pub dtb: u64,
}

fn u16at(b: &[u8], o: usize) -> u32 {
    b[o] as u32 | (b[o + 1] as u32) << 8
}
fn u32at(b: &[u8], o: usize) -> u32 {
    u16at(b, o) | u16at(b, o + 2) << 16
}
fn trim(mut s: &[u8]) -> &[u8] {
    while let [b' ' | b'\t' | b'\r' | b'\n' | 0, r @ ..] = s {
        s = r;
    }
    while let [r @ .., b' ' | b'\t' | b'\r' | b'\n' | 0] = s {
        s = r;
    }
    s
}
fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

impl Soc {
    fn sector(&mut self, lba: u32) -> Option<[u8; 512]> {
        let mut b = [0; 512];
        ((self.pads.host.block)(BLOCK_READ, lba, b.as_mut_ptr(), 1) == 1).then_some(b)
    }

    fn fat_at(&mut self, start: u32) -> Option<Fat> {
        let b = self.sector(start)?;
        if u16at(&b, 510) != 0xAA55 || u16at(&b, 11) != 512 || b[13] == 0 || b[16] == 0 {
            return None;
        }
        let per_fat = if u16at(&b, 22) != 0 { u16at(&b, 22) } else { u32at(&b, 36) };
        let root_sectors = u16at(&b, 17).div_ceil(16);
        let fat = start.checked_add(u16at(&b, 14))?;
        let root = fat.checked_add(per_fat.checked_mul(b[16] as u32)?)?;
        let data = root.checked_add(root_sectors)?;
        let total = if u16at(&b, 19) != 0 { u16at(&b, 19) } else { u32at(&b, 32) };
        let clusters = total.saturating_sub(data - start) / b[13] as u32;
        if clusters < 4085 {
            return None; // FAT12
        }
        let wide = clusters >= 65525;
        Some(Fat { cluster: b[13] as u32, fat, data, root: if wide { u32at(&b, 44) } else { root }, root_sectors, wide, clusters })
    }

    fn fat_find(&mut self) -> Option<Fat> {
        if let Some(f) = self.fat_at(0) {
            return Some(f);
        }
        let b = self.sector(0)?;
        (0..4).find_map(|i| {
            let e = 446 + i * 16;
            if matches!(b[e + 4], 1 | 4 | 6 | 0xB | 0xC | 0xE | 0xEF) { self.fat_at(u32at(&b, e + 8)) } else { None }
        })
    }

    fn fat_next(&mut self, f: &Fat, c: u32) -> Option<u32> {
        let o = c * if f.wide { 4 } else { 2 };
        let b = self.sector(f.fat + o / 512)?;
        let o = (o % 512) as usize;
        let n = if f.wide { u32at(&b, o) & 0x0FFF_FFFF } else { u16at(&b, o) };
        (n >= 2 && n < f.clusters + 2).then_some(n)
    }

    /// Calls `each` with every directory entry until it returns a value.
    fn fat_dir(&mut self, f: &Fat, dir: Option<u32>, name: &[u8]) -> Option<File> {
        let mut long = [0u8; 260];
        let mut long_n = 0usize;
        let mut cluster = dir.or(if f.wide { Some(f.root) } else { None });
        let mut fixed = 0;
        let mut guard = 0;
        loop {
            let (base, n) = match cluster {
                Some(c) => (f.data + (c.checked_sub(2)?) * f.cluster, f.cluster),
                None => (f.root + fixed, f.root_sectors.checked_sub(fixed)?.min(1)),
            };
            if n == 0 {
                return None;
            }
            for s in 0..n {
                let b = self.sector(base + s)?;
                for e in b.chunks(32) {
                    if e[0] == 0 {
                        return None;
                    }
                    if e[0] == 0xE5 {
                        long_n = 0;
                        continue;
                    }
                    if e[11] == 0x0F {
                        let at = ((e[0] & 31).max(1) as usize - 1) * 13;
                        if e[0] & 0x40 != 0 {
                            long = [0; 260];
                            long_n = at + 13;
                        }
                        for (k, o) in [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30].iter().enumerate() {
                            if at + k < 260 {
                                long[at + k] = if e[*o] == 0xFF { 0 } else { e[*o] };
                            }
                        }
                        continue;
                    }
                    let mut short = Text::<16>::new();
                    short.push(trim(&e[..8]));
                    if e[8] != b' ' {
                        short.push(b".");
                        short.push(trim(&e[8..11]));
                    }
                    let ln = long_n.min(260);
                    let l = &long[..ln];
                    let l = &l[..l.iter().position(|c| *c == 0).unwrap_or(ln)];
                    if e[11] & 8 == 0 && (l.eq_ignore_ascii_case(name) || short.get().eq_ignore_ascii_case(name)) {
                        let c = u16at(e, 26) | if f.wide { u16at(e, 20) << 16 } else { 0 };
                        return Some(File { cluster: c, size: u32at(e, 28), dir: e[11] & 16 != 0 });
                    }
                    long_n = 0;
                }
            }
            match cluster {
                Some(c) => cluster = Some(self.fat_next(f, c)?),
                None => fixed += 1,
            }
            guard += 1;
            if guard > 65536 {
                return None;
            }
        }
    }

    fn fat_open(&mut self, f: &Fat, path: &[u8]) -> Option<File> {
        let mut dir = None;
        let mut file = None;
        for part in path.split(|c| *c == b'/').filter(|p| !p.is_empty()) {
            if let Some(File { cluster, dir: true, .. }) = file {
                dir = Some(cluster);
            }
            file = Some(self.fat_dir(f, dir, part)?);
        }
        file.filter(|f| !f.dir)
    }

    /// Reads a file into RAM; returns its length.
    fn fat_load(&mut self, f: &Fat, path: &[u8], to: usize, max: usize) -> Option<usize> {
        let file = self.fat_open(f, path)?;
        let size = file.size as usize;
        if size == 0 || size > max {
            return None;
        }
        let bytes = f.cluster as usize * 512;
        let (mut c, mut at) = (file.cluster, 0);
        loop {
            let lba = f.data + c.checked_sub(2)? * f.cluster;
            let n = bytes.min(size - at);
            let whole = n.div_ceil(512);
            // The last sector may reach past the end of the file, never of RAM.
            let dst = self.ram.get_mut(to + at..to + at + whole * 512)?;
            if (self.pads.host.block)(BLOCK_READ, lba, dst.as_mut_ptr(), whole as u32) != whole as u32 {
                return None;
            }
            at += n;
            if at >= size {
                return Some(size);
            }
            c = self.fat_next(f, c)?;
        }
    }

    fn config(&mut self, f: &Fat, name: &[u8], cfg: &mut Config, depth: u32) {
        let Some(n) = self.fat_load(f, name, STAGE, 1 << 16) else { return };
        let mut text = Text::<8192>::new();
        text.push(&self.ram[STAGE..STAGE + n]);
        let mut on = true;
        for line in text.get().split(|c| *c == b'\n') {
            let line = trim(line);
            if line.starts_with(b"[") {
                on = matches!(line, b"[all]" | b"[pi3]" | b"[board-type=0x8]");
                continue;
            }
            if !on || line.starts_with(b"#") {
                continue;
            }
            let key = line.iter().position(|c| matches!(c, b'=' | b' ')).unwrap_or(line.len());
            let value = trim(line.get(key + 1..).unwrap_or(b""));
            match &line[..key] {
                b"kernel" => cfg.kernel = Text::from(value),
                b"device_tree" => cfg.dtb = Text::from(value),
                b"cmdline" => cfg.cmdline = Text::from(value),
                b"os_prefix" => cfg.prefix = Text::from(value),
                b"initramfs" => cfg.initrd = Text::from(value.split(|c| *c == b' ').next().unwrap_or(b"")),
                b"ramfsfile" => cfg.initrd = Text::from(value),
                b"include" if depth < 4 => {
                    let v = Text::<128>::from(value);
                    self.config(f, v.get(), cfg, depth + 1);
                }
                _ => {}
            }
        }
    }

    /// Boot from the SD card, if there is one that holds a kernel.
    pub fn boot_card(&mut self) -> Option<Boot> {
        let mut unused = 0;
        if (self.pads.host.block)(BLOCK_SIZE, 0, &mut unused, 0) == 0 {
            return None;
        }
        let f = self.fat_find()?;
        let mut cfg = Config {
            kernel: Text::from(b"kernel8.img"),
            initrd: Text::new(),
            dtb: Text::from(b"bcm2710-rpi-3-b.dtb"),
            cmdline: Text::from(b"cmdline.txt"),
            prefix: Text::new(),
        };
        self.config(&f, b"config.txt", &mut cfg, 0);
        let path = |cfg: &Config, p: &[u8]| {
            let mut t = Text::<200>::from(cfg.prefix.get());
            t.push(p);
            t
        };
        let name = path(&cfg, cfg.kernel.get());
        let n = self.fat_load(&f, name.get(), STAGE, 95 << 20)?;
        let mut end = self.unpack(n)?;
        let mut entry = KERNEL_AT;
        let h = KERNEL_AT;
        if u32at(self.ram, h + 0x38) == 0x644D_5241 {
            // Space for the kernel's BSS.
            let size = u32at(self.ram, h + 16) as usize;
            end = end.max(h.checked_add(size)?);
        } else {
            // A bare-metal image.
            let len = end - h;
            self.ram.copy_within(h..end, 0x8_0000);
            entry = 0x8_0000;
            end = entry + len;
        }
        let end = (end + 0x1F_FFFF) & !0x1F_FFFF;
        if end >= DTB_AT {
            return None;
        }
        let mut initrd = (0, 0);
        if cfg.initrd.n > 0 {
            let p = path(&cfg, cfg.initrd.get());
            if let Some(n) = self.fat_load(&f, p.get(), end, DTB_AT - end - 512) {
                initrd = (end, end + n);
            }
        }
        let mut args = Text::<1024>::new();
        let p = path(&cfg, cfg.cmdline.get());
        if let Some(n) = self.fat_load(&f, p.get(), STAGE, 4096) {
            let line = self.ram[STAGE..STAGE + n].split(|c| *c == b'\n').next().unwrap_or(b"");
            args.push(trim(line));
        }
        let args = Self::arguments(args.get());
        let p = path(&cfg, cfg.dtb.get());
        let Some(n) = self.fat_load(&f, p.get(), STAGE, DTB_MAX) else {
            return Some(Boot { entry: entry as u64, dtb: 0 });
        };
        self.device_tree(n, args.get(), initrd)?;
        Some(Boot { entry: entry as u64, dtb: DTB_AT as u64 })
    }

    /// The firmware's `enable_uart=1`: mini UART at 115200 baud on GPIO 14 and 15.
    pub fn serial_console(&mut self) {
        let f = self.gpio_read(4);
        self.gpio_write(4, f & !(0x3F << 12) | 0x12 << 12);
        self.mini_write(0x04, 1);
        self.mini_write(0x4C, 3);
        self.mini_write(0x60, 3);
        self.mini_write(0x68, 270);
    }

    /// `console=serial0` is the firmware's name for the mini UART. A card that
    /// names no serial console gets one, so that there is something to see.
    fn arguments(line: &[u8]) -> Text<1200> {
        let mut t = Text::new();
        t.push(b"8250.nr_uarts=1 dwc_otg.fiq_enable=0 dwc_otg.fiq_fsm_enable=0");
        let mut serial = false;
        for w in line.split(|c| *c == b' ').filter(|w| !w.is_empty() && *w != b"quiet") {
            t.push(b" ");
            if let Some(i) = find(w, b"serial0") {
                t.push(&w[..i]);
                t.push(b"ttyS0");
                t.push(&w[i + 7..]);
                serial = true;
            } else {
                serial |= w.starts_with(b"console=ttyS0") || w.starts_with(b"console=ttyAMA0");
                t.push(w);
            }
        }
        if !serial {
            t.push(b" console=ttyS0,115200");
        }
        t
    }

    /// Kernel from the stage to its place, unpacking gzip. Returns its end.
    fn unpack(&mut self, n: usize) -> Option<usize> {
        let (low, high) = self.ram.split_at_mut(STAGE);
        let src = &high[..n];
        let dst = &mut low[KERNEL_AT..DTB_AT];
        if src.len() < 20 || src[..3] != [0x1F, 0x8B, 8] {
            dst.get_mut(..n)?.copy_from_slice(src);
            return Some(KERNEL_AT + n);
        }
        let flags = src[3];
        let mut p = 10;
        if flags & 4 != 0 {
            p += 2 + u16at(src, p) as usize;
        }
        for bit in [8, 16] {
            if flags & bit != 0 {
                p += src.get(p..)?.iter().position(|c| *c == 0)? + 1;
            }
        }
        if flags & 2 != 0 {
            p += 2;
        }
        Some(KERNEL_AT + inflate(src.get(p..)?, dst)?)
    }

    /// Copy the device tree from the stage, with memory, arguments and
    /// initramfs filled in.
    fn device_tree(&mut self, n: usize, args: &[u8], initrd: (usize, usize)) -> Option<()> {
        let (low, high) = self.ram.split_at_mut(STAGE);
        let src = &high[..n];
        let dst = &mut low[DTB_AT..DTB_AT + DTB_MAX + (1 << 16)];
        let be = |o: usize| src.get(o..o + 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]));
        if be(0)? != 0xD00D_FEED {
            return None;
        }
        let (s_off, str_off, str_len) = (be(8)? as usize, be(12)? as usize, be(32)? as usize);
        let strings = src.get(str_off..str_off + str_len)?;
        // Property names used below; appended to the strings.
        const NAMES: [&[u8]; 6] = [b"bootargs\0", b"linux,initrd-start\0", b"linux,initrd-end\0", b"reg\0", b"status\0", b"memreserve\0"];
        let name_at = |k: usize| str_len + NAMES[..k].iter().map(|s| s.len()).sum::<usize>();
        let mut out = Out { b: dst, n: 56 };
        // Reserve the page with the spin table the other cores wait in.
        for w in [0, 0, 0, 0x1000, 0, 0, 0, 0] {
            out.word(w);
        }
        let rsv = 56;
        let struct_at = out.n;
        let mut path = Text::<256>::new();
        let mut depth = 0;
        let mut p = s_off;
        // Root cells; the Pi 3 uses one each.
        let mut cells = (1, 1);
        loop {
            let tok = be(p)?;
            p += 4;
            match tok {
                1 => {
                    let len = src.get(p..)?.iter().position(|c| *c == 0)?;
                    let name = &src[p..p + len];
                    out.word(1);
                    out.bytes(&src[p..p + len + 1]);
                    p += (len + 4) & !3;
                    depth += 1;
                    if depth > 1 {
                        path.push(b"/");
                        path.push(name);
                    }
                    let prop = |out: &mut Out, k: usize, v: &[u8]| {
                        out.word(3);
                        out.word(v.len() as u32);
                        out.word(name_at(k) as u32);
                        out.bytes(v);
                    };
                    if path.get() == b"/chosen" {
                        let mut a = Text::<1300>::from(args);
                        a.push(&[0]);
                        prop(&mut out, 0, a.get());
                        if initrd.1 > 0 {
                            prop(&mut out, 1, &(initrd.0 as u32).to_be_bytes());
                            prop(&mut out, 2, &(initrd.1 as u32).to_be_bytes());
                        }
                    } else if path.get().starts_with(b"/memory") && depth == 2 {
                        let mut v = [0u8; 16];
                        let at = cells.0 * 4 + (cells.1 - 1) * 4;
                        v[at..at + 4].copy_from_slice(&ARM_RAM.to_be_bytes());
                        prop(&mut out, 3, &v[..(cells.0 + cells.1) * 4]);
                    } else if path.get() == b"/soc/serial@7e215040" {
                        prop(&mut out, 4, b"okay\0");
                    }
                }
                2 => {
                    out.word(2);
                    depth -= 1;
                    let cut = path.get().iter().rposition(|c| *c == b'/').unwrap_or(0);
                    path.n = cut;
                    if depth < 0 {
                        return None;
                    }
                }
                3 => {
                    let (len, at) = (be(p)? as usize, be(p + 4)? as usize);
                    let name = strings.get(at..)?;
                    let name = &name[..name.iter().position(|c| *c == 0)?];
                    let v = src.get(p + 8..p + 8 + len)?;
                    p += 8 + (len + 3 & !3);
                    if depth == 1 && len == 4 {
                        match name {
                            b"#address-cells" => cells.0 = (v[3] as usize).clamp(1, 2),
                            b"#size-cells" => cells.1 = (v[3] as usize).clamp(1, 2),
                            _ => {}
                        }
                    }
                    let ours: &[&[u8]] = if path.get() == b"/chosen" {
                        &[b"bootargs", b"linux,initrd-start", b"linux,initrd-end"]
                    } else if path.get().starts_with(b"/memory") && depth == 2 {
                        &[b"reg"]
                    } else if path.get() == b"/soc/serial@7e215040" {
                        &[b"status"]
                    } else {
                        &[]
                    };
                    if ours.contains(&name) {
                        continue;
                    }
                    out.word(3);
                    out.word(len as u32);
                    out.word(at as u32);
                    out.bytes(v);
                }
                4 => {}
                9 => {
                    out.word(9);
                    break;
                }
                _ => return None,
            }
        }
        let struct_len = out.n - struct_at;
        let strings_at = out.n;
        out.raw(strings);
        for s in NAMES {
            out.raw(s);
        }
        let new_len = out.n - strings_at;
        let total = out.n;
        if total >= out.b.len() {
            return None;
        }
        for (i, v) in [0xD00D_FEED, total, struct_at, strings_at, rsv, 17, 16, 0, new_len, struct_len].iter().enumerate() {
            out.b[i * 4..i * 4 + 4].copy_from_slice(&(*v as u32).to_be_bytes());
        }
        Some(())
    }
}

/// Writes that run past the end are dropped; the caller checks the length.
struct Out<'a> {
    b: &'a mut [u8],
    n: usize,
}

impl Out<'_> {
    fn raw(&mut self, v: &[u8]) {
        if let Some(d) = self.b.get_mut(self.n..self.n + v.len()) {
            d.copy_from_slice(v);
        }
        self.n += v.len();
    }
    fn word(&mut self, v: u32) {
        self.raw(&v.to_be_bytes());
    }
    fn bytes(&mut self, v: &[u8]) {
        self.raw(v);
        while self.n % 4 != 0 {
            self.raw(&[0]);
        }
    }
}

/// Canonical Huffman decoding table: symbols in order, counts per length.
struct Huff {
    count: [u16; 16],
    sym: [u16; 288],
}

impl Huff {
    fn new(len: &[u8]) -> Huff {
        let mut h = Huff { count: [0; 16], sym: [0; 288] };
        for l in len {
            h.count[*l as usize] += 1;
        }
        h.count[0] = 0;
        let mut at = [0u16; 16];
        for i in 1..16 {
            at[i] = at[i - 1] + h.count[i - 1];
        }
        for (s, l) in len.iter().enumerate() {
            if *l != 0 {
                h.sym[at[*l as usize] as usize] = s as u16;
                at[*l as usize] += 1;
            }
        }
        h
    }
}

struct Bits<'a> {
    b: &'a [u8],
    p: usize,
    hold: u64,
    n: u32,
}

impl Bits<'_> {
    fn need(&mut self, k: u32) -> Option<()> {
        while self.n < k {
            self.hold |= (*self.b.get(self.p)? as u64) << self.n;
            self.p += 1;
            self.n += 8;
        }
        Some(())
    }
    fn take(&mut self, k: u32) -> Option<u32> {
        self.need(k)?;
        let v = self.hold as u32 & ((1u64 << k) - 1) as u32;
        self.hold >>= k;
        self.n -= k;
        Some(v)
    }
    fn symbol(&mut self, h: &Huff) -> Option<u32> {
        let (mut code, mut first, mut index) = (0i32, 0i32, 0i32);
        for len in 1..16 {
            code |= self.take(1)? as i32;
            let count = h.count[len] as i32;
            if code - count < first {
                return Some(h.sym[(index + code - first) as usize] as u32);
            }
            index += count;
            first = (first + count) << 1;
            code <<= 1;
        }
        None
    }
}

/// Raw DEFLATE; returns the unpacked length.
fn inflate(src: &[u8], dst: &mut [u8]) -> Option<usize> {
    const LBASE: [u16; 29] =
        [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    const LEXT: [u8; 29] = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    const DBASE: [u16; 30] = [
        1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
        8193, 12289, 16385, 24577,
    ];
    const ORDER: [usize; 19] = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    let mut s = Bits { b: src, p: 0, hold: 0, n: 0 };
    let mut o = 0;
    loop {
        let last = s.take(1)?;
        let (lit, dist);
        match s.take(2)? {
            0 => {
                let drop = s.n % 8;
                s.take(drop)?;
                let n = s.take(16)? as usize;
                s.take(16)?;
                for _ in 0..n {
                    *dst.get_mut(o)? = s.take(8)? as u8;
                    o += 1;
                }
                if last == 1 {
                    return Some(o);
                }
                continue;
            }
            1 => {
                let mut l = [8u8; 288];
                l[144..256].fill(9);
                l[256..280].fill(7);
                lit = Huff::new(&l);
                dist = Huff::new(&[5; 30]);
            }
            2 => {
                let (nl, nd, nc) = (s.take(5)? as usize + 257, s.take(5)? as usize + 1, s.take(4)? as usize + 4);
                let mut l = [0u8; 320];
                for i in 0..nc {
                    l[ORDER[i]] = s.take(3)? as u8;
                }
                let h = Huff::new(&l[..19]);
                let mut l = [0u8; 320];
                let mut i = 0;
                while i < nl + nd {
                    let (v, n) = match s.symbol(&h)? {
                        16 => (*l.get(i.checked_sub(1)?)?, 3 + s.take(2)?),
                        17 => (0, 3 + s.take(3)?),
                        18 => (0, 11 + s.take(7)?),
                        v => (v as u8, 1),
                    };
                    for _ in 0..n {
                        *l.get_mut(i)? = v;
                        i += 1;
                    }
                }
                lit = Huff::new(l.get(..nl.min(288))?);
                dist = Huff::new(l.get(nl..nl + nd)?);
            }
            _ => return None,
        }
        loop {
            let v = s.symbol(&lit)? as usize;
            if v < 256 {
                *dst.get_mut(o)? = v as u8;
                o += 1;
            } else if v == 256 {
                break;
            } else {
                let k = v - 257;
                let n = *LBASE.get(k)? as usize + s.take(LEXT[k] as u32)? as usize;
                let d = s.symbol(&dist)? as usize;
                let back = *DBASE.get(d)? as usize + s.take(if d < 4 { 0 } else { (d as u32 - 2) / 2 })? as usize;
                if back > o || o + n > dst.len() {
                    return None;
                }
                for _ in 0..n {
                    dst[o] = dst[o - back];
                    o += 1;
                }
            }
        }
        if last == 1 {
            return Some(o);
        }
    }
}

const _: () = assert!(RAM_SIZE > ARM_RAM as usize);
