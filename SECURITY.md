# Security Policy

## Scope

Lioslab runs emulated microcontroller firmware inside WebAssembly linear memory and executes user-authored custom JavaScript parts inside restricted Web Workers. We take security issues seriously, especially:

- Escapes from the WebAssembly emulator or custom-part worker sandbox
- Cross-site scripting (XSS) via SVG part definitions, project JSON import, or shared diagrams
- Path traversal or command injection in local dev/CLI tooling (`lio-cli`, `scripts/*`)
- Secret exposure in serialized projects or diagnostic logs

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, use **GitHub Private Vulnerability Reporting** on this repository (`https://github.com/liostech/lioslab/security/advisories/new`) or contact the maintainers privately via [lioslab.dev](https://lioslab.dev).

Please include:
- A clear description of the vulnerability and its impact
- Minimal reproduction steps (or a sample project JSON / firmware snippet)
- Affected component (`crates/*`, `packages/sdk`, `apps/web`, etc.)

We aim to acknowledge reports within **72 hours** and coordinate a fix before public disclosure.
