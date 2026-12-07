#!/bin/sh
# Builds the bare-metal demos. Needs clang with AArch64/ARM targets
# (set LLVM to its bin directory if it is not on the PATH) and rustc.
#
#   firmware/bare/build.sh <out-dir>
set -eu
cd "$(dirname "$0")"
out=${1:?usage: build.sh <out-dir>}
mkdir -p "$out/obj"
out=$(cd "$out" && pwd)
bin=${LLVM:-/opt/homebrew/opt/llvm@22/bin}
[ -x "$bin/clang" ] || bin=$(dirname "$(command -v clang)")
# Rust's bundled linker does when LLVM was installed without one.
host=$(rustc -vV | sed -n 's/^host: //p')
lld="$(rustc --print sysroot)/lib/rustlib/$host/bin/rust-lld"

rpi() {
  name=$1
  shift
  objs=
  for s in rpi3/start.S rpi3/lib.c "$@"; do
    o=$out/obj/$(basename "$s").o
    "$bin/clang" --target=aarch64-none-elf -mcpu=cortex-a53 -mstrict-align -O2 -Wall -ffreestanding \
      -mno-outline-atomics -c "$s" -o "$o"
    objs="$objs $o"
  done
  "$lld" -flavor gnu -T rpi3/link.ld -o "$out/$name-rpi3.elf" $objs
  "$bin/llvm-objcopy" -O binary "$out/$name-rpi3.elf" "$out/$name-rpi3.img"
}
rpi selftest rpi3/selftest.c
rpi graphics rpi3/graphics.c
rpi blink rpi3/hal.c common/blink.c
rpi parts rpi3/hal.c common/parts.c

# name board target cpu
thumb() {
  objs=
  srcs="$2/hal.c common/$1.c"
  [ ! -f "$2/$1.c" ] || srcs=$2/$1.c # stands alone
  for s in $srcs; do
    o=$out/obj/$2-$(basename "$s").o
    "$bin/clang" --target="$3" -mcpu="$4" -mthumb -Os -Wall -ffreestanding -fno-builtin -c "$s" -o "$o"
    objs="$objs $o"
  done
  "$lld" -flavor gnu -T "$2/link.ld" -o "$out/$1-$2.elf" $objs
  "$bin/llvm-objcopy" -O binary "$out/$1-$2.elf" "$out/$1-$2.bin"
}
thumb parts pico thumbv6m-none-eabi cortex-m0plus
for d in blink parts; do thumb $d stm32 thumbv7m-none-eabi cortex-m3; done
for d in isa selftest; do thumb $d stm32 thumbv7m-none-eabi cortex-m3; done
