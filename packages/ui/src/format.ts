export const rp = (n: number) => `Rp${String(Math.round(n)).replace(/\B(?=(\d{3})+$)/g, ".")}`;

const D = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];
const M = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
const two = (n: number) => String(n).padStart(2, "0");
const days = (a: number, b: number) => Math.round((new Date(a).setHours(0, 0, 0, 0) - new Date(b).setHours(0, 0, 0, 0)) / 86_400_000);

export const clock = (t: number) => `${two(new Date(t).getHours())}.${two(new Date(t).getMinutes())}`;
export const date = (t: number, year = false) => `${new Date(t).getDate()} ${M[new Date(t).getMonth()]}${year || new Date(t).getFullYear() !== new Date().getFullYear() ? ` ${new Date(t).getFullYear()}` : ""}`;
/** A day to come, or one that was. */
export function day(t: number, now = Date.now()): string {
  const n = days(t, now);
  return n === 0 ? "Hari ini" : n === 1 ? "Besok" : n === -1 ? "Kemarin" : n > 1 && n < 7 ? D[new Date(t).getDay()] : date(t);
}
export const when = (t: number, now = Date.now()) => `${day(t, now)} ${clock(t)}`;
export const due = (t: number) => `${day(t)} ${clock(t)}`;
export function ago(t: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 5) return "Baru saja";
  if (s < 60) return `${s} detik lalu`;
  if (s < 3600) return `${Math.floor(s / 60)} menit lalu`;
  if (s < 86_400) return `${Math.floor(s / 3600)} jam lalu`;
  return s < 7 * 86_400 ? `${Math.floor(s / 86_400)} hari lalu` : date(t);
}
/** For an input of date and time. */
export const toLocal = (t?: number | null) => (t ? new Date(t - new Date(t).getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : "");
export const fromLocal = (v: string) => (v ? new Date(v).getTime() : undefined);
