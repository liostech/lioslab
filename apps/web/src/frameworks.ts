// Board framework registry & export targets (DOM-independent for Node tests).

import { MICROPYTHON_RUNTIMES, PYTHON_TEMPLATES } from "@lioslab/sdk";

export type FrameworkId = "arduino" | "micropython";
export type ExportTarget = "platformio" | "arduino" | "micropython" | "espidf";

export interface FrameworkOption {
  id: FrameworkId;
  label: string;
  entryFile: string;
}

export interface ExportTargetOption {
  id: ExportTarget;
  label: string;
  summary: string;
}

/** Whether a board supports MicroPython (either bundled runtime or template/UF2). */
export function supportsMicroPython(board: string): boolean {
  return Object.hasOwn(MICROPYTHON_RUNTIMES, board) || Object.hasOwn(PYTHON_TEMPLATES, board);
}

/** Whether a board belongs to the ESP32 family (supports ESP-IDF export). */
export function isEsp32Board(board: string): boolean {
  return /(?:^esp32|esp32|m5stack)/i.test(board);
}

/** Frameworks supported by a board in the editor selector. */
export function frameworksForBoard(board: string): FrameworkOption[] {
  if (board === "none" || board === "rpi3") return [];
  const list: FrameworkOption[] = [
    { id: "arduino", label: "Arduino", entryFile: "sketch.ino" },
  ];
  if (supportsMicroPython(board)) {
    list.push({ id: "micropython", label: "MicroPython", entryFile: "main.py" });
  }
  return list;
}

/** Available ZIP export targets tailored to the board and current code mode. */
export function exportTargetsForBoard(board: string, isPython: boolean): ExportTargetOption[] {
  const list: ExportTargetOption[] = [];
  if (isPython) {
    list.push({ id: "micropython", label: "MicroPython", summary: "main.py, modules, lib/, libraries.txt" });
    list.push({ id: "platformio", label: "PlatformIO", summary: "platformio.ini, src/, include/, lib_deps" });
    list.push({ id: "arduino", label: "Arduino IDE", summary: ".ino sketch folder, headers, libraries.txt" });
  } else {
    list.push({ id: "platformio", label: "PlatformIO", summary: "platformio.ini, src/, include/, lib_deps" });
    list.push({ id: "arduino", label: "Arduino IDE", summary: ".ino sketch folder, headers, libraries.txt" });
    if (supportsMicroPython(board)) {
      list.push({ id: "micropython", label: "MicroPython", summary: "main.py, modules, lib/, libraries.txt" });
    }
  }
  if (isEsp32Board(board)) {
    list.push({ id: "espidf", label: "ESP-IDF", summary: "CMakeLists.txt, main/, sdkconfig.defaults" });
  }
  return list;
}
