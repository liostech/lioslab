#!/bin/sh
# Builds the test sketches into packages/sdk/test/fixtures. Needs arduino-cli
# with the libraries the sketch includes.
set -e
cd "$(dirname "$0")"
out=$(mktemp -d)
arduino-cli compile -b arduino:avr:mega --output-dir "$out" modules
cp "$out/modules.ino.hex" ../../packages/sdk/test/fixtures/modules-mega.hex
arduino-cli compile -b arduino:avr:mega --output-dir "$out" modules2
cp "$out/modules2.ino.hex" ../../packages/sdk/test/fixtures/modules2-mega.hex
for b in "uno arduino:avr:uno hex" "esp32 esp32:esp32:esp32 bin" "esp32c3 esp32:esp32:esp32c3 bin"; do
  set -- $b
  arduino-cli compile -b "$2" --output-dir "$out/$1" clocks
  cp "$out/$1/clocks.ino.$3" "../../packages/sdk/test/fixtures/clocks-$1.$3"
done
while read -r name fqbn ext; do
  arduino-cli compile -b "$fqbn" --output-dir "$out/$name" poke
  cp "$out/$name/poke.ino.$ext" "../../packages/sdk/test/fixtures/poke-$name.$ext"
done <<'END'
uno arduino:avr:uno hex
mega arduino:avr:mega hex
pico rp2040:rp2040:rpipico uf2
bluepill STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8 bin
esp32 esp32:esp32:esp32 bin
esp32c3 esp32:esp32:esp32c3 bin
esp32s3 esp32:esp32:esp32s3 bin
END
for b in esp32 esp32c3 esp32s3; do
  arduino-cli compile -b "esp32:esp32:$b" --output-dir "$out/wpa-$b" wpa
  cp "$out/wpa-$b/wpa.ino.bin" "../../packages/sdk/test/fixtures/wpa-$b.bin"
done
arduino-cli compile -b arduino:avr:uno --output-dir "$out/counters" counters
cp "$out/counters/counters.ino.hex" ../../packages/sdk/test/fixtures/counters-uno.hex
arduino-cli compile -b STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8 --output-dir "$out/pwm" pwm
cp "$out/pwm/pwm.ino.bin" ../../packages/sdk/test/fixtures/pwm-bluepill.bin
arduino-cli compile -b rp2040:rp2040:rpipico --output-dir "$out/pwm" pwm
cp "$out/pwm/pwm.ino.uf2" ../../packages/sdk/test/fixtures/pwm-pico.uf2
mkdir "$out/src" "$out/src/pair"
cp pair/pair.ino ../lib/lioslab_bt.c "$out/src/pair"
for b in esp32 esp32c3; do
  arduino-cli compile -b "esp32:esp32:${b}:PartitionScheme=huge_app" --output-dir "$out/pair-$b" \
    --build-property "compiler.c.elf.extra_flags=$(cat ../lib/lioslab_bt.flags)" "$out/src/pair"
  cp "$out/pair-$b/pair.ino.bin" "../../packages/sdk/test/fixtures/pair-$b.bin"
done
mkdir "$out/src/btserial"
cp btserial/btserial.ino ../lib/lioslab_bt.c "$out/src/btserial"
arduino-cli compile -b esp32:esp32:esp32:PartitionScheme=huge_app --output-dir "$out/btserial" \
  --build-property "compiler.c.elf.extra_flags=$(cat ../lib/lioslab_bt.flags)" "$out/src/btserial"
cp "$out/btserial/btserial.ino.bin" ../../packages/sdk/test/fixtures/btserial-esp32.bin
