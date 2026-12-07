## Summary
<!-- Briefly describe what this PR adds or fixes. -->

## Type of Change
- [ ] New component (part) or board
- [ ] CPU / SoC emulator fix or peripheral
- [ ] Workbench UI / UX improvement
- [ ] Documentation / tests

## Verification Checklist
- [ ] `cargo test --release` passes (if `crates/` modified, and `npm run build:wasm` regenerated)
- [ ] `npm run typecheck` passes
- [ ] `packages/sdk/test/units.test.ts` & `packages/sdk/test/audit-matrix.test.ts` pass
- [ ] `apps/web/test/lang.test.ts` passes (Indonesian translations added for any new UI/part/pin text)
- [ ] `npm run build` passes
