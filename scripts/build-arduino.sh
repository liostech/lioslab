#!/bin/sh
# Compiles the demo sketches with arduino-cli.
#
#   scripts/build-arduino.sh <out-dir> [board ...]
#
# Boards: uno mega esp32 esp32c3 esp32s3 pico bluepill (default: all). Needs the
# arduino:avr, esp32:esp32, rp2040:rp2040 and STMicroelectronics:stm32 cores. ESP32 output is a merged flash image.
set -eu
cd "$(dirname "$0")/.."
out=${1:?usage: build-arduino.sh <out-dir> [board ...]}
shift
[ $# -gt 0 ] || set -- uno mega esp32c3 esp32 esp32s3 pico bluepill
mkdir -p "$out"
for board in "$@"; do
  case $board in
    uno | mega) fqbn=arduino:avr:$board ;;
    pico) fqbn=rp2040:rp2040:rpipico ;;
    bluepill) fqbn=STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8 ;;
    # Keep the console on UART0 rather than the USB peripheral.
    esp32c3 | esp32s3) fqbn=esp32:esp32:$board:CDCOnBoot=default ;;
    *) fqbn=esp32:esp32:$board ;;
  esac
  for sketch in firmware/arduino/*/; do
    name=$(basename "$sketch")
    # Only boards with a radio run the Wi-Fi and Bluetooth sketches.
    case $name-$board in wifi-esp32* | ble*-esp32*) ;; wifi-* | ble*) continue ;; esac
    build=$out/$name-$board
    # ESP32: the way to the emulated Bluetooth controller goes into the program.
    flags=
    case $board-$name in esp32*-ble*)
      src=$out/src-$board/$name
      mkdir -p "$src"
      cp "$sketch"*.ino firmware/lib/lioslab_bt.c "$src"
      sketch=$src
      flags=$(cat firmware/lib/lioslab_bt.flags)
      ;;
    esac
    if ! arduino-cli compile -b "$fqbn" --build-property "compiler.c.elf.extra_flags=$flags" --output-dir "$build" "$sketch" >"$out/$name-$board.log" 2>&1; then
      echo "FAILED $name for $board:" && tail -15 "$out/$name-$board.log"
      continue
    fi
    if [ "$board" = pico ]; then
      cp "$build/$name.ino.uf2" "$out/$name-$board.uf2"
    elif [ "$board" = bluepill ]; then
      cp "$build/$name.ino.bin" "$out/$name-$board.bin"
    elif [ -f "$build/$name.ino.merged.bin" ]; then
      cp "$build/$name.ino.merged.bin" "$out/$name-$board.bin"
    else
      cp "$build/$name.ino.hex" "$out/$name-$board.hex"
    fi
    echo "built $name for $board"
  done
done
