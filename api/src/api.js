// 画面から呼ばれる操作。動きは元の Apps Script（Code.gs）と同じ。
// 記録は D1 に書き、Google（カレンダー・写真・メール・表への写し）と LINE は c.job() にためて後から行う。
import { readReceipt } from './receipt.js';
import { askYui, refreshInfo, viewInfo, keepFile, putFile, getFile, findFile, putExpense, dropExpense, ackExpense, keepDelivery, dropDelivery, viewDelivery } from './expense.js';
import { AppError, fmt, parts, parseDate, parseDateTime, timeStr, toMin, fromMin, wdOf, distance, isEmail, DAY } from './lib.js';
import { P } from './ctx.js';

const ACTIONS = ['出勤', '休憩開始', '休憩終了', '退勤'];
const KINDS = ['勤務可能', '休み希望', '打ち合わせ', 'その他', '撮影', '日勤', '子供'];
const YMD = /^\d{4}-\d{2}-\d{2}$/, YM = /^\d{4}-\d{2}$/, HM = /^\d{1,2}:\d{2}$/;
const md = d => Number(d.slice(5, 7)) + '/' + Number(d.slice(8));
// 新しい行の番号（= スプレッドシートの行番号）。1行目は見出しなので、空の表でも 2 から始める
const nextId = t => `(SELECT COALESCE(MAX(id), 1) + 1 FROM ${t})`;

/* ---------------- 打刻の状態 ---------------- */

const STATE = {
  null: { status: '未出勤', next: ['出勤'] },
  '出勤': { status: '勤務中', next: ['休憩開始', '退勤'] },
  '休憩終了': { status: '勤務中', next: ['休憩開始', '退勤'] },
  '休憩開始': { status: '休憩中', next: ['休憩終了'] },
  '退勤': { status: '退勤済み', next: ['出勤'] },
};

/** 最近の有効な打刻（古い順）。name を省くと全員分 */
async function recentPunches(c, name) {
  const since = c.now - 72 * 3600e3, d3 = fmt(c.now - 3 * DAY, 'yyyy-MM-dd');
  const q = name
    ? c.db.prepare("SELECT id, at, date, name, action FROM punches WHERE status = '有効' AND name = ?3 AND (at >= ?1 OR date >= ?2) ORDER BY at, id").bind(since, d3, name)
    : c.db.prepare("SELECT id, at, date, name, action FROM punches WHERE status = '有効' AND (at >= ?1 OR date >= ?2) ORDER BY at, id").bind(since, d3);
  return (await q.all()).results;
}

/** いまの勤務（夜勤で日付をまたいでも、出勤した日の勤務として扱う）。mine = その人の有効な打刻（古い順） */
function stateOf(mine, now) {
  const last = mine[mine.length - 1];
  let date = fmt(now, 'yyyy-MM-dd');
  if (last && last.action !== '退勤' && now - last.at < 20 * 3600e3) date = last.date;
  const ev = mine.filter(r => r.date === date);
  const lastAct = ev.length ? ev[ev.length - 1].action : null;
  const st = STATE[lastAct] || STATE.null;
  return { date, status: st.status, next: st.next, history: ev.map(r => ({ act: r.action, time: fmt(r.at, 'M/d HH:mm') })) };
}
async function todayState(c, name) { return stateOf(await recentPunches(c, name), c.now); }

/* ---------------- 月次の計算 ---------------- */

/** 退勤時刻の表示（翌日なら 24:30 のように表す） */
function endLabel(start, end) {
  if (fmt(start, 'yyyy-MM-dd') === fmt(end, 'yyyy-MM-dd')) return fmt(end, 'HH:mm');
  return (Number(fmt(end, 'H')) + 24) + ':' + fmt(end, 'mm');
}
function nightMinutes(a, b) {
  let n = 0;
  for (let t = a; t < b; t += 60000) {
    const hr = Math.floor(((t / 3600000) + 9) % 24);
    if (hr >= 22 || hr < 5) n++;
  }
  return n;
}
/** 1人1日ごとに出勤〜退勤・休憩・残業・深夜(22-5時)を計算（分） */
export async function summarize(c, y, m, name) {
  const prefix = y + '-' + ('0' + m).slice(-2);
  const std = (Number(c.getSetting('所定労働時間(時間)')) || 8) * 60;
  const q = name
    ? c.db.prepare("SELECT at, date, name, action, report FROM punches WHERE status = '有効' AND date >= ?1 AND date <= ?2 AND name = ?3 ORDER BY id").bind(prefix + '-00', prefix + '-99', name)
    : c.db.prepare("SELECT at, date, name, action, report FROM punches WHERE status = '有効' AND date >= ?1 AND date <= ?2 ORDER BY id").bind(prefix + '-00', prefix + '-99');
  const groups = {};
  for (const r of (await q.all()).results) {
    const k = r.name + '|' + r.date;
    (groups[k] = groups[k] || []).push({ at: r.at, act: r.action, report: r.report });
  }
  return Object.keys(groups).sort().map(k => {
    const [nm, date] = k.split('|');
    const ev = groups[k].sort((a, b) => a.at - b.at);
    // 出勤〜退勤の区間ごとに計算（1日に2回以上の勤務に対応）
    const segs = [];
    let cur = null, bs = null, brk = 0, warn = '', report = '';
    ev.forEach(e => {
      if (e.act === '出勤') {
        if (cur) { warn = '退勤なし'; segs.push(cur); }
        cur = { in: e.at, out: null, brk: 0 };
      } else if (e.act === '休憩開始') {
        bs = e.at;
      } else if (e.act === '休憩終了') {
        if (bs && cur) cur.brk += (e.at - bs) / 60000;
        bs = null;
      } else if (e.act === '退勤') {
        if (!cur) { warn = '出勤なし'; return; }
        if (bs) { cur.brk += (e.at - bs) / 60000; bs = null; warn = '休憩終了なし'; }
        cur.out = e.at; segs.push(cur); cur = null;
        if (e.report) report = report ? report + ' / ' + e.report : e.report;
      }
    });
    if (cur) { warn = '退勤なし'; segs.push(cur); }
    let work = 0, night = 0;
    segs.forEach(sg => {
      brk += sg.brk;
      if (sg.out) { work += Math.max(0, (sg.out - sg.in) / 60000 - sg.brk); night += nightMinutes(sg.in, sg.out); }
    });
    const span = segs.map(sg => fmt(sg.in, 'HH:mm') + '〜' + (sg.out ? endLabel(sg.in, sg.out) : '?')).join(' / ');
    const lastOut = segs.length ? segs[segs.length - 1].out : null;
    return { name: nm, date, in: segs.length ? fmt(segs[0].in, 'HH:mm') : '',
      out: lastOut ? endLabel(segs[0].in, lastOut) : '',
      span, brk, work, over: Math.max(0, work - std), night, report, warn };
  });
}

/* ---------------- ログイン ---------------- */

/** ログイン：名前とPINを確認して今日の状態を返す */
async function login(c, name, pin, ym) {
  c.auth(name, pin);
  const admin = c.isAdmin(name);
  const [state, cal, now] = await Promise.all([
    todayState(c, name),
    ym ? calendarData(c, name, ym) : null,
    admin ? nowStatusData(c) : null,
  ]);
  return { name, state, cal, now, photoRequired: c.photoRequired(name), geo: !!c.getSetting('職場の緯度'), isAdmin: admin, isFamily: c.isFamily(name) };
}

/** ログイン画面の名前一覧（家族は専用URLで入るので出さない） */
async function getStaffNames(c) { return c.staffNames(); }

/** 家族の専用URL（?k=合言葉）からログイン: 合言葉は16文字以上。名前を返す */
async function keyLogin(c, key) {
  key = String(key || '');
  if (key.length < 16) c.deny('URLが正しくありません');
  const r = c.staffRows().find(r => r[P.NAME] && r[P.ACTIVE] !== 'いいえ' && String(r[P.ROLE] || '').trim() === '家族' && String(r[P.PIN]) === key);
  if (!r) c.deny('URLが正しくありません');
  return String(r[P.NAME]);
}

/* ---------------- 打刻 ---------------- */

/** 打刻。p: {name, pin, action, photo(base64 dataURL), lat, lng, report} */
async function punch(c, p) {
  p = p || {};
  c.auth(p.name, p.pin);
  if (c.isFamily(p.name)) throw new AppError('この名前では打刻できません');
  const [mine, mx] = await Promise.all([
    recentPunches(c, p.name),
    c.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM punches WHERE name = ?').bind(p.name).first(),
  ]);
  const state = stateOf(mine, c.now);
  if (state.next.indexOf(p.action) < 0) throw new AppError('今は「' + state.next.join('／') + '」しか押せません');

  // 位置チェック
  let dist = '';
  const wlat = Number(c.getSetting('職場の緯度')), wlng = Number(c.getSetting('職場の経度'));
  if (wlat && wlng) {
    if (p.lat == null) throw new AppError('位置情報を許可してください');
    dist = Math.round(distance(wlat, wlng, p.lat, p.lng));
    const r = Number(c.getSetting('打刻できる半径(m)')) || 300;
    if (dist > r) throw new AppError('職場から' + dist + 'm離れています（' + r + 'm以内で打刻してください）');
  }

  // 写真（出勤時）。ドライブへの保存は後から行う
  let photo = '';
  if (p.action === '出勤') {
    if (p.photo) {
      if (!/^data:(image\/\w+);base64,(.+)$/.test(p.photo)) throw new AppError('写真の形式が読めませんでした');
      if (p.photo.length > 1500000) throw new AppError('写真が大きすぎます。撮り直してください');
      photo = p.photo;
    } else if (c.photoRequired(p.name)) throw new AppError('開始前の写真を添付してください');
  }

  // 同時に2回押されても1件だけ入るように、直前に読んだ「最後の打刻」から変わっていないときだけ書く
  const res = await c.db.prepare(
    `INSERT INTO punches (id, at, date, name, action, photo, lat, lng, dist, report, status, note)
     SELECT ${nextId('punches')}, ?1, ?2, ?3, ?4, '', ?5, ?6, ?7, ?8, '有効', ''
     WHERE (SELECT COALESCE(MAX(id), 0) FROM punches WHERE name = ?3) = ?9`
  ).bind(c.now, state.date, p.name, p.action, p.lat == null ? '' : String(p.lat), p.lng == null ? '' : String(p.lng), String(dist), String(p.report || ''), mx.m).run();
  if (!res.meta.changes) {
    const st2 = await todayState(c, p.name);
    throw new AppError('今は「' + st2.next.join('／') + '」しか押せません');
  }
  const id = res.meta.last_row_id;
  c.job('row', { tab: 'punches', id });
  if (photo) {
    await c.db.prepare('INSERT OR REPLACE INTO photos (punch_id, data) VALUES (?, ?)').bind(id, photo).run();
    c.job('photo', { id, name: p.name, at: c.now });
  }
  c.notify(p.name + ' さん ' + p.action + ' ' + fmt(c.now, 'HH:mm') + (p.report ? '\n日報: ' + p.report : ''));

  mine.push({ id, at: c.now, date: state.date, name: p.name, action: p.action });
  mine.sort((a, b) => a.at - b.at || a.id - b.id);
  return stateOf(mine, c.now);
}

/** 打刻の修正。承認なしで即反映。元の打刻は「修正済」で残る */
async function requestFix(c, p) {
  p = p || {};
  c.auth(p.name, p.pin);
  if (!p.date || !p.time || !p.action) throw new AppError('日付・種別・時刻を入れてください');
  if (!p.reason) throw new AppError('理由を入れてください');
  if (!YMD.test(p.date) || !HM.test(p.time) || ACTIONS.indexOf(p.action) < 0) throw new AppError('日付・種別・時刻を入れてください');
  const d = p.date;
  let at = parseDateTime(d, timeStr(p.time));
  const lv = (await c.db.prepare('SELECT id, at, action, status FROM punches WHERE name = ? AND date = ? ORDER BY id').bind(p.name, d).all()).results;
  // 夜勤：出勤より前の時刻の退勤・休憩は翌日の時刻とみなす
  if (p.action !== '出勤') {
    const inRow = lv.find(x => x.action === '出勤' && x.status === '有効');
    if (inRow && at < inRow.at) at += DAY;
  }
  // 同じ勤務日・同じ種別で、いちばん近い時刻（6時間以内）の打刻だけ「修正済」にする
  let best = null, bestDiff = 6 * 3600e3;
  for (const x of lv) {
    if (x.action === p.action && x.status === '有効') {
      const diff = Math.abs(x.at - at);
      if (diff <= bestDiff) { bestDiff = diff; best = x; }
    }
  }
  const db = c.db, stmts = [];
  if (best) stmts.push(db.prepare("UPDATE punches SET status = '修正済' WHERE id = ?").bind(best.id));
  stmts.push(db.prepare(`INSERT INTO punches (id, at, date, name, action, status, note) VALUES (${nextId('punches')}, ?, ?, ?, ?, '有効', ?)`)
    .bind(at, d, p.name, p.action, '修正申請で追加（' + p.reason + '）'));
  stmts.push(db.prepare(`INSERT INTO fixes (id, created_at, name, date, action, time, reason, status, applied) VALUES (${nextId('fixes')}, ?, ?, ?, ?, ?, ?, '承認', ?)`)
    .bind(c.now, p.name, d, p.action, p.time, String(p.reason), '反映済み ' + fmt(c.now, 'MM/dd HH:mm')));
  const out = await db.batch(stmts);
  if (best) c.job('row', { tab: 'punches', id: best.id });
  c.job('row', { tab: 'punches', id: out[out.length - 2].meta.last_row_id });
  c.job('row', { tab: 'fixes', id: out[out.length - 1].meta.last_row_id });
  c.notify(p.name + ' さんが打刻を修正: ' + p.date + ' ' + p.action + ' → ' + p.time + '（' + p.reason + '）');
  // 修正はLINEやメールで知らせない（オーナー決定）
  return todayState(c, p.name);
}

/** 本人の今月の勤務時間 */
async function myMonth(c, name, pin) {
  c.auth(name, pin);
  const t = parts(c.now);
  const days = (await summarize(c, t.y, t.M, name)).filter(d => d.name === name);
  const total = days.reduce((s, d) => s + d.work, 0);
  return { days: days.length, hours: Math.round(total / 6) / 10 };
}

/* ---------------- 管理者：いまの勤務状況 ---------------- */

async function nowStatus(c, name, pin) {
  c.auth(name, pin);
  if (!c.isAdmin(name)) throw new AppError('管理者だけが見られます');
  return nowStatusData(c);
}
async function nowStatusData(c) {
  const today = fmt(c.now, 'yyyy-MM-dd');
  const [all, pl] = await Promise.all([
    recentPunches(c),
    c.db.prepare("SELECT name, kind, start_t, end_t FROM plans WHERE date = ? AND status = '承認' ORDER BY id").bind(today).all(),
  ]);
  return c.staffNames().map(n => {
    const st = stateOf(all.filter(r => r.name === n), c.now);
    const h = st.history;
    const last = h.length ? h[h.length - 1] : null;
    const firstIn = h.find(x => x.act === '出勤');
    // 今日の予定（勤務・休み）
    const plans = pl.results.filter(r => r.name === n && r.kind !== '打ち合わせ' && r.kind !== 'その他' && r.kind !== '子供')
      .map(r => r.kind === '休み希望' ? '休み' : r.kind === '撮影' ? '撮影' + (timeStr(r.start_t) ? ' ' + timeStr(r.start_t) + '〜' + timeStr(r.end_t) : '') : timeStr(r.start_t) + '〜' + timeStr(r.end_t));
    return { name: n, status: st.status, since: last ? last.time : '', firstIn: firstIn ? firstIn.time : '', plan: plans.join(' / ') };
  });
}

/* ---------------- アプリ内カレンダー ---------------- */

/** 月の予定と実績をまとめて返す。ym = 'yyyy-MM' */
async function calendarMonth(c, name, pin, ym) {
  c.auth(name, pin);
  return calendarData(c, name, ym);
}
async function calendarData(c, name, ym) {
  if (!YM.test(String(ym || ''))) throw new AppError('月の指定が正しくありません');
  const admin = c.isAdmin(name);
  const family = c.isFamily(name), famNames = c.familyNames();
  // 見える予定: 管理者=全部、スタッフ=家族の予定以外、家族=自分と管理者（片山さん）と全員あて
  // 子供の予定は家族と管理者だけ（スタッフには見せない）
  const canSee = (who, kind) => admin ? true : family ? (who === name || who === '全員' || c.isAdmin(who)) : (famNames.indexOf(String(who)) < 0 && kind !== '子供');
  const [y, m] = ym.split('-').map(Number);
  const [pv, days] = await Promise.all([
    c.db.prepare("SELECT * FROM plans WHERE date >= ?1 AND date <= ?2 AND status != '削除' ORDER BY id").bind(ym + '-00', ym + '-99').all(),
    family ? [] : summarize(c, y, m),
  ]);
  const plans = [];
  for (const r of pv.results) {
    if (!canSee(String(r.name), r.kind)) continue;
    plans.push({ row: r.id, name: r.name, kind: r.kind, date: r.date, start: timeStr(r.start_t), end: timeStr(r.end_t),
      memo: r.memo, link: r.link || '', status: r.status || '申請中', mine: r.name === name });
  }
  const worked = days.map(d => ({ name: d.name, date: d.date, in: d.in, out: d.out, span: d.span, hours: Math.round(d.work / 6) / 10, warn: d.warn }));
  // 誕生日（毎年）: 月日だけ返す
  const birthdays = c.staffRows().filter(r => r[P.NAME] && r[P.ACTIVE] !== 'いいえ' && YMD.test(String(r[P.BIRTH] || '')))
    .map(r => ({ name: String(r[P.NAME]), md: String(r[P.BIRTH]).slice(5) }));
  return { plans, worked, birthdays: family ? [] : birthdays.filter(b => famNames.indexOf(b.name) < 0), isAdmin: admin, isFamily: family,
    staff: admin ? c.staffNames().concat(famNames) : c.staffNames() };
}

/** 予定の追加・修正（row があれば修正）。承認は不要（入れた時点で確定） */
async function savePlan(c, p) {
  p = p || {};
  c.auth(p.name, p.pin);
  const admin = c.isAdmin(p.name);
  const mtg = p.kind === '打ち合わせ' || p.kind === 'その他';
  if (KINDS.indexOf(p.kind) < 0) throw new AppError('種類が不正です');
  // 家族は「予定（その他）」「日勤」「子供」だけ。日勤は家族だけ（管理者が家族の分を入れるのはOK）。子供は家族と管理者だけ
  if (c.isFamily(p.name) && ['その他', '日勤', '子供'].indexOf(p.kind) < 0) throw new AppError('種類が不正です');
  if (p.kind === '子供' && !admin && !c.isFamily(p.name)) throw new AppError('種類が不正です');
  if (p.kind === '子供' && !p.memo) throw new AppError('内容を入れてください');
  if (p.kind === '日勤' && !c.isFamily(admin && p.forName ? p.forName : p.name)) throw new AppError('日勤は家族の予定だけです');
  if (!p.date) throw new AppError('日付を選んでください');
  if (!YMD.test(p.date)) throw new AppError('日付を選んでください');
  const needTime = p.kind === '勤務可能' || p.kind === '打ち合わせ' || ((p.kind === 'その他' || p.kind === '撮影' || p.kind === '日勤' || p.kind === '子供') && (p.start || p.end));
  if (needTime && (!p.start || !p.end)) throw new AppError('開始と終了の時刻を入れてください');
  if (needTime && p.start === p.end) throw new AppError('開始と終了が同じ時刻です');
  if (mtg && !p.memo) throw new AppError('内容を入れてください');
  const link = mtg ? String(p.link || '').trim() : '';
  if (link && !/^https?:\/\//.test(link)) throw new AppError('リンクは http から始まるURLを入れてください');
  let who = p.name;
  if (admin && p.forName) who = p.forName;
  if (who === '全員' && !mtg) throw new AppError('「全員」は打ち合わせ・その他のときだけ選べます');
  const label = p.date + ' ' + p.kind + (p.start ? ' ' + p.start + '〜' + p.end : '') + (p.memo && (mtg || p.kind === '撮影' || p.kind === '日勤' || p.kind === '子供') ? ' ' + p.memo : '');
  const v = [String(who), p.kind, p.date, String(p.start || ''), String(p.end || ''), String(p.memo || ''), '承認', link];
  if (p.row) {
    const cur = await c.db.prepare('SELECT name FROM plans WHERE id = ?').bind(p.row).first();
    if (!cur) throw new AppError('予定が見つかりません（ほかの人が消した可能性があります）');
    if (cur.name !== p.name && !admin) throw new AppError('自分の予定だけ修正できます');
    await c.db.prepare('UPDATE plans SET name = ?, kind = ?, date = ?, start_t = ?, end_t = ?, memo = ?, status = ?, link = ? WHERE id = ?').bind(...v, p.row).run();
    c.job('plan', { id: Number(p.row), recreate: true }); // 古いカレンダー予定を外して作り直す
    c.notify(who + ' の予定が修正されました: ' + label + (link ? '\n' + link : ''));
  } else {
    const res = await c.db.prepare(`INSERT INTO plans (id, created_at, name, kind, date, start_t, end_t, memo, status, link) VALUES (${nextId('plans')}, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(c.now, ...v).run();
    c.job('plan', { id: res.meta.last_row_id, recreate: false });
    c.notify(who + ' の予定: ' + label + (link ? '\n' + link : ''));
  }
  return calendarData(c, p.name, p.date.slice(0, 7));
}

async function deletePlan(c, name, pin, row) {
  c.auth(name, pin);
  const cur = await c.db.prepare('SELECT name, kind, date FROM plans WHERE id = ?').bind(row).first();
  if (!cur) throw new AppError('予定が見つかりません（ほかの人が消した可能性があります）');
  if (cur.name !== name && !c.isAdmin(name)) throw new AppError('自分の予定だけ削除できます');
  await c.db.prepare("UPDATE plans SET status = '削除' WHERE id = ?").bind(row).run();
  c.job('plan', { id: Number(row), recreate: false });
  c.notify(cur.name + ' さんの予定が削除されました: ' + cur.date + ' ' + cur.kind);
  return calendarData(c, name, cur.date.slice(0, 7));
}

/** 管理者が承認／却下 */
async function decidePlan(c, name, pin, row, decision) {
  c.auth(name, pin);
  if (!c.isAdmin(name)) throw new AppError('管理者だけが承認できます');
  if (['承認', '却下'].indexOf(decision) < 0) throw new AppError('不正な操作です');
  const cur = await c.db.prepare('SELECT name, kind, date FROM plans WHERE id = ?').bind(row).first();
  if (!cur) throw new AppError('予定が見つかりません（ほかの人が消した可能性があります）');
  await c.db.prepare('UPDATE plans SET status = ? WHERE id = ?').bind(decision, row).run();
  c.job('plan', { id: Number(row), recreate: false });
  if (decision === '却下') c.mailStaff(cur.name, cur.kind + 'が却下されました', cur.date);
  return calendarData(c, name, cur.date.slice(0, 7));
}

/* ---------------- ToDo ---------------- */

/** ToDo一覧。管理者は全員分、それ以外は自分と「全員」宛て */
async function todoList(c, name, pin) {
  c.auth(name, pin);
  return todoData(c, name);
}
async function todoData(c, name) {
  const admin = c.isAdmin(name);
  const rows = (await c.db.prepare('SELECT * FROM todos ORDER BY rid').all()).results;
  const list = rows.filter(r => r.id && (admin || r.name === name || r.name === '全員'))
    .map(r => ({ id: String(r.id), name: r.name, text: r.text, due: String(r.due || ''), done: r.done === '済',
      doneAt: r.done_at ? fmt(r.done_at, 'M/d HH:mm') : '', by: r.by }));
  return { list, isAdmin: admin, staff: c.staffNames() };
}
async function todoRow(c, id) {
  const r = await c.db.prepare('SELECT * FROM todos WHERE id = ? ORDER BY rid LIMIT 1').bind(String(id)).first();
  if (!r) throw new AppError('ToDoが見つかりません（ほかの人が消した可能性があります）');
  return r;
}
async function todoSave(c, p) {
  p = p || {};
  c.auth(p.name, p.pin);
  if (!p.text) throw new AppError('内容を入れてください');
  const admin = c.isAdmin(p.name);
  const who = admin && p.forName ? p.forName : p.name;
  if (p.id) {
    const cur = await todoRow(c, p.id);
    if (cur.name !== p.name && cur.by !== p.name && !admin) throw new AppError('自分のToDoだけ直せます');
    await c.db.prepare('UPDATE todos SET name = ?, text = ?, due = ? WHERE rid = ?').bind(who, String(p.text), String(p.due || ''), cur.rid).run();
  } else {
    await c.db.prepare("INSERT INTO todos (id, created_at, name, text, due, done, done_at, by) VALUES (?, ?, ?, ?, ?, '', NULL, ?)")
      .bind(crypto.randomUUID().slice(0, 8), c.now, who, String(p.text), String(p.due || ''), p.name).run();
  }
  c.job('todos', {});
  return todoData(c, p.name);
}
async function todoToggle(c, name, pin, id) {
  c.auth(name, pin);
  const cur = await todoRow(c, id);
  if (cur.name !== name && cur.name !== '全員' && cur.by !== name && !c.isAdmin(name)) throw new AppError('このToDoは操作できません');
  const done = cur.done !== '済';
  await c.db.prepare('UPDATE todos SET done = ?, done_at = ? WHERE rid = ?').bind(done ? '済' : '', done ? c.now : null, cur.rid).run();
  if (done) c.notify(name + ' さんがToDoを完了: ' + cur.text);
  c.job('todos', {});
  return todoData(c, name);
}
async function todoDelete(c, name, pin, id) {
  c.auth(name, pin);
  const cur = await todoRow(c, id);
  if (cur.name !== name && cur.by !== name && !c.isAdmin(name)) throw new AppError('自分のToDoだけ消せます');
  await c.db.prepare('DELETE FROM todos WHERE rid = ?').bind(cur.rid).run();
  c.job('todos', {});
  return todoData(c, name);
}

/* ---------------- 日報 ---------------- */

/** 日報：その日の自分の日報＋最近の日報（管理者は全員分） */
async function reportGet(c, name, pin, date) {
  c.auth(name, pin);
  return reportData(c, name, date);
}
async function reportData(c, name, date) {
  const admin = c.isAdmin(name), db = c.db;
  const shape = r => ({ date: r.date, name: r.name, done: r.done, next: r.next, memo: r.memo, at: r.updated_at ? fmt(r.updated_at, 'M/d HH:mm') : '' });
  const [mine, recent, quick] = await db.batch([
    db.prepare("SELECT * FROM reports WHERE date = ? AND name = ? AND date != '' AND name != '' ORDER BY id LIMIT 1").bind(String(date || ''), name),
    admin ? db.prepare("SELECT * FROM reports WHERE date != '' AND name != '' ORDER BY date DESC, id DESC LIMIT 30")
          : db.prepare("SELECT * FROM reports WHERE date != '' AND name = ? ORDER BY date DESC, id DESC LIMIT 30").bind(name),
    // 退勤時のひとこと日報も表示
    admin ? db.prepare("SELECT date, name, report FROM punches WHERE action = '退勤' AND report != '' AND status = '有効' ORDER BY id DESC LIMIT 30")
          : db.prepare("SELECT date, name, report FROM punches WHERE action = '退勤' AND report != '' AND status = '有効' AND name = ? ORDER BY id DESC LIMIT 30").bind(name),
  ]);
  return { mine: mine.results[0] ? shape(mine.results[0]) : null, recent: recent.results.map(shape),
    quick: quick.results.reverse().map(r => ({ date: r.date, name: r.name, text: r.report })), isAdmin: admin };
}
async function reportSave(c, p) {
  p = p || {};
  c.auth(p.name, p.pin);
  if (!p.date) throw new AppError('日付を選んでください');
  if (!YMD.test(p.date)) throw new AppError('日付を選んでください');
  if (!p.done && !p.next && !p.memo) throw new AppError('どれか1つは書いてください');
  const cur = await c.db.prepare('SELECT id FROM reports WHERE date = ? AND name = ? ORDER BY id LIMIT 1').bind(p.date, p.name).first();
  const v = [String(p.done || ''), String(p.next || ''), String(p.memo || ''), c.now];
  let id;
  if (cur) { id = cur.id; await c.db.prepare('UPDATE reports SET done = ?, next = ?, memo = ?, updated_at = ? WHERE id = ?').bind(...v, id).run(); }
  else id = (await c.db.prepare(`INSERT INTO reports (id, date, name, done, next, memo, updated_at) VALUES (${nextId('reports')}, ?, ?, ?, ?, ?, ?)`).bind(p.date, p.name, ...v).run()).meta.last_row_id;
  c.job('row', { tab: 'reports', id });
  const body = p.name + ' さんの日報（' + p.date + '）' + (cur ? '【更新】' : '') +
    '\n\n■ やったこと\n' + (p.done || '-') + '\n\n■ 明日やること\n' + (p.next || '-') + '\n\n■ メモ\n' + (p.memo || '-') +
    '\n\nアプリで見る: ' + c.env.APP_URL;
  c.notify(body);
  // 管理者（片山）に通知。LINEが送れればLINE、だめならメール。管理者本人が書いたときは送らない
  if (!c.isAdmin(p.name) && c.reportNotify(p.name)) {
    const admin = c.getSetting('管理者メール');
    c.line('【日報】' + body, admin ? { to: admin, subject: '【日報】' + p.name + '（' + p.date + '）' + (cur ? ' 更新' : ''), body } : null);
  }
  return reportData(c, p.name, p.date);
}

/* ---------------- 会社概要・プロフィール ---------------- */

function profileOf(r) {
  return { name: String(r[P.NAME]), birthday: String(r[P.BIRTH] || ''), address: String(r[P.ADDR] || ''), phone: String(r[P.TEL] || '') };
}

/** 会社概要と、自分のプロフィール（名簿は全員が見られる。Gmail は本人と管理者だけ） */
async function infoGet(c, name, pin) {
  c.auth(name, pin);
  return infoData(c, name);
}
async function infoData(c, name) {
  const company = (await c.db.prepare('SELECT label, text, link FROM company ORDER BY pos').all()).results;
  const staff = c.staffRows().filter(r => r[P.NAME] && r[P.ACTIVE] !== 'いいえ' && String(r[P.ROLE] || '').trim() !== '家族');
  const meRow = staff.find(r => String(r[P.NAME]) === String(name));
  const admin = c.isAdmin(name);
  return {
    company: company.filter(r => r.label).map(r => ({ label: String(r.label), text: String(r.text || ''), link: String(r.link || '') })),
    me: meRow ? Object.assign(profileOf(meRow), { gmail: String(meRow[P.GMAIL] || '') }) : { name, birthday: '', address: '', phone: '', gmail: '' },
    all: staff.map(r => admin ? Object.assign(profileOf(r), { gmail: String(r[P.GMAIL] || '') }) : profileOf(r)),
    isAdmin: admin,
  };
}

/** プロフィールの保存。本人は自分の分だけ、管理者は全員分を直せる */
async function profileSave(c, p) {
  p = p || {};
  c.auth(p.name, p.pin);
  const target = p.target && c.isAdmin(p.name) ? p.target : p.name;
  if (p.birthday && !YMD.test(p.birthday)) throw new AppError('誕生日の形がおかしいです');
  const r = c.rowOf(target);
  if (!r) throw new AppError('スタッフが見つかりません');
  const birthday = String(p.birthday || ''), address = String(p.address || '').slice(0, 200), phone = String(p.phone || '').slice(0, 30);
  let resync = false;
  if (p.gmail !== undefined) {
    const gmail = String(p.gmail || '').trim();
    if (gmail && !isEmail(gmail)) throw new AppError('メールアドレスの形がおかしいです');
    resync = String(r[P.GMAIL] || '') !== gmail; // Gmail が変わったら、これからの予定の通知を付け直す
    await c.db.prepare('UPDATE staff SET birthday = ?, address = ?, phone = ?, gmail = ? WHERE name = ?').bind(birthday, address, phone, gmail, String(target)).run();
    r[P.GMAIL] = gmail;
  } else {
    await c.db.prepare('UPDATE staff SET birthday = ?, address = ?, phone = ? WHERE name = ?').bind(birthday, address, phone, String(target)).run();
  }
  r[P.BIRTH] = birthday; r[P.ADDR] = address; r[P.TEL] = phone;
  c.job('staff', { name: String(target), resync });
  return infoData(c, p.name);
}

/* ---------------- 予約ページ（片山さんの空き時間を外の人に） ---------------- */
// 設定: 予約ページの合言葉 / 予約の曜日 / 予約の受付時間 / 予約の枠(分) / 予約できる日数 / 予約ページの見出し / 予約できない時間 / 予約できる特別日
//       予約のZoom URL / 予約のZoom ID・パスコード / 予約の用件 / オフラインの場所
// 予定の中身は出さず、空いている枠だけを返す。予約は自動で確定し、片山さんの「打ち合わせ」に入る

function bookCheck(c, token) {
  const t = String(c.getSetting('予約ページの合言葉') || '');
  if (!t || String(token || '') !== t) c.deny('このURLは使えません');
}
function bookOwner(c) {
  const r = c.staffRows().find(r => r[P.NAME] && r[P.ACTIVE] !== 'いいえ' && r[P.ADMIN] === 'はい');
  return r ? String(r[P.NAME]) : '';
}

/** 予約ページで選ぶ用件。設定「予約の用件」にカンマ区切りで書く（無ければ下の3つ） */
const PURPOSES = ['結 無料相談', '結 打ち合わせ', '結 最終打ち合わせ'];
function bookPurposes(c) {
  const list = String(c.getSetting('予約の用件') || '').split(/[,、，\n]/).map(x => x.trim().slice(0, 40)).filter(Boolean);
  const uniq = list.filter((x, i) => list.indexOf(x) === i);
  return uniq.length ? uniq : PURPOSES;
}

/** 打ち合わせの形式。予約ページでどちらかを必ず選ぶ（空き枠はどちらも同じ。片山さんの空き状況から出す） */
const MEETS = ['オンライン', 'オフライン'];
/** メール・LINE・画面に出す用件: 「結 無料相談（オンライン）」。形式を選ぶ前に入った予約は用件だけ、用件を選ぶ前の予約は空 */
const bookWhat = (purpose, meet) => purpose + (purpose && meet ? '（' + meet + '）' : '');

/** 日付ごとの埋まっている時間帯（分）。終日の予定は、休みと撮影だけその日全部 */
async function bookBusy(c, owner) {
  const busy = {}; // date -> [[s,e]]
  const add = (d, s, e) => { (busy[d] = busy[d] || []).push([s, e]); };
  const from = fmt(c.now - 2 * DAY, 'yyyy-MM-dd');
  const rows = (await c.db.prepare("SELECT kind, date, start_t, end_t FROM plans WHERE status = '承認' AND (name = ?1 OR name = '全員') AND kind != '勤務可能' AND date >= ?2 ORDER BY id").bind(owner, from).all()).results;
  for (const r of rows) {
    const d = r.date, st = timeStr(r.start_t), en = timeStr(r.end_t);
    // 時間なし（終日）の予定は、休みと撮影だけ一日ふさがる扱い（結婚式の日付や飲み会などのメモはふさがない）
    if (!st) { if (r.kind === '休み希望' || r.kind === '撮影') add(d, 0, 24 * 60); continue; }
    const s = toMin(st), e = toMin(en || st);
    if (e <= s) { // 日またぎ
      add(d, s, 24 * 60);
      add(fmt(parseDate(d) + DAY, 'yyyy-MM-dd'), 0, e);
    } else add(d, s, e);
  }
  return busy;
}

/**
 * 特別に予約を受ける日。設定「予約できる特別日」に、日付と時間帯を書く（日は「;」か改行で区切る。時間帯はカンマ区切りで複数OK）
 *   例: 2027-01-16 09:00-17:00,21:00-23:00; 2027-01-23 09:00-17:00,21:00-23:00
 * 書かれた日は、曜日・祝日・「予約できない時間」・「予約できる日数」に関係なく、書かれた時間帯で枠を出す
 * （片山さんの予定が入っている時間は、ふだんどおり除く）。時間帯を書かなければ、ふだんの「予約の受付時間」
 * 返すのは 日付 -> [[開始分, 終了分]]（時間帯なしは空の配列）
 */
function bookExtraDays(c) {
  const out = new Map();
  const text = String(c.getSetting('予約できる特別日') || '');
  const dateRe = /(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/g, hits = [];
  for (let m; (m = dateRe.exec(text));) hits.push(m);
  hits.forEach((m, i) => {
    const d = m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
    if (fmt(parseDate(d), 'yyyy-MM-dd') !== d) return; // 2027-02-30 のような、ない日付
    // この日付の後ろから、次の日付の手前までに書いてある時間帯
    const tail = text.slice(m.index + m[0].length, i + 1 < hits.length ? hits[i + 1].index : text.length);
    const list = out.get(d) || [];
    for (const r of tail.matchAll(/(\d{1,2}:\d{2})\s*[-〜~～]\s*(\d{1,2}:\d{2})/g)) {
      const s = toMin(r[1]), e = toMin(r[2]);
      if (e > s && e <= 24 * 60) list.push([s, e]);
    }
    out.set(d, list);
  });
  return out;
}

async function bookSlots(c, token) {
  bookCheck(c, token);
  return slotsData(c);
}
async function slotsData(c) {
  const owner = bookOwner(c), now = c.now;
  const days = String(c.getSetting('予約の曜日') || '月火水木金');
  // 受付時間は複数OK（例: 09:00-16:00,21:00-23:00）
  const ranges = String(c.getSetting('予約の受付時間') || '10:00-19:00').split(/[,、，]/).map(x => x.trim()).filter(Boolean)
    .map(x => x.split(/[-〜~]/).map(toMin));
  const len = Number(c.getSetting('予約の枠(分)')) || 60;
  const ahead = Number(c.getSetting('予約できる日数')) || 14;
  const [busy, hol] = await Promise.all([
    bookBusy(c, owner),
    // 祝日も受け付けない（祝日だけ。クリスマスなどの行事は入っていない）
    c.db.prepare('SELECT date FROM holidays WHERE date >= ? AND date <= ?').bind(fmt(now - DAY, 'yyyy-MM-dd'), fmt(now + (ahead + 2) * DAY, 'yyyy-MM-dd')).all(),
  ]);
  const holidays = new Set(hol.results.map(r => r.date));
  // 予約できない時間（例: 火14:00-18:00,木09:00-11:00,毎日18:00-21:00）。曜日を書かなければ毎日
  const blocks = String(c.getSetting('予約できない時間') || '').split(/[,、，]/).map(x => x.trim()).filter(Boolean).map(x => {
    const m = x.match(/^([日月火水木金土]*|毎日)\s*(\d{1,2}:\d{2})\s*[-〜~]\s*(\d{1,2}:\d{2})$/);
    return m ? { days: m[1] === '毎日' ? '' : m[1], s: toMin(m[2]), e: toMin(m[3]) } : null;
  }).filter(Boolean);
  const nowD = fmt(now, 'yyyy-MM-dd'), nowM = toMin(fmt(now, 'HH:mm')) + 60; // 1時間後から
  // 特別に予約を受ける日（設定「予約できる特別日」）。予約できる日数より先の日も、日付の順で後ろに足す（過ぎた日は出さない）
  const extra = bookExtraDays(c);
  const dates = [];
  for (let i = 0; i <= ahead; i++) dates.push(fmt(now + i * DAY, 'yyyy-MM-dd'));
  const lastD = dates[dates.length - 1];
  [...extra.keys()].filter(d => d > lastD).sort().forEach(d => dates.push(d));
  const out = [];
  for (const d of dates) {
    const wd = wdOf(d), sp = extra.get(d);
    // 特別日は、曜日・祝日・「予約できない時間」を見ない。片山さんの予定（終日の休み・撮影も）だけを除く
    if (!sp && (days.indexOf(wd) < 0 || holidays.has(d))) continue;
    const b = sp ? busy[d] || [] : (busy[d] || []).concat(blocks.filter(x => !x.days || x.days.indexOf(wd) >= 0).map(x => [x.s, x.e]));
    const slots = [];
    (sp && sp.length ? sp : ranges).forEach(([from, to]) => {
      for (let m = from; m + len <= to; m += len) {
        if (d === nowD && m < nowM) continue;
        if (b.some(([s, e]) => m < e && s < m + len)) continue;
        if (slots.indexOf(fromMin(m)) < 0) slots.push(fromMin(m));
      }
    });
    if (sp) slots.sort(); // 時間帯を順不同で書いても、早い時間から並べる
    if (slots.length) out.push({ date: d, wd, slots });
  }
  return { title: String(c.getSetting('予約ページの見出し') || '打ち合わせの予約'), len, days: out, purposes: bookPurposes(c) };
}

// 初回お打合せお申込みフォーム（結）の予約は、管理表_結のメール・LINEとそろえて「2027/01/20(水) 9:00〜10:00」。予約ページの予約は今までどおり
const yuiWhen = (d, wd, s, e) => d.replace(/-/g, '/') + '(' + wd + ') ' + s.replace(/^0/, '') + '〜' + e.replace(/^0/, '');
const whenLine = (d, wd, s, e, yui) => yui ? yuiWhen(d, wd, s, e) : Number(d.slice(5, 7)) + '月' + Number(d.slice(8)) + '日（' + wd + '） ' + s + '〜' + e;

const esc = s => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
/**
 * 予約メールの本文を作る。文面は同じで、URL のところだけが違う:
 *   text = URL をそのまま書く（HTMLを表示できないメーラー向け） / html = URL をボタンにする
 * head = URL の前の文、foot = URL の後ろの文、color = ボタンの色
 */
export function bookMail(head, label, url, foot, color) {
  // 1行がまるごとURLのとき（Zoom）だけリンクにする。お名前などの入力は文字のまま出す
  const line = l => /^https?:\/\/\S+$/.test(l) ? '<a href="' + esc(l) + '" style="color:#1a73e8">' + esc(l) + '</a>' : esc(l);
  const para = t => String(t).split(/\n{2,}/).filter(x => x.trim()).map(x => '<p style="margin:0 0 18px">' + x.trim().split('\n').map(line).join('<br>') + '</p>').join('');
  const button = '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px"><tr>' +
    '<td align="center" bgcolor="' + color + '" style="border-radius:8px;background:' + color + '">' +
    '<a href="' + esc(url) + '" target="_blank" style="display:inline-block;padding:13px 26px;font-size:16px;font-weight:bold;line-height:1.2;color:#ffffff;text-decoration:none;border-radius:8px">' + esc(label) + '</a>' +
    '</td></tr></table>';
  return {
    text: head + '\n' + url + '\n\n' + foot,
    html: '<div style="font-family:-apple-system,BlinkMacSystemFont,\'Hiragino Sans\',\'Yu Gothic\',Meiryo,sans-serif;font-size:15px;line-height:1.7;color:#202124">' +
      para(head) + button + para(foot) + '</div>',
  };
}

/** 予約の確定。p: {token, date, time, purpose, meet, place, guest, email, phone, note}（古い画面は contact に連絡先が1つ入ってくる） */
async function bookCreate(c, p) {
  p = p || {};
  bookCheck(c, p.token);
  const name = String(p.guest || '').trim().slice(0, 50), note = String(p.note || '').trim().slice(0, 300);
  const old = String(p.contact || '').trim();
  const email = String(p.email || (isEmail(old) ? old : '')).trim().slice(0, 100);
  const phone = String(p.phone || (old && !isEmail(old) ? old : '')).trim().slice(0, 40);
  if (!name) throw new AppError('お名前を入れてください');
  if (!email) throw new AppError('メールアドレスを入れてください（予約の確認メールをお送りします）');
  if (!isEmail(email)) throw new AppError('メールアドレスの形が正しくありません');
  if (!YMD.test(p.date || '') || !/^\d{2}:\d{2}$/.test(p.time || '')) throw new AppError('日時を選び直してください');
  // 用件は必ず選ぶ（設定にあるものだけ）。用件を選ぶところがない古い画面のままだと、ここで止まる
  const purpose = String(p.purpose || '').trim();
  if (bookPurposes(c).indexOf(purpose) < 0) throw new AppError('ご用件を選んでください（選ぶところが出ていないときは、ページを開き直してください）');
  // オンライン／オフラインも必ず選ぶ。希望の場所（任意）はオフラインのときだけ受け取る
  const meet = String(p.meet || '').trim();
  if (MEETS.indexOf(meet) < 0) throw new AppError('オンラインかオフラインかを選んでください（選ぶところが出ていないときは、ページを開き直してください）');
  const place = meet === 'オフライン' ? String(p.place || '').trim().slice(0, 100) : '';
  const { code, ...out } = await bookMake(c, p, { name, email, phone, note, purpose, meet, place });
  return out;
}

/**
 * 予約を入れる（予約ページ・初回お打合せお申込みフォームで共通）。o: {name, email, phone, note, purpose, meet, place, zoomLater}
 * zoomLater = 確認メールに Zoom のURLを書かず「このあと別のメールで」と書く（初回お打合せお申込みフォーム：管理表がお客様ごとのZoomを送る）
 *   初回お打合せお申込みフォームの予約は via = 'yui'。管理表の送り先があれば、確認メールはここから送らずに中身（mail）を返し、
 *   管理表が送り主「結 <wedding@yui.en-products.com>」で送る（yuiMailOn）
 */
async function bookMake(c, p, o) {
  const { name, email, phone, note, purpose, meet, place } = o;
  const offline = meet === 'オフライン';
  const yui = !!o.zoomLater; // 初回お打合せお申込みフォーム（結）の予約
  const full = 'その時間は埋まってしまいました。別の時間を選んでください';
  const ok = (await slotsData(c)).days.some(d => d.date === p.date && d.slots.indexOf(p.time) >= 0);
  if (!ok) throw new AppError(full);
  const owner = bookOwner(c), len = Number(c.getSetting('予約の枠(分)')) || 60;
  const end = fromMin(toMin(p.time) + len);
  const contact = email + (phone ? ' / ' + phone : '');
  const zoom = String(c.getSetting('予約のZoom URL') || '').trim(), zoomId = String(c.getSetting('予約のZoom ID・パスコード') || '').trim();
  const code = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  // 片山さんの打ち合わせとして入れる（スタッフにも見える予定名は「【オンライン】用件：お名前様」だけ。連絡先・希望の場所・メモは予約の表とGoogleカレンダーの説明に）
  // Zoom のURLを予定に付けるのはオンラインのときだけ
  // 予定と予約を1回でまとめて書く。同じ枠に先に予約が入っていたら、どちらも書かれない
  const db = c.db;
  let out;
  try {
    out = await db.batch([
      db.prepare(`INSERT INTO plans (id, created_at, name, kind, date, start_t, end_t, memo, status, link) VALUES (${nextId('plans')}, ?, ?, '打ち合わせ', ?, ?, ?, ?, '承認', ?)`)
        .bind(c.now, owner, p.date, p.time, end, '【' + meet + '】' + purpose + '：' + name + '様', !offline && !o.zoomLater && /^https?:\/\//.test(zoom) ? zoom : ''),
      db.prepare(`INSERT INTO bookings (id, created_at, date, start_t, end_t, guest, contact, note, plan_id, code, status, email, phone, purpose, meet, place, via) VALUES (${nextId('bookings')}, ?, ?, ?, ?, ?, ?, ?, last_insert_rowid(), ?, '予約', ?, ?, ?, ?, ?, ?)`)
        .bind(c.now, p.date, p.time, end, name, contact, note, code, email, phone, purpose, meet, place, o.zoomLater ? 'yui' : ''),
    ].concat(o.extra ? o.extra(code) : [])); // 日時の変更：前の予約を「変更」にするのも同じ1回で

  } catch (e) {
    if (/UNIQUE|constraint/i.test(e.message || '')) throw new AppError(full);
    throw e;
  }
  c.job('plan', { id: out[0].meta.last_row_id, recreate: false });
  c.job('row', { tab: 'bookings', id: out[1].meta.last_row_id });
  const wd = wdOf(p.date);
  // 初回お打合せお申込みフォームの予約は、日時の変更もできるページ（yui.html）へ。予約ページの予約はキャンセルのページ（book.html）へ
  const cancelUrl = c.env.APP_URL + (yui ? 'yui.html' : 'book.html') + '?t=' + encodeURIComponent(p.token) + '&c=' + code;
  // 確認メール（用件・日時・Zoom か場所・キャンセル用のURL）
  // オンライン: Zoom のURLとID・パスコード。オフライン: Zoom は書かず、設定「オフラインの場所」（無ければ「追ってご連絡します」）
  const what = bookWhat(purpose, meet), offPlace = String(c.getSetting('オフラインの場所') || '').trim();
  const zoomPart = offline ? (offPlace ? '\n\n当日は、下記の場所にお越しください。\n' + offPlace : '\n\n場所は追ってご連絡します。')
    : o.zoomLater ? '\n\nZoomのURLは、このあと別のメールでお送りします。'
    : zoom || zoomId ? '\n\n当日は、下記のZoomからご参加ください。' + (zoom ? '\n' + zoom : '') + (zoomId ? '\n' + zoomId : '') : '';
  const lead = o.changed ? (o.changed.from ? 'ご予約の日時を変更しました。新しい日時は以下のとおりです。\n（変更前：' + o.changed.from + '）'
    : 'あらためてご予約いただき、ありがとうございます。以下の内容で確定しました。') : 'ご予約ありがとうございます。以下の内容で確定しました。';
  const lineUrl = yui ? yuiLineUrl(c, code) : '';
  const lineId = String(c.getSetting('結のLINE ID') || '').trim();
  const lineFoot = lineUrl ? '【公式LINEのご登録のお願い】\n今後のご案内は、主に結-yui-の公式LINEでお送りします。\n1. 下のURLからLINEを開き、「追加」を押す\n2. トークの入力欄に「LINEでのご案内を希望します（受付番号 …）」が入っています。消さずにそのまま\n3. 入力欄の右の送信ボタン（➤）を押す\n送信すると、すぐに「ご登録ありがとうございます」と返事が届きます。返事が届けば、ご登録は完了です。\n' + lineUrl + '\n' +
    '※うまく開かないときや、メッセージが消えてしまったときは、LINEで「' + lineId + '」を友だち追加し、「受付番号 ' + code + '」と送ってください。\n\n' : '';
  const m = bookMail(name + ' 様\n\n' + lead + '\n\n' + what + '\n' + whenLine(p.date, wd, p.time, end, yui) + zoomPart +
    (yui ? '\n\nご予約の日時の変更・キャンセルは、こちらから手続きできます。' : '\n\nキャンセルする場合は、こちらから手続きできます。'),
    yui ? '予約の変更・キャンセル' : '予約をキャンセルする', cancelUrl, yui ? lineFoot + YUI_BRAND : String(c.getSetting('予約ページの見出し') || ''), yui ? '#524146' : '#d93025');
  const when = yui ? yuiWhen(p.date, wd, p.time, end) : md(p.date) + '(' + wd + ') ' + p.time + '〜' + end;
  // 件名：初回お打合せお申込みフォーム（結）は【結-yui-】で始める
  const subject = yui ? '【' + YUI_BRAND + '】' + (o.changed && o.changed.from ? 'ご予約の日時変更' : 'ご予約確定') + ' ' + what + ' ' + when
    : '【予約確定】' + what + ' ' + when;
  const mail = o.zoomLater && yuiMailOn(c) ? { to: email, subject, text: m.text, html: m.html } : null;
  if (!mail) c.mail(email, subject, m.text, yui ? YUI_BRAND : '株式会社Sens', m.html);
  c.line((o.changed ? (o.changed.from ? '【予約変更】' : '【予約（キャンセル後の取り直し）】') : '【予約】') + what + '\n' + when +
    (o.changed && o.changed.from ? '（変更前: ' + o.changed.from + '）' : '') + '\n' + name + '様（' + contact + '）' + (place ? '\n希望の場所: ' + place : '') + (note ? '\n' + note : ''));
  return { date: p.date, wd, start: p.time, end, cancelUrl, purpose, meet, code, mail, lineUrl, extra: out.slice(2) };
}

/**
 * 公式LINEのトークを「LINEでのご案内を希望します（受付番号 xxxx）」が入った状態で開くURL（設定「結のLINE ID」＝@から始まるベーシックID）。
 * お客様が送ると、LINEボットが管理表_結に受付番号を送り、そのLINEとお客様（管理ID）をつなぐ。設定がなければ空
 */
function yuiLineUrl(c, code) {
  const id = String(c.getSetting('結のLINE ID') || '').trim();
  if (!/^@[0-9a-z._-]{3,30}$/i.test(id)) return '';
  return 'https://line.me/R/oaMessage/' + encodeURIComponent(id) + '/?' + encodeURIComponent('LINEでのご案内を希望します（受付番号 ' + code + '）');
}

/** 初回お打合せお申込みフォーム（結）のお客様へのメールに書く名前 */
export const YUI_BRAND = '結-yui-';

/** お客様へのメールを管理表_結に送ってもらえるか（送り先と合言葉がある） */
function yuiMailOn(c) { return !!(c.env.YUI_URL && c.env.YUI_KEY); }

/* ---------------- 初回お打合せお申込みフォーム（結の初回アンケート＋初回打合せの予約を1ページで） ---------------- */
// 予約が入ったら、アンケートの回答を管理表_結（Apps Script のウェブアプリ）へ送る（後から行う仕事 'yui'。届くまでやり直す）
// 設定: 申し込みページの用件（無ければ「結 無料相談」）。打ち合わせはオンライン（Zoom）だけ

/** 初回お打合せお申込みフォームの質問の選択肢（Googleフォームの初回アンケートと同じ。「その他」は自由記入） */
export const YUI_CHOICES = {
  menus: ['オープニング', 'プロフィール', 'エンドロール', 'まだ決まっていない'],
  images: ['おしゃれ', 'ポップ・明るい', '感動的', '映画風', 'シンプル', 'お任せ'],
  sources: ['Instagram', 'TikTok', '知人・プランナーの紹介', '検索エンジン（Google/Yahoo等）'],
};

/** 初回お打合せお申込みフォームを開いたとき：空き時間と質問の選択肢 */
async function yuiSlots(c, token) {
  const d = await bookSlots(c, token);
  return Object.assign(d, { choices: YUI_CHOICES });
}

const YUI_CONTACTS = ['新郎様', '新婦様'];

/** 申込み: 予約を入れてから、回答を管理表へ送る（埋まっていたら何も保存しない） */
async function yuiApply(c, p) {
  p = p || {};
  bookCheck(c, p.token);
  const s = p.survey || {};
  const t = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  const nsp = v => String(v == null ? '' : v).replace(/[\s\u3000]+/g, ''); // お名前にスペースは入れない
  const groom = t(nsp(s.groom), 40), bride = t(nsp(s.bride), 40);
  if (!groom) throw new AppError('新郎様のお名前を入れてください');
  if (!bride) throw new AppError('新婦様のお名前を入れてください');
  const weddingDate = t(s.weddingDate, 10);
  if (!YMD.test(weddingDate)) throw new AppError('挙式予定日を入れてください');
  const menus = (Array.isArray(s.menus) ? s.menus : []).map(x => t(x, 60)).filter(Boolean).slice(0, 10);
  if (!menus.length) throw new AppError('ご検討中のメニューを選んでください');
  const source = t(s.source, 60);
  if (!source) throw new AppError('結を知ったきっかけを選んでください');
  if (s.agree !== true) throw new AppError('プライバシーポリシーをご確認のうえ、チェックを入れてください');
  const email = t(p.email, 100); // 電話番号は聞かない（今の初回アンケートと同じく、連絡先はメールアドレスだけ）
  if (!email) throw new AppError('メールアドレスを入れてください（予約の確認とZoomのご案内をお送りします）');
  if (!isEmail(email)) throw new AppError('メールアドレスの形が正しくありません');
  if (!YMD.test(p.date || '') || !/^\d{2}:\d{2}$/.test(p.time || '')) throw new AppError('打ち合わせの日時を選んでください');
  const survey = { groom, bride, account: t(s.account, 100), weddingDate, menus, image: t(s.image, 60), source, consult: t(s.consult, 1000), agree: true, surprise: s.surprise === true,
    surpriseBy: s.surprise === true && YUI_CONTACTS.includes(s.surpriseBy) ? s.surpriseBy : '' }; // ご依頼の方。前から開いていたページは送ってこないので、空でも受け付ける
  const purpose = t(c.getSetting('申し込みページの用件'), 40) || '結 無料相談';
  // 予定・LINE・カレンダーに出すメモ（お名前以外の要点）
  const note = ((survey.surprise ? '【サプライズ・お相手に内緒】' + (survey.surpriseBy ? 'ご依頼は' + survey.surpriseBy + ' / ' : '') : '') + '挙式 ' + weddingDate + ' / ' + menus.join('・') + (survey.account ? ' / ' + survey.account : '')).slice(0, 300);
  const r = await bookMake(c, p, { name: groom + '・' + bride, email, phone: '', note, purpose, meet: 'オンライン', place: '', zoomLater: true });
  c.job('yui', { op: 'apply', dry: c.isTest, data: { code: r.code, date: p.date, time: p.time, end: r.end, createdAt: c.now, email, survey, mail: r.mail } });
  const { code, ...out } = r;
  return out;
}

/* ---------------- 完了画面の「iPhone・その他のカレンダーに追加」 ----------------
 * iPhoneのSafariは、ページの中で作ったカレンダーのファイル（data:）を開かないので、サーバーから text/calendar で返す（GET ?ics=yui&t=合言葉&d=日付&s=開始&e=終了）。
 * 件名・メモは決まった文だけ（URLで変えられるのは日時だけ）。予約の番号は使わない */
export function yuiIcs(c, q) {
  bookCheck(c, q.get('t'));
  const d = String(q.get('d') || ''), s = String(q.get('s') || ''), e = String(q.get('e') || '');
  if (!YMD.test(d) || !/^\d{2}:\d{2}$/.test(s) || !/^\d{2}:\d{2}$/.test(e) || e <= s) throw new AppError('日時が正しくありません');
  const p2 = n => String(n).padStart(2, '0');
  const utc = t => { const x = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), +t.slice(0, 2) - 9, +t.slice(3, 5)));
    return x.getUTCFullYear() + p2(x.getUTCMonth() + 1) + p2(x.getUTCDate()) + 'T' + p2(x.getUTCHours()) + p2(x.getUTCMinutes()) + '00Z'; };
  const a = utc(s), b = utc(e);
  const title = YUI_BRAND + ' 初回お打合せ（Zoom）';
  const memo = 'ZoomのURLは、' + YUI_BRAND + '（wedding@yui.en-products.com）からのメールでお送りします。\\n日時の変更・キャンセルは、予約確定メールのボタンからできます。';
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//yui//apply//JA', 'METHOD:PUBLISH', 'BEGIN:VEVENT', 'UID:yui-' + a + '-' + b + '@yui.en-products.com',
    'DTSTAMP:' + new Date(c.now).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z', 'DTSTART:' + a, 'DTEND:' + b,
    'SUMMARY:' + title, 'LOCATION:Zoom', 'DESCRIPTION:' + memo,
    'BEGIN:VALARM', 'TRIGGER:-PT1H', 'ACTION:DISPLAY', 'DESCRIPTION:' + title, 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].map(icsFold).join('\r\n') + '\r\n';
}
// カレンダーのファイルの1行は75バイトまで（長い行は、改行＋空白で続ける。文字の途中では切らない）
function icsFold(line) {
  const enc = new TextEncoder(), out = [];
  let cur = '', n = 0;
  for (const ch of line) {
    const k = enc.encode(ch).length;
    if (n + k > (out.length ? 74 : 75)) { out.push(cur); cur = ''; n = 0; }
    cur += ch; n += k;
  }
  out.push(cur);
  return out.join('\r\n ');
}

/* ---------------- 正式契約アンケート（結。管理表_結が作ったお客様ごとのURLで開く） ---------------- */
// URL: yui-contract.html?id=管理ID&s=署名。署名 = HMAC-SHA256(管理ID, YUI_KEY) の16進数の先頭32文字（管理表と同じ作り方）
// 送信は後から行う仕事 'yui'（op: contract）で管理表へ。届くまでやり直す

export const YUI_PREFECTURES = ['北海道', '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県', '茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県',
  '新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県', '静岡県', '愛知県', '三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県',
  '鳥取県', '島根県', '岡山県', '広島県', '山口県', '徳島県', '香川県', '愛媛県', '高知県', '福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県'];

/** 管理IDの署名を確かめる（違えば開けない） */
/* ---------------- 何ステップ目まで進んだか（初回お打合せお申込みフォーム・ご契約お申込みフォーム） ---------------- */
// ページ: apply = 1 開いた, 2 Step 2, 3 Step 3, 4 申込み完了 / contract = 1〜4 各Step, 5 確認画面, 6 送信完了
export const YUI_STEPS = { apply: 4, contract: 6 };
async function yuiStep(c, p) {
  p = p || {};
  const max = YUI_STEPS[p.page], step = Number(p.step), sid = String(p.sid || '');
  if (!max || !Number.isInteger(step) || step < 1 || step > max || !/^[0-9a-f]{16,32}$/.test(sid)) throw new AppError('不明な操作です');
  await c.db.prepare('INSERT OR IGNORE INTO yui_steps (sid, page, step, day) VALUES (?, ?, ?, ?)').bind(sid, p.page, step, fmt(c.now, 'yyyy-MM-dd')).run();
  return true;
}
/** 毎朝：きのうまでの8日分を日ごとの人数にまとめて管理表_結へ（同じ日は上書きなので、何度送ってもよい）。60日より前は消す */
export async function yuiStepsSend(c) {
  if (!yuiMailOn(c)) return null;
  const today = fmt(c.now, 'yyyy-MM-dd'), from = fmt(c.now - 8 * 864e5, 'yyyy-MM-dd');
  await c.db.prepare('DELETE FROM yui_steps WHERE day < ?').bind(fmt(c.now - 60 * 864e5, 'yyyy-MM-dd')).run();
  const list = (await c.db.prepare('SELECT day, page, step, COUNT(*) AS n FROM yui_steps WHERE day >= ? AND day < ? GROUP BY day, page, step').bind(from, today).all()).results;
  const days = {};
  for (let t = c.now - 8 * 864e5; fmt(t, 'yyyy-MM-dd') < today; t += 864e5) {
    const d = fmt(t, 'yyyy-MM-dd'); days[d] = { day: d, apply: Array(YUI_STEPS.apply).fill(0), contract: Array(YUI_STEPS.contract).fill(0) };
  }
  list.forEach(r => { if (days[r.day] && days[r.day][r.page]) days[r.day][r.page][r.step - 1] = r.n; });
  const rows = Object.values(days);
  c.job('yui', { op: 'funnel', dry: c.isTest, data: { rows } });
  return rows;
}

/** 撮影同意書・誓約書の版（yui-contract.html の CONSENT_VERSION と同じ。文面を変えたら両方を変える） */
export const YUI_CONSENT_VERSION = '2026年12月版';

async function yuiContractCheck(c, p) {
  const id = String((p || {}).id || '').trim();
  return yuiSigCheck(c, p, id, id);
}

/** お客様ごとのURLの署名を確かめる。署名 = HMAC-SHA256(msg, YUI_KEY) の16進数の先頭32文字（管理表と同じ作り方） */
async function yuiSigCheck(c, p, id, msg) {
  if (!c.env.YUI_KEY || !c.env.YUI_URL) throw new AppError('このページは準備中です');
  if (!/^[A-Z]-\d{6}-\d{3,}$/.test(id)) throw new AppError('このURLは使えません。届いたURLをもう一度開いてください');
  await yuiSigMatch(c, p, msg);
  return id;
}
async function yuiSigMatch(c, p, msg) {
  const sig = String((p || {}).s || '').trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(sig)) throw new AppError('このURLは使えません。届いたURLをもう一度開いてください');
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(c.env.YUI_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(msg)));
  const want = [...mac].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff) throw new AppError('このURLは使えません。届いたURLをもう一度開いてください');
}

/** 管理表_結に聞く（すぐ返事がほしいとき。読むだけの問い合わせに使う） */
async function yuiAsk(c, op, data) {
  let res, j;
  try {
    res = await fetch(c.env.YUI_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ key: c.env.YUI_KEY, op, data, test: c.isTest }) });
    j = JSON.parse(await res.text());
  } catch (e) { throw new AppError('いま読み込めません。少し時間をおいて開き直してください'); }
  if (!j.ok) throw new AppError('いま読み込めません。少し時間をおいて開き直してください');
  return j.data || {};
}

/** ページを開いたとき：最初から入れておく値（挙式予定日・メールアドレス）と都道府県の一覧 */
async function yuiContractInfo(c, p) {
  const id = await yuiContractCheck(c, p);
  const d = await yuiAsk(c, 'contractInfo', { id });
  if (!d.found) throw new AppError('お申込みの情報が見つかりません。お手数ですが、結までご連絡ください');
  return { id, weddingDate: YMD.test(d.weddingDate || '') ? d.weddingDate : '', email: isEmail(d.email || '') ? d.email : '', contact: YUI_CONTACTS.includes(d.contact) ? d.contact : '', submitted: !!d.submitted, prefectures: YUI_PREFECTURES };
}

/** 送信：中身を確かめて、管理表へ送る仕事を入れる */
async function yuiContract(c, p) {
  p = p || {};
  const id = await yuiContractCheck(c, p);
  const a = p.answers || {};
  const t = (v, n) => String(v == null ? '' : v).normalize('NFKC').trim().slice(0, n);
  const digits = v => String(v == null ? '' : v).normalize('NFKC').replace(/\D/g, '');
  const nsp = v => String(v == null ? '' : v).replace(/[\s\u3000]+/g, ''); // お名前にスペースは入れない
  const nm = k => t(nsp(a[k]), 20);
  // 姓・名を分けて受け取る（前のページからの送信はお名前が1つの欄なので、そのまま使う）
  const split = !!(a.groomSei || a.brideSei);
  const names = {
    groomSei: nm('groomSei'), groomMei: nm('groomMei'), groomSeiKana: nm('groomSeiKana'), groomMeiKana: nm('groomMeiKana'),
    brideSei: nm('brideSei'), brideMei: nm('brideMei'), brideSeiKana: nm('brideSeiKana'), brideMeiKana: nm('brideMeiKana'),
  };
  // 入籍済みのときだけ旧姓（姓が変わった方のみ）
  const married = split && a.married === '入籍済み';
  const old = { married: married ? '入籍済み' : '', groomOld: married ? nm('groomOld') : '', groomOldKana: married ? nm('groomOldKana') : '',
    brideOld: married ? nm('brideOld') : '', brideOldKana: married ? nm('brideOldKana') : '' };
  if (split) {
    const need2 = [['groomSei', '新郎様の姓（漢字）'], ['groomMei', '新郎様の名（漢字）'], ['groomSeiKana', '新郎様の姓（フリガナ）'], ['groomMeiKana', '新郎様の名（フリガナ）'],
      ['brideSei', '新婦様の姓（漢字）'], ['brideMei', '新婦様の名（漢字）'], ['brideSeiKana', '新婦様の姓（フリガナ）'], ['brideMeiKana', '新婦様の名（フリガナ）']];
    for (const [k, label] of need2) if (!names[k]) throw new AppError(label + 'を入れてください');
    if (married && !old.groomOld && !old.brideOld) throw new AppError('姓が変わった方の旧姓を入れてください');
    for (const [p2, who] of [['groom', '新郎様'], ['bride', '新婦様']]) if (!old[p2 + 'Old'] !== !old[p2 + 'OldKana']) throw new AppError(who + 'の旧姓は漢字とフリガナの両方を入れてください');
  }
  const answers = {
    groomKanji: split ? names.groomSei + names.groomMei : t(nsp(a.groomKanji), 40), groomKana: split ? names.groomSeiKana + names.groomMeiKana : t(nsp(a.groomKana), 40),
    brideKanji: split ? names.brideSei + names.brideMei : t(nsp(a.brideKanji), 40), brideKana: split ? names.brideSeiKana + names.brideMeiKana : t(nsp(a.brideKana), 40),
    ...(split ? names : {}), ...(split ? old : {}),
    weddingDate: t(a.weddingDate, 10), venue: t(a.venue, 100), contact: t(a.contact, 10),
    postal: digits(a.postal).slice(0, 7), prefecture: t(a.prefecture, 10), address: t(a.address, 200), building: t(a.building, 100),
    phone: digits(a.phone).slice(0, 11), email: t(a.email, 100), agree: a.agree === true, consent: t(a.consent, 20),
  };
  const need = [['groomKanji', '新郎様のお名前（漢字）'], ['groomKana', '新郎様のお名前（フリガナ）'], ['brideKanji', '新婦様のお名前（漢字）'], ['brideKana', '新婦様のお名前（フリガナ）']];
  for (const [k, label] of need) if (!answers[k]) throw new AppError(label + 'を入れてください');
  if (!YMD.test(answers.weddingDate)) throw new AppError('挙式日を入れてください');
  if (!answers.venue) throw new AppError('挙式・披露宴の会場名を入れてください');
  if (['新郎様', '新婦様'].indexOf(answers.contact) < 0) throw new AppError('今後の主なご連絡窓口を選んでください');
  if (!/^\d{7}$/.test(answers.postal)) throw new AppError('郵便番号を7桁の数字で入れてください');
  if (YUI_PREFECTURES.indexOf(answers.prefecture) < 0) throw new AppError('都道府県を選んでください');
  if (!answers.address) throw new AppError('市区町村・番地を入れてください');
  if (!/^0\d{9,10}$/.test(answers.phone)) throw new AppError('携帯電話番号を数字で入れてください');
  if (!isEmail(answers.email)) throw new AppError('メールアドレスの形が正しくありません');
  if (!answers.consent) throw new AppError('撮影同意書・誓約書を最後までお読みのうえ、同意のチェックを入れてください');
  if (answers.consent !== YUI_CONSENT_VERSION) throw new AppError('撮影同意書・誓約書が新しくなっています。ページを読み込み直してから、もう一度お送りください');
  if (!answers.agree) throw new AppError('プライバシーポリシーをご確認のうえ、チェックを入れてください');
  const code = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  c.job('yui', { op: 'contract', dry: c.isTest, data: { code, id, createdAt: c.now, answers } });
  return { ok: true };
}

/* ---------------- 撮影後アンケート・納品後アンケート（結。管理表_結が作ったお客様ごとのURLで開く） ---------------- */
// URL: yui-survey.html?k=shoot|delivery&id=管理ID&s=署名。署名は「管理ID:k」から（ご契約のURLとは別）
// 送信は後から行う仕事 'yui'（op: survey）で管理表の「撮影後アンケート回答」「納品後アンケート回答」へ
export const YUI_SURVEYS = {
  shoot: { scales: ['s1', 's2', 's3'], texts: ['good', 'improve', 'extra'], choices: {} },
  delivery: { scales: ['s1', 's2', 's3'], texts: ['good', 'improve', 'message'], choices: { snsComment: ['はい', 'いいえ'], snsVideo: ['はい', '相談したい', 'いいえ'] } },
};
async function yuiSurveyCheck(c, p) {
  const k = String((p || {}).k || '');
  if (!YUI_SURVEYS[k]) throw new AppError('このURLは使えません。届いたURLをもう一度開いてください');
  const id = String((p || {}).id || '').trim();
  return { k, id: await yuiSigCheck(c, p, id, id + ':' + k) };
}
/** ページを開いたとき：お名前（宛名）と、もう答えたかどうか */
async function yuiSurveyInfo(c, p) {
  const { k, id } = await yuiSurveyCheck(c, p);
  const d = await yuiAsk(c, 'surveyInfo', { id, kind: k });
  if (!d.found) throw new AppError('お客様の情報が見つかりません。お手数ですが、結までご連絡ください');
  return { k, label: String(d.label || '').slice(0, 60), submitted: !!d.submitted };
}
/** 送信：中身を確かめて、管理表へ送る仕事を入れる */
async function yuiSurvey(c, p) {
  p = p || {};
  const { k, id } = await yuiSurveyCheck(c, p);
  const S = YUI_SURVEYS[k], a = p.answers || {}, answers = {};
  for (const x of S.scales) {
    const n = Number(a[x]);
    if (!Number.isInteger(n) || n < 1 || n > 5) throw new AppError('5段階の評価をすべて選んでください');
    answers[x] = n;
  }
  for (const x of S.texts) answers[x] = String(a[x] == null ? '' : a[x]).trim().slice(0, 2000);
  for (const [x, list] of Object.entries(S.choices)) {
    if (list.indexOf(a[x]) < 0) throw new AppError('SNS・ホームページでのご紹介について選んでください');
    answers[x] = a[x];
  }
  const code = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  c.job('yui', { op: 'survey', dry: c.isTest, data: { code, id, kind: k, createdAt: c.now, answers } });
  return { ok: true };
}

/* ---------------- 経費入力（結。スタッフ用。管理表_結が作ったスタッフごとのURLで開く） ---------------- */
// URL: yui-expense.html?u=スタッフの番号&s=署名。署名は「expense:番号」から。番号が今も使えるかは管理表（スタッフ表）が決める
// すぐに一覧へ反映して見せるので、後から行う仕事にはせず、管理表の返事を待つ。受付番号・写真の番号はページが決め、送り直しても二重にならない
const YUI_EXPENSE_RETRY = '送れたか確認できませんでした。電波の良い所で、もう一度ボタンを押してください（二重にはなりません）';
async function yuiExpenseStaff(c, p) {
  if (!c.env.YUI_KEY || !c.env.YUI_URL) throw new AppError('このページは準備中です');
  const u = String((p || {}).u || '');
  if (!/^[0-9a-f]{16}$/.test(u)) throw new AppError('このURLは使えません。届いたURLをもう一度開いてください');
  await yuiSigMatch(c, p, 'expense:' + u);
  return u;
}
async function yuiStaffAsk(c, p, op, data, ms) {
  return askYui(c.env, await yuiExpenseStaff(c, p), op, data, ms, c.isTest);
}
async function yuiExpenseAsk(c, p, op, data) {
  const j = await yuiStaffAsk(c, p, op, data, op === 'expenseInfo' || op === 'expenseView' ? 30000 : 90000);
  if (!j.ok && op === 'expenseView') throw new AppError('写真を読み込めませんでした。もう一度押してください');
  if (!j.ok) throw new AppError(op === 'expenseInfo' ? 'いま読み込めません。少し時間をおいて開き直してください' : YUI_EXPENSE_RETRY);
  if (j.data && j.data.error) throw new AppError(String(j.data.error).slice(0, 200)); // 管理表がスタッフに見せるために書いた文
  return Object.assign({}, j.data, { read: !!c.env.ANTHROPIC_API_KEY }); // read：領収書の読み取りが使えるか
}
const YUI_EXPENSE_PAYS = ['会社のカード', '会社の振込', '渡された現金', '立て替え']; // 管理表の EXPENSE_PAY と同じ言葉
const expenseCode = v => { if (!/^k[0-9a-f]{15}$/.test(String(v || ''))) throw new AppError('ページを読み込み直してから、もう一度お試しください'); return String(v); };
async function yuiExpenseInfo(c, p) { return yuiExpenseAsk(c, p, 'expenseInfo', {}); }
// 前のページを開いたままの人から（管理表の返事を待つ）。今のページは下の yuiExpensePut
async function yuiExpenseSave(c, p) { return yuiExpenseAsk(c, p, 'expenseSave', expenseInput(p)); }
/** 入力の形を確かめて、管理表へ渡す形にする */
function expenseInput(p) {
  p = p || {};
  const e = p.entry || {}, amounts = {};
  const code = expenseCode(p.code);
  if (!/^[A-Z]-\d{6}-\d{3,}$/.test(String(e.id || ''))) throw new AppError('お客様を選んでください');
  if (!YMD.test(e.date || '')) throw new AppError('使った日を選んでください');
  if (e.none === true) return { code, isNew: p.isNew === true, entry: { id: e.id, date: e.date, none: true }, keep: [] }; // 「経費なし」
  for (const [k, v] of Object.entries(e.amounts || {}).slice(0, 30)) {
    if (!Number.isInteger(v) || v < 0 || v > 9999999) throw new AppError('金額は、数字だけで入れてください');
    if (v) amounts[k.slice(0, 40)] = v;
  }
  if (!Object.keys(amounts).length) throw new AppError('使った金額を1つ以上入れてください');
  // 乗り換え・往復などに分けて入れた金額（項目 → [{ memo, amount, round：往復 }]）。合計は amounts と同じはず
  const lines = {};
  for (const [k, v] of Object.entries(e.lines || {}).slice(0, 30)) {
    const l = (Array.isArray(v) ? v : []).slice(0, 30).map(x => ({ memo: String((x || {}).memo || '').replace(/\s+/g, ' ').trim().slice(0, 60), amount: (x || {}).amount, round: (x || {}).round === true }));
    if (!l.length || l.some(x => !Number.isInteger(x.amount) || x.amount <= 0) || l.reduce((a, x) => a + x.amount * (x.round ? 2 : 1), 0) !== amounts[k.slice(0, 40)]) throw new AppError('金額の計算が合いません。ページを読み込み直してから、もう一度お試しください');
    l.forEach((x, i) => { const w = (v[i] || {}).pay; if (w === undefined || w === '' || w === e.pay) return; if (!YUI_EXPENSE_PAYS.includes(w)) throw new AppError('支払い方法を選んでください'); x.pay = w; }); // ふだんと違う払い方の1件だけ
    lines[k.slice(0, 40)] = l;
  }
  const detail = String(e.detail == null ? '' : e.detail).trim().slice(0, 1000);
  if (!detail) throw new AppError('区間・宿泊先・内容などを入れてください');
  // 支払い方法（全体と、違う項目だけ）・領収書がない理由。前のページを開いたままの人からは届かない
  const pay = {}, okPay = v => YUI_EXPENSE_PAYS.includes(v);
  if (e.pay !== undefined) {
    if (!okPay(e.pay)) throw new AppError('支払い方法を選んでください');
    pay.pay = e.pay; pay.pays = {};
    for (const k of Object.keys(amounts)) { const v = (e.pays || {})[k]; if (v !== undefined && v !== e.pay) { if (!okPay(v)) throw new AppError('支払い方法を選んでください'); pay.pays[k] = v; } }
  }
  if (e.noReceipt !== undefined) pay.noReceipt = String(e.noReceipt || '').slice(0, 40); // 前のページ
  if (e.noReceipts !== undefined) pay.noReceipts = Object.fromEntries(Object.keys(amounts).filter(k => (e.noReceipts || {})[k]).map(k => [k, String(e.noReceipts[k]).slice(0, 40)])); // 項目ごと
  const keep = (Array.isArray(p.keep) ? p.keep : []).map(String).filter(x => /^[\w-]{1,100}$/.test(x)).slice(0, 10);
  return { code, isNew: p.isNew === true, entry: Object.assign({ id: e.id, date: e.date, amounts, detail }, Object.keys(lines).length ? { lines } : null, pay), keep };
}
// ここから、管理表の返事を待たない形（src/expense.js）
const withRead = (c, d) => Object.assign({}, d, { read: !!c.env.ANTHROPIC_API_KEY });
const photoCode = v => { if (!/^[0-9a-f]{16}$/.test(String(v || ''))) throw new AppError('この領収書は送れません。撮り直すか、別のファイルを選んでください'); return String(v); };
/** 一覧。手元にあるものをすぐ返す（なければ none）。fresh：管理表から取り直す */
async function yuiExpenseHome(c, p) {
  const u = await yuiExpenseStaff(c, p);
  if ((p || {}).fresh) await refreshInfo(c, u);
  const d = await viewInfo(c, u);
  return d ? withRead(c, d) : { none: true };
}
/** 領収書を1枚預かる（選んだときに先に送っておく） */
async function yuiExpenseFile(c, p) {
  const u = await yuiExpenseStaff(c, p), { data } = expenseFile((p || {}).data), pid = photoCode(data && p.photoId);
  await keepFile(c, u, pid, data);
  return { photoId: pid };
}
async function yuiExpensePut(c, p) {
  const u = await yuiExpenseStaff(c, p), input = expenseInput(p);
  const photos = (Array.isArray(p.photos) ? p.photos : []).slice(0, 10).map(x => ({ id: photoCode((x || {}).id), item: String((x || {}).item || '').slice(0, 40) }));
  if (!/^[0-9a-f]{16}$/.test(String(p.rid || ''))) throw new AppError('ページを読み込み直してから、もう一度お試しください');
  const d = await putExpense(c, u, input, input.entry.none ? [] : photos, p.rid);
  return d.missing ? d : withRead(c, d);
}
async function yuiExpenseDrop(c, p) { const u = await yuiExpenseStaff(c, p); return withRead(c, await dropExpense(c, u, expenseCode((p || {}).code))); }
async function yuiExpenseAck(c, p) { const u = await yuiExpenseStaff(c, p); return withRead(c, await ackExpense(c, u, (p || {}).seq)); }

/** 領収書を1枚（前のページから。写真は JPEG。ページで小さくしてから送る。PDF は元のまま） */
async function yuiExpensePhoto(c, p) {
  p = p || {};
  const code = expenseCode(p.code);
  const { data } = expenseFile(p.data);
  if (!data || !/^[0-9a-f]{16}$/.test(String(p.photoId || ''))) throw new AppError('この領収書は送れません。撮り直すか、別のファイルを選んでください');
  return yuiExpenseAsk(c, p, 'expensePhoto', Object.assign({ code, photoId: p.photoId, data }, p.item ? { item: String(p.item).slice(0, 40) } : null));
}
/** 送った領収書の写真を1枚見る（自分の入力の写真かは管理表が確かめる） */
async function yuiExpenseView(c, p) {
  const photo = String((p || {}).photo || '');
  if (!/^[\w-]{1,100}$/.test(photo)) throw new AppError('この写真は見られません。ページを開き直してください');
  const u = await yuiExpenseStaff(c, p), hit = await findFile(c.db, u, photo); // 最近送った・見た写真は、預かっている分をすぐ返す
  if (!hit.data && !hit.id) throw new AppError('写真を読み込めませんでした。もう一度押してください');
  const raw = hit.data || String((await yuiExpenseAsk(c, p, 'expenseView', { photo: hit.id })).data || '');
  const data = 'data:' + (/^JVBERi0/.test(raw) ? 'application/pdf' : 'image/jpeg') + ';base64,' + raw;
  if (!expenseFile(data).data) throw new AppError('この領収書は表示できません');
  if (!hit.data) c.ectx.waitUntil(putFile(c.db, u, photo, raw, c.now).catch(e => console.error('putFile', e && e.message)));
  return { data };
}
/** 受け取るのは JPEG と PDF だけ（中身の先頭も確かめる） */
function expenseFile(v) {
  const m = /^data:(?:image\/jpeg;base64,(\/9j\/[A-Za-z0-9+/]+={0,2})|application\/pdf;base64,(JVBERi0[A-Za-z0-9+/]+={0,2}))$/.exec(String(v || '')) || [];
  return { data: m[1] || m[2] || '', pdf: !!m[2] };
}

/** 領収書を読み取る（保存はしない。1枚ごとに料金がかかるので、1日の枚数に上限を付ける） */
export const YUI_READ_LIMIT = { staff: 60, all: 200 };
async function yuiExpenseRead(c, p) {
  p = p || {};
  const manual = '領収書を読み取れませんでした。金額を手で入れてください';
  const u = await yuiExpenseStaff(c, p);
  let { data, pdf } = expenseFile(p.data);
  if (!data && p.photoId) { data = await getFile(c.db, u, photoCode(p.photoId)); pdf = /^JVBERi0/.test(data); } // 預けてある領収書を読む（同じ写真を2回送らない）
  const titles = [...new Set((Array.isArray(p.titles) ? p.titles : []).map(x => String(x).trim().slice(0, 40)).filter(Boolean))].slice(0, 20);
  if (!c.env.ANTHROPIC_API_KEY || !data || !titles.length) throw new AppError(manual);
  const day = fmt(c.now, 'yyyy-MM-dd');
  const n = await c.db.prepare('SELECT COALESCE(SUM(n), 0) AS total, COALESCE(SUM(CASE WHEN u = ?1 THEN n END), 0) AS mine FROM yui_reads WHERE day = ?2').bind(u, day).first();
  if (n.mine >= YUI_READ_LIMIT.staff || n.total >= YUI_READ_LIMIT.all) throw new AppError('今日の読み取りの上限になりました。金額を手で入れてください');
  await c.db.prepare('INSERT INTO yui_reads (day, u, n) VALUES (?, ?, 1) ON CONFLICT(day, u) DO UPDATE SET n = n + 1').bind(day, u).run();
  try { return await readReceipt(c.env, { data, pdf, titles, today: day }); }
  catch (e) { console.error('receipt', e && e.status || '', e && e.name, String(e && e.message || '').slice(0, 200)); throw new AppError(manual); }
}
async function yuiExpenseDelete(c, p) { return yuiExpenseAsk(c, p, 'expenseDelete', { code: expenseCode((p || {}).code) }); }

/* ---------------- 動画の納品（結。スタッフ用。yui-delivery.html。URLの番号・署名は経費入力と同じ） ---------------- */
// お客様のLINEへ送るのも、記録も、確かめるのも管理表（79_納品ページ.js）。ここは形だけを見て渡す。送信番号はページが決め、送り直しても二重に届かない
// 撮影表の「動画を送信」のURL（only：管理ID）は、そのお客様に送ることだけができる。署名は「delivery:番号:管理ID」なので、経費入力ページやほかのお客様には使えない
// 楽曲の証書（下の yuiLicense…）も同じ作り。tool：どちらのページか
const DELIVERY = { sig: 'delivery', key: 'd', info: 'deliveryInfo', from: '撮影表の「動画を送信」' }, LICENSE = { sig: 'license', key: 'l', info: 'licenseInfo', from: '楽曲申請表の「証書を送信」' };
async function yuiToolStaff(c, p, tool) {
  if (!(p || {}).only) return yuiExpenseStaff(c, p);
  if (!c.env.YUI_KEY || !c.env.YUI_URL) throw new AppError('このページは準備中です');
  const u = String(p.u || ''), only = String(p.only);
  if (!/^[0-9a-f]{16}$/.test(u) || !/^[A-Z]-\d{6}-\d{3,}$/.test(only) || (p.id && p.id !== only)) throw new AppError('このURLは使えません。' + tool.from + 'から、もう一度開いてください');
  await yuiSigMatch(c, p, tool.sig + ':' + u + ':' + only);
  return u;
}
async function yuiToolAsk(c, p, tool, op, data) {
  if ((p || {}).only) data = Object.assign({ only: String(p.only) }, data);
  const u = await yuiToolStaff(c, p, tool), only = String((p || {}).only || ''), info = op === tool.info, read = info || data.check === true, at = Date.now();
  const j = await askYui(c.env, u, op, data, info ? 30000 : 90000, c.isTest);
  if (!j.ok) throw new AppError(info ? 'いま読み込めません。少し時間をおいて開き直してください' : '終わったか確認できませんでした。電波の良い所で、もう一度ボタンを押してください（お客様に二重には届きません）');
  if (j.data && j.data.error) {
    if (info) await dropDelivery(c.db, tool.key, u, only); // 使えなくなったURLで、前の一覧を出さない
    throw new AppError(String(j.data.error).slice(0, 200)); // 管理表がスタッフに見せるために書いた文
  }
  try { await keepDelivery(c.db, tool.key, u, only, j.data, read ? at : Date.now(), !read); } catch (e) { console.error('keepDelivery', e && e.message); } // 覚えられなくても、送れたことはそのまま伝える
  return j.data;
}
/** 前に管理表から受け取った一覧（すぐ返る）。なければ { none: true } */
async function yuiToolHome(c, p, tool) {
  const u = await yuiToolStaff(c, p, tool), d = await viewDelivery(c.db, tool.key, u, String((p || {}).only || ''));
  return d ? Object.assign(d, { today: fmt(c.now, 'yyyy-MM-dd') }) : { none: true };
}
async function yuiDeliveryHome(c, p) { return yuiToolHome(c, p, DELIVERY); }
const yuiDeliveryAsk = (c, p, op, data) => yuiToolAsk(c, p, DELIVERY, op, data);
const deliveryText = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
function deliveryId(p) {
  const id = String((p || {}).id || '');
  if (!/^[A-Z]-\d{6}-\d{3,}$/.test(id)) throw new AppError('お客様を選んでください');
  return id;
}
function deliverySendId(p) {
  const v = String((p || {}).sendId || '');
  if (!/^[0-9a-f]{32}$/.test(v)) throw new AppError('ページを読み込み直してから、もう一度お試しください');
  return v;
}
async function yuiDeliveryInfo(c, p) { return yuiDeliveryAsk(c, p, 'deliveryInfo', {}); }
async function yuiDeliverySend(c, p) {
  p = p || {};
  const id = deliveryId(p), sendId = deliverySendId(p);
  const movies = (Array.isArray(p.movies) ? p.movies : []).map(String).filter(k => /^[A-Z]{1,2}\d{0,3}$/.test(k)).slice(0, 20);
  if (!movies.length) throw new AppError('ムービーを選んでください');
  const url = deliveryText(p.url, 1001);
  if (!/^https:\/\//.test(url)) throw new AppError('動画のURLを貼ってください（https:// から）');
  if (p.expire !== 'none' && !YMD.test(p.expire || '')) throw new AppError('ダウンロードの期限を入れてください');
  const flags = {};
  for (const k of ['check', 'checked', 'last', 'sameOk', 'secretOk', 'knownOk']) flags[k] = p[k] === true;
  return yuiDeliveryAsk(c, p, 'deliverySend', Object.assign({ id, sendId, movies, url, expire: p.expire, message: deliveryText(p.message, 300) }, flags));
}
async function yuiDeliveryCancel(c, p) { return yuiDeliveryAsk(c, p, 'deliveryCancel', { id: deliveryId(p), sendId: deliverySendId(p) }); }
/** 撮影表にないムービーを足す（name）・消す（remove） */
async function yuiDeliveryMovie(c, p) {
  p = p || {};
  const id = deliveryId(p);
  if (p.remove) return yuiDeliveryAsk(c, p, 'deliveryMovie', { id, remove: deliveryText(p.remove, 5) });
  const name = deliveryText(p.name, 30);
  if (!name) throw new AppError('ムービーの名前を入れてください');
  return yuiDeliveryAsk(c, p, 'deliveryMovie', { id, name });
}

/* ---------------- 楽曲の証書（結。スタッフ用。yui-license.html。URLの番号・署名は経費入力と同じ） ---------------- */
// お客様へ送るのも、申請の状況も、記録も管理表（79_証書ページ.js）。証書のファイルは、付けたときに先に預かり（yuiLicenseFile）、送るときに番号から中身を取り出して渡す
const yuiLicenseAsk = (c, p, op, data) => yuiToolAsk(c, p, LICENSE, op, data);
async function yuiLicenseHome(c, p) { return yuiToolHome(c, p, LICENSE); }
async function yuiLicenseInfo(c, p) { return yuiLicenseAsk(c, p, 'licenseInfo', {}); }
/** 申請先・申請の状況を変える */
async function yuiLicenseSave(c, p) {
  p = p || {};
  const id = deliveryId(p), song = deliveryText(p.song, 200), k = licenseRight(p.k);
  if (!song) throw new AppError('ページを読み込み直してから、もう一度お試しください');
  return yuiLicenseAsk(c, p, 'licenseSave', Object.assign({ id, song, k }, p.state !== undefined ? { state: deliveryText(p.state, 20) } : { to: deliveryText(p.to, 20) }));
}
const licenseRight = k => { if (k !== 'c' && k !== 'n') throw new AppError('ページを読み込み直してから、もう一度お試しください'); return k; };
/** 証書を1枚預かる（選んだときに先に送っておく） */
async function yuiLicenseFile(c, p) {
  const u = await yuiToolStaff(c, p, LICENSE), { data } = expenseFile((p || {}).data);
  if (!data || !/^[0-9a-f]{16}$/.test(String(p.photoId || ''))) throw new AppError('このファイルは送れません。撮り直すか、別のファイルを選んでください');
  await keepFile(c, u, p.photoId, data);
  return { photoId: p.photoId };
}
async function yuiLicenseSend(c, p) {
  p = p || {};
  const u = await yuiToolStaff(c, p, LICENSE), id = deliveryId(p), sendId = deliverySendId(p), check = p.check === true, missing = [];
  const certs = (Array.isArray(p.certs) ? p.certs : []).slice(0, 2).map(x => {
    const k = licenseRight((x || {}).k), songs = (Array.isArray(x.songs) ? x.songs : []).slice(0, 30).map(s => deliveryText(s, 200)).filter(Boolean);
    const files = (Array.isArray(x.files) ? x.files : []).slice(0, 5).map(f => ({ id: String(f) }));
    if (!songs.length) throw new AppError('証書が、どの曲のものか選んでください');
    if (!files.length || files.some(f => !/^[0-9a-f]{16}$/.test(f.id))) throw new AppError('証書を付けてください');
    return { k, songs, files };
  });
  if (!certs.length) throw new AppError('証書を付けてください');
  if (!check) for (const x of certs) for (const f of x.files) { f.data = await getFile(c.db, u, f.id); if (!f.data) missing.push(f.id); }
  if (missing.length) return { missing }; // 預かってから日がたって消えた。ページがもう一度送る
  return yuiLicenseAsk(c, p, 'licenseSend', { id, sendId, certs, message: deliveryText(p.message, 300), check, checked: p.checked === true, secretOk: p.secretOk === true, knownOk: p.knownOk === true });
}
async function yuiLicenseCancel(c, p) { return yuiLicenseAsk(c, p, 'licenseCancel', { id: deliveryId(p), sendId: deliverySendId(p) }); }

async function bookFind(c, p) {
  p = p || {};
  bookCheck(c, p.token);
  const code = String(p.code || '');
  if (code.length < 12) throw new AppError('予約が見つかりません');
  const find = x => c.db.prepare('SELECT * FROM bookings WHERE code = ? ORDER BY id LIMIT 1').bind(x).first();
  let r = await find(code);
  if (!r) throw new AppError('予約が見つかりません');
  // 日時を変更した予約は、新しい予約をたどる（前のメールのURLを開いても、今の予約が出る）
  for (let i = 0; i < 20 && r.moved_to; i++) { const n = await find(String(r.moved_to)); if (!n) break; r = n; }
  const d = r.date, start = timeStr(r.start_t);
  return { r, info: { date: d, wd: wdOf(d), start, end: timeStr(r.end_t), guest: String(r.guest),
    cancelled: String(r.status) === 'キャンセル', past: parseDateTime(d, start) <= c.now, purpose: String(r.purpose || ''), meet: String(r.meet || ''),
    yui: String(r.via || '') === 'yui', code: String(r.code) } };
}
/** キャンセル用URLで開いたときの予約内容 */
async function bookInfo(c, p) { return (await bookFind(c, p)).info; }
/** お客様のキャンセル。予定から消して（記録は「削除」で残る）、LINEとメールで知らせる */
async function bookCancel(c, p) {
  const f = await bookFind(c, p);
  if (f.info.cancelled) return f.info;
  if (f.info.past) throw new AppError('開始時刻を過ぎた予約はキャンセルできません。直接ご連絡ください');
  const db = c.db, planId = Number(f.r.plan_id);
  const stmts = [db.prepare("UPDATE bookings SET status = 'キャンセル' WHERE id = ? AND status != 'キャンセル'").bind(f.r.id)];
  if (planId) stmts.push(db.prepare("UPDATE plans SET status = '削除' WHERE id = ?").bind(planId));
  const out = await db.batch(stmts);
  const x = f.info;
  x.cancelled = true;
  if (!out[0].meta.changes) return x; // 同時に2回押されたとき、知らせは1回だけ
  if (planId) c.job('plan', { id: planId, recreate: false });
  c.job('row', { tab: 'bookings', id: f.r.id });
  // 初回お打合せお申込みフォームからの予約なら、管理表の確定日時を消す（キャンセルのメールも管理表が wedding@ から送る）
  const viaYui = String(f.r.via || '') === 'yui' && yuiMailOn(c);
  const yuiData = { code: String(f.r.code) };
  // 用件を選ぶ前に入った予約には用件がない（そのときは日時だけ）。オンライン／オフラインを選ぶ前の予約は用件だけ
  const when = x.yui ? yuiWhen(x.date, x.wd, x.start, x.end) : md(x.date) + '(' + x.wd + ') ' + x.start + '〜' + x.end, what = bookWhat(x.purpose, x.meet);
  c.line('【予約キャンセル】' + (what ? what + '\n' : '') + when + '\n' + x.guest + '様がキャンセルしました');
  const email = f.r.email || (isEmail(f.r.contact) ? f.r.contact : '');
  if (email) {
    const yuiPage = String(f.r.via || '') === 'yui'; // 初回お打合せお申込みフォームの予約は、アンケートを書き直さずに日時だけ選び直せる
    const m = bookMail(x.guest + ' 様\n\n以下のご予約をキャンセルしました。\n\n' + (what ? what + '\n' : '') + whenLine(x.date, x.wd, x.start, x.end, x.yui) +
      '\n\n別の日時で予約する場合は、こちらからどうぞ。', '別の日時で予約する',
      yuiPage ? c.env.APP_URL + 'yui.html?t=' + encodeURIComponent(p.token) + '&c=' + String(f.r.code) : c.env.APP_URL + 'book.html?t=' + encodeURIComponent(p.token),
      yuiPage ? YUI_BRAND : String(c.getSetting('予約ページの見出し') || ''), yuiPage ? '#524146' : '#1a73e8');
    const subject = yuiPage ? '【' + YUI_BRAND + '】ご予約のキャンセル ' + (what ? what + ' ' : '') + when : '【予約キャンセル】' + (what ? what + ' ' : '') + when;
    if (viaYui) yuiData.mail = { to: email, subject, text: m.text, html: m.html };
    else c.mail(email, subject, m.text, yuiPage ? YUI_BRAND : '株式会社Sens', m.html);
  }
  c.job('yui', { op: 'cancel', dry: c.isTest, data: yuiData });
  return x;
}

/**
 * 初回お打合せお申込みフォームの予約の日時を変える（キャンセルしたあとの取り直しも）。p: {token, code, date, time}
 * 新しい予約を入れて、前の予約は「変更」（moved_to = 新しい予約番号）にする。アンケートは書き直さない。
 * 管理表_結には op: reschedule で知らせる（回答シートの日時と予約番号・見込客名簿の初回打合せ日時・Zoom を変え、お客様へメール）
 */
async function yuiReschedule(c, p) {
  p = p || {};
  const f = await bookFind(c, p);
  const old = f.r, x = f.info;
  if (!x.yui) throw new AppError('このご予約はここから変更できません。直接ご連絡ください');
  if (!x.cancelled && x.past) throw new AppError('開始時刻を過ぎた予約は変更できません。直接ご連絡ください');
  if (!YMD.test(p.date || '') || !/^\d{2}:\d{2}$/.test(p.time || '')) throw new AppError('新しい日時を選んでください');
  if (!x.cancelled && x.date === p.date && x.start === p.time) throw new AppError('いまのご予約と同じ日時です。別の日時を選んでください');
  const db = c.db, planId = Number(old.plan_id);
  const from = x.cancelled ? '' : yuiWhen(x.date, x.wd, x.start, x.end);
  const r = await bookMake(c, { token: p.token, date: p.date, time: p.time }, {
    name: String(old.guest), email: String(old.email || ''), phone: '', note: String(old.note || ''), purpose: String(old.purpose || ''),
    meet: 'オンライン', place: '', zoomLater: true, changed: { from },
    extra: code => [db.prepare("UPDATE bookings SET status = '変更', moved_to = ? WHERE id = ? AND status IN ('予約', 'キャンセル')").bind(code, old.id)]
      .concat(planId && !x.cancelled ? [db.prepare("UPDATE plans SET status = '削除' WHERE id = ?").bind(planId)] : []),
  });
  if (planId && !x.cancelled) c.job('plan', { id: planId, recreate: false });
  c.job('row', { tab: 'bookings', id: old.id });
  c.job('yui', { op: 'reschedule', dry: c.isTest, data: { oldCode: String(old.code), code: r.code, date: p.date, time: p.time, end: r.end, createdAt: c.now, mail: r.mail } });
  return { date: r.date, wd: r.wd, start: r.start, end: r.end, code: r.code, lineUrl: r.lineUrl };
}

/* ---------------- 毎日・毎時の処理 ---------------- */

/** 毎朝8時: 今日が誕生日の人をLINEで知らせる */
export async function checkBirthdays(c) {
  const mdNow = fmt(c.now, 'MM-dd');
  const names = c.staffRows().filter(r => r[P.NAME] && r[P.ACTIVE] !== 'いいえ' && String(r[P.BIRTH] || '').slice(5) === mdNow).map(r => String(r[P.NAME]));
  if (!names.length) return [];
  c.line('🎂 今日は ' + names.map(n => n + 'さん').join('・') + ' の誕生日です！（' + fmt(c.now, 'M/d') + '）');
  return names;
}

/** 毎時: 出勤したまま退勤が押されていない人に知らせる（1回だけ） */
export async function checkMissedClockOut(c) {
  const limit = (Number(c.getSetting('打ち忘れ判定(時間)')) || 14) * 3600e3;
  const missed = [];
  for (const n of c.staffNames()) {
    const last = await c.db.prepare("SELECT date, action FROM punches WHERE name = ? AND status = '有効' ORDER BY at DESC, id DESC LIMIT 1").bind(n).first();
    if (!last || last.action === '退勤') continue;
    const inE = await c.db.prepare("SELECT id, at, note FROM punches WHERE name = ? AND status = '有効' AND date = ? AND action = '出勤' ORDER BY at DESC, id DESC LIMIT 1").bind(n, last.date).first();
    if (!inE || c.now - inE.at < limit) continue;
    if (String(inE.note).indexOf('打ち忘れ通知済') >= 0) continue;
    await c.db.prepare('UPDATE punches SET note = ? WHERE id = ?').bind((inE.note ? inE.note + ' ' : '') + '打ち忘れ通知済', inE.id).run();
    c.job('row', { tab: 'punches', id: inE.id });
    const at = fmt(inE.at, 'M/d HH:mm');
    missed.push(n + '（' + at + ' 出勤）');
    c.mailStaff(n, '退勤の打ち忘れ', at + 'に出勤したまま退勤が押されていません。退勤済みなら「修正」から時刻を申請してください。');
  }
  if (missed.length) c.notify('退勤の打ち忘れ: ' + missed.join('、') + '\n退勤済みなら「修正」から時刻を申請してください。');
  // 管理者へのLINE・メール通知はしない（オーナー決定）。打刻ログの備考に「打ち忘れ通知済」が残る
  return missed;
}

export const API = { login, getStaffNames, punch, calendarMonth, savePlan, deletePlan, decidePlan, requestFix, myMonth, nowStatus,
  todoList, todoSave, todoToggle, todoDelete, reportGet, reportSave, infoGet, profileSave, keyLogin, bookSlots, bookCreate, bookInfo, bookCancel, yuiSlots, yuiApply, yuiReschedule, yuiContractInfo, yuiContract, yuiStep, yuiSurveyInfo, yuiSurvey,
  yuiExpenseInfo, yuiExpenseSave, yuiExpensePhoto, yuiExpenseView, yuiExpenseDelete, yuiExpenseRead,
  yuiExpenseHome, yuiExpenseFile, yuiExpensePut, yuiExpenseDrop, yuiExpenseAck,
  yuiDeliveryHome, yuiDeliveryInfo, yuiDeliverySend, yuiDeliveryCancel, yuiDeliveryMovie,
  yuiLicenseHome, yuiLicenseInfo, yuiLicenseSave, yuiLicenseFile, yuiLicenseSend, yuiLicenseCancel };
