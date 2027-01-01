// 出退勤アプリの記録サーバー（Cloudflare Workers + D1）
// 画面（GitHub Pages）からは {fn, args} を text/plain で POST し、{ok, data|error} を受け取る（Apps Script のときと同じ形）。
import { AppError, fmt } from './lib.js';
import { Ctx } from './ctx.js';
import { API, checkBirthdays, checkMissedClockOut, yuiStepsSend, yuiIcs } from './api.js';
import { drain, gas, getMeta, resyncOps, refreshHolidays } from './jobs.js';
import { drainExpense, cleanExpense } from './expense.js';
import { watchYui } from './watch.js';
import { importAll, importConfig, verify, TAB_NAME } from './import.js';

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Test-Key, X-Test-Now, X-Test-Mail', 'Access-Control-Max-Age': '86400' };
// Server-Timing = サーバーの中でかかった時間（遅いときに、回線のせいかサーバーのせいかを見分ける）
const json = (o, t0) => new Response(JSON.stringify(o), { headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  'Server-Timing': 'app;dur=' + (Date.now() - t0) }, CORS) });
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length > 20 && a === b;

// 完了画面の「iPhone・その他のカレンダーに追加」：カレンダーのファイルを返す（iPhoneはこれでカレンダーに追加する画面が出る）
async function ics(req, env, ectx) {
  const c = new Ctx(env, ectx, req);
  try {
    await c.load();
    const body = yuiIcs(c, new URL(req.url).searchParams);
    return new Response(body, { headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': 'inline; filename="yui-uchiawase.ics"', 'Cache-Control': 'no-store' } });
  } catch (e) {
    if (!(e instanceof AppError)) console.error('ics', e && e.stack || e);
    return new Response(e instanceof AppError ? e.message : 'エラーが起きました', { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

export default {
  async fetch(req, env, ectx) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method === 'GET' && new URL(req.url).searchParams.get('ics') === 'yui') return ics(req, env, ectx);
    if (req.method !== 'POST') return new Response('出退勤アプリの記録サーバーです', { headers: Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, CORS) });
    const c = new Ctx(env, ectx, req), t0 = Date.now();
    let out;
    try {
      const text = await req.text();
      if (text.length > 3000000) throw new AppError('送る内容が大きすぎます');
      let r;
      try { r = JSON.parse(text); } catch (e) { throw new AppError('不明な操作です'); }
      const args = Array.isArray(r.args) ? r.args : [];
      // テスト用の呼び出し（合言葉つき）: 本物のLINEを送らない。時刻も指定できる
      if (same(req.headers.get('X-Test-Key'), env.ADMIN_KEY)) {
        c.isTest = true;
        const n = Number(req.headers.get('X-Test-Now'));
        if (n) c.now = n;
        c.mailReal = req.headers.get('X-Test-Mail') === 'real'; // テスト用の環境でも、このときだけ本当にメールを送る
      }
      if (r.fn === '_admin') out = { ok: true, data: await admin(c, args) };
      else if (r.fn === '_hook') out = { ok: true, data: await hook(c, args) };
      else {
        const f = Object.prototype.hasOwnProperty.call(API, r.fn) ? API[r.fn] : null;
        if (!f) throw new AppError('不明な操作です');
        await c.load();
        out = { ok: true, data: await f(c, ...args) };
      }
    } catch (e) {
      if (!(e instanceof AppError)) console.error('error', e && e.stack || e);
      out = { ok: false, error: e instanceof AppError ? e.message : 'サーバーでエラーが起きました。少し待ってから、もう一度お試しください' };
    }
    // 後から行う仕事を記録してから返事を返し、返事のあとで片づける
    try { if (await c.flushJobs()) ectx.waitUntil(drain(env, 25000).catch(e => console.error('drain', e.message))); }
    catch (e) { console.error('flushJobs', e.message); }
    return json(out, t0);
  },

  // 時間で動く処理（切り替え後だけ）
  async scheduled(event, env, ectx) {
    const c = new Ctx(env, ectx, null);
    await c.load();
    const live = c.meta.cron === 'on';
    if (event.cron === '0 23 * * *') {          // 毎朝8時（日本時間）
      if (live) await birthdays(c);
      if (live) await yuiStepsSend(c).catch(e => console.error('yuiSteps', e.message)); // 初回お打合せお申込みフォームの「どこまで進んだか」を管理表_結へ
      await refreshHolidays(env.DB).catch(e => console.error('holidays', e.message));
      await cleanup(env.DB, c.now);
      await cleanExpense(env.DB, c.now).catch(e => console.error('cleanExpense', e.message));
    } else if (event.cron === '0 * * * *') {    // 毎時
      if (live) await checkMissedClockOut(c);
    } else {                                    // 毎分
      // 10分おきに、片山さんが表で直したスタッフ・設定・会社概要を取り込む
      if (live && c.meta.google === 'on' && new Date(c.now).getUTCMinutes() % 10 === 3) await pullConfig(env).catch(e => console.error('config', e.message));
      // 10分おきに、管理表_結の自動処理が止まっていないか確かめる（返事を待つ間も、ほかの仕事は止めない）
      if (live && new Date(c.now).getUTCMinutes() % 10 === 7) ectx.waitUntil(watchYui(env).catch(e => console.error('watchYui', e && e.message)));
    }
    await c.flushJobs();
    await Promise.all([drain(env, 50000, 8), drainExpense(env, 90000).catch(e => console.error('drainExpense', e && e.message))]);
  },
};

/** 誕生日のLINE（同じ日に2回送らない） */
async function birthdays(c) {
  const day = fmt(c.now, 'yyyy-MM-dd');
  const r = await c.db.prepare("INSERT INTO meta (key, value) VALUES ('birthday_sent', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1 WHERE value != ?1").bind(day).run();
  if (!r.meta.changes) return [];
  return checkBirthdays(c);
}
async function cleanup(db, now) {
  await db.batch([
    db.prepare("DELETE FROM outbox WHERE status = 'done' AND done_at < ?").bind(now - 14 * 864e5),
    db.prepare('DELETE FROM auth_fail WHERE first_at < ?').bind(now - 864e5),
    db.prepare('DELETE FROM yui_reads WHERE day < ?').bind(fmt(now - 60 * 864e5, 'yyyy-MM-dd')),
  ]);
}
async function pullConfig(env) {
  const res = await gas(env, [{ id: 'config', op: 'dump', tabs: ['スタッフ', '設定', '会社概要'] }], 40000);
  if (!res[0] || !res[0].ok) throw new Error((res[0] && res[0].error) || 'dump failed');
  return importConfig(env.DB, res[0].data.tabs);
}

/** Apps Script からの知らせ（片山さんが表を手で直したとき）: [合言葉, {type, ...}] */
async function hook(c, [key, d]) {
  if (!same(key, c.env.BACKSTAGE_KEY)) throw new AppError('forbidden');
  d = d || {};
  if (d.type === 'config') return importConfig(c.db, d.tabs || {});
  if (d.type === 'planStatus') {
    // 予定申請の「承認」列を表で変えたとき
    if (['申請中', '承認', '却下', '削除'].indexOf(d.status) < 0) return { ignored: true };
    const r = await c.db.prepare('UPDATE plans SET status = ? WHERE id = ? AND status != ?').bind(d.status, Number(d.row), d.status).run();
    if (r.meta.changes) c.job('plan', { id: Number(d.row), recreate: false });
    return { changed: r.meta.changes };
  }
  return { ignored: true };
}

/** 管理用（移行・切り替え・点検）: [合言葉, 操作, 引数] */
async function admin(c, [key, op, p]) {
  const env = c.env, db = c.db;
  if (!same(key, env.ADMIN_KEY)) throw new AppError('forbidden');
  p = p || {};
  const dump = async tabs => {
    const res = await gas(env, [{ id: 'dump', op: 'dump', tabs }], 60000);
    if (!res[0] || !res[0].ok) throw new AppError('dump: ' + ((res[0] && res[0].error) || '失敗'));
    return res[0].data.tabs;
  };
  switch (op) {
    case 'status': {
      const [box, counts] = await Promise.all([
        db.prepare('SELECT kind, status, COUNT(*) AS n FROM outbox GROUP BY kind, status ORDER BY kind, status').all(),
        Promise.all(Object.keys(TAB_NAME).map(async t => [TAB_NAME[t], (await db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n])),
      ]);
      const failed = (await db.prepare("SELECT seq, kind, attempts, result FROM outbox WHERE status IN ('failed', 'pending', 'running') ORDER BY seq LIMIT 20").all()).results;
      return { meta: await getMeta(db), test: env.TEST === '1', counts: Object.fromEntries(counts), outbox: box.results, waiting: failed,
        hasLineToken: !!env.LINE_TOKEN, hasBackstageKey: !!env.BACKSTAGE_KEY };
    }
    case 'set': {
      if (['google', 'line', 'cron'].indexOf(p.key) < 0) throw new AppError('bad key');
      await db.prepare('INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2').bind(p.key, String(p.value)).run();
      return getMeta(db);
    }
    case 'import': return importAll(db, p.tabs || await dump());           // 全部入れ直す（移行）
    case 'verify': return verify(db, p.tabs || await dump(p.tabNames), p.tables); // 表と D1 の突き合わせ
    case 'config': return pullConfig(env);
    case 'gas': return gas(env, p.ops || [], 120000);                       // 裏方をそのまま呼ぶ
    case 'watch': return watchYui(env);                                     // 管理表_結の見張りを今すぐ
    case 'drain': return drain(env, p.budget || 25000, p.batch || 8);
    case 'resync': return gas(env, await resyncOps(db, p.tables || []), 120000);
    case 'holidays': return refreshHolidays(db);
    case 'retry': {                                                        // 失敗した仕事をやり直す
      const r = await db.prepare("UPDATE outbox SET status = 'pending', attempts = 0, next_at = 0 WHERE status = 'failed'").run();
      return { retried: r.meta.changes };
    }
    case 'cron': {                                                         // 時間で動く処理を手で動かす（テスト用）
      await c.load();
      if (p.now) c.now = Number(p.now);
      const out = p.which === 'birthdays' ? await checkBirthdays(c) : p.which === 'missed' ? await checkMissedClockOut(c) : p.which === 'yuiSteps' ? await yuiStepsSend(c) : null;
      return { which: p.which, result: out };
    }
    default: throw new AppError('unknown admin op');
  }
}
