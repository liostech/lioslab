// The files of a sketch: what they may be called and how they are kept.

import type { SourceFile } from "./avr/sketch.ts";

export type { SourceFile };

export const MAIN = "sketch.ino";
export const README_FILE = "README.md";
export const SCENE_FILE = "scene.tsx";
export const DIAGRAM_FILE = "diagram.lioslab.json";
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,39}$/;
const FILE_LEAF = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,59}\.(?:ino|h|hpp|c|cpp|S|py|md)$/;
const MAX_DEPTH = 5;
const MAX_FILES = 50;
const MAX_SIZE = 500_000;

/** Whether a file belongs to the currently selected framework (shared docs/manifests are always shown). */
export function isFileVisibleForMode(name: string, mode: "cpp" | "py"): boolean {
  const low = name.toLowerCase();
  if (low === "libraries.txt" || low === DIAGRAM_FILE || low === SCENE_FILE || low.endsWith(".md")) return true;
  if (mode === "py") return low.endsWith(".py");
  return !low.endsWith(".py");
}

/** Normalize a relative path (`/` separators, trimmed). */
export function normalizePath(raw: string): string {
  return raw.trim().replace(/\\+/g, "/").replace(/^\/+|\/+$/g, "");
}

/** Validate a relative folder path (e.g. `include` or `src/drivers`), or return an error message. */
export function folderProblem(raw: string): string | null {
  const clean = normalizePath(raw);
  if (!clean) return "Enter a folder name using letters, digits, - and _.";
  const parts = clean.split("/");
  if (parts.length > MAX_DEPTH - 1 || parts.some((p) => !SEGMENT.test(p))) {
    return "Use letters, digits, - and _ for folder names (e.g. include or src/drivers).";
  }
  return null;
}

/** Why a file cannot be called so, or null. Supports nested paths like `include/config.h`, `README.md`, and `libraries.txt`. */
export function nameProblem(name: string, others: string[]): string | null {
  if (!name || name.startsWith("/") || name.endsWith("/") || name.includes("\\") || name.includes("//")) {
    return "Use letters, digits, - and _, and end in .ino, .h, .hpp, .c, .cpp, .S, .py, .md, or name it libraries.txt.";
  }
  const parts = name.split("/");
  const leaf = parts[parts.length - 1];
  const dirs = parts.slice(0, -1);
  const validLeaf = leaf === "libraries.txt" ? dirs.length === 0 : FILE_LEAF.test(leaf);
  if (!validLeaf || parts.length > MAX_DEPTH || dirs.some((d) => !SEGMENT.test(d))) {
    return "Use letters, digits, - and _, and end in .ino, .h, .hpp, .c, .cpp, .S, .py, .md, or name it libraries.txt.";
  }
  if (others.some((o) => o.toLowerCase() === name.toLowerCase())) return `There already is a file called ${name}.`;
  return null;
}

export interface FileTreeFolder {
  kind: "folder";
  name: string;
  path: string;
  children: FileTreeNode[];
}

export interface FileTreeFile {
  kind: "file";
  name: string;
  path: string;
  index: number;
}

export type FileTreeNode = FileTreeFolder | FileTreeFile;

/** Build a VS Code-style sorted file tree (folders first, entry file first, then alphabetical). */
export function buildFileTree(
  files: readonly { name: string; index?: number }[],
  extraFolders: readonly string[] = [],
): FileTreeNode[] {
  const root: FileTreeFolder = { kind: "folder", name: "", path: "", children: [] };
  const ensureFolder = (dirPath: string): FileTreeFolder => {
    const clean = normalizePath(dirPath);
    if (!clean) return root;
    let cur = root;
    let acc = "";
    for (const seg of clean.split("/")) {
      acc = acc ? `${acc}/${seg}` : seg;
      let next = cur.children.find((c): c is FileTreeFolder => c.kind === "folder" && c.name.toLowerCase() === seg.toLowerCase());
      if (!next) {
        next = { kind: "folder", name: seg, path: acc, children: [] };
        cur.children.push(next);
      }
      cur = next;
    }
    return cur;
  };

  for (const folder of extraFolders) ensureFolder(folder);
  for (const [pos, file] of files.entries()) {
    const parts = file.name.split("/");
    const leaf = parts[parts.length - 1];
    const dir = parts.slice(0, -1).join("/");
    const parent = ensureFolder(dir);
    parent.children.push({ kind: "file", name: leaf, path: file.name, index: file.index ?? pos });
  }

  const sortNodes = (nodes: FileTreeNode[], isRoot: boolean): void => {
    const weight = (n: FileTreeNode): number => {
      if (n.kind === "folder") return 0;
      if (!isRoot) return 2;
      const low = n.name.toLowerCase();
      if (low.endsWith(".ino") || low === "main.py") return 1;
      if (low === SCENE_FILE) return 2.5;
      if (low === "libraries.txt") return 3;
      if (low === "readme.md") return 4;
      if (low === DIAGRAM_FILE) return 5;
      return 2;
    };
    nodes.sort((a, b) => {
      const wa = weight(a);
      const wb = weight(b);
      if (wa !== wb) return wa - wb;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    for (const n of nodes) if (n.kind === "folder") sortNodes(n.children, false);
  };
  sortNodes(root.children, true);
  return root.children;
}

/** Files from a project file or from storage; throws at what cannot be a sketch. */
export function parseFiles(value: unknown): SourceFile[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_FILES) throw new Error("the sketch's files are damaged");
  const out: SourceFile[] = [];
  let size = 0;
  for (const f of value as SourceFile[]) {
    if (!f || typeof f.name !== "string" || typeof f.text !== "string" || nameProblem(f.name, out.map((o) => o.name))) throw new Error("the sketch's files are damaged");
    size += f.text.length;
    out.push({ name: f.name, text: f.text.replace(/\r\n?/g, "\n") });
  }
  if (size > MAX_SIZE) throw new Error("the sketch is too large");
  if (!out[0].name.endsWith(".ino") && !out[0].name.endsWith(".py")) throw new Error("the sketch's first file must be an .ino or .py file");
  return out;
}

export const BLINK = `#ifndef LED_BUILTIN
#define LED_BUILTIN 2 // fallback LED pin
#endif

void setup() {
  Serial.begin(115200);
  pinMode(LED_BUILTIN, OUTPUT);
}

void loop() {
  digitalWrite(LED_BUILTIN, HIGH);
  delay(500);
  digitalWrite(LED_BUILTIN, LOW);
  delay(500);
  Serial.println("tick");
}
`;

const CYD_STARTER = `// ESP32 Cheap Yellow Display (ESP32-2432S028R) Starter Sketch
// ILI9341 TFT (HSPI): MOSI=13, MISO=12, SCK=14, CS=15, DC=2, BL=21
// XPT2046 Touch: CLK=25, CS=33, DIN=32, DO=39, IRQ=36
// Active-LOW RGB: R=4, G=16, B=17 | LDR: IO34 | Speaker: IO26 | SD: CS=5
#include <SPI.h>

static SPIClass tftSpi(HSPI);

static void tftCmd(uint8_t c, const uint8_t *d = nullptr, size_t n = 0) {
  digitalWrite(15, LOW);
  digitalWrite(2, LOW);
  tftSpi.transfer(c);
  if (d && n) {
    digitalWrite(2, HIGH);
    for (size_t i = 0; i < n; i++) tftSpi.transfer(d[i]);
  }
  digitalWrite(15, HIGH);
}

static void fillRect(uint16_t x, uint16_t y, uint16_t w, uint16_t h, uint16_t c) {
  uint8_t ca[4] = { uint8_t(x >> 8), uint8_t(x), uint8_t((x + w - 1) >> 8), uint8_t(x + w - 1) };
  uint8_t ra[4] = { uint8_t(y >> 8), uint8_t(y), uint8_t((y + h - 1) >> 8), uint8_t(y + h - 1) };
  tftCmd(0x2A, ca, 4);
  tftCmd(0x2B, ra, 4);
  digitalWrite(15, LOW);
  digitalWrite(2, LOW);
  tftSpi.transfer(0x2C);
  digitalWrite(2, HIGH);
  uint8_t hi = c >> 8, lo = c & 0xFF;
  for (uint32_t i = 0; i < uint32_t(w) * h; i++) {
    tftSpi.transfer(hi);
    tftSpi.transfer(lo);
  }
  digitalWrite(15, HIGH);
}

static uint16_t touchRead(uint8_t cmd) {
  digitalWrite(33, LOW);
  uint32_t tx = uint32_t(cmd) << 16, rx = 0;
  for (int i = 23; i >= 0; i--) {
    digitalWrite(32, (tx >> i) & 1);
    digitalWrite(25, HIGH);
    rx = (rx << 1) | digitalRead(39);
    digitalWrite(25, LOW);
  }
  digitalWrite(33, HIGH);
  return (rx >> 3) & 0x0FFF;
}

void setup() {
  Serial.begin(115200);
  pinMode(4, OUTPUT); pinMode(16, OUTPUT); pinMode(17, OUTPUT);
  digitalWrite(4, HIGH); digitalWrite(16, HIGH); digitalWrite(17, LOW); // Blue ON (active-LOW)
  pinMode(15, OUTPUT); pinMode(2, OUTPUT); pinMode(21, OUTPUT);
  digitalWrite(15, HIGH); digitalWrite(21, HIGH); // Backlight ON
  pinMode(33, OUTPUT); pinMode(25, OUTPUT); pinMode(32, OUTPUT);
  pinMode(39, INPUT); pinMode(36, INPUT);
  digitalWrite(33, HIGH); digitalWrite(25, LOW);

  tftSpi.begin(14, 12, 13, 15);
  tftSpi.beginTransaction(SPISettings(20000000, MSBFIRST, SPI_MODE0));
  uint8_t pfmt = 0x55, mad = 0x28;
  tftCmd(0x01); delay(20);
  tftCmd(0x11);
  tftCmd(0x3A, &pfmt, 1);
  tftCmd(0x36, &mad, 1);
  tftCmd(0x29);

  fillRect(0, 0, 320, 240, 0x0843);
  fillRect(16, 16, 288, 44, 0xFD20);
  fillRect(24, 80, 120, 80, 0x051D);
  fillRect(176, 80, 120, 80, 0x07E0);
  tone(26, 880, 120);
  Serial.println("CYD 2.8 ready — tap screen!");
}

void loop() {
  if (digitalRead(36) == LOW) {
    uint16_t rx = touchRead(0xD0), ry = touchRead(0x90);
    digitalWrite(17, HIGH); digitalWrite(16, LOW); // Green on touch
    Serial.printf("TOUCH X=%u Y=%u LDR=%d\\n", rx, ry, analogRead(34));
    tone(26, 1200, 60);
    delay(150);
  } else {
    digitalWrite(16, HIGH); digitalWrite(17, LOW);
    delay(40);
  }
}
`;

export function starterSketch(board: string): string {
  return board === "esp32cyd" ? CYD_STARTER : BLINK;
}
