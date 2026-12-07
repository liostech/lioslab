#!/bin/sh
# Builds blink.bin with clang + lld. arm-none-eabi-gcc works too with the same flags.
set -eu
cd "$(dirname "$0")"
CC="${CC:-clang}"
OBJCOPY="${OBJCOPY:-llvm-objcopy}"
"$CC" --target=thumbv6m-none-eabi -mcpu=cortex-m0plus -mthumb -Os -g \
  -ffreestanding -fno-builtin -nostdlib -Wall -Wextra \
  -fuse-ld=lld -Wl,-T,link.ld -Wl,--gc-sections \
  startup.c main.c -o blink.elf
"$OBJCOPY" -O binary blink.elf blink.bin
ls -l blink.bin
