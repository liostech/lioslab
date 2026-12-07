"""Copies demos built by build-arduino.sh or firmware/bare/build.sh into the web app.

    python3 scripts/install-demos.py <build-dir>

ESP flash images lose their erased tail, and their first 64 KB (boot loader
and partition table) become the boot blob for application-only images.
"""
import pathlib
import sys

src = pathlib.Path(sys.argv[1])
web = pathlib.Path(__file__).resolve().parent.parent / "apps/web/public"
(web / "demos").mkdir(exist_ok=True)
(web / "boot").mkdir(exist_ok=True)
for f in sorted([*src.glob("*.hex"), *src.glob("*.bin"), *src.glob("*.img"), *src.glob("*.uf2")]):
    data = f.read_bytes()
    if f.suffix == ".bin" and "-esp32" in f.stem:
        data = data.rstrip(b"\xff")
        data += b"\xff" * (-len(data) % 4096)
        if f.stem.startswith("blink-"):
            (web / "boot" / f"{f.stem[6:]}.bin").write_bytes(data[:0x10000])
    (web / "demos" / f.name).write_bytes(data)
blink = web.parent.parent.parent / "firmware/blink/blink.bin"
(web / "demos/blink-pico.bin").write_bytes(blink.read_bytes())
