# API Pembuatan Komponen Kustom (Custom Parts)

Di lioslab, komponen bawaan (105+ part) dan komponen buatan pengguna memakai **model dan API yang sama persis** (`PartDef` + `PartApi`). Kamu bisa membuat komponen dengan tiga cara:

1. **Part Editor di browser** (tersedia di `lab.liostech.id` dan `npm run dev`) — tulis SVG, pin, properti, kontrol interaktif, dan perilaku JavaScript lalu uji langsung.
2. **IC Designer (tanpa kode)** — rangkai gerbang logika / komponen analog menjadi satu IC paket `DIP`/`SOIC`/`SIP`/`TO92`/`TO220` lengkap dengan tabel kebenaran otomatis.
3. **Programatik via `@lioslab/sdk`** — daftarkan komponen baru secara dinamis menggunakan `registerPart(def)` untuk dipakai di `Bench`, `Cluster`, `PartTrial`, atau aplikasi kustom.

---

## 1. Struktur `PartDef`

Sumber tipe: [`packages/sdk/src/parts.ts`](../packages/sdk/src/parts.ts)

```ts
import type { PartDef } from "@lioslab/sdk";

const mySensor: PartDef = {
  type: "my-temp-sensor",       // unik: huruf kecil, angka, tanda hubung
  name: "Sensor Suhu Kustom",
  category: "Custom",           // nama kategori di palette
  description: "Output analog 10 mV/°C",
  width: 60,                    // skala: 10 unit = 2.54 mm (1 pitch breadboard)
  height: 50,
  pins: [
    { name: "VCC",  x: 10, y: 50, kind: "vcc", info: "Catu daya 3.3–5 V" },
    { name: "AOUT", x: 30, y: 50, kind: "io",  info: "Keluaran analog 10 mV/°C" },
    { name: "GND",  x: 50, y: 50, kind: "gnd", info: "Ground 0 V" },
  ],
  props: [
    { key: "mvPerC", label: "mV per °C", type: "number", default: 10, min: 1, max: 100 },
  ],
  controls: [
    { key: "temp", label: "Suhu", type: "slider", default: 25, min: 0, max: 120, step: 1, unit: "°C" },
  ],
  svg: `
    <rect width="60" height="46" rx="3" fill="#166534"/>
    <text id="readout" x="30" y="26" font-size="11" text-anchor="middle" fill="#fff">25°C</text>
  `,
  // Bisa pakai `logic` (string JS, jalan di Part Editor / JSON proyek)
  // ATAU `setup(part)` (fungsi TS/JS langsung saat daftar lewat SDK)
  logic: `
    const out = part.pin("AOUT");
    function update() {
      const c = part.control("temp");
      if (part.powered()) {
        const mv = Math.min(c * part.prop("mvPerC"), part.pin("VCC").mv());
        out.analog(mv);
      } else {
        out.release();
      }
      part.show("readout", "text", c + "°C");
      part.state("tempC", c);
    }
    part.onControl("temp", update);
    part.onPower(update);
    update();
  `,
};
```

### Properti penting di `PartDef`
| Field | Wajib | Keterangan |
|---|---|---|
| `type` | Ya | ID unik (`^[a-z0-9][a-z0-9-]*$`). Tidak boleh menimpa part bawaan. |
| `name`, `category` | Ya | Label di palette dan inspector. |
| `width`, `height` | Ya* | Ukuran SVG dalam unit kanvas (`10 = 2.54 mm`). *Opsional jika memakai `package`. |
| `pins` | Ya | Daftar `PartPin` (`name`, `x`, `y`, `kind?: "vcc" \| "gnd" \| "io"`, `tag?`, `info?`, `hidden?`). |
| `props` | Tidak | Setelan statis (`number`, `text`, `color`, `bool`, `select`). Bisa disisipkan di SVG via `{{key}}`. |
| `controls` | Tidak | Kendali live saat simulasi jalan (`button`, `toggle`, `slider`, `hotkey?`). Elemen SVG dengan `data-control="key"` otomatis bisa diklik. |
| `svg` | Ya* | Markup SVG. Elemen ber-`id` bisa diubah live lewat `part.show(id, attr, val)` atau `part.pixels(...)`. |
| `logic` / `setup` | Tidak | Perilaku komponen. `logic` berupa string body fungsi `(part) => { ... }` (serializable ke `.json`); `setup` berupa fungsi langsung. |
| `circuit` | Tidak | Sub-rangkaian berisi komponen lain (`parts`, `wires`, `defs`) seperti hasil IC Designer. |

---

## 2. Registrasi Komponen Lewat SDK (`registerPart`)

Sumber: [`packages/sdk/src/library/index.ts`](../packages/sdk/src/library/index.ts)

```ts
import { registerPart, unregisterPart, LIBRARY, PALETTE } from "@lioslab/sdk";

// Mendaftarkan part (otomatis divalidasi dengan validatePart)
registerPart(mySensor, { palette: true });

// Sekarang tersedia di LIBRARY["my-temp-sensor"] dan PALETTE
console.log(LIBRARY["my-temp-sensor"].name);

// Hapus jika tidak dibutuhkan lagi (part bawaan dilindungi dan tidak bisa dihapus)
unregisterPart("my-temp-sensor");
```

> Catatan: Komponen kustom yang disimpan di dalam file proyek (`project.customParts`) otomatis dikenali oleh `Bench`, `Cluster`, dan `PartTrial` tanpa perlu memanggil `registerPart` secara global.

---

## 3. Referensi Lengkap `PartApi`

Semua perilaku komponen (baik `logic` maupun `setup(part)`) menerima satu objek `part: PartApi`.

### A. Pin Digital & Analog
```ts
const p = part.pin("OUT");

p.read();                     // 0 | 1 (floating terbaca 0)
p.mv();                       // tegangan nyata dalam millivolt (dari circuit voltage solver)
p.duty();                     // duty cycle PWM 0..1
p.drive(1);                   // dorong pin HIGH (1) atau LOW (0)
p.analog(1650, 100, 20);      // sumber tegangan analog (mv, impedansi Ω, batas arus mA)
p.pull("up", 10_000);         // pull-up / pull-down ("up" | "down" | null, ohms)
p.release();                  // kembalikan ke high-impedance (Hi-Z)
p.onEdge((level, us) => {});  // dipanggil tiap transisi digital 0↔1
p.onVoltage((mv) => {});      // dipanggil tiap perubahan tegangan nyata
```

### B. Elemen Rangkaian Nyata (Circuit Voltage Solver)
Komponen lioslab berpartisipasi langsung dalam solver arus & tegangan (bukan sekadar logika 0/1):

```ts
const r = part.resistor("A", "B", 220);         // r.set(ohms), r.current() [mA], r.average()
const sw = part.switch("1", "2", false);        // sw.set(closed)
const c = part.capacitor("+", "-", 100e-6);     // c.mv()
const l = part.inductor("1", "2", 1e-3, 10);    // l.current() [mA]
const d = part.diode("A", "K", { vf: 2.0, rs: 15 }); // d.average() [mA]
```

### C. Protokol Bus Hardware (I²C, SPI, UART)
```ts
// 1. Perangkat I²C Slave
part.i2c({
  sda: "SDA", scl: "SCL",
  address: 0x42, // bisa number atau number[]
  onStart(read) {},
  onWrite(byte) {},
  onRead() { return 0x55; },
  onStop() {},
});

// 2. Perangkat SPI Slave
part.spi({
  clk: "CLK", mosi: "MOSI", miso: "MISO", cs: "CS",
  mode: 0, // 0..3
  onSelect(active) {},
  onByte(mosiByte) { return 0xA5; },
});

// 3. Perangkat UART
const uart = part.uart({
  rx: "RX", tx: "TX", baud: 9600,
  onByte(b) { uart.send("OK\r\n"); },
});
```

### D. Waktu Virtual, Frame & Time-Travel (`Back`)
```ts
part.now();                            // waktu virtual saat ini (µs)
part.after(50_000, () => {});          // satu kali setelah 50 ms virtual
part.every(500_000, () => {});         // berulang tiap 500 ms virtual
part.onFrame((deltaUs) => {});         // dipanggil tiap frame UI (~60 FPS)

// Simpan & pulihkan variabel internal saat user menekan tombol Back (rewind)!
let count = 0;
part.keep(
  () => ({ count }),
  (snap) => { count = snap.count; },
);
```

### E. Properti, Kontrol, Daya, Visual & Audio
```ts
part.prop("address");                  // baca nilai prop
part.control("slider1");               // baca nilai control saat ini
part.onControl("btn", (v) => {});      // callback saat tombol/slider diubah
part.powered(1800);                    // true jika VCC-GND >= minMv
part.onPower((on) => {});              // callback saat catu daya menyala/mati

part.show("led", "fill", "#22c55e");   // ubah atribut SVG (atau "text" untuk textContent)
part.pixels("screen", W, H, rgba);     // update <image id="screen"> dengan Uint8ClampedArray RGBA
part.tone(440, 0.5);                   // bunyikan nada 440 Hz (0 untuk diam)
part.state("angle", 90);               // ekspos state terstruktur untuk unit test / grader
part.log("pesan debug");               // kirim ke panel Log
part.warn("Arus melebihi batas!");     // tampilkan peringatan di kanvas (null untuk hapus)
part.use("button");                    // warisi seluruh perilaku komponen bawaan lain
```

---

## 4. Menguji Komponen Secara Otomatis dengan `PartTrial`

Kamu bisa menguji komponen kustom tanpa browser di Node.js memakai `PartTrial`:

```ts
import assert from "node:assert/strict";
import { PartTrial, registerPart, LIBRARY } from "@lioslab/sdk";

registerPart(mySensor);
const trial = new PartTrial(LIBRARY["my-temp-sensor"], { vcc: 5000 });

trial.control("temp", 50);
trial.run(10_000); // jalankan 10 ms virtual

// 50°C * 10 mV/°C = 500 mV
assert.equal(trial.pin("AOUT"), 500);
```

Lihat contoh lengkap di [`packages/sdk/test/extensibility.test.ts`](../packages/sdk/test/extensibility.test.ts).
