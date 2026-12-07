// Bluetooth panel: a phone next to the board, and real devices that the board
// may connect to through Web Bluetooth.

import { setIcon } from "./icons.ts";
import { Prop, uuid, uuidText, type Board, type BtStatus, type FoundChar } from "@lioslab/sdk";
import { t, tl } from "./lang.ts";
import { h } from "./svg.ts";

// What is used of Web Bluetooth; TypeScript's DOM types do not have it.
interface WebChar extends EventTarget {
  uuid: string;
  properties: { read: boolean; write: boolean; writeWithoutResponse: boolean; notify: boolean; indicate: boolean };
  value?: DataView;
  readValue(): Promise<DataView>;
  writeValueWithResponse(v: BufferSource): Promise<void>;
  writeValueWithoutResponse(v: BufferSource): Promise<void>;
  startNotifications(): Promise<unknown>;
  stopNotifications(): Promise<unknown>;
}
interface WebDevice extends EventTarget {
  id: string;
  name?: string;
  gatt: {
    connect(): Promise<{ getPrimaryServices(): Promise<{ uuid: string; getCharacteristics(): Promise<WebChar[]> }[]> }>;
    disconnect(): void;
  };
}
interface WebBluetooth {
  requestDevice(o: { acceptAllDevices: true; optionalServices: (string | number)[] }): Promise<WebDevice>;
}

interface Real {
  device: WebDevice;
  name: string;
  services: { uuid: string; chars: WebChar[] }[];
  on: Set<WebChar>;
  reading: WebChar | null;
}

const SERVICES = "battery_service, heart_rate, device_information, environmental_sensing, cycling_power, ffe0, fff0, ffb0, 6e400001-b5a3-f393-e0a9-e50e24dcca9e";

const propsOf = (c: WebChar) =>
  (c.properties.read ? Prop.Read : 0) | (c.properties.write ? Prop.Write : 0) | (c.properties.writeWithoutResponse ? Prop.WriteCommand : 0) |
  (c.properties.notify ? Prop.Notify : 0) | (c.properties.indicate ? Prop.Indicate : 0);

function show(value: number[] | null): string {
  if (!value) return "";
  const hex = value.map((x) => x.toString(16).padStart(2, "0")).join(" ");
  return value.length && value.every((x) => x >= 32 && x < 127) ? `${String.fromCharCode(...value)}  (${hex})` : hex || "(empty)";
}

/** Text, or bytes written as "0x01 0x02" or "01 02" after "hex:". */
function parse(text: string): Uint8Array {
  const m = /^\s*(?:hex:)?\s*((?:0x[0-9a-f]{2}[\s,]*)+)$/i.exec(text) ?? /^\s*hex:\s*((?:[0-9a-f]{2}[\s,]*)+)$/i.exec(text);
  return m ? Uint8Array.from((m[1].replace(/0x/gi, "").match(/[0-9a-f]{2}/gi) ?? []).map((x) => parseInt(x, 16))) : new TextEncoder().encode(text);
}

export class BtPanel {
  readonly el: HTMLElement;
  private board: Board | null = null;
  private unsub: (() => void) | null = null;
  private readonly state = h("span", {});
  private readonly connect = h("button", { onclick: () => void this.act(this.board?.bt.phone === "off" ? "connect" : "disconnect") }, "Connect the phone");
  private readonly passkey = h("input", { inputMode: "numeric", maxLength: 6, size: 6, "aria-label": "Passkey" });
  private readonly pair = h("div", { className: "bar", hidden: true });
  private readonly note = h("p", { className: "bad small" });
  private readonly serialState = h("span", {});
  private readonly serialOpen = h("button", { onclick: () => void this.act("serial", 0, undefined, this.board?.bt.serial?.state === "off") });
  private readonly serialText = h("input", { className: "grow mono", placeholder: "text", "aria-label": "Text for the Bluetooth serial port" });
  private readonly serialOut = h("pre", { className: "serial" });
  private readonly serial: HTMLElement;
  private readonly chars = h("div", { className: "chars" });
  private readonly devices = h("div", {});
  private readonly log = h("pre", { className: "serial" });
  private readonly services = h("input", { value: SERVICES, className: "grow mono", "aria-label": "Services to ask for" });
  private readonly rows = new Map<number, { value: HTMLElement; notify: HTMLInputElement | null }>();
  private shape = "";
  private asked: string | null = null;
  private readonly real = new Map<string, Real>();

  constructor() {
    const add = h("button", { onclick: () => void this.add() }, "Add a real device");
    const web = "bluetooth" in navigator;
    add.disabled = !web;
    const send = () => {
      void this.act("send", 0, new TextEncoder().encode(`${this.serialText.value}\n`));
      this.serialText.value = "";
    };
    this.serialText.addEventListener("keydown", (e) => e.key === "Enter" && send());
    this.serial = h("div", { hidden: true },
      h("div", { className: "bar" }, this.serialState, this.serialOpen),
      h("div", { className: "bar" }, this.serialText, h("button", { onclick: send }, "Send")), this.serialOut);
    this.el = h("div", { className: "panel net" },
      h("div", { className: "col" },
        h("div", { className: "bar" }, this.state, this.connect), this.pair, this.note, this.chars, this.serial),
      h("div", { className: "col" },
        h("div", { className: "bar" }, h("b", {}, "Around the board")), this.devices,
        h("div", { className: "bar" }, add, this.services),
        h("p", { className: "muted small" }, web
          ? "The browser asks which device, and shows only the services listed here. The board then finds it when it scans."
          : "This browser has no Web Bluetooth. Chrome and Edge do."),
        this.log));
    this.render();
  }

  setBoard(board: Board): void {
    if (this.board === board) {
      this.render();
      return;
    }
    this.unsub?.();
    this.board = board;
    this.note.textContent = "";
    board.realDevice = (what, id, service, char, data, on) => this.real_(what, id, service, char, data, on);
    this.unsub = board.on("bt", () => this.render());
    for (const [id, r] of this.real) this.offer(id, r);
    this.render();
  }

  private async act(what: "connect" | "disconnect" | "read" | "write" | "subscribe" | "passkey" | "serial" | "send", handle = 0, data = new Uint8Array(0), on = false): Promise<void> {
    this.note.textContent = "";
    try {
      if (!this.board?.running) throw new Error(t("The board is not running."));
      await this.board.phone(what, handle, data, on);
    } catch (err) {
      this.note.textContent = tl(err instanceof Error ? err.message : String(err));
    }
    this.render();
  }

  private row(c: FoundChar): HTMLElement {
    const value = h("span", { className: "mono grow" });
    const parts: Node[] = [h("span", { className: "mono", title: uuidText(c.uuid) }, c.uuid.length > 4 ? `${c.uuid.slice(0, 8)}…` : c.uuid)];
    if (c.props & Prop.Read) parts.push(h("button", { onclick: () => void this.act("read", c.handle) }, "Read"));
    let notify: HTMLInputElement | null = null;
    if (c.cccd) {
      const box = h("input", { type: "checkbox", onchange: () => void this.act("subscribe", c.handle, undefined, box.checked) });
      notify = box;
      parts.push(h("label", { className: "small" }, box, " notify"));
    }
    if (c.props & (Prop.Write | Prop.WriteCommand)) {
      const input = h("input", { placeholder: "text, or hex: 01 02", "aria-label": t("Write to {0}", c.uuid) });
      const send = () => void this.act("write", c.handle, parse(input.value) as Uint8Array<ArrayBuffer>);
      input.addEventListener("keydown", (e) => e.key === "Enter" && send());
      parts.push(input, h("button", { onclick: send }, "Write"));
    }
    this.rows.set(c.handle, { value, notify });
    return h("div", { className: "bar" }, ...parts, value);
  }

  private render(): void {
    const s: BtStatus | undefined = this.board?.bt;
    const ad = s?.advertising;
    this.state.textContent = !s?.on ? t("Bluetooth is not started by the program.")
      : s.phone !== "off" ? t(s.encrypted ? "The phone is connected to the board, encrypted." : "The phone is connected to the board.")
      : ad ? (ad.name ? t("Advertising as \"{0}\" ({1})", ad.name, ad.address) : t("Advertising ({0})", ad.address)) + (ad.connectable ? "" : t(", not connectable"))
      : t(s.scanning ? "The board is scanning." : "The board is not advertising.");
    this.connect.textContent = t(s && s.phone !== "off" ? "Disconnect the phone" : "Connect the phone");
    setIcon(this.connect, s && s.phone !== "off" ? "unplug" : "plug");
    this.connect.disabled = !s || (s.phone === "off" && !ad?.connectable);
    const port = s?.serial;
    this.serial.hidden = !port || !(port.visible || port.state !== "off");
    if (port) {
      this.serialState.textContent = port.state === "connected" ? t(port.encrypted ? "The phone is connected to the serial port, encrypted." : "The phone is connected to the serial port.")
        : port.state === "connecting" ? t("The phone connects to the serial port.") : port.name ? t("Serial port (classic Bluetooth) of \"{0}\"", port.name) : t("Serial port (classic Bluetooth)");
      this.serialOpen.textContent = t(port.state === "off" ? "Connect" : "Disconnect");
      setIcon(this.serialOpen, port.state === "off" ? "plug" : "unplug");
      this.serialOut.textContent = port.text;
      this.serialOut.scrollTop = this.serialOut.scrollHeight;
    }
    const asks = s?.passkey ?? null;
    if (asks !== this.asked) {
      this.asked = asks;
      this.pair.hidden = asks === null;
      const enter = () => void this.act("passkey", Number(this.passkey.value), undefined, /^\d{1,6}$/.test(this.passkey.value));
      this.passkey.value = "";
      this.passkey.onkeydown = (e) => e.key === "Enter" && enter();
      this.pair.replaceChildren(...(asks ? [t("The phone shows the passkey {0}. Enter it on the board.", asks)]
        : [t("Passkey the board shows"), this.passkey, h("button", { onclick: enter }, "Pair"), h("button", { onclick: () => void this.act("passkey") }, "Cancel")]));
    }
    const services = s?.services ?? [];
    const shape = JSON.stringify(services.map((x) => [x.uuid, x.chars.map((c) => [c.handle, c.uuid, c.props, c.cccd])]));
    if (shape !== this.shape) {
      // Rows stay as they are while only values change, so typing is not lost.
      this.shape = shape;
      this.rows.clear();
      this.chars.replaceChildren(...services.flatMap((x) => [h("h3", {}, t("Service {0}", uuidText(x.uuid))), ...x.chars.map((c) => this.row(c))]));
    }
    for (const c of services.flatMap((x) => x.chars)) {
      const r = this.rows.get(c.handle);
      if (!r) continue;
      r.value.textContent = show(c.value);
      if (r.notify) r.notify.checked = c.notifying;
    }
    this.devices.replaceChildren(...(s?.devices ?? []).map((d) =>
      h("div", { className: "bar small" }, h("b", {}, d.name), h("span", { className: "mono muted" }, d.address), h("span", {}, d.connected ? "connected to the board" : ""),
        ...(this.real.has(d.id) ? [h("button", { onclick: () => this.drop(d.id) }, "Remove")] : []))));
    this.log.textContent = s?.log.join("\n") ?? "";
    this.log.scrollTop = this.log.scrollHeight;
  }

  // ---- Real devices ----

  private async add(): Promise<void> {
    this.note.textContent = "";
    const optionalServices = this.services.value.split(/[\s,]+/).filter(Boolean).map((x) => {
      const u = uuid(x);
      if (/^[0-9a-f]{4}$/i.test(x)) return parseInt(x, 16);
      return u.length === 32 && /^[0-9a-f-]+$/i.test(x) ? uuidText(u) : x;
    });
    try {
      const device = await (navigator as unknown as { bluetooth: WebBluetooth }).bluetooth.requestDevice({ acceptAllDevices: true, optionalServices });
      const server = await device.gatt.connect();
      const r: Real = { device, name: device.name ?? "device", services: [], on: new Set(), reading: null };
      for (const s of await server.getPrimaryServices()) r.services.push({ uuid: s.uuid, chars: await s.getCharacteristics() });
      const id = `web-${device.id}`;
      r.services.forEach((s, i) => s.chars.forEach((c, k) => c.addEventListener("characteristicvaluechanged", () => {
        if (c.value && r.on.has(c) && r.reading !== c) this.board?.btValue(id, i, k, bytes(c.value));
      })));
      device.addEventListener("gattserverdisconnected", () => this.drop(id));
      this.real.set(id, r);
      this.offer(id, r);
    } catch (err) {
      // Closing the browser's dialog is not a failure.
      if (!(err instanceof DOMException && err.name === "NotFoundError")) this.note.textContent = tl(err instanceof Error ? err.message : String(err));
    }
  }

  private offer(id: string, r: Real): void {
    this.board?.addBtDevice({ id, name: r.name, services: r.services.map((s) => ({ uuid: s.uuid, chars: s.chars.map((c) => ({ uuid: c.uuid, props: propsOf(c) })) })) });
  }

  private drop(id: string): void {
    const r = this.real.get(id);
    if (!r) return;
    this.real.delete(id);
    r.device.gatt.disconnect();
    this.board?.removeBtDevice(id);
  }

  private async real_(what: "read" | "write" | "subscribe", id: string, service: number, char: number, data: Uint8Array, on: boolean): Promise<Uint8Array | void> {
    const r = this.real.get(id);
    const c = r?.services[service]?.chars[char];
    if (!r || !c) throw new Error("the device is gone");
    if (what === "read") {
      r.reading = c;
      try {
        return bytes(await c.readValue());
      } finally {
        r.reading = null;
      }
    }
    if (what === "write") {
      const value = data as Uint8Array<ArrayBuffer>;
      return c.properties.write ? c.writeValueWithResponse(value) : c.writeValueWithoutResponse(value);
    }
    if (on) {
      await c.startNotifications();
      r.on.add(c);
    } else {
      r.on.delete(c);
      await c.stopNotifications();
    }
  }
}

function bytes(v: DataView): Uint8Array {
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
}
