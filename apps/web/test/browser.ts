// Just enough of a driver for a headless Chrome, so that tests need no packages.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** `CHROME`, an installed Chrome, or one Playwright downloaded. */
export function findChrome(): string | null {
  const cache = [join(homedir(), "Library/Caches/ms-playwright"), join(homedir(), ".cache/ms-playwright")].filter(existsSync);
  const fetched = cache.flatMap((c) => readdirSync(c).filter((d) => d.startsWith("chromium")).sort().reverse().flatMap((d) =>
    readdirSync(join(c, d)).flatMap((e) => ["chrome-headless-shell", "chrome", "headless_shell", "Chromium.app/Contents/MacOS/Chromium", "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"].map((f) => join(c, d, e, f)))));
  return [
    process.env.CHROME ?? "",
    ...fetched,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  ].find((p) => p && existsSync(p)) ?? null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Page {
  /** Exceptions and errors the page reported. */
  readonly problems: string[] = [];
  close: () => Promise<void> = async () => {};
  private readonly socket: WebSocket;
  private id = 0;
  private readonly waiting = new Map<number, (m: { result?: Record<string, unknown>; error?: { message: string } }) => void>();

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id) return this.waiting.get(m.id)?.(m);
      if (m.method === "Runtime.exceptionThrown") this.problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
      if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") this.problems.push(m.params.args.map((a: { value?: unknown; description?: string }) => a.value ?? a.description).join(" "));
      if (m.method === "Page.javascriptDialogOpening") void this.send("Page.handleJavaScriptDialog", { accept: true });
    };
  }

  static async open(chrome: string, url: string): Promise<Page> {
    const dir = mkdtempSync(join(tmpdir(), "lioslab-chrome-"));
    const p = spawn(chrome, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--use-mock-keychain", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
    const gone = new Promise<void>((r) => p.once("exit", () => r()));
    const port = await new Promise<string>((done, fail) => {
      let text = "";
      p.once("exit", () => fail(new Error(`Chrome did not start: ${text}`)));
      p.stderr.on("data", (d) => {
        text += d;
        const m = /ws:\/\/[^/]*:(\d+)/.exec(text);
        if (m) done(m[1]);
      });
    });
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const socket = new WebSocket(targets.find((t) => t.type === "page")!.webSocketDebuggerUrl);
    await new Promise((r) => (socket.onopen = r));
    const page = new Page(socket);
    page.close = async () => {
      socket.close();
      p.kill();
      await gone;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    };
    await page.send("Runtime.enable");
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false });
    await page.send("Page.navigate", { url });
    return page;
  }

  async send(method: string, params: object = {}): Promise<Record<string, unknown>> {
    const id = ++this.id;
    const m = await new Promise<{ result?: Record<string, unknown>; error?: { message: string } }>((r) => {
      this.waiting.set(id, r);
      this.socket.send(JSON.stringify({ id, method, params }));
    });
    this.waiting.delete(id);
    if (m.error) throw new Error(`${method}: ${m.error.message}`);
    return m.result ?? {};
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const r = (await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })) as { result: { value: T }; exceptionDetails?: { exception?: { description?: string } } };
    if (r.exceptionDetails) throw new Error(`${expression.slice(0, 80)}: ${r.exceptionDetails.exception?.description}`);
    return r.result.value;
  }

  /** Until the expression is true. */
  async until(expression: string, ms = 20_000): Promise<void> {
    const end = Date.now() + ms;
    for (;;) {
      if (await this.eval(`!!(${expression})`).catch(() => false)) return;
      if (Date.now() > end) throw new Error(`timed out: ${expression}`);
      await sleep(50);
    }
  }

  /** Click the middle of an element, given as an expression, with the mouse. */
  async click(element: string): Promise<void> {
    const at = await this.eval<{ x: number; y: number }>(`(() => { const e = (${element}); e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, ...at, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 });
    }
    await sleep(100);
  }
}
