const compiler = Function;

/** A part's source as a function. `import()` would reach the network, and cannot be taken away. */
export function compile(logic: string): (part: unknown) => void {
  if (/\bimport\s*[(./<-]/.test(logic)) throw new Error("import is not available to parts");
  return compiler("part", `"use strict";\n${logic}`) as (part: unknown) => void;
}

/** Custom parts run in workers. They need no network or storage, so take it away. */
export function lockDown(scope: object): void {
  for (const name of [
    "fetch", "XMLHttpRequest", "WebSocket", "WebTransport", "EventSource", "importScripts", "indexedDB", "caches",
    "Worker", "BroadcastChannel", "Notification", "navigator", "postMessage", "close",
  ]) {
    try {
      Object.defineProperty(scope, name, { value: undefined, configurable: false, writable: false });
    } catch {
      // Not configurable in this browser.
    }
  }
  // Nor may code be made out of text, which could hold an import.
  for (const f of [() => {}, async () => {}, function* () {}, async function* () {}]) {
    Object.defineProperty(Object.getPrototypeOf(f), "constructor", { value: undefined, configurable: false, writable: false });
  }
  const { setTimeout: later, setInterval: often } = globalThis;
  const real = (f: unknown) => {
    if (typeof f !== "function") throw new TypeError("a function is needed");
  };
  for (const [name, value] of Object.entries({
    eval: undefined, Function: undefined,
    setTimeout: (f: () => void, ms?: number) => (real(f), later(f, ms)),
    setInterval: (f: () => void, ms?: number) => (real(f), often(f, ms)),
  })) Object.defineProperty(scope, name, { value, configurable: false, writable: false });
}
