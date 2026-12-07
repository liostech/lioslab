#!/usr/bin/env python3
"""Makes apps/web/public/avr: what the page needs to compile sketches for AVR boards.

    python3 scripts/build-avr.py LIBRARIES

The compiler is a release of github.com/startabit/avr-gcc-wasm (checked against
the sums below); the core, libc and libgcc come from the arduino:avr core that
arduino-cli has installed. LIBRARIES is a folder of Arduino libraries to offer.
"""

from __future__ import annotations

import gzip
import hashlib
import json
import pathlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "apps/web/public/avr"
GLUE = ROOT / "apps/web/src/avr/tools"
RELEASE = "https://github.com/startabit/avr-gcc-wasm/releases/download/v1/"
SUMS = {
    "cc1plus.mjs": "1d0d11037c051f8af31b0cc20d595be9bb7caf23e7d1d567c60e0e5f7f0ee8b6",
    "cc1plus.wasm.gz": "7e36e95f26f3934a4dc86b9d984de1e5e89df80f794347d176d6dff646eb554f",
    "as.mjs": "61bbed90ca23c1eb091674a14853e0cef8d2ed6bbfa1b259390210514b603abc",
    "as.wasm.gz": "8fd59073e4e861bca4016412a944dd6049c957b91deb2cea652b578d45f0242d",
    "ld.mjs": "52924d1c389bffb3301288e191e65289c002a9c2ef5401e2472c536d077766a7",
    "ld.wasm.gz": "6ae23384697ce27858d71f8f3eccab6607ff08b5e688f90e81e918a44747ff9b",
    "objcopy.mjs": "8d6bf1179c349a21845201c3750c5d6bae4847293b97b8a4d8894da7d5a1516d",
    "objcopy.wasm.gz": "e9b8a977a9f297225c6b512da1b63d29150dc0593d4cf185fe3576e115fe1083",
}
PACKAGES = pathlib.Path.home() / "Library/Arduino15/packages/arduino"
if not PACKAGES.exists():
    PACKAGES = pathlib.Path.home() / ".arduino15/packages/arduino"
CORE = PACKAGES / "hardware/avr/1.8.8"
GCC = PACKAGES / "tools/avr-gcc/7.3.0-atmel3.6.1-arduino7"
BOARDS = {
    "uno": dict(mcu="atmega328p", arch="avr5", define="__AVR_ATmega328P__", board="AVR_UNO", variant="standard"),
    "mega": dict(mcu="atmega2560", arch="avr6", define="__AVR_ATmega2560__", board="AVR_MEGA2560", variant="mega"),
}
# Left out: needed only by libraries for hardware lioslab does not have.
SKIP = {"Adafruit_seesaw_Library", "Adafruit_TSC2007", "Adafruit_STMPE610", "Adafruit_TouchScreen"}
LICENCE = re.compile(r"^(licen[sc]e|copying|unlicense)", re.I)


def squeeze(data: bytes) -> bytes:
    return gzip.compress(data, 9, mtime=0)


def pack(path: pathlib.Path, files: dict) -> None:
    """Length of the index, the index as JSON, then the files; gzipped."""
    names = sorted(files)
    index = json.dumps([[n, len(files[n])] for n in names]).encode()
    path.write_bytes(squeeze(struct.pack("<I", len(index)) + index + b"".join(files[n] for n in names)))
    print(f"{path.name}: {len(names)} files, {path.stat().st_size / 1024:.0f} KB")


def tools() -> None:
    GLUE.mkdir(parents=True, exist_ok=True)
    for name, want in SUMS.items():
        with urllib.request.urlopen(RELEASE + name) as r:
            data = r.read()
        if hashlib.sha256(data).hexdigest() != want:
            sys.exit(f"{name} is not the file it should be")
        if name.endswith(".mjs"):
            (GLUE / name).write_bytes(data)
        else:
            (OUT / name.replace(".wasm.gz", ".z")).write_bytes(data)


def headers() -> dict:
    files = {}
    def add(to: str, base: pathlib.Path, wanted=lambda p: True) -> None:
        for p in sorted(base.rglob("*")):
            rel = p.relative_to(base).as_posix()
            if p.is_file() and p.suffix in (".h", ".hpp", ".inc") and wanted(rel):
                files[f"{to}/{rel}"] = p.read_bytes()
    device = re.compile(r"^avr/io[a-z]*\d|^avr/iotn|^avr/iox|^avr/ioa\d|^avr/iocan|^avr/iousb|^avr/iopwm|^avr/iotnx|^avr/ioavr")
    keep = {"avr/iom328p.h", "avr/iom2560.h", "avr/iomxx0_1.h"}
    add("libc", GCC / "avr/include", lambda r: r in keep or not device.match(r))
    add("gcc", GCC / "lib/gcc/avr/7.3.0/include")
    add("gcc", GCC / "lib/gcc/avr/7.3.0/include-fixed")
    add("core", CORE / "cores/arduino")
    add("variants", CORE / "variants", lambda r: r.split("/")[0] in ("standard", "mega"))
    return files


def board(name: str, b: dict, work: pathlib.Path) -> dict:
    """The core as an archive, start code and libraries."""
    objects = []
    src = CORE / "cores/arduino"
    flags = [f"-mmcu={b['mcu']}", "-DF_CPU=16000000L", "-DARDUINO=10607", f"-DARDUINO_{b['board']}", "-DARDUINO_ARCH_AVR",
             f"-I{src}", f"-I{CORE / 'variants' / b['variant']}", "-Os", "-w", "-ffunction-sections", "-fdata-sections"]
    for p in sorted(src.iterdir()):
        extra = {".c": ["-std=gnu11"], ".cpp": ["-std=gnu++11", "-fpermissive", "-fno-exceptions", "-fno-threadsafe-statics"], ".S": ["-x", "assembler-with-cpp"]}.get(p.suffix)
        if extra is None:
            continue
        o = work / f"{name}-{p.name}.o"
        subprocess.run([GCC / "bin/avr-gcc", *flags, *extra, "-c", p, "-o", o], check=True)
        objects.append(o)
    archive = work / f"{name}-core.a"
    subprocess.run([GCC / "bin/avr-ar", "rcsD", archive, *objects], check=True)
    files = {"core.a": archive.read_bytes()}
    lib = GCC / "avr/lib" / b["arch"]
    gcc = GCC / "lib/gcc/avr/7.3.0" / b["arch"]
    for p in (lib / f"crt{b['mcu']}.o", lib / "libc.a", lib / "libm.a", lib / f"lib{b['mcu']}.a", gcc / "libgcc.a"):
        t = work / p.name
        shutil.copy(p, t)
        subprocess.run([GCC / "bin/avr-strip", "-g", t], check=True)
        files[p.name.replace(b["mcu"], "dev")] = t.read_bytes()
    files["ld.x"] = (GCC / f"avr/lib/ldscripts/{b['arch']}.x").read_bytes()
    return files


def library(base: pathlib.Path) -> tuple[dict, dict] | None:
    props = dict(re.findall(r"^(\w+)=(.*?)\s*$", (base / "library.properties").read_text(errors="replace"), re.M))
    if props.get("architectures", "*") != "*" and not {"avr", "*"} & set(props["architectures"].replace(" ", "").split(",")):
        return None
    deep = (base / "src").is_dir()
    top = base / "src" if deep else base
    files = {}
    for p in sorted(top.rglob("*") if deep else [*top.glob("*"), *(top / "utility").glob("*")]):
        rel = p.relative_to(top).as_posix()
        if p.is_file() and p.suffix in (".h", ".hpp", ".c", ".cpp", ".S", ".inc", ".tpp"):
            files[rel] = p.read_bytes()
    if not deep:
        # Included, not compiled, by some.
        for p in sorted(top.rglob("*.h")):
            rel = p.relative_to(top).as_posix()
            if not rel.startswith(("examples/", "extras/", "tests/", "test/")):
                files.setdefault(rel, p.read_bytes())
    licences = [p for p in base.iterdir() if p.is_file() and LICENCE.match(p.name)]
    info = {"name": props["name"], "version": props.get("version", ""), "url": props.get("url", ""), "about": props.get("sentence", ""), "headers": sorted(f for f in files if "/" not in f and f.endswith((".h", ".hpp")))}
    for p in licences:
        files["licence/" + p.name] = p.read_bytes()
    return info, files


def main() -> None:
    folder = pathlib.Path(sys.argv[1])
    shutil.rmtree(OUT, ignore_errors=True)
    (OUT / "libs").mkdir(parents=True)
    tools()
    pack(OUT / "headers.z", headers())
    with tempfile.TemporaryDirectory() as t:
        for name, b in BOARDS.items():
            pack(OUT / f"{name}.z", board(name, b, pathlib.Path(t)))
    index = []
    for base in sorted([*(CORE / "libraries").iterdir(), *folder.iterdir()], key=lambda p: p.name.lower()):
        if base.name in SKIP or not (base / "library.properties").exists():
            continue
        made = library(base)
        if not made:
            continue
        info, files = made
        info["file"] = re.sub(r"[^A-Za-z0-9_-]", "_", info["name"])
        pack(OUT / f"libs/{info['file']}.z", files)
        index.append(info)
    (OUT / "libs.json").write_text(json.dumps(index, indent=1, ensure_ascii=False) + "\n")


main()
