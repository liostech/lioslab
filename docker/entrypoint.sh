#!/usr/bin/env sh
# Optional startup hook for self-hosted Lioslab Docker container:
# When PIO_BOARDS is set (e.g. "esp32,pico" or "all"), automatically download
# prebuilt PlatformIO-in-WASM compiler images from GitHub Releases into
# /usr/share/nginx/html/pio (persisted when mounted as a Docker volume).

set -eu

if [ -n "${PIO_BOARDS:-}" ]; then
  BASE_URL="${PIO_RELEASE_URL:-https://github.com/liostech/lioslab/releases/download/pio-v1}"
  PIO_DIR="/usr/share/nginx/html/pio"
  mkdir -p "$PIO_DIR"

  BOARDS="$(printf '%s' "$PIO_BOARDS" | tr ',;' '  ')"
  EXPANDED=""
  for b in $BOARDS; do
    case "$b" in
      all) EXPANDED="esp32 esp32c3 esp32s3 pico bluepill" ;;
      esp32|esp32c3|esp32s3|pico|bluepill) EXPANDED="$EXPANDED $b" ;;
      *) echo "[lioslab] Ignoring unknown PIO_BOARDS entry: $b" >&2 ;;
    esac
  done

  for b in $EXPANDED; do
    for ext in json squashfs; do
      dst="$PIO_DIR/$b.$ext"
      if [ -s "$dst" ]; then
        echo "[lioslab] PIO image already present: $b.$ext"
        continue
      fi
      echo "[lioslab] Downloading $b.$ext from $BASE_URL ..."
      curl -fsSL "$BASE_URL/$b.$ext" -o "$dst.part"
      mv "$dst.part" "$dst"
    done
  done
  echo "[lioslab] PIO compiler images ready."
fi

exec nginx -g "daemon off;"
