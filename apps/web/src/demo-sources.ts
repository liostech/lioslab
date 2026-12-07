// Exact Arduino source sketches corresponding to the prebuilt binaries in apps/web/public/demos/.
// Keeping these synced ensures picking an Example updates BOTH the running firmware and the editor code.

import bleIno from "../../../firmware/arduino/ble/ble.ino?raw";
import blescanIno from "../../../firmware/arduino/blescan/blescan.ino?raw";
import blinkIno from "../../../firmware/arduino/blink/blink.ino?raw";
import partsIno from "../../../firmware/arduino/parts/parts.ino?raw";
import selftestIno from "../../../firmware/arduino/selftest/selftest.ino?raw";
import wifiIno from "../../../firmware/arduino/wifi/wifi.ino?raw";

const BY_PREFIX: [string, string][] = [
  ["blescan-", blescanIno],
  ["ble-", bleIno],
  ["blink-", blinkIno],
  ["parts-", partsIno],
  ["selftest-", selftestIno],
  ["wifi-", wifiIno],
];

/** Return the Arduino sketch source for a prebuilt demo file, or null for bare-metal/Linux images. */
export function demoSourceFor(file: string): string | null {
  if (file.endsWith(".img") || file.startsWith("isa-")) return null;
  for (const [prefix, src] of BY_PREFIX) {
    if (file.startsWith(prefix)) return src;
  }
  return null;
}
