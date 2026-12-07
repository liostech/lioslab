# Self-Hosting Lioslab

Lioslab runs **100% in the browser** using WebAssembly — there is no required database, authentication server, or backend runtime. Any static file host or container serving `apps/web/dist/` can self-host Lioslab.

---

## Important Requirements

1. **Cross-Origin Isolation Headers (COOP / COEP):**  
   Send these HTTP response headers so browsers enable `SharedArrayBuffer` (required for multi-core WASM, Raspberry Pi 3 Linux, and the in-browser PlatformIO Linux compiler):
   ```http
   Cross-Origin-Opener-Policy: same-origin
   Cross-Origin-Embedder-Policy: require-corp
   ```
2. **HTTPS (recommended in production):**  
   Required by browsers for **WebSerial / WebUSB** ("Write to board"), **Web Bluetooth**, **Microphone / I2S audio input**, and the **Offline PWA Service Worker** (`compilers-sw.js`). (`http://localhost` is exempt during local development.)
3. **HTTP `Range` Requests (optional, for `/pio/*`):**  
   Only needed if you also host the optional PlatformIO-in-WASM compiler images (`*.squashfs`) for in-browser 32-bit C++ compilation.

---

## Option 1: Docker / Docker Compose (Fastest)

Prebuilt multi-arch (`linux/amd64` + `linux/arm64`) images are published automatically via GitHub Actions to **GitHub Container Registry** (`ghcr.io/liostech/lioslab`) with COOP/COEP headers and `Range` support preconfigured.

### Run directly (no git clone needed)
```sh
# Lightweight (~49 MB): Arduino AVR C++, MicroPython + LVGL, all 31 boards
docker run -d --restart unless-stopped -p 8080:80 --name lioslab ghcr.io/liostech/lioslab:latest

# With in-browser 32-bit C++ compilers (auto-downloads selected boards once into a Docker volume):
docker run -d --restart unless-stopped -p 8080:80 \
  -e PIO_BOARDS="esp32,pico" \
  -v lioslab-pio:/usr/share/nginx/html/pio \
  --name lioslab ghcr.io/liostech/lioslab:latest
```
*(Valid `PIO_BOARDS` values: `esp32`, `esp32c3`, `esp32s3`, `pico`, `bluepill`, or `all`.)*

### Or with Docker Compose
```sh
curl -fsSLO https://raw.githubusercontent.com/liostech/lioslab/main/docker-compose.yml
PIO_BOARDS="esp32,pico" docker compose up -d
```

Lioslab is now live at **http://localhost:8080**. To build from local source instead of pulling from GHCR, clone the repo and run `docker build -t lioslab . && docker run -p 8080:80 lioslab`.

Put it behind **Caddy**, **Nginx**, or **Cloudflare Tunnel** to terminate HTTPS on your own domain.

### Serving Optional PlatformIO Compiler Images with Docker
If you build local PlatformIO images (see [Optional: 32-bit In-Browser C++ Compilers](#optional-32-bit-in-browser-c-compilers)), uncomment the `volumes:` block in `docker-compose.yml` to mount `./apps/web/public/pio` read-only into `/usr/share/nginx/html/pio` — no Docker image rebuild required!

---

## Option 2: Build Static Bundle Manually

```sh
git clone https://github.com/liostech/lioslab.git
cd lioslab
npm install
npm run build
```

Deploy the generated **`apps/web/dist/`** folder to any static host or web server.

### Cloudflare Pages
- **Build command:** `npm run build`
- **Build output directory:** `apps/web/dist`
- Create `apps/web/public/_headers` before building:
  ```text
  /*
    Cross-Origin-Opener-Policy: same-origin
    Cross-Origin-Embedder-Policy: require-corp
  ```

### Vercel
Add a `vercel.json` at the repo root:
```json
{
  "buildCommand": "npm run build",
  "outputDirectory": "apps/web/dist",
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        { "key": "Cross-Origin-Opener-Policy", "value": "same-origin" },
        { "key": "Cross-Origin-Embedder-Policy", "value": "require-corp" }
      ]
    }
  ]
}
```

### Netlify
Add a `netlify.toml` at the repo root:
```toml
[build]
  command = "npm run build"
  publish = "apps/web/dist"

[[headers]]
  for = "/*"
  [headers.values]
    Cross-Origin-Opener-Policy = "same-origin"
    Cross-Origin-Embedder-Policy = "require-corp"
```

---

## Option 3: VPS with Caddy or Nginx

### Caddy (Automatic HTTPS)
```caddyfile
sim.example.com {
    root * /var/www/lioslab/dist
    encode gzip zstd
    header {
        Cross-Origin-Opener-Policy "same-origin"
        Cross-Origin-Embedder-Policy "require-corp"
    }
    file_server
}
```

### Nginx
Use [docker/nginx.conf](../docker/nginx.conf) directly (pointing `root` to your `apps/web/dist` path) and wrap with Certbot / TLS.

---

## Option 4: Optional 32-Bit In-Browser C++ Compilers

Out of the box, a self-hosted build already supports:
- **Arduino AVR C++** (Uno, Nano, Mega) via the built-in AVR-GCC WASM compiler
- **MicroPython + LVGL 9.4** (ESP32, ESP32-C3, ESP32-S3, Pico, Pico W, CYD, M5Stack, XIAO, etc.)
- **Loading prebuilt firmware** (`.bin`, `.uf2`, `.hex`, `.elf`, `.img`) for all 31 boards

To also enable **in-browser C++ compilation for 32-bit boards** (ESP32, ESP32-C3, ESP32-S3, Pico, STM32 Blue Pill) without a backend compiler server, download our prebuilt PlatformIO SquashFS images from the [`pio-v1` GitHub Release](https://github.com/liostech/lioslab/releases/tag/pio-v1) in one command:

```sh
sh scripts/download-pio.sh esp32 pico        # or: sh scripts/download-pio.sh all
```

Or pass `-e PIO_BOARDS="esp32,pico"` (or `"all"`) to the Docker container to download them automatically into a persistent volume.

To rebuild the SquashFS images yourself from scratch on a Linux/macOS machine with Docker:

```sh
node --experimental-strip-types scripts/build-pio.mjs esp32
node --experimental-strip-types scripts/build-pio.mjs esp32c3
node --experimental-strip-types scripts/build-pio.mjs esp32s3
node --experimental-strip-types scripts/build-pio.mjs pico
node --experimental-strip-types scripts/build-pio.mjs bluepill
```

This writes `*.squashfs` + `*.json` into `apps/web/public/pio/`. Serve that folder at `/pio/` (with HTTP `Range` enabled), or include it in `apps/web/dist/pio/` by building with:

```sh
LIOSLAB_PIO=1 npm run build
```

> **Tip:** Because SquashFS images are 220–640 MB each, hosting `/pio/` on an object store (Cloudflare R2, S3, MinIO) or Nginx with `Accept-Ranges: bytes` lets the browser stream only the 22–57 MB needed for a sketch on demand and cache it locally in `compilers-sw.js`.

---

## Option 5: Local Workstation Mode (`arduino-cli` + Real Network Bridge)

Running the Vite dev server locally on your own machine unlocks two extra local-only features:

```sh
npm install
npm run dev
```

- **Local `arduino-cli` compilation** for any installed core (Uno, Mega, Pico, Blue Pill, ESP32/C3/S3) via `/api/compile` (restricted strictly to `localhost`).
- **Real TCP/UDP internet bridge** for emulated Wi-Fi boards when enabled in the Network tab.

---

## AGPL-3.0 Self-Hosting Note

Under [GNU AGPL-3.0](../LICENSE), you are free to self-host Lioslab — including commercially. If you **modify** Lioslab and run it as a network service for external users, you must provide those users access to the corresponding source code of your modifications (or obtain a Commercial License from Liostech).
