// Reports of the Pi's USB keyboard and mouse, from what a page hears of keys.

/** Where reports go: `Engine.uartReceive` and `Board.uartWrite` take these next to UART numbers. */
export const KEYBOARD = 16;
export const MOUSE = 17;

const USAGES = new Map<string, number>();
const row = (first: number, codes: string) => codes.split(" ").forEach((c, i) => USAGES.set(c, first + i));
row(0x04, [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((c) => `Key${c}`).join(" "));
row(0x1e, "Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0");
row(0x28, "Enter Escape Backspace Tab Space Minus Equal BracketLeft BracketRight Backslash IntlHash Semicolon Quote Backquote Comma Period Slash CapsLock");
row(0x3a, "F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12 PrintScreen ScrollLock Pause Insert Home PageUp Delete End PageDown ArrowRight ArrowLeft ArrowDown ArrowUp NumLock");
row(0x54, "NumpadDivide NumpadMultiply NumpadSubtract NumpadAdd NumpadEnter Numpad1 Numpad2 Numpad3 Numpad4 Numpad5 Numpad6 Numpad7 Numpad8 Numpad9 Numpad0 NumpadDecimal IntlBackslash ContextMenu");
row(0xe0, "ControlLeft ShiftLeft AltLeft MetaLeft ControlRight ShiftRight AltRight MetaRight");

/** Keys that are down, by the `code` of keyboard events. */
export class Keys {
  private readonly down = new Set<number>();

  /** The report after a change, or null if it changes nothing. */
  set(code: string, down: boolean): Uint8Array | null {
    const u = USAGES.get(code);
    if (u === undefined || this.down.has(u) === down) return null;
    if (down) this.down.add(u);
    else this.down.delete(u);
    return this.report();
  }

  /** Lets go of everything. */
  clear(): Uint8Array | null {
    if (!this.down.size) return null;
    this.down.clear();
    return this.report();
  }

  private report(): Uint8Array {
    const r = new Uint8Array(8);
    let n = 2;
    for (const u of this.down) {
      if (u >= 0xe0) r[0] |= 1 << (u - 0xe0);
      else if (n < 8) r[n++] = u;
    }
    return r;
  }
}

/** Reports of a mouse that moved; long ways take several. `buttons` is that of mouse events. */
export function mouseReports(buttons: number, dx: number, dy: number, wheel = 0): Uint8Array {
  const out: number[] = [];
  const take = (v: number) => Math.max(-127, Math.min(127, Math.trunc(v)));
  do {
    const [x, y, w] = [take(dx), take(dy), take(wheel)];
    out.push(buttons & 7, x & 255, y & 255, w & 255);
    dx = Math.trunc(dx - x);
    dy = Math.trunc(dy - y);
    wheel = Math.trunc(wheel - w);
  } while (dx || dy || wheel);
  return Uint8Array.from(out);
}
