# Contributing to Lioslab

Thank you for your interest in contributing to **Lioslab** (`https://github.com/liostech/lioslab`)!  
Whether you are adding a new sensor, modeling a new board, fixing a CPU/peripheral bug, or improving the workbench UI, this guide explains how the repository works and how to verify your changes.

---

## Development Setup

### Prerequisites
- **Node.js 22+** (uses native `--experimental-strip-types` for fast TypeScript tests)
- **Rust toolchain** (only needed when modifying `crates/*`):
  ```sh
  rustup target add wasm32-unknown-unknown
  ```

### Run Locally
```sh
npm install
npm run dev
```
Open the URL printed by Vite. Prebuilt `.wasm` engines in `apps/web/public/engines/` work out of the box.

---

## Adding a New Component (Part)

1. Implement the part definition in `packages/sdk/src/library/` (`basic.ts`, `pixels.ts`, `sensors.ts`, `drivers.ts`, or `logic.ts`) using `PartApi` (documented in [docs/custom-parts-api.md](docs/custom-parts-api.md)).
2. Keep physical dimensions to scale: **10 SVG units = 2.54 mm (0.1 inch)**.
3. Add pin tooltips (`info`) for every visible pin.
4. Add Indonesian translations for the part name, description, settings, controls, and pin descriptions in `apps/web/src/lang/id-parts.ts` (enforced automatically by `apps/web/test/lang.test.ts`).
5. Add unit/functional tests in `packages/sdk/test/audit-matrix.test.ts` (and verify `packages/sdk/test/units.test.ts` passes).

---

## Adding a New Board

1. Draw to-scale top-down SVG board art in `packages/sdk/src/board-art.ts` (**10 units = 2.54 mm**). Reuse helpers like `strip()`, `usbC()`, `microUsb()`, `chip()`, `sot()`, `tact()`, `led()`, and `module()`.
2. Register the board in `packages/sdk/src/boards.ts` (and add a `ChipDef` in `packages/sdk/src/chips.ts` + pin roles in `packages/sdk/src/pin-info.ts` if introducing a new MCU).
3. Wire compiler/MicroPython/library/export metadata where applicable:
   - `packages/sdk/src/micropython.ts` (if MicroPython is supported)
   - `apps/web/src/avr/build.ts` or `apps/web/src/pio/client.ts`
   - `apps/web/src/libraries/client.ts` & `apps/web/src/project-zip.ts`
   - `packages/sdk/src/deploy/index.ts` (if WebSerial/WebUSB flashing is supported)
4. Add Indonesian pin-role translations in `apps/web/src/lang/id-parts.ts` if introducing new phrases.
5. Update `packages/sdk/test/audit-matrix.test.ts` and run the verification suite below.

---

## Modifying Rust CPU or SoC Crates

- All crates under `crates/` must remain **zero external dependencies** (standard/core Rust only) so the compiled `.wasm` modules stay tiny and fast.
- After editing any Rust crate, rebuild the WASM engines:
  ```sh
  npm run build:wasm
  ```
- Add unit tests in the crate (`cargo test --release -p <crate>`) and, for CPU ISA changes, run the QEMU parity tests (`cargo test --release`).

---

## Verification Checklist (Before Opening a PR)

Run these checks locally and ensure they all pass:

```sh
# 1. Rust CPU/SoC tests (if crates/ changed)
cargo test --release

# 2. TypeScript typecheck across workspaces
npm run typecheck

# 3. Core SDK, parts, boards, fuzz, deploy & i18n tests
node --experimental-strip-types --test \
  packages/sdk/test/units.test.ts \
  packages/sdk/test/audit-matrix.test.ts \
  packages/sdk/test/deploy.test.ts \
  packages/sdk/test/robust.test.ts \
  apps/web/test/lang.test.ts

# 4. Production web build
npm run build
```

---

## Licensing & Contributor Agreement

By submitting a pull request to `liostech/lioslab`, you agree that your contributions may be distributed under Lioslab's dual-licensing model ([GNU AGPL-3.0](LICENSE) and Commercial License offered by Liostech).
