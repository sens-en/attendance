// スプレッドシート → D1 の取り込み（移行）と、突き合わせ。
// 入力は Apps Script の裏方 dump の形: {タブ名: [[見出し...], [セル...], ...]}。日時のセルは {t: ミリ秒, s: 'yyyy-MM-dd HH:mm:ss'}。
import { JST, isEmail } from './lib.js';

const isD = v => v && typeof v === 'object' && typeof v.t === 'number';
const str = v => (v == null ? '' : isD(v) ? v.s : String(v));
/** 日付のセル → 'yyyy-MM-dd' */
const dateOf = v => (isD(v) ? v.s.slice(0, 10) : str(v));
/** 時刻のセル → 'HH:mm'（文字で入っているものはそのまま） */
const timeOf = v => (isD(v) ? v.s.slice(11, 16) : str(v));
/** 日時のセル → ミリ秒 */
function tsOf(v) {
  if (isD(v)) return v.t;
  const m = str(v).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - JST : null;
}
const body = t => (t || []).slice(1).map((r, i) => ({ r, row: i + 2 })).filter(x => x.r.some(c => c !== '' && c != null));

// 合言葉のたぐいは D1 に入れない（LINEのトークンは Cloudflare の secret に置く）
const SECRET_SETTINGS = ['LINEチャネルアクセストークン', '裏方の合言葉'];

/** タブの中身 → D1 に入れる行（表ごと） */
export function convert(tabs) {
  const out = {};
  out.staff = body(tabs['スタッフ']).filter(x => str(x.r[0])).map((x, i) => {
    const r = x.r;
    return [i + 1, str(r[0]), str(r[1]), str(r[2]), str(r[3]), str(r[4]), str(r[5]), str(r[6]), dateOf(r[7]), str(r[8]), str(r[9]), str(r[10]), str(r[11])];
  });
  out.settings = body(tabs['設定']).filter(x => str(x.r[0])).map((x, i) => {
    const k = str(x.r[0]);
    return [i + 1, k, SECRET_SETTINGS.indexOf(k) >= 0 ? '' : str(x.r[1]), str(x.r[2])];
  });
  out.company = body(tabs['会社概要']).map((x, i) => [i + 1, str(x.r[0]), str(x.r[1]), str(x.r[2])]);
  out.punches = body(tabs['打刻ログ']).map(({ r, row }) =>
    [row, tsOf(r[0]) || 0, dateOf(r[1]), str(r[2]), str(r[3]), str(r[4]), str(r[5]), str(r[6]), str(r[7]), str(r[8]), str(r[9]), str(r[10])]);
  out.plans = body(tabs['予定申請']).map(({ r, row }) =>
    [row, tsOf(r[0]), str(r[1]), str(r[2]), dateOf(r[3]), timeOf(r[4]), timeOf(r[5]), str(r[6]), str(r[7]), str(r[10])]);
  out.fixes = body(tabs['修正申請']).map(({ r, row }) =>
    [row, tsOf(r[0]), str(r[1]), dateOf(r[2]), str(r[3]), timeOf(r[4]), str(r[5]), str(r[6]), str(r[7])]);
  out.todos = body(tabs['ToDo']).map(({ r, row }) =>
    [row, str(r[0]), tsOf(r[1]), str(r[2]), str(r[3]), dateOf(r[4]), str(r[5]), tsOf(r[6]), str(r[7])]);
  out.reports = body(tabs['日報']).map(({ r, row }) => [row, dateOf(r[0]), str(r[1]), str(r[2]), str(r[3]), str(r[4]), tsOf(r[5])]);
  out.bookings = body(tabs['予約']).map(({ r, row }) => {
    // 電話番号が数字として入っていて先頭の0が落ちているものは、0を戻す
    let contact = str(r[5]);
    if (typeof r[5] === 'number' && /^[1-9]\d{8,9}$/.test(contact)) contact = '0' + contact;
    return [row, tsOf(r[0]), dateOf(r[1]), timeOf(r[2]), timeOf(r[3]), str(r[4]), contact, str(r[6]), r[7] === '' || r[7] == null ? null : Number(r[7]), str(r[8]), str(r[9]),
      isEmail(contact) ? contact : '', isEmail(contact) ? '' : contact, str(r[10]), str(r[11]), str(r[12])];
  });
  return out;
}

export const COLS = {
  staff: ['pos', 'name', 'pin', 'email', 'active', 'admin', 'report_notify', 'photo', 'birthday', 'address', 'phone', 'gmail', 'role'],
  settings: ['pos', 'key', 'value', 'note'],
  company: ['pos', 'label', 'text', 'link'],
  punches: ['id', 'at', 'date', 'name', 'action', 'photo', 'lat', 'lng', 'dist', 'report', 'status', 'note'],
  plans: ['id', 'created_at', 'name', 'kind', 'date', 'start_t', 'end_t', 'memo', 'status', 'link'],
  fixes: ['id', 'created_at', 'name', 'date', 'action', 'time', 'reason', 'status', 'applied'],
  todos: ['rid', 'id', 'created_at', 'name', 'text', 'due', 'done', 'done_at', 'by'],
  reports: ['id', 'date', 'name', 'done', 'next', 'memo', 'updated_at'],
  bookings: ['id', 'created_at', 'date', 'start_t', 'end_t', 'guest', 'contact', 'note', 'plan_id', 'code', 'status', 'email', 'phone', 'purpose', 'meet', 'place'],
};
const KEY = { staff: 'pos', settings: 'pos', company: 'pos', todos: 'rid' };
const CONFIG = ['staff', 'settings', 'company'];
export const TAB_NAME = { staff: 'スタッフ', settings: '設定', company: '会社概要', punches: '打刻ログ', plans: '予定申請', fixes: '修正申請', todos: 'ToDo', reports: '日報', bookings: '予約' };

function inserts(db, table, rows) {
  const cols = COLS[table], per = Math.floor(100 / cols.length), st = [];
  for (let i = 0; i < rows.length; i += per) {
    const part = rows.slice(i, i + per);
    st.push(db.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES ` + part.map(() => '(' + cols.map(() => '?').join(', ') + ')').join(', ')).bind(...part.flat()));
  }
  return st;
}
function looksRight(tabs, tables) {
  const head = { staff: '名前', settings: '項目', company: '項目', punches: '日時', plans: '申請日時', fixes: '申請日時', todos: 'ID', reports: '日付', bookings: '受付日時' };
  for (const t of tables) {
    const tab = tabs[TAB_NAME[t]];
    if (!tab || !tab.length || str(tab[0][0]) !== head[t]) throw new Error('タブ「' + TAB_NAME[t] + '」が読めませんでした');
  }
}

/** 全部入れ直す（移行）。たまっていた仕事と預かり写真も消す。件数を返す */
export async function importAll(db, tabs) {
  const tables = Object.keys(COLS);
  looksRight(tabs, tables);
  const data = convert(tabs);
  if (!data.staff.length || !data.settings.length) throw new Error('スタッフか設定が空です');
  const st = [];
  for (const t of tables) { st.push(db.prepare(`DELETE FROM ${t}`)); st.push(...inserts(db, t, data[t])); }
  st.push(db.prepare('DELETE FROM outbox'), db.prepare('DELETE FROM photos'), db.prepare('DELETE FROM auth_fail'));
  st.push(db.prepare("INSERT INTO meta (key, value) VALUES ('imported_at', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1").bind(String(Date.now())));
  await db.batch(st);
  return Object.fromEntries(tables.map(t => [TAB_NAME[t], data[t].length]));
}

/** スタッフ・設定・会社概要だけ取り込む（片山さんが表で直した内容を反映する） */
export async function importConfig(db, tabs) {
  const tables = CONFIG.filter(t => tabs[TAB_NAME[t]]);
  looksRight(tabs, tables);
  const data = convert(tabs);
  const done = {};
  const st = [];
  for (const t of tables) {
    if (!data[t].length) continue; // 空で上書きしない
    if (t === 'staff') {
      // プロフィールの保存がまだ表に届いていないあいだは、古い表の内容で上書きしない
      const pending = await db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE kind = 'staff' AND status IN ('pending', 'running')").first();
      if (pending.n) continue;
    }
    st.push(db.prepare(`DELETE FROM ${t}`), ...inserts(db, t, data[t]));
    done[TAB_NAME[t]] = data[t].length;
  }
  if (st.length) await db.batch(st);
  return done;
}

/** D1 とスプレッドシートを突き合わせる（件数と中身）。違いがあれば例を返す */
const TS_COLS = ['at', 'created_at', 'done_at', 'updated_at'];
// 突き合わせない列: 並び順の番号（ToDo）と、連絡先から作り直す列（予約のメール・電話）
const SKIP_COLS = { todos: ['rid'], bookings: ['email', 'phone'] };
export async function verify(db, tabs, tables) {
  const data = convert(tabs);
  const out = {};
  for (const t of tables || Object.keys(COLS)) {
    if (!tabs[TAB_NAME[t]]) continue;
    const cols = COLS[t], key = t === 'todos' ? 'id' : (KEY[t] || 'id'), ki = cols.indexOf(key);
    const rows = (await db.prepare(`SELECT ${cols.join(', ')} FROM ${t} ORDER BY ${KEY[t] || 'id'}`).all()).results;
    const a = new Map(data[t].map(r => [String(r[ki]), r])), b = new Map(rows.map(o => [String(o[key]), cols.map(c => o[c])]));
    const diffs = [];
    const same = (c, x, y) => {
      if (TS_COLS.indexOf(c) >= 0 && x != null && y != null && x !== '' && y !== '') return Math.abs(Number(x) - Number(y)) <= 1000;
      return (x == null ? '' : String(x)) === (y == null ? '' : String(y));
    };
    for (const [k, ra] of a) {
      const rb = b.get(k);
      if (!rb) { diffs.push({ row: k, what: 'D1にない' }); continue; }
      const bad = cols.filter((c, i) => (SKIP_COLS[t] || []).indexOf(c) < 0 && !same(c, ra[i], rb[i]) &&
        !(t === 'settings' && c === 'value' && SECRET_SETTINGS.indexOf(ra[1]) >= 0));
      if (bad.length) diffs.push({ row: k, what: '違う列: ' + bad.join(',') });
    }
    for (const k of b.keys()) if (!a.has(k)) diffs.push({ row: k, what: '表にない' });
    out[TAB_NAME[t]] = { sheet: a.size, d1: b.size, diff: diffs.length, examples: diffs.slice(0, 5) };
  }
  return out;
}
