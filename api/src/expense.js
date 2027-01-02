// 経費入力を速くする仕組み（Sensツール yui-expense.html）
// 管理表_結（Apps Script）は1回の返事に数秒かかるので、ページは管理表を待たない：
//   一覧  … 前に受け取った一覧（yui_exp_info）に、まだ管理表へ入っていない分（yui_exp_jobs）を重ねてすぐ返す
//   送信  … ここで確かめて受け付け、管理表へは返事のあとで1件ずつ順番に入れる。入るまで何度でもやり直す（受付番号・写真の番号が同じなので二重にならない）
//   領収書 … 選んだときに先に預かり（yui_exp_files）、送信では番号だけを受け取る
// 最後に決めるのは管理表。管理表が断ったもの（入金済みになっていたなど）は、ページの一番上と管理者へのメールで知らせる
import { adminTo } from './watch.js';
import { AppError } from './lib.js';

const QUICK = 864e5;         // これより古い一覧は出さない（使えなくなったURLで、前の一覧が見え続けないように）
const ACCEPT = 12 * 36e5;    // 送信を確かめるのに使ってよい一覧の古さ
const STALE = 150e3;         // これ以上「実行中」なら、途中で止まったとみなしてやり直す
const GIVE_UP = 7 * 864e5;   // 管理表につながらないまま、これだけたったらあきらめて知らせる
const CHUNK = 900000;        // D1 は1つの値が2MBまでなので、写真は分けて入れる
const FILES_PER_DAY = 200;   // 1人が1日に預けられる枚数
const NEAR_DAYS = 2;         // 管理表の CONFIG.EXPENSE.NEAR_DAYS と同じ
const COMPANY = ['衣装・ヘアメイク', '楽曲・DVD', '配送']; // この見出しの項目だけの入力は、撮影の経費の入力とはみなさない（管理表の isCompanyExpense_）
const MAX_PHOTOS = 10;

/** 管理表に聞く。つながらない・読めないときは {} */
export async function askYui(env, u, op, data, ms, test) {
  try {
    const res = await fetch(env.YUI_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(ms),
      body: JSON.stringify({ key: env.YUI_KEY, op, data: Object.assign({ u }, data), test: !!test }) });
    return JSON.parse(await res.text());
  } catch (e) { return {}; }
}

/* ---------------- 領収書 ---------------- */

export async function putFile(db, u, pid, data, now) {
  const st = db.prepare('INSERT INTO yui_exp_files (u, pid, n, data, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(u, pid, n) DO UPDATE SET data = excluded.data, at = excluded.at');
  const list = [];
  for (let i = 0; i * CHUNK < data.length; i++) list.push(st.bind(u, pid, i, data.slice(i * CHUNK, (i + 1) * CHUNK), now));
  await db.batch(list);
}
export async function getFile(db, u, pid) {
  return (await db.prepare('SELECT data FROM yui_exp_files WHERE u = ? AND pid = ? ORDER BY n').bind(u, pid).all()).results.map(r => r.data).join('');
}
export async function keepFile(c, u, pid, data) {
  const n = await c.db.prepare('SELECT COUNT(*) AS n FROM yui_exp_files WHERE u = ? AND n = 0 AND at > ?').bind(u, c.now - 864e5).first();
  if (n.n >= FILES_PER_DAY) throw new AppError('今日送れるファイルの上限になりました。管理者へ連絡してください');
  await putFile(c.db, u, pid, data, c.now);
}
/** 写真の番号 → 預かっている中身。まだ管理表に入っていない写真は「q＋写真の番号」。なければ { id：管理表に聞く番号 } */
export async function findFile(db, u, photo) {
  const own = /^q[0-9a-f]{16}$/.test(photo);
  const data = await getFile(db, u, own ? photo.slice(1) : photo);
  if (data) return { data };
  const ids = await photoIds(db, u);
  if (own) return { id: ids[photo] || '' };
  const q = Object.keys(ids).find(k => ids[k] === photo);
  return { data: q ? await getFile(db, u, q.slice(1)) : '', id: photo };
}
/** 預かったときの番号 → 管理表（ドライブ）の番号 */
async function photoIds(db, u) {
  const r = (await db.prepare("SELECT payload, result FROM yui_exp_jobs WHERE u = ? AND op = 'expensePhoto' AND status = 'done'").bind(u).all()).results;
  return Object.fromEntries(r.filter(x => x.result).map(x => ['q' + JSON.parse(x.payload).photoId, x.result]));
}

/* ---------------- 一覧 ---------------- */

const infoSt = (db, u, data, at) => db.prepare('INSERT INTO yui_exp_info (u, data, at) VALUES (?1, ?2, ?3) ON CONFLICT(u) DO UPDATE SET data = ?2, at = ?3 WHERE at <= ?3').bind(u, JSON.stringify(data), at);
const isInfo = d => !!d && Array.isArray(d.entries) && Array.isArray(d.customers);

/** 管理表から一覧を取り直す */
export async function refreshInfo(c, u) {
  const at = Date.now(); // 聞き始めた時刻：聞いている間に管理表へ入った入力は、あとで重ねる
  const j = await askYui(c.env, u, 'expenseInfo', {}, 30000, c.isTest);
  if (!j.ok) throw new AppError('いま読み込めません。少し時間をおいて開き直してください');
  if (j.data && j.data.error) {
    if (/使えません/.test(j.data.error)) await c.db.prepare('DELETE FROM yui_exp_info WHERE u = ?').bind(u).run();
    throw new AppError(String(j.data.error).slice(0, 200));
  }
  if (!isInfo(j.data)) throw new AppError('いま読み込めません。少し時間をおいて開き直してください');
  await infoSt(c.db, u, j.data, at).run();
}

const dayGap = (a, b) => Math.abs(new Date(a + 'T00:00:00Z') - new Date(b + 'T00:00:00Z')) / 864e5;
const sumBy = (e, want) => Object.entries(e.amounts).reduce((a, [k, v]) => {
  const way = (e.pays || {})[k] || e.pay, l = (e.lines || {})[k];
  return a + (l && l.some(x => x.pay) ? l.reduce((n, x) => n + ((x.pay || e.pay) === want ? x.amount * (x.round ? 2 : 1) : 0), 0) : way === want ? v : 0);
}, 0);

/** まだ管理表へ入っていない仕事を、一覧に重ねる */
function overlay(d, jobs, ids) {
  const real = id => ids[id] || id, cashOf = e => (e ? e.cash || 0 : 0);
  const group = Object.fromEntries((d.items || []).map(i => [i.key, i.group]));
  const addCash = n => { if (!n) return; const g = d.cash || { given: 0, used: 0, left: 0, low: false }; d.cash = Object.assign({}, g, { used: g.used + n, left: g.left - n }); };
  for (const j of jobs) {
    const p = JSON.parse(j.payload), at = d.entries.findIndex(e => e.code === j.code), old = d.entries[at];
    if (j.op === 'expenseDelete') { if (old) { d.entries.splice(at, 1); addCash(-cashOf(old)); } continue; }
    if (j.op === 'expensePhoto') {
      if (!old) continue;
      const id = real('q' + p.photoId);
      if (!old.photos.some(x => real(x.id) === id)) old.photos.push({ id, item: p.item || '' });
      if (old.noReceipts) delete old.noReceipts[p.item];
      continue;
    }
    const n = p.entry, c = d.customers.find(x => x.id === n.id) || (old && old.id === n.id ? old : { label: n.id }), amounts = n.amounts || {};
    const keep = (p.keep || []).map(real);
    const e = { code: j.code, id: n.id, label: c.label, date: n.date, amounts, lines: n.lines || {}, detail: n.none ? '経費なし' : n.detail, none: !!n.none,
      total: Object.values(amounts).reduce((a, b) => a + b, 0), pay: n.pay || '', pays: n.pays || {}, noReceipts: n.noReceipts || {},
      photos: old ? old.photos.filter(x => keep.includes(real(x.id))) : [], settled: '', state: old && old.id === n.id ? old.state : 'open' };
    e.cash = sumBy(e, '渡された現金'); e.advance = sumBy(e, '立て替え'); e.due = old && e.advance ? old.due || '' : '';
    addCash(e.cash - cashOf(old));
    if (old) d.entries[at] = e; else d.entries.push(e);
    const keys = Object.keys(amounts);
    if (n.none || !keys.every(k => COMPANY.includes(group[k]))) { // 撮影の経費が入った：「まだの撮影」と、同じ撮影の「経費なし」を消す
      d.pending = (d.pending || []).filter(x => x.id !== e.id || dayGap(x.date, e.date) > NEAR_DAYS);
      if (!n.none) d.entries = d.entries.filter(x => x === e || !x.none || x.id !== e.id || dayGap(x.date, e.date) > NEAR_DAYS);
    }
  }
  return d;
}

/** ページに返す一覧。取ってきたことがない・max より古いときは null */
export async function viewInfo(c, u, max = QUICK) {
  const db = c.db;
  const [info, jobs, ng] = await db.batch([
    db.prepare('SELECT data, at FROM yui_exp_info WHERE u = ?').bind(u),
    db.prepare("SELECT seq, code, op, payload, status, done_at FROM yui_exp_jobs WHERE u = ?1 AND (status IN ('pending', 'running') OR (status = 'done' AND done_at > (SELECT at FROM yui_exp_info WHERE u = ?1))) ORDER BY seq").bind(u),
    db.prepare("SELECT seq, code, op, payload, result FROM yui_exp_jobs WHERE u = ? AND status = 'failed' ORDER BY seq LIMIT 5").bind(u),
  ]);
  const row = info.results[0];
  if (!row || Date.now() - row.at > max) return null;
  const d = JSON.parse(row.data);
  if (jobs.results.length) overlay(d, jobs.results, await photoIds(db, u));
  d.at = row.at; d.age = Date.now() - row.at; // age：管理表から受け取ってからの時間（端末の時計には頼らない）
  d.wait = jobs.results.filter(j => j.status !== 'done').length; // まだ管理表へ入っていない数
  d.problems = ng.results.map(j => { const p = JSON.parse(j.payload), e = p.entry || {}, o = d.entries.find(x => x.code === j.code) || {};
    return { seq: j.seq, code: j.code, op: j.op, why: j.result, label: (d.customers.find(x => x.id === e.id) || o).label || e.id || '', date: e.date || o.date || '', total: Object.values(e.amounts || {}).reduce((a, b) => a + b, 0), entry: p.entry || null }; });
  return d;
}

/* ---------------- 動画の納品（yui-delivery.html）・楽曲の証書（yui-license.html）の一覧 ---------------- */
// 同じ表に「d:番号」（動画）・「l:番号」（証書）で覚える。撮影表・楽曲申請表のURLから開いたお客様1組だけのものは「d:番号:管理ID」。送る・取り消すは、いつも管理表の返事を待つ
const deliveryKey = (k, u, only) => k + ':' + u + (only ? ':' + only : '');
/** 管理表から届いた一覧を覚える。at：その一覧の時刻（古いもので上書きしない）。changed：送った・取り消したあと（もう片方の一覧は古くなるので消す） */
export async function keepDelivery(db, k, u, only, data, at, changed) {
  if (!data || !Array.isArray(data.customers)) return;
  const d = { staff: data.staff, today: data.today, days: data.days, choices: data.choices, customers: data.customers }, key = deliveryKey(k, u, only);
  await db.batch([infoSt(db, key, d, at)].concat(changed ? [db.prepare('DELETE FROM yui_exp_info WHERE u <> ?1 AND (u = ?2 OR u LIKE ?3)').bind(key, deliveryKey(k, u), deliveryKey(k, u) + ':%')] : []));
}
export async function dropDelivery(db, k, u, only) { await db.prepare('DELETE FROM yui_exp_info WHERE u = ?').bind(deliveryKey(k, u, only)).run(); }
export async function viewDelivery(db, k, u, only) {
  const row = await db.prepare('SELECT data, at FROM yui_exp_info WHERE u = ?').bind(deliveryKey(k, u, only)).first();
  return row && Date.now() - row.at <= QUICK ? JSON.parse(row.data) : null;
}

/* ---------------- 受け付け ---------------- */

const jobSt = (c, u, code, op, payload, rid) => c.db.prepare('INSERT INTO yui_exp_jobs (u, code, op, payload, rid, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(u, code, op, JSON.stringify(c.isTest ? Object.assign({ test: true }, payload) : payload), rid || '', c.now);
const start = c => c.ectx.waitUntil(drainExpense(c.env, 27000).catch(e => console.error('drainExpense', e && e.message)));
const openCheck = e => {
  if (e.state === 'paid') throw new AppError('実費のご入金が済んでいるため、直せません。管理者へ連絡してください');
  if (e.settled) throw new AppError('立て替えの支払いが済んでいるため、直せません。管理者へ連絡してください');
};
/** 手元の一覧で確かめる。だめなときは、一覧が古いせいかもしれないので、取り直してもう一度だけ確かめる */
async function checked(c, u, test) {
  let d = await viewInfo(c, u, ACCEPT);
  if (d) try { test(d); return d; } catch (e) { if (!(e instanceof AppError) || Date.now() - d.at < 30e3) throw e; }
  try { await refreshInfo(c, u); } catch (e) { throw /使えません/.test(e.message) ? e : new AppError('送れたか確認できませんでした。電波の良い所で、もう一度ボタンを押してください（二重にはなりません）'); }
  d = await viewInfo(c, u); test(d); return d;
}

/** 入力・直す。photos：預けてある領収書 [{ id（写真の番号）, item }]。rid：1回の送信の番号（返事が届かず送り直しても1回だけ受け付ける） */
export async function putExpense(c, u, { code, isNew, entry, keep }, photos, rid) {
  const again = await c.db.prepare('SELECT 1 AS n FROM yui_exp_jobs WHERE u = ? AND rid = ?').bind(u, rid).first();
  if (!again) {
    if (photos.length) { // 預かってから日がたって消えた写真は、ページにもう一度送ってもらう
      const have = (await c.db.prepare('SELECT pid FROM yui_exp_files WHERE u = ? AND n = 0 AND pid IN (' + photos.map(() => '?').join(',') + ')').bind(u, ...photos.map(p => p.id)).all()).results.map(r => r.pid);
      const missing = photos.filter(p => !have.includes(p.id)).map(p => p.id);
      if (missing.length) return { missing };
    }
    await checked(c, u, d => {
      const old = d.entries.find(e => e.code === code);
      if (!old && !isNew) throw new AppError('この入力は、すでに取り消されています。ページを開き直してください');
      if (old) openCheck(old);
      if (!d.customers.some(x => x.id === entry.id) && !(old && old.id === entry.id)) throw new AppError('このお客様の担当に、お名前が入っていません。撮影表の打合せ担当・撮影担当・申請担当のどれかに入れてもらってから、もう一度送ってください');
      if (Object.keys(entry.amounts || {}).some(k => !d.items.some(i => i.key === k))) throw new AppError('項目が新しくなっています。ページを開き直してから、もう一度入れてください');
      if (keep.length + photos.length > MAX_PHOTOS) throw new AppError('領収書の写真は' + MAX_PHOTOS + '枚までです');
    });
    // 送り直しで同じ入力がもう一度管理表へ届いても写真が外れないように、新しい写真も「残す写真」に入れておく
    await c.db.batch([jobSt(c, u, code, 'expenseSave', { code, isNew, entry, keep: keep.concat(photos.map(p => 'q' + p.id)) }, rid)]
      .concat(photos.map(p => jobSt(c, u, code, 'expensePhoto', { code, photoId: p.id, item: p.item }))));
  }
  start(c);
  return viewInfo(c, u);
}
export async function dropExpense(c, u, code) {
  const d = await checked(c, u, x => { const e = x.entries.find(y => y.code === code); if (e) openCheck(e); });
  if (d.entries.some(e => e.code === code)) await jobSt(c, u, code, 'expenseDelete', { code }).run();
  start(c);
  return viewInfo(c, u);
}
/** 管理表が断った入力のお知らせを消す */
export async function ackExpense(c, u, seq) {
  await c.db.prepare("UPDATE yui_exp_jobs SET status = 'seen' WHERE u = ? AND seq = ? AND status = 'failed'").bind(u, Number(seq) || 0).run();
  return viewInfo(c, u);
}

/* ---------------- 管理表へ入れる ---------------- */

/** たまっている入力を管理表へ。同じ人の入力は、必ず受け付けた順に1つずつ（前が終わるまで次へ進まない） */
export async function drainExpense(env, budget = 27000) {
  const db = env.DB, deadline = Date.now() + budget, sum = { done: 0, retry: 0, failed: 0 };
  if (!env.YUI_URL || !env.YUI_KEY) return sum;
  await db.prepare("UPDATE yui_exp_jobs SET status = 'pending' WHERE status = 'running' AND claimed_at < ?").bind(Date.now() - STALE).run();
  while (deadline - Date.now() > 15000) { // 途中で時間切れになると、入っているのにやり直しになる。足りなければ、毎分の片づけに任せる
    const j = (await db.prepare(`UPDATE yui_exp_jobs SET status = 'running', claimed_at = ?1, attempts = attempts + 1
      WHERE status = 'pending' AND seq = (SELECT MIN(a.seq) FROM yui_exp_jobs a WHERE a.status = 'pending' AND a.next_at <= ?1
        AND NOT EXISTS (SELECT 1 FROM yui_exp_jobs b WHERE b.u = a.u AND b.seq < a.seq AND b.status IN ('pending', 'running')))
      RETURNING seq, u, code, op, payload, attempts, created_at`).bind(Date.now()).all()).results[0];
    if (!j) break;
    const p = JSON.parse(j.payload);
    let data = p, r;
    if (j.op === 'expensePhoto') { data = Object.assign({}, p, { data: await getFile(db, j.u, p.photoId) }); if (!data.data) r = { ok: true, data: { error: '領収書の中身が見つかりません。もう一度付けてください' } }; }
    if (j.op === 'expenseSave') { const ids = await photoIds(db, j.u); data = Object.assign({}, p, { keep: p.keep.map(x => ids[x] || x).filter(x => !/^q[0-9a-f]{16}$/.test(x)) }); }
    r = r || await askYui(env, j.u, j.op, data, Math.min(75000, deadline - Date.now() - 1500), env.TEST === '1' || p.test);
    const now = Date.now(), why = r.ok && r.data && r.data.error ? String(r.data.error).slice(0, 200) : '';
    if (r.ok && !why) {
      sum.done++;
      const photo = (r.data || {}).photo || '';
      if (isInfo(r.data)) { const d = Object.assign({}, r.data); delete d.photo; await db.batch([doneSt(db, j, now, photo), infoSt(db, j.u, d, now)]); }
      else await doneSt(db, j, now, photo).run();
    } else if (why || now - j.created_at > GIVE_UP) { // 管理表が断った：この入力の続き（写真）も送らない
      sum.failed++;
      const text = why || '管理表につながりませんでした';
      console.error('expense failed', j.op, j.seq);
      await db.batch([db.prepare("UPDATE yui_exp_jobs SET status = 'failed', done_at = ?, result = ? WHERE seq = ?").bind(now, text, j.seq)]
        .concat(j.op === 'expenseSave' ? [db.prepare("UPDATE yui_exp_jobs SET status = 'skipped', done_at = ? WHERE u = ? AND code = ? AND seq > ? AND status = 'pending'").bind(now, j.u, j.code, j.seq)] : []));
      await tellAdmin(env, j, text, now);
    } else {
      sum.retry++;
      console.warn('expense retry', j.op, j.seq, j.attempts);
      await db.prepare("UPDATE yui_exp_jobs SET status = 'pending', next_at = ? WHERE seq = ?").bind(now + (j.attempts === 1 ? 5e3 : Math.min(15e3 * 2 ** (j.attempts - 1), 1800e3)), j.seq).run();
      if (j.attempts === 7) await tellAdmin(env, j, '管理表につながらず、まだ入っていません（自動でやり直しています）', now); // 15分あまりたっても入らない
    }
  }
  return sum;
}
const doneSt = (db, j, now, photo) => db.prepare("UPDATE yui_exp_jobs SET status = 'done', done_at = ?, result = ? WHERE seq = ?").bind(now, photo, j.seq);

/** 管理者へメール（本人がページを開かないと気づけないので） */
async function tellAdmin(env, j, why, now) {
  try {
    if (JSON.parse(j.payload).test) return;
    const row = await env.DB.prepare('SELECT data FROM yui_exp_info WHERE u = ?').bind(j.u).first(), d = row ? JSON.parse(row.data) : { customers: [], entries: [] };
    const p = JSON.parse(j.payload), e = p.entry || d.entries.find(x => x.code === j.code) || {}, c = d.customers.find(x => x.id === e.id) || {};
    const what = { expenseSave: '経費の入力', expensePhoto: '領収書', expenseDelete: '入力の取り消し' }[j.op];
    const body = ['Sensツールで送られた' + what + 'が、管理表に入っていません。', '', 'スタッフ：' + (d.staff || ''), 'お客様：' + (c.label || e.label || e.id || ''), '使った日：' + (e.date || ''),
      '金額：¥' + Object.values(e.amounts || {}).reduce((a, b) => a + b, 0).toLocaleString('ja-JP'), '理由：' + why].join('\n');
    const to = await adminTo(env.DB);
    for (const s of to) await env.DB.prepare("INSERT INTO outbox (id, kind, payload, created_at) VALUES (?, 'mail', ?, ?)").bind(crypto.randomUUID(), JSON.stringify({ to: s, subject: '【Sensツール】' + what + 'が管理表に入っていません', body }), now).run();
  } catch (e) { console.error('tellAdmin', e && e.message); }
}

/** 古い記録を消す（毎朝）。まだ管理表へ入っていない入力の写真は残す */
export async function cleanExpense(db, now) {
  await db.batch([
    db.prepare("DELETE FROM yui_exp_files WHERE at < ? AND NOT EXISTS (SELECT 1 FROM yui_exp_jobs j WHERE j.u = yui_exp_files.u AND j.status IN ('pending', 'running'))").bind(now - 7 * 864e5),
    db.prepare("DELETE FROM yui_exp_jobs WHERE status IN ('done', 'seen', 'skipped') AND created_at < ?").bind(now - 60 * 864e5),
    db.prepare('DELETE FROM yui_exp_info WHERE at < ?').bind(now - 30 * 864e5),
  ]);
}
