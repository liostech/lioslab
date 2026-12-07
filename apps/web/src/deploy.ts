// Writing the loaded firmware to a real board, over WebSerial or WebUSB.

import { deployMethod, deployParts, deploySerial, deployUsb, type ChipDef, type Port, type Usb } from "@lioslab/sdk";
import { t, tl } from "./lang.ts";
import { h } from "./svg.ts";

// TypeScript has no types for these.
interface WebSerialPort {
  readonly readable: ReadableStream<Uint8Array> | null;
  readonly writable: WritableStream<Uint8Array> | null;
  open(o: { baudRate: number; parity?: "none" | "even"; bufferSize?: number }): Promise<void>;
  close(): Promise<void>;
  setSignals(s: { dataTerminalReady: boolean; requestToSend: boolean }): Promise<void>;
  getInfo(): { usbVendorId?: number };
}
interface UsbEndpoint { endpointNumber: number; direction: "in" | "out" }
interface UsbDevice {
  configuration: { interfaces: { interfaceNumber: number; alternate: { interfaceClass: number; endpoints: UsbEndpoint[] } }[] } | null;
  open(): Promise<void>;
  close(): Promise<void>;
  selectConfiguration(n: number): Promise<void>;
  claimInterface(n: number): Promise<void>;
  transferIn(e: number, n: number): Promise<{ data?: DataView; status?: string }>;
  transferOut(e: number, d: Uint8Array): Promise<{ status?: string }>;
  controlTransferOut(s: { requestType: "vendor"; recipient: "interface"; request: number; value: number; index: number }): Promise<unknown>;
}
interface Nav {
  serial?: { requestPort(): Promise<WebSerialPort> };
  usb?: { requestDevice(o: { filters: object[] }): Promise<UsbDevice> };
}
const nav = navigator as unknown as Nav;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A port of the browser as the protocols want it. */
class Wire implements Port {
  private readonly port: WebSerialPort;
  private open = false;
  private got: Uint8Array[] = [];
  private wake: (() => void) | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private pump: Promise<void> = Promise.resolve();
  private last = { dtr: false, rts: false };
  private lost: Error | null = null;

  constructor(port: WebSerialPort) {
    this.port = port;
  }

  async baud(rate: number, parity: "none" | "even" = "none"): Promise<void> {
    const again = this.open;
    await this.close();
    await this.port.open({ baudRate: rate, parity, bufferSize: 65536 });
    this.open = true;
    this.lost = null;
    // Opening moves the lines, which may reset the board.
    if (again) await this.signals(this.last);
    this.pump = this.listen();
  }

  private async listen(): Promise<void> {
    while (this.open && this.port.readable) {
      const reader = (this.reader = this.port.readable.getReader());
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          this.got.push(value);
          this.wake?.();
        }
      } catch (err) {
        // Noise on the line (a chip that resets) ends one stream, not the port.
        if (!this.port.readable) this.lost = err instanceof Error ? err : new Error(String(err));
      } finally {
        reader.releaseLock();
      }
    }
    this.wake?.();
  }

  async write(data: Uint8Array): Promise<void> {
    if (!this.port.writable) throw this.lost ?? new Error("the port was closed");
    const w = this.port.writable.getWriter();
    try {
      await w.write(data);
    } finally {
      w.releaseLock();
    }
  }

  async read(ms: number): Promise<Uint8Array> {
    if (!this.got.length) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
    if (!this.got.length && this.lost) throw this.lost;
    const all = this.got.splice(0);
    const out = new Uint8Array(all.reduce((n, b) => n + b.length, 0));
    let at = 0;
    for (const b of all) {
      out.set(b, at);
      at += b.length;
    }
    return out;
  }

  async signals(s: { dtr: boolean; rts: boolean }): Promise<void> {
    this.last = s;
    await this.port.setSignals({ dataTerminalReady: s.dtr, requestToSend: s.rts });
  }

  sleep = sleep;

  async close(): Promise<void> {
    if (!this.open) return;
    this.open = false;
    await this.reader?.cancel().catch(() => {});
    await this.pump;
    await this.port.close().catch(() => {});
  }
}

async function openUsb(d: UsbDevice): Promise<Usb> {
  await d.open();
  if (!d.configuration) await d.selectConfiguration(1);
  const face = d.configuration!.interfaces.find((i) => i.alternate.interfaceClass === 255);
  if (!face) throw new Error("this board does not offer its flashing interface");
  await d.claimInterface(face.interfaceNumber);
  const ep = (dir: "in" | "out") => face.alternate.endpoints.find((e) => e.direction === dir)!.endpointNumber;
  return {
    async out(data) {
      const r = await d.transferOut(ep("out"), data);
      if (r.status === "stall") throw new Error("the board refused a command");
    },
    async in(n) {
      const r = await d.transferIn(ep("in"), Math.max(n, 64));
      if (r.status === "stall") throw new Error("the board refused a command");
      return r.data ? new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength) : new Uint8Array(0);
    },
    async reset() {
      await d.controlTransferOut({ requestType: "vendor", recipient: "interface", request: 0x41, value: 0, index: face.interfaceNumber });
    },
  };
}

export class DeployDialog {
  private readonly dialog = h("dialog", { className: "deploy" });
  private busy = false;

  constructor() {
    document.body.append(this.dialog);
    // Half a program on the board is worse than none.
    this.dialog.addEventListener("cancel", (e) => this.busy && e.preventDefault());
  }

  open(chip: ChipDef, board: string, assets: string, firmware: { name: string; bytes: Uint8Array }): void {
    const how = deployMethod(chip);
    if (!how) return;
    const can = how.over === "serial" ? !!nav.serial : !!nav.usb;
    const speed = h("select", { "aria-label": "Writing speed" }, ...how.speeds.map((s) => h("option", { value: String(s) }, `${s} baud`)));
    const bar = h("progress", { max: 1, value: 0, hidden: true });
    const note = h("p", { role: "status" });
    const go = h("button", { className: "primary", disabled: !can }, how.over === "serial" ? "Choose port and write" : "Choose board and write");
    const close = h("button", { onclick: () => this.dialog.close() }, "Close");
    if (!can) note.textContent = t("This browser has no {0}. Use Chrome or Edge on a computer.", how.over === "serial" ? "WebSerial" : "WebUSB");
    go.onclick = async () => {
      note.className = "";
      let finish: () => Promise<void> = async () => {};
      try {
        this.busy = go.disabled = close.disabled = true;
        note.textContent = "";
        const boot = chip.bootFile ? fetch(`${assets}boot/${chip.bootFile}`).then((r) => r.arrayBuffer()) : undefined;
        const say = (raw: string, done?: number) => {
          const text = tl(raw);
          note.textContent = done === undefined || done >= 1 ? text : `${text} ${Math.round(done * 100)}%`;
          bar.hidden = false;
          bar.value = done ?? 0;
        };
        // The browser's own list has to open before anything is waited for.
        if (how.over === "serial") {
          const p = await nav.serial!.requestPort();
          const wire = new Wire(p);
          finish = () => wire.close();
          const parts = deployParts(chip, firmware.bytes, boot && new Uint8Array(await boot));
          await deploySerial(chip, wire, parts, { baud: Number(speed.value) || undefined, usb: p.getInfo().usbVendorId === 0x303a }, say);
        } else {
          const d = await nav.usb!.requestDevice({ filters: how.usb ?? [] });
          finish = () => d.close().catch(() => {});
          const parts = deployParts(chip, firmware.bytes);
          await deployUsb(chip, await openUsb(d), parts, say);
        }
        note.textContent = t("{0} is on the board.", firmware.name);
      } catch (err) {
        bar.hidden = true;
        // Closing the browser's list is not a failure.
        if (err instanceof DOMException && err.name === "NotFoundError") note.textContent = "";
        else {
          note.className = "warning";
          note.textContent = tl(err instanceof Error ? err.message : String(err));
        }
      } finally {
        await finish();
        this.busy = go.disabled = close.disabled = false;
      }
    };
    this.dialog.replaceChildren(
      h("h2", {}, t("Write to a real {0}", board)),
      h("p", {}, t("{0} replaces what is on the board.", firmware.name)),
      h("p", {}, tl(how.help)),
      ...(how.speeds.length > 1 ? [h("label", {}, "Speed ", speed)] : []),
      bar, note,
      h("div", { className: "bar" }, go, close),
    );
    this.dialog.showModal();
  }
}
