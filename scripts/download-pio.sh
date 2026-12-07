#!/usr/bin/env sh
# Download prebuilt PlatformIO-in-WASM compiler images (.squashfs + .json)
# from GitHub Releases so self-hosted Lioslab instances can compile 32-bit
# C++ sketches (ESP32, ESP32-C3, ESP32-S3, Pico, STM32 Blue Pill) in the browser.
#
# Usage:
#   sh scripts/download-pio.sh esp32 pico
#   sh scripts/download-pio.sh all
#   PIO_DIR=./pio sh scripts/download-pio.sh esp32s3

set -eu

BASE_URL="${PIO_RELEASE_URL:-https://github.com/liostech/lioslab/releases/download/pio-v1}"
OUT_DIR="${PIO_DIR:-apps/web/public/pio}"
ALL_BOARDS="esp32 esp32c3 esp32s3 pico bluepill"

if [ "$#" -eq 0 ]; then
  echo "Usage: $0 <all | esp32 | esp32c3 | esp32s3 | pico | bluepill>..." >&2
  echo "  Env: PIO_DIR (default: apps/web/public/pio)" >&2
  exit 1
fi

BOARDS=""
for arg in "$@"; do
  case "$arg" in
    all) BOARDS="$ALL_BOARDS" ;;
    esp32|esp32c3|esp32s3|pico|bluepill) BOARDS="$BOARDS $arg" ;;
    *)
      echo "Unknown board image: $arg (expected: all, esp32, esp32c3, esp32s3, pico, bluepill)" >&2
      exit 1
      ;;
  esac
done

mkdir -p "$OUT_DIR"

fetch() {
  url="$1"
  dst="$2"
  tmp="$dst.part"
  if [ -s "$dst" ]; then
    echo "  [skip] $(basename "$dst") already exists"
    return 0
  fi
  echo "  [get]  $url -> $dst"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --progress-bar "$url" -o "$tmp"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --show-progress -O "$tmp" "$url"
  else
    echo "Error: curl or wget is required." >&2
    exit 1
  fi
  mv "$tmp" "$dst"
}

for b in $BOARDS; do
  echo "Downloading PlatformIO image for $b..."
  fetch "$BASE_URL/$b.json" "$OUT_DIR/$b.json"
  fetch "$BASE_URL/$b.squashfs" "$OUT_DIR/$b.squashfs"
done

echo ""
echo "Done! Images saved in: $OUT_DIR"
