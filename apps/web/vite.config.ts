import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile, mkdir } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createSocket } from "node:dgram";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { MAIN, parseFiles, type SourceFile } from "./src/files.ts";

const FQBN: Record<string, string> = {
  uno: "arduino:avr:uno",
  mega: "arduino:avr:mega",
  pico: "rp2040:rp2040:rpipico",
  esp32: "esp32:esp32:esp32",
  esp32c3: "esp32:esp32:esp32c3:CDCOnBoot=default",
  esp32s3: "esp32:esp32:esp32s3:CDCOnBoot=default",
  bluepill: "STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8",
};

const install = (core: string, url: string) => `arduino-cli core install ${core} --additional-urls ${url}`;
const THIRD_PARTY: Record<string, string> = {
  pico: install("rp2040:rp2040", "https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json"),
  bluepill: install("STMicroelectronics:stm32", "https://github.com/stm32duino/BoardManagerFiles/raw/main/package_stmicroelectronics_index.json"),
};

/** Runs build tools and opens connections, so accept only this page on this machine. */
function trusted(req: IncomingMessage): boolean {
  const host = req.headers.host ?? "";
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const origin = req.headers.origin;
  return local && req.headers["x-lioslab"] === "1" && (!origin || origin === `http://${host}`);
}

interface Conn {
  write(d: Buffer): void;
  end(): void;
}

/** Carries connections and datagrams of an emulated board. Dev server only, and only if the person allows it on the page. */
function network(): Plugin {
  const conns = new Map<string, Conn>();
  let next = 1;
  return {
    name: "lioslab-net",
    configureServer(server) {
      server.middlewares.use("/api/net", (req, res) => {
        const url = new URL(req.url ?? "/", "http://x");
        const fail = (status: number) => {
          res.statusCode = status;
          res.end();
        };
        if (!trusted(req)) return fail(403);
        if (url.pathname === "/open") {
          const port = Number(url.searchParams.get("port"));
          const host = url.searchParams.get("host") ?? "";
          if (!host || !(port > 0 && port < 65536) || conns.size > 64) return fail(400);
          const id = String(next++);
          const open = () => {
            res.setHeader("x-conn", id);
            res.setHeader("content-type", "application/octet-stream");
            res.flushHeaders();
          };
          if (url.searchParams.get("udp")) {
            const u = createSocket("udp4");
            const close = () => {
              if (conns.delete(id)) u.close();
              res.end();
            };
            u.on("error", close);
            u.on("message", (m) => res.write(Buffer.concat([Buffer.from([m.length >> 8, m.length & 255]), m])));
            res.on("close", close);
            conns.set(id, { write: (d) => u.send(d), end: close });
            u.connect(port, host, () => conns.has(id) && open());
            return;
          }
          const s = connect({ host, port, timeout: 15_000 });
          conns.set(id, s);
          s.on("connect", () => {
            s.setTimeout(0);
            open();
            s.pipe(res);
          });
          s.on("timeout", () => s.destroy());
          s.on("error", () => (res.headersSent ? res.destroy() : fail(502)));
          s.on("close", () => {
            conns.delete(id);
            if (!res.headersSent) fail(502);
          });
          res.on("close", () => s.destroy());
          return;
        }
        const s = conns.get(url.searchParams.get("conn") ?? "");
        if (!s || req.method !== "POST") return fail(404);
        // A request is one datagram, so it is kept in one piece.
        const parts: Buffer[] = [];
        req.on("data", (d: Buffer) => parts.push(d));
        req.on("end", () => {
          if (url.pathname === "/end") s.end();
          else s.write(Buffer.concat(parts));
          fail(204);
        });
      });
    },
  };
}

/** Compiles sketches with the arduino-cli on this machine. Dev server only. */
export function compiler(): Plugin {
  return {
    name: "lioslab-compile",
    configureServer(server) {
      server.middlewares.use("/api/compile", (req, res) => {
        const reply = (status: number, body: object) => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(body));
        };
        if (req.method !== "POST" || !trusted(req)) {
          return reply(403, { error: "only available to the local lioslab page" });
        }
        let body = "";
        req.on("data", (d) => {
          body += d;
          if (body.length > 64 << 20) req.destroy();
        });
        req.on("end", async () => {
          let dir = "";
          try {
            const { board, files: raw, libraries } = JSON.parse(body) as { board: string; files: unknown; libraries?: unknown };
            const fqbn = Object.hasOwn(FQBN, board) ? FQBN[board] : undefined;
            if (!fqbn) return reply(400, { error: `no compiler set up for ${board}` });
            let sources: SourceFile[];
            try {
              sources = parseFiles(raw);
            } catch (err) {
              return reply(400, { error: err instanceof Error ? err.message : String(err) });
            }
            dir = await mkdtemp(join(await realpath(tmpdir()), "lioslab-"));
            const sketch = join(dir, "sketch");
            const out = join(dir, "out");
            await mkdir(sketch);
            // The first must be called like its folder.
            for (const [i, f] of sources.entries()) await writeFile(join(sketch, i ? f.name : MAIN), f.text, { flag: "wx" });
            const extra: string[] = [];
            for (const [i, l] of (Array.isArray(libraries) ? libraries : []).slice(0, 100).entries()) {
              const home = join(dir, "libraries", `own${i}`);
              for (const [name, data] of Object.entries((l as { files?: object }).files ?? {})) {
                if (!/^[\w.+ -]+(\/[\w.+ -]+)*$/.test(name) || name.split("/").some((p) => p === "." || p === "..") || !/\.(h|hpp|c|cpp|S|inc|tpp)$/.test(name)) return reply(400, { error: `cannot use a file named ${name}` });
                const to = join(home, "src", name);
                await mkdir(dirname(to), { recursive: true });
                await writeFile(to, Buffer.from(String(data), "base64"));
              }
              const word = (v: unknown) => String(v ?? "").replace(/[^\w.+ -]/g, "").slice(0, 60);
              const { name, version } = l as { name?: string; version?: string };
              await writeFile(join(home, "library.properties"), `name=${word(name) || `own${i}`}\nversion=${word(version) || "0.0.0"}\nauthor=-\nmaintainer=-\nsentence=-\nparagraph=-\ncategory=Other\nurl=-\narchitectures=*\n`);
              if (!i) extra.push("--libraries", join(dir, "libraries"));
            }
            if (board.startsWith("esp32")) {
              // The way to the emulated Bluetooth controller; see the file.
              const lib = new URL("../../firmware/lib/", import.meta.url);
              await writeFile(join(sketch, "lioslab_bt.c"), await readFile(new URL("lioslab_bt.c", lib)));
              extra.push("--build-property", `compiler.c.elf.extra_flags=${(await readFile(new URL("lioslab_bt.flags", lib), "utf8")).trim()}`);
            }
            const log = await new Promise<{ ok: boolean; text: string }>((done) => {
              execFile("arduino-cli", ["compile", "-b", fqbn, ...extra, "--output-dir", out, sketch], { timeout: 300_000, maxBuffer: 1 << 24 }, (err, stdout, stderr) =>
                done({ ok: !err, text: (stderr || stdout || String(err ?? "")).replaceAll(`${sketch}/`, "").replaceAll(sketch, "").replaceAll(dir, "") }),
              );
            });
            if (!log.ok) {
              const hint = /not installed|not found/.test(log.text) && THIRD_PARTY[board];
              return reply(200, { error: log.text + (hint ? `\nThis board's core is third-party. Install it with:\n${hint}` : "") });
            }
            const files = await readdir(out);
            const pick = [".merged.bin", ".uf2", ".ino.hex", ".ino.bin"].map((e) => files.find((f) => f.endsWith(e))).find(Boolean);
            if (!pick) return reply(200, { error: "the compiler made no firmware image" });
            reply(200, { image: (await readFile(join(out, pick))).toString("base64"), name: pick, log: log.text });
          } catch (err) {
            reply(500, { error: String(err) });
          } finally {
            if (dir) await rm(dir, { recursive: true, force: true });
          }
        });
      });
    },
  };
}

/** The ESP32 compiler's image is too large for most places a page is put; LIOSLAB_PIO=1 keeps it in the build. */
function withoutPio(): Plugin {
  let dir = "";
  return {
    name: "lioslab-pio",
    apply: "build",
    configResolved: (c) => void (dir = join(c.root, c.build.outDir, "pio")),
    closeBundle: async () => void (process.env.LIOSLAB_PIO || (await rm(dir, { recursive: true, force: true }))),
  };
}

// Lets the Linux that compiles for the ESP32 use more than one processor.
const headers = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };

export default defineConfig({
  base: "./",
  server: { headers },
  preview: { headers },
  optimizeDeps: { exclude: ["unkernel"] },
  plugins: [compiler(), network(), withoutPio()],
  worker: { format: "es" },
  build: { target: "es2022" },
});
