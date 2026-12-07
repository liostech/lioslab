// The icons of buttons. They are drawn beside the text, which changes as it did before.

import { inside, type Icon } from "../../../packages/ui/src/lucide.ts";

const SAYS: [RegExp, Icon][] = ([
  ["Run|Compile and run|Go$", "play"], ["Pause", "pause"], ["Stop", "stop"], ["Step", "step"], ["Back", "rewind"], ["Reset|Restart", "retry"], ["Load firmware", "upload"], ["Write|Choose", "usb"], ["SD card", "save"], ["Undo", "undo"], ["Redo", "redo"], ["New|Add", "plus"], ["Open|Import", "folder"], ["Save", "save"], ["Share", "link"], ["Export", "down2"],
  ["Fit", "fit"], ["Rotate", "turn"], ["Edit", "edit"], ["Copy", "copy"], ["Take apart", "hammer"], ["Remove|Delete|Clear", "trash"], ["Close|Cancel", "x"], ["Send", "send"], ["Read", "down2"], ["Pair", "link"], ["Disconnect", "unplug"], ["Connect", "plug"], ["Libraries", "book"], ["Re-indent", "align"], ["Follow", "next"], ["Include", "check"], ["Install|Update", "down2"],
] as [string, Icon][]).map(([t, i]) => [new RegExp(`^(?:${t})`), i]);

export function setIcon(b: HTMLElement, n: Icon): void {
  b.dataset.icon = n;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inside(n)}</svg>`;
  b.style.setProperty("--icon", `url("data:image/svg+xml,${encodeURIComponent(svg)}")`);
}

/** The icon a button's words call for, if any. */
export function decorate(b: HTMLElement): void {
  if (b.getAttribute("role") === "tab" || /problem|press/.test(b.className)) return;
  const own = b.dataset.icon as Icon | undefined;
  const n = own ?? (b.childElementCount ? undefined : SAYS.find(([t]) => t.test(b.textContent ?? ""))?.[1]);
  if (n) setIcon(b, n);
}
