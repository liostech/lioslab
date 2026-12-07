// Runs the compiler off the page's thread.

import { AvrCompiler } from "./build.ts";
import type { Reply, Request } from "./protocol.ts";
import cc1plus from "./tools/cc1plus.mjs";
import as from "./tools/as.mjs";
import ld from "./tools/ld.mjs";
import objcopy from "./tools/objcopy.mjs";

let compiler: AvrCompiler | null = null;
/** One at a time. */
let last: Promise<void> = Promise.resolve();

self.onmessage = (ev: MessageEvent<Request>) => {
  const m = ev.data;
  const reply = (r: Reply) => self.postMessage(r);
  compiler ??= new AvrCompiler({
    async asset(path) {
      const res = await fetch(`${m.assets}avr/${path}`);
      if (!res.ok || (res.headers.get("content-type") ?? "").includes("html")) throw new Error(`cannot load avr/${path}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    tools: { cc1plus, as, ld, objcopy },
  });
  const c = compiler;
  last = last.then(async () => {
    try {
      if (m.t === "libraries") reply({ id: m.id, t: "libraries", list: await c.libraries() });
      else reply({ id: m.id, t: "done", result: await c.build(m.board, m.files, m.extra, (what) => reply({ id: m.id, t: "step", what })) });
    } catch (err) {
      reply({ id: m.id, t: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  });
};
