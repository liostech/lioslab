import { html, svg, type TemplateResult } from "lit-html";
import { unsafeSVG } from "lit-html/directives/unsafe-svg.js";
import { inside, type Icon } from "./lucide.ts";

export type { Icon };

const drawn = new Map<Icon, TemplateResult>();
function shape(n: Icon): TemplateResult {
  let t = drawn.get(n);
  if (!t) drawn.set(n, (t = svg`${unsafeSVG(inside(n))}` as unknown as TemplateResult));
  return t;
}
export const ic = (n: Icon, s = 18) => html`<svg aria-hidden="true" class=${n === "busy" ? "turning" : ""} width=${s} height=${s} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="flex: none">${shape(n)}</svg>`;

// What a button does is said by its first words, so the same thing looks the same everywhere.
const SAYS: [RegExp, Icon][] = ([
  ["(Meng|Mem|Meny|Men)\\S*(…|$)|Diuji…|Compile…", "busy"],
  ["Simpan", "save"], ["Salin", "copy"], ["Hapus saringan", "clear"], ["Hapus", "trash"], ["Batal$|Tutup$|Tolak|Biarkan", "x"], ["Batalkan|Berhenti|Hentikan", "stop"], ["Cabut|Tidak menerima", "ban"], ["Putuskan", "unplug"], ["Keluarkan", "dismiss"], ["Keluar", "logout"],
  ["Kembalikan|Pulihkan|Tarik kembali|Minta dana|Lihat permintaan|Kode awal", "undo"], ["Kembali menulis", "edit"], ["Kembali|Ke beranda|Ke halaman", "back"], ["Dari awal|Ulangi|Coba lagi|Uji lagi|Nilai ulang|Beli lagi", "retry"],
  ["Tambah|Buat|Kursus baru", "plus"], ["Jadikan petunjuk", "help"], ["Ubah|Ganti kode|Ganti email|Perbaiki|Minta perbaikan", "edit"], ["Ganti|Pindah ke|Pakai versi", "swap"], ["Pakai kode kelas", "key"], ["Selesai|Terima|Setujui|Izinkan|Pertahankan|Tetap|Pakai|Sudah|Tandai|Jawaban", "check"], ["Cocokkan|Periksa", "checks"], ["Wajibkan|Lihat dan kunci|Hanya dengan", "lock"],
  ["Lihat kode|Tutup kode|Buka kode", "code"], ["Lihat log|Tutup log", "log"], ["Lihat sertifikat", "award"], ["Lihat kuitansi|Kuitansi|Pembelian|Buka Pembelian", "receipt"], ["Lihat katalog|Semua kursus|Katalog", "grid"], ["Lihat kursus|Buka kursus|Kursus|Ikuti kursus|Ikut kursus|Mulai bab|Belajar", "book"], ["Sembunyikan|Tutup isi", "hide"], ["Lihat|Tinjau|Pratinjau|Tampilkan", "eye"],
  ["Mulai belajar", "cap"], ["Buka video|Putar", "video"], ["Buka di lab|Buka lab|Buka salinan|Tunjukkan kabel", "circuit"], ["Buka playground", "cpu"], ["Buka studio|Buka susunan|Buka tugas", "doc"], ["Buka akses", "key"], ["Buka halaman pembayaran|Lanjut bayar|Bayar|Pembayaran", "wallet"], ["Beli", "cart"], ["Cairkan", "bank"],
  ["Jalankan|Tes$|Coba|Kerjakan|Lanjut mencoba", "play"], ["Uji|Contoh", "flask"], ["Lanjut", "next"], ["Pertanyaan berikutnya", "next"], ["Masuk", "login"], ["Kumpulkan", "hand"], ["Terbitkan", "rocket"], ["Kirim undangan|Undang", "invite"], ["Kirim|Ajukan|Balas", "send"], ["Tanya", "chat"], ["Ikuti", "bell"], ["Jadi kreator|Hubungkan asisten", "spark"], ["Unduh", "down2"], ["Riwayat", "history"], ["Alat", "tool"], ["Per bagian", "quiz"], ["Arsipkan", "archive"], ["Sematkan", "pin"], ["Lepas sematan", "unpin"], ["Lepas", "unlink"], ["Lampirkan", "clip"], ["Aksi", "plus"], ["Buka lagi", "retry"], ["Buka", "folder"],
] as [string, Icon][]).map(([t, i]) => [new RegExp(`^(?:${t})`), i]);
export const iconOf = (label: string): Icon | undefined => SAYS.find(([t]) => t.test(label))?.[1];
