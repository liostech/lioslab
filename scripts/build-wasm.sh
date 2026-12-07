#!/bin/sh
# Builds one engine module per chip family into apps/web/public/engines.
# One-time setup: rustup target add wasm32-unknown-unknown
#
#   scripts/build-wasm.sh [family ...]
set -eu
cd "$(dirname "$0")/.."
[ $# -gt 0 ] || set -- rp2040 avr esp bcm stm32 nrf52
out=apps/web/public/engines
mkdir -p "$out"
for family in "$@"; do
  RUSTFLAGS="-C target-feature=+simd128 -C link-arg=-zstack-size=4194304" cargo build --release -p lio-abi \
    --target wasm32-unknown-unknown --no-default-features --features "$family"
  cp target/wasm32-unknown-unknown/release/lio_abi.wasm "$out/$family.wasm"
done
ls -l "$out"
