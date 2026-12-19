// 時刻まわりの小道具（すべて日本時間。夏時間なし）

export const JST = 9 * 3600e3;
export const DAY = 864e5;
export const WD = '日月火水木金土';
const pad = (n, l = 2) => String(n).padStart(l, '0');

/** 画面にそのまま出すエラー */
export class AppError extends Error {}

export function parts(ms) {
  const d = new Date(ms + JST);
  return { y: d.getUTCFullYear(), M: d.getUTCMonth() + 1, d: d.getUTCDate(), H: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds(), wd: d.getUTCDay() };
}

/** Apps Script の Utilities.formatDate と同じ書き方（使っている記号だけ） */
export function fmt(ms, f) {
  const p = parts(ms);
  const map = { yyyy: p.y, MM: pad(p.M), M: p.M, dd: pad(p.d), d: p.d, HH: pad(p.H), H: p.H, mm: pad(p.m), ss: pad(p.s) };
  return f.replace(/yyyy|MM|M|dd|d|HH|H|mm|ss/g, t => map[t]);
}

/** 'yyyy-MM-dd' → その日の0時（ミリ秒） */
export function parseDate(d) {
  const [y, m, dd] = String(d).split('-').map(Number);
  return Date.UTC(y, m - 1, dd) - JST;
}
/** 'yyyy-MM-dd' と 'HH:mm' → ミリ秒 */
export function parseDateTime(d, t) {
  const [y, m, dd] = String(d).split('-').map(Number);
  const [hh, mm] = (t || '0:0').split(':').map(Number);
  return Date.UTC(y, m - 1, dd, hh, mm) - JST;
}
/** 終了が開始以前なら翌日の時刻 */
export function shiftEnd(d, start, end) {
  const e = parseDateTime(d, end);
  return end <= start ? e + DAY : e;
}
/** 9:00 → 09:00（時刻の比較をそろえる） */
export function timeStr(v) {
  const t = String(v || '');
  return /^\d:\d\d$/.test(t) ? '0' + t : t;
}
export function toMin(t) { const [h, m] = String(t).split(':').map(Number); return h * 60 + (m || 0); }
export function fromMin(n) { return pad(Math.floor(n / 60)) + ':' + pad(n % 60); }
export function wdOf(d) { return WD[parts(parseDate(d)).wd]; }

export function distance(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * rad / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lng2 - lng1) * rad / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export const isEmail = s => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(s || ''));
export const uuid = () => crypto.randomUUID();
