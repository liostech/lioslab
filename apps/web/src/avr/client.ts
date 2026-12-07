import type { BuildResult, LibraryInfo } from "./build.ts";
import type { Reply, Request } from "./protocol.ts";
import type { SourceFile } from "./sketch.ts";

/** The compiler in its worker. */
export class AvrClient {
  private readonly assets: string;
  private worker: Worker | null = null;
  private next = 1;
  private readonly waiting = new Map<number, { done(r: Reply): void; fail(e: Error): void; step(what: string): void }>();

  constructor(assets: string) {
    this.assets = assets;
  }

  private ask(m: { t: "libraries" } | { t: "build"; board: string; files: SourceFile[]; extra: LibraryInfo[] }, step: (what: string) => void = () => {}): Promise<Reply> {
    if (!this.worker) {
      const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
      w.onmessage = (ev: MessageEvent<Reply>) => {
        const r = ev.data;
        const who = this.waiting.get(r.id);
        if (!who) return;
        if (r.t === "step") return who.step(r.what);
        this.waiting.delete(r.id);
        if (r.t === "failed") who.fail(new Error(r.message));
        else who.done(r);
      };
      w.onerror = (ev) => this.stop(ev.message || "the compiler could not be started");
      this.worker = w;
    }
    const id = this.next++;
    return new Promise((done, fail) => {
      this.waiting.set(id, { done, fail, step });
      this.worker!.postMessage({ ...m, id, assets: this.assets } satisfies Request);
    });
  }

  async build(board: string, files: SourceFile[], extra: LibraryInfo[], step: (what: string) => void): Promise<BuildResult> {
    const r = await this.ask({ t: "build", board, files, extra }, step);
    if (r.t !== "done") throw new Error("the compiler gave no answer");
    return r.result;
  }

  async libraries(): Promise<LibraryInfo[]> {
    const r = await this.ask({ t: "libraries" });
    return r.t === "libraries" ? r.list : [];
  }

  /** Give up what it is doing. */
  stop(why = "Stopped."): void {
    this.worker?.terminate();
    this.worker = null;
    for (const w of this.waiting.values()) w.fail(new Error(why));
    this.waiting.clear();
  }
}
