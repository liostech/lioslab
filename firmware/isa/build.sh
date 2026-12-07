#!/bin/sh
# build.sh <out>: builds the random-instruction images, runs them on QEMU and
# writes crates/cpu-*/tests/isa.{bin,txt}. Needs the Arduino toolchains and QEMU.
set -e
cd "$(dirname "$0")"
out=${1:?output directory}
mkdir -p "$out"
tools=$(ls -d ~/Library/Arduino15/packages ~/.arduino15/packages 2>/dev/null | head -1)
tool() { find "$tools" -name "$1" -path "*bin*" | head -1; }
root=$(cd ../.. && pwd)
for cpu in ${2:-rv32 xtensa armv6m avr}; do
  dir="$out/$cpu"
  mkdir -p "$dir"
  python3 gen.py $cpu "$dir/cases.h" > "$dir/cases.S"
  entry=-Wl,-e,_start code=0 data=0x100000 stack=0x110000
  case $cpu in
    rv32) cc=$(tool riscv32-esp-elf-gcc) flags="-march=rv32imc_zicsr -mabi=ilp32 -Wl,--no-relax" code=0x80000000 data=0x80100000 stack=0x80110000 ;;
    xtensa) cc=$(tool xtensa-esp32-elf-gcc) flags="-mabi=call0 -mtext-section-literals -Wl,--no-relax" code=0xfe000000 data=0x100000 stack=0x110000 ;;
    armv6m) cc=$(tool arm-none-eabi-gcc) flags="-mcpu=cortex-m0 -mthumb" entry=-Wl,-e,main data=0x20000000 stack=0x20003000 ;;
    avr) cc=$(tool avr-gcc) flags="-mmcu=atmega2560" ;;
  esac
  if [ $cpu = avr ]; then
    "$cc" $flags -Os -ffreestanding $ISA_FLAGS -I"$dir" isa.c "$dir/cases.S" -Wl,--section-start=.cases=0x4000 -o "$dir/isa.elf"
  else
    sed "s/ORIGIN_CODE/$code/; s/ORIGIN_DATA/$data/; s/STACK/$stack/" link.ld > "$dir/link.ld"
    "$cc" $flags -Os -ffreestanding -nostdlib $ISA_FLAGS -I"$dir" isa.c "$dir/cases.S" -Wl,-T,"$dir/link.ld" $entry -lgcc -o "$dir/isa.elf"
  fi
  "$(echo "$cc" | sed 's/gcc$/objcopy/')" -O binary -j .text -j .cases -j .data "$dir/isa.elf" "$dir/isa.bin"
  case $cpu in
    rv32) set -- qemu-system-riscv32 -M virt -cpu rv32 -bios none -kernel ;;
    xtensa) set -- qemu-system-xtensa -M sim -cpu de233_fpu -semihosting -kernel ;;
    armv6m) set -- qemu-system-arm -M microbit -kernel ;;
    avr) set -- qemu-system-avr -M mega2560 -bios ;;
  esac
  python3 - "$dir/isa.txt" "$@" "$dir/isa.elf" <<'P'
import subprocess, sys, time
p = subprocess.Popen(sys.argv[2:] + ["-nographic", "-monitor", "none", "-serial", "stdio"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
import os, threading
threading.Timer(60, p.kill).start()
text = b""
while not text.endswith(b"E"):
    b = os.read(p.stdout.fileno(), 4096)
    if not b:
        break
    text += b
p.kill()
open(sys.argv[1], "w").write(text.rstrip(b"E").decode(errors="replace"))
print(sys.argv[1], len(text.split()), "lines", "complete" if text.endswith(b"E") else "INCOMPLETE", flush=True)
os._exit(0)
P
  if [ -z "$ISA_FLAGS" ]; then
    mkdir -p "$root/crates/cpu-$cpu/tests"
    cp "$dir/isa.bin" "$dir/isa.txt" "$root/crates/cpu-$cpu/tests/"
  fi
done
