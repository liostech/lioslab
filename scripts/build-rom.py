#!/usr/bin/env python3
"""Turns an Espressif mask-ROM ELF (github.com/espressif/esp-rom-elfs, Apache-2.0)
into the flat image the ESP32 machines boot from.

    python3 -I scripts/build-rom.py esp32c3_rev3_rom.elf out.bin

Initialised data has no load address in these ELFs; it is found through the
start-up unpack table (start, end, source) inside the ROM itself.
"""
import struct
import sys

elf = open(sys.argv[1], "rb").read()
shoff, = struct.unpack_from("<I", elf, 32)
shentsize, shnum, shstrndx = struct.unpack_from("<HHH", elf, 46)
shdrs = [struct.unpack_from("<10I", elf, shoff + i * shentsize) for i in range(shnum)]
strtab = shdrs[shstrndx][4]
is_xtensa = struct.unpack_from("<H", elf, 18)[0] == 94
drom = 0x3FF90000 if any(0x3FF90000 <= s[3] < 0x3FFA0000 for s in shdrs) else 0x3FF00000
drom_load = 0x40060000 if drom == 0x3FF90000 else 0x40040000
size = 0x70000 if drom == 0x3FF90000 else 0x60000
rom = bytearray(size)
data = []
for s in shdrs:
    name = elf[strtab + s[0]:elf.index(b"\0", strtab + s[0])].decode()
    kind, flags, vma, off, n = s[1], s[2], s[3], s[4], s[5]
    if kind != 1 or n == 0 or vma == 0:
        continue
    body = elf[off:off + n]
    if 0x40000000 <= vma < 0x40000000 + size:
        rom[vma - 0x40000000:vma - 0x40000000 + n] = body
    elif drom <= vma < drom + (size - drom_load + 0x40000000):
        at = vma - drom + drom_load - 0x40000000
        rom[at:at + n] = body
    else:
        data.append((name, vma, body))
words = struct.unpack("<%dI" % (size // 4), rom)
for name, vma, body in data:
    if name.startswith(".bss") or not any(body):
        continue
    hits = [i for i in range(len(words) - 2)
            if words[i] == vma and vma < words[i + 1] <= vma + len(body) + 16
            and 0x40000000 <= words[i + 2] < 0x40000000 + size]
    if not hits:
        print("no load address for", name, hex(vma), len(body), file=sys.stderr)
        continue
    at = words[hits[0] + 2] - 0x40000000
    rom[at:at + len(body)] = body
open(sys.argv[2], "wb").write(rom)
