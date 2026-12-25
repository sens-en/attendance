// 予約ページの「予約できる特別日」（bookSlots / bookCreate）を node:sqlite で確かめる（Worker も D1 も使わない）: node test/book-extra-local.mjs
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
// D1 と同じ形の薄い包み
const wrap = (sql, args = []) => ({
  sql, args,
  bind(...a) { return wrap(sql, a); },
  _st() { return sqlite.prepare(sql); },
  async all() { return { results: this._st().all(...this.args) }; },
  async first() { return this._st().get(...this.args) || null; },
  async run() { const r = this._st().run(...this.args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
});
const runOne = s => { if (/\bRETURNING\b/i.test(s.sql) || /^\s*SELECT/i.test(s.sql)) return { results: s._st().all(...s.args), meta: {} };
  const r = s._st().run(...s.args); return { results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; };
const DB = { prepare: sql => wrap(sql), async batch(list) { sqlite.exec('BEGIN'); try { const o = list.map(runOne); sqlite.exec('COMMIT'); return o; } catch (e) { sqlite.exec('ROLLBACK'); throw e; } } };

const { Ctx } = await import('../src/ctx.js');
const { API } = await import('../src/api.js');
let failed = 0;
const check = (l, ok, d) => { console.log((ok ? '✅ ' : '❌ ') + l + (ok || !d ? '' : '\n   → ' + d)); if (!ok) failed++; };

// 片山さん（管理者）と設定。ふだんは平日の 10:00-12:00、7日先まで
sqlite.prepare("INSERT INTO staff (pos, name, pin, admin, active) VALUES (1, '片山', '1234', 'はい', 'はい')").run();
const set = (k, v) => {
  const r = sqlite.prepare('UPDATE settings SET value = ? WHERE key = ?').run(v, k);
  if (!r.changes) sqlite.prepare('INSERT INTO settings (pos, key, value) VALUES ((SELECT COALESCE(MAX(pos), 0) + 1 FROM settings), ?, ?)').run(k, v);
};
set('予約ページの合言葉', 'TOKEN123'); set('予約の曜日', '月火水木金'); set('予約の受付時間', '10:00-12:00');
set('予約の枠(分)', '60'); set('予約できる日数', '7'); set('予約できない時間', '毎日09:00-10:00,土13:00-14:00');
const plan = (kind, date, s, e, name = '片山') => sqlite.prepare("INSERT INTO plans (created_at, name, kind, date, start_t, end_t, memo, status, link) VALUES (0, ?, ?, ?, ?, ?, '', '承認', '')").run(name, kind, date, s, e);

const env = { DB, APP_URL: 'https://sens-en.github.io/attendance/', TEST: '1' };
const jst = s => new Date(s + '+09:00').getTime();
let NOW = jst('2026-12-25T12:00:00'); // 金曜
const ctx = async () => { const c = new Ctx(env, { waitUntil() {} }, null); await c.load(); c.now = NOW; return c; };
const slots = async () => (await API.bookSlots(await ctx(), 'TOKEN123')).days;
const dayOf = (days, d) => days.find(x => x.date === d);
const H = (from, to) => { const a = []; for (let h = from; h < to; h++) a.push(String(h).padStart(2, '0') + ':00'); return a; };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const base = await slots();
check('設定がなければ、今までどおり（平日だけ・7日先まで）', base.length > 0 && base.every(x => '月火水木金'.indexOf(x.wd) >= 0 && x.date <= '2027-01-01') && !dayOf(base, '2027-01-16'), JSON.stringify(base));

const SP = '2027-01-16 09:00-17:00,21:00-23:00; 2027-01-23 09:00-17:00,21:00-23:00';
set('予約できる特別日', SP);
const want = H(9, 17).concat(H(21, 23));
let d = await slots();
check('1/16（土）に 09:00〜16:00 と 21:00・22:00 の枠が出る（曜日・予約できない時間・日数の制限を見ない）',
  dayOf(d, '2027-01-16') && dayOf(d, '2027-01-16').wd === '土' && same(dayOf(d, '2027-01-16').slots, want), JSON.stringify(dayOf(d, '2027-01-16')));
check('1/23（土）も同じ', dayOf(d, '2027-01-23') && same(dayOf(d, '2027-01-23').slots, want), JSON.stringify(dayOf(d, '2027-01-23')));
check('ふだんの日は変わらない', same(d.filter(x => x.date <= '2027-01-01'), base));
check('日付の順に並ぶ', same(d.map(x => x.date), d.map(x => x.date).sort()));

// 祝日でも出る
sqlite.prepare("INSERT INTO holidays (date, name) VALUES ('2027-01-16', 'テストの祝日')").run();
d = await slots();
check('祝日でも、特別日なら出る', dayOf(d, '2027-01-16') && same(dayOf(d, '2027-01-16').slots, want));

// 片山さんの予定が入っている時間は除く
plan('打ち合わせ', '2027-01-16', '10:30', '12:00');
plan('勤務可能', '2027-01-16', '09:00', '18:00'); // 勤務可能はふさがない
plan('撮影', '2027-01-23', '', '');               // 終日の撮影は一日ふさぐ
d = await slots();
check('予定が入っている時間（10:30-12:00）は出ない', same(dayOf(d, '2027-01-16').slots, want.filter(t => t !== '10:00' && t !== '11:00')), JSON.stringify(dayOf(d, '2027-01-16')));
check('終日の撮影がある特別日は出ない', !dayOf(d, '2027-01-23'));

// 予約の確定（bookCreate の再チェックも同じ枠を見る）
const book = async (date, time) => {
  const c = await ctx();
  try { return await API.bookCreate(c, { token: 'TOKEN123', date, time, purpose: '結 打ち合わせ', meet: 'オンライン', guest: 'テスト', email: 'g@example.com' }); }
  catch (e) { return { error: e.message }; }
};
let r = await book('2027-01-16', '21:00');
check('特別日の枠を予約できる', r.start === '21:00' && r.end === '22:00' && r.wd === '土', JSON.stringify(r));
r = await book('2027-01-16', '21:00');
check('同じ枠は2回取れない', /埋まって/.test(r.error || ''), JSON.stringify(r));
r = await book('2027-01-16', '10:00');
check('予定が入っている時間は予約できない', /埋まって/.test(r.error || ''), JSON.stringify(r));
r = await book('2027-01-16', '18:00');
check('書いていない時間（18:00）は予約できない', /埋まって/.test(r.error || ''), JSON.stringify(r));
r = await book('2027-01-17', '10:00');
check('書いていない日（1/17 日曜）は予約できない', /埋まって/.test(r.error || ''), JSON.stringify(r));
d = await slots();
check('予約した枠は消える', dayOf(d, '2027-01-16').slots.indexOf('21:00') < 0 && dayOf(d, '2027-01-16').slots.indexOf('22:00') >= 0);

// 書き方のゆれ・当日・過ぎた日
sqlite.exec('DELETE FROM plans; DELETE FROM bookings; DELETE FROM holidays');
set('予約できる特別日', '2027/1/30 21:00〜23:00、9:00-11:00\n2027-02-30 09:00-12:00\n2026-12-20 09:00-12:00\n2026-12-26\n2026-12-27 09:00-10:30, 12:00-11:00');
d = await slots();
check('スラッシュ・1けた・改行区切り・「〜」でも読める（早い時間から並ぶ）', dayOf(d, '2027-01-30') && same(dayOf(d, '2027-01-30').slots, ['09:00', '10:00', '21:00', '22:00']), JSON.stringify(dayOf(d, '2027-01-30')));
check('ない日付（2/30）と過ぎた日（12/20）は出ない', !d.some(x => x.date === '2027-02-30' || x.date === '2027-03-02' || x.date === '2026-12-20'));
check('時間帯を書かない特別日は、ふだんの受付時間（12/26 土 10:00-12:00）', dayOf(d, '2026-12-26') && same(dayOf(d, '2026-12-26').slots, ['10:00', '11:00']), JSON.stringify(dayOf(d, '2026-12-26')));
check('枠に満たない端数・逆向きの時間帯は出さない（09:00-10:30 → 09:00 だけ）', dayOf(d, '2026-12-27') && same(dayOf(d, '2026-12-27').slots, ['09:00']), JSON.stringify(dayOf(d, '2026-12-27')));
set('予約できる特別日', '2026-12-25 09:00-17:00,21:00-23:00');
d = await slots();
check('当日の特別日は、1時間後から（12:00 に開くと 13:00 から）', dayOf(d, '2026-12-25') && same(dayOf(d, '2026-12-25').slots, H(13, 17).concat(H(21, 23))), JSON.stringify(dayOf(d, '2026-12-25')));
NOW = jst('2027-01-17T09:00:00');
set('予約できる特別日', SP);
d = await slots();
check('過ぎた特別日（1/16）は消え、先の特別日（1/23）は残る', !dayOf(d, '2027-01-16') && dayOf(d, '2027-01-23') && same(dayOf(d, '2027-01-23').slots, want));

console.log(failed ? '\n❌ ' + failed + ' 件の失敗' : '\n✅ すべて通りました');
process.exit(failed ? 1 : 0);
