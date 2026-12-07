import assert from "node:assert/strict";
import test from "node:test";
import { CrashWatcher, parseCrashDump, redactSecrets } from "../src/crash-reporter.ts";

const SAMPLE_ESP32S3_PANIC = `
=== Lioslab Weather Sender boot ===
Guru Meditation Error: Core  1 panic'ed (IllegalInstruction). Exception was unhandled.
Memory dump at 0x420991b8: 13108021 80780a94 d2980310
Core  1 register dump:
PC      : 0x420991bc  PS      : 0x00060930  A0      : 0x82098da1  A1      : 0x3fcebc00
A14     : 0x00000000  A15     : 0x0000abab  SAR     : 0x00000014  EXCCAUSE: 0x00000000
EXCVADDR: 0x00000000  LBEG    : 0x400570e8  LEND    : 0x400570f3  LCOUNT  : 0x00000000

Backtrace: 0x420991b9:0x3fcebc00 0x42098d9e:0x3fcebc20 0x42099073:0x3fcebc40
`;

test("crash-reporter: parses ESP32-S3 Guru Meditation Error with PC, memory dump, and backtrace", () => {
  const parsed = parseCrashDump(SAMPLE_ESP32S3_PANIC);
  assert.ok(parsed);
  assert.equal(parsed.kind, "guru_meditation");
  assert.equal(parsed.core, 1);
  assert.equal(parsed.reason, "IllegalInstruction");
  assert.equal(parsed.pc, "0x420991bc");
  assert.equal(parsed.exccause, "0x00000000");
  assert.equal(parsed.memoryDump, "0x420991b8: 13108021 80780a94 d2980310");
  assert.match(parsed.backtrace ?? "", /^0x420991b9:0x3fcebc00/);
});

test("crash-reporter: redacts bearer tokens and API keys from serial output", () => {
  const dirty = "Authorization: Bearer supersecret123\nGET /v1?api_key=abc999&x=1\nkey=sk-1234567890abcdef";
  const clean = redactSecrets(dirty);
  assert.ok(!clean.includes("supersecret123"));
  assert.ok(!clean.includes("abc999"));
  assert.ok(!clean.includes("sk-1234567890abcdef"));
});

test("crash-reporter: auto-reports once per unique crash fingerprint and ignores post-panic checksum noise", async () => {
  const posted: Array<Record<string, unknown>> = [];
  const reported: string[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return new Response(JSON.stringify({ ok: true, id: "cr_deadbeef", duplicate: false }), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  };

  const watcher = new CrashWatcher({
    collectDelayMs: 25,
    fetchImpl: fakeFetch,
    getContext: () => ({
      board: "esp32s3",
      multiBoard: true,
      framework: "arduino",
      parts: ["button", "ssd1306"],
      libraries: ["Adafruit GFX Library", "Adafruit SSD1306"],
    }),
    onReported: (_report, id) => reported.push(id),
  });

  const enc = new TextEncoder();
  watcher.feedUart("board", enc.encode(SAMPLE_ESP32S3_PANIC));
  await new Promise((r) => setTimeout(r, 60));

  // Secondary checksum failure immediately after panic + identical boot-loop panic must NOT trigger duplicate POSTs.
  watcher.feedUart("board", enc.encode("Checksum failure. Calculated 0x45 stored 0x40\n"));
  watcher.feedUart("board", enc.encode(SAMPLE_ESP32S3_PANIC));
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(posted.length, 1);
  assert.equal(posted[0].board, "esp32s3");
  assert.equal(posted[0].reason, "IllegalInstruction");
  assert.equal(posted[0].pc, "0x420991bc");
  assert.deepEqual(reported, ["cr_deadbeef"]);
});
