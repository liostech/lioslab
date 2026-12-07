#!/usr/bin/env python3
"""Make an SD card image with one FAT32 partition holding a directory's files.

    python3 -I scripts/make-sd.py <directory or .tar.gz> <image> [size in MB] [name=text ...]

`name=text` adds a small file, or replaces one; `\\n` in the text is a newline.
For a Raspberry Pi 3, pass the Alpine Linux "rpi" aarch64 archive, or a
directory with kernel8.img (and optionally a device tree and config.txt).
"""
import os
import struct
import sys
import tarfile

SEC = 512
START = 2048  # first sector of the partition
PER = 8       # sectors per cluster


def entries(src):
    """Nested dict of name -> dict or bytes."""
    root = {}

    def put(path, data):
        parts = [p for p in path.split("/") if p not in ("", ".")]
        if not parts or ".." in parts:
            return
        d = root
        for p in parts[:-1]:
            d = d.setdefault(p, {})
        d[parts[-1]] = data

    if os.path.isdir(src):
        for base, _, files in os.walk(src):
            for f in files:
                full = os.path.join(base, f)
                with open(full, "rb") as h:
                    put(os.path.relpath(full, src).replace(os.sep, "/"), h.read())
    else:
        with tarfile.open(src) as t:
            for m in t:
                if m.isfile():
                    put(m.name, t.extractfile(m).read())
    return root, put


def short_names(names):
    used, out = set(), {}
    for i, n in enumerate(sorted(names)):
        base, _, ext = n.upper().rpartition(".") if "." in n.strip(".") else (n.upper(), "", "")
        clean = lambda s: "".join(c if c.isalnum() else "_" for c in s)
        b, e = clean(base), clean(ext)
        s = b[:8].ljust(8) + e[:3].ljust(3)
        if s.replace(" ", "") != b + e or len(b) > 8 or len(e) > 3 or s in used:
            s = (b[:2] + "%04X~1" % i).ljust(8)[:8] + e[:3].ljust(3)
        used.add(s)
        out[n] = s.encode("ascii", "replace")
    return out


def lfn(name, short):
    total = 0
    for c in short:
        total = (((total & 1) << 7) + (total >> 1) + c) & 0xFF
    u = name.encode("utf-16-le") + b"\0\0"
    u += b"\xff" * (-len(u) % 26)
    out = []
    n = len(u) // 26
    for k in range(n):
        p = u[k * 26:k * 26 + 26]
        seq = (k + 1) | (0x40 if k == n - 1 else 0)
        out.append(bytes([seq]) + p[:10] + bytes([0x0F, 0, total]) + p[10:22] + b"\0\0" + p[22:])
    return b"".join(reversed(out))


class Fat:
    def __init__(self, sectors):
        self.sectors = sectors
        self.fat_size = (sectors // PER * 4 + SEC - 1) // SEC
        self.data = 32 + 2 * self.fat_size
        self.fat = [0x0FFFFFF8, 0x0FFFFFFF]
        self.blocks = []

    def store(self, data, at=None):
        """Write file data; return the first cluster."""
        size = PER * SEC
        n = max(1, (len(data) + size - 1) // size)
        first = len(self.fat) if at is None else at
        if at is None:
            self.fat += [0] * n
        for k in range(n):
            self.fat[first + k] = first + k + 1 if k < n - 1 else 0x0FFFFFFF
        self.blocks.append((first, data))
        return first

    def directory(self, tree, parent, root):
        short = short_names(tree)
        count = sum(1 + (len(n) + 13) // 13 + 1 for n in tree) + 3
        n = max(1, (count * 32 + PER * SEC - 1) // (PER * SEC))
        me = len(self.fat)
        self.fat += [0] * n
        out = b""

        def entry(s, attr, cluster, size):
            return s + bytes([attr, 0, 0]) + struct.pack("<HHHHHHHI", 0, 0x21, 0x21, cluster >> 16, 0, 0x21, cluster & 0xFFFF, size)

        if not root:
            out += entry(b".          ", 16, me, 0) + entry(b"..         ", 16, 0 if parent == 2 else parent, 0)
        for name, v in tree.items():
            s = short[name]
            if isinstance(v, dict):
                e = entry(s, 16, self.directory(v, me, False), 0)
            else:
                e = entry(s, 32, self.store(v) if v else 0, len(v))
            out += lfn(name, s) + e
        out = out.ljust(n * PER * SEC, b"\0")
        self.store(out, me)
        return me


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    tree, put = entries(sys.argv[1])
    megabytes = 0
    for a in sys.argv[3:]:
        if "=" in a:
            name, text = a.split("=", 1)
            put(name, text.replace("\\n", "\n").encode())
        else:
            megabytes = int(a)

    def weigh(t):
        return sum(weigh(v) + 8192 if isinstance(v, dict) else len(v) + 8192 for v in t.values())

    megabytes = max(megabytes, weigh(tree) // (1 << 20) + 16, 280)
    total = megabytes * 2048
    fs = Fat(total - START)
    fs.directory(tree, 2, True)
    if len(fs.fat) > (fs.sectors - fs.data) // PER:
        sys.exit("does not fit")
    with open(sys.argv[2], "wb") as f:
        f.truncate(total * SEC)
        mbr = bytearray(SEC)
        mbr[446:462] = struct.pack("<B3sB3sII", 0x80, b"\xfe\xff\xff", 0x0C, b"\xfe\xff\xff", START, fs.sectors)
        mbr[510:] = b"\x55\xaa"
        f.write(mbr)
        boot = bytearray(SEC)
        boot[:90] = (b"\xeb\x58\x90LIOSLAB " + struct.pack("<HBHBHHBHHHII", SEC, PER, 32, 2, 0, 0, 0xF8, 0, 63, 255, START, fs.sectors)
                     + struct.pack("<IHHIHH12xBBBI", fs.fat_size, 0, 0, 2, 1, 6, 0x80, 0, 0x29, 0x4C494F31) + b"BOOT       FAT32   ")
        boot[510:] = b"\x55\xaa"
        info = bytearray(SEC)
        info[:4] = b"RRaA"
        info[484:488] = b"rrAa"
        info[488:496] = b"\xff" * 8
        info[508:] = b"\0\0\x55\xaa"
        for k in (0, 6):
            f.seek((START + k) * SEC)
            f.write(boot + info)
        table = struct.pack("<%dI" % len(fs.fat), *fs.fat)
        for k in (0, 1):
            f.seek((START + 32 + k * fs.fat_size) * SEC)
            f.write(table)
        for first, data in fs.blocks:
            f.seek((START + fs.data + (first - 2) * PER) * SEC)
            f.write(data)


main()
