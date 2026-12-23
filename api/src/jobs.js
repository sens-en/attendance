// 後から行う仕事（outbox）: 返事を先に返し、Google（カレンダー・写真・メール・表への写し）と LINE はここで片づける。
// 失敗したら間をあけてやり直す。仕事の中身は「どの行か」だけを覚え、送る直前に D1 の最新の内容を読む
// （なので同じ行の仕事が重なっても、順番が前後しても、最後は D1 と同じになる）。

const GOOGLE_KINDS = ['plan', 'row', 'todos', 'staff', 'photo', 'mail'];
const NET_KINDS = ['line', 'discord'];
const YUI_KINDS = ['yui']; // 管理表_結（初回お打合せお申込みフォームの回答・キャンセル）
const STALE = 120e3;        // これ以上「実行中」のままなら、途中で止まったとみなしてやり直す
const MAX_ATTEMPTS = 10;

const T = ms => (ms == null || ms === '' ? '' : { t: Number(ms) });
const num = v => (v === '' || v == null ? '' : isNaN(Number(v)) ? v : Number(v));

// D1 の1行 → スプレッドシートの1行
export const TABS = {
  punches: { tab: '打刻ログ', cols: 11, text: [2], row: r => [T(r.at), r.date, r.name, r.action, r.photo, num(r.lat), num(r.lng), num(r.dist), r.report, r.status, r.note] },
  fixes: { tab: '修正申請', cols: 8, text: [3, 4, 5], row: r => [T(r.created_at), r.name, r.date, r.action, r.time, r.reason, r.status, r.applied] },
  reports: { tab: '日報', cols: 6, text: [1], row: r => [r.date, r.name, r.done, r.next, r.memo, T(r.updated_at)] },
  // 予約の表: G列「メモ」は自由記入、K列「用件」は予約ページで選んだ用件、L列「形式」はオンライン／オフライン、M列「希望の場所」はオフラインのときの自由記入
  bookings: { tab: '予約', cols: 13, text: [2, 3, 4, 6, 12, 13], row: r => [T(r.created_at), r.date, r.start_t, r.end_t, r.guest, r.contact, r.note, r.plan_id == null ? '' : r.plan_id, r.code, r.status, r.purpose || '', r.meet || '', r.place || ''] },
};
export const planRow = r => [T(r.created_at), r.name, r.kind, r.date, r.start_t, r.end_t, r.memo, r.status];
export const todoRow = r => [r.id, T(r.created_at), r.name, r.text, r.due, r.done, T(r.done_at), r.by];

/** Apps Script の裏方を呼ぶ。ops: [{id, op, ...}] → 結果の配列 */
export async function gas(env, ops, timeout = 25000) {
  const res = await fetch(env.GAS_URL, {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(timeout),
    body: JSON.stringify({ fn: 'backstage', key: env.BACKSTAGE_KEY, test: env.TEST === '1', ops }),
  });
  const text = await res.text();
  let j;
  try { j = JSON.parse(text); } catch (e) { throw new Error('Google側の返事が読めません（http ' + res.status + '）'); }
  if (!j.ok) throw new Error('Google側: ' + j.error);
  return j.data.results;
}

export async function getMeta(db) {
  return Object.fromEntries((await db.prepare('SELECT key, value FROM meta').all()).results.map(r => [r.key, r.value]));
}

/**
 * たまっている仕事を片づける。budget = かけてよい時間（ミリ秒）、googleBatch = Google側に1回で頼む数
 * （カレンダーの仕事は1件に数秒かかる。返事のあとの片づけは30秒までなので少なめに、毎分の片づけは多めに頼む）
 */
export async function drain(env, budget = 20000, googleBatch = 3) {
  const db = env.DB, deadline = Date.now() + budget;
  const meta = await getMeta(db);
  await db.prepare("UPDATE outbox SET status = 'pending' WHERE status = 'running' AND claimed_at < ?").bind(Date.now() - STALE).run();
  const sum = { done: 0, retry: 0, failed: 0 };
  const lanes = [lane(env, meta, NET_KINDS, deadline, sum, 20, runNet, 500)];
  if (meta.google === 'on') lanes.push(lane(env, meta, GOOGLE_KINDS, deadline, sum, googleBatch, runGoogle, 6000));
  lanes.push(lane(env, meta, YUI_KINDS, deadline, sum, 3, runYui, 8000));
  await Promise.all(lanes);
  return sum;
}

/** perJob = 仕事1件にかかる時間の見込み（ミリ秒）。残り時間で終わる数だけ引き受ける */
async function lane(env, meta, kinds, deadline, sum, max, run, perJob) {
  const db = env.DB, list = kinds.map(k => "'" + k + "'").join(',');
  for (let round = 0; round < 30; round++) {
    const now = Date.now();
    // 時間切れになると、Google側では終わっているのにやり直しになる。終わる見込みの数だけ引き受けて、残りは次の片づけに任せる
    const limit = Math.min(max, Math.floor((deadline - now - 4000) / perJob));
    if (limit < 1) return;
    // 同じ種類の仕事は1つの流れで順番に（ほかの呼び出しが実行中なら何もしない）
    const jobs = (await db.prepare(
      `UPDATE outbox SET status = 'running', claimed_at = ?1, attempts = attempts + 1
       WHERE seq IN (SELECT seq FROM outbox WHERE status = 'pending' AND next_at <= ?1 AND kind IN (${list}) ORDER BY seq LIMIT ${limit})
         AND NOT EXISTS (SELECT 1 FROM outbox WHERE status = 'running' AND kind IN (${list}))
       RETURNING seq, id, kind, payload, attempts`
    ).bind(now).all()).results.sort((a, b) => a.seq - b.seq);
    if (!jobs.length) {
      // ほかの呼び出しが実行中で、まだ仕事が残っているときは、終わるのを少し待って引き継ぐ
      // （そのまま帰ると、実行中の呼び出しが時間切れになったとき、次の毎分の片づけまで残ってしまう）
      const left = await db.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE status = 'pending' AND next_at <= ? AND kind IN (${list})`).bind(Date.now()).first();
      if (!left.n || Date.now() > deadline - 6000 - perJob) return;
      await new Promise(r => setTimeout(r, 2000));
      continue;
    }
    jobs.forEach(j => { j.payload = JSON.parse(j.payload || '{}'); });
    let results;
    try { results = await run(env, meta, jobs, Math.max(5000, deadline - Date.now())); }
    catch (e) { results = jobs.map(() => ({ ok: false, error: e.message || String(e) })); }
    const st = [];
    jobs.forEach((j, i) => {
      const r = results[i] || { ok: false, error: '結果がありません' };
      if (r.ok) {
        sum.done++;
        st.push(db.prepare("UPDATE outbox SET status = 'done', done_at = ?, result = ?, payload = CASE WHEN kind IN ('mail', 'line', 'yui') THEN '{}' ELSE payload END WHERE seq = ?")
          .bind(Date.now(), String(r.result || 'ok').slice(0, 300), j.seq));
      } else if (r.permanent || j.attempts >= (j.kind === 'line' ? 3 : MAX_ATTEMPTS)) {
        sum.failed++;
        console.error('job failed', j.kind, j.seq, r.error);
        st.push(db.prepare("UPDATE outbox SET status = 'failed', done_at = ?, result = ? WHERE seq = ?").bind(Date.now(), String(r.error || '').slice(0, 300), j.seq));
        // LINEで送れなかった日報は、メールで知らせる
        if (j.kind === 'line' && j.payload.fallback) {
          st.push(db.prepare("INSERT INTO outbox (id, kind, payload, created_at) VALUES (?, 'mail', ?, ?)").bind(crypto.randomUUID(), JSON.stringify(j.payload.fallback), Date.now()));
        }
      } else {
        sum.retry++;
        console.warn('job retry', j.kind, j.seq, r.error);
        st.push(db.prepare("UPDATE outbox SET status = 'pending', next_at = ?, result = ? WHERE seq = ?")
          .bind(Date.now() + Math.min(30e3 * 2 ** j.attempts, 3600e3), String(r.error || '').slice(0, 300), j.seq));
      }
    });
    await db.batch(st);
    if (results.some(r => !r || !r.ok)) return; // うまくいかなかったら、この回はここまで
  }
}

/* ---------------- LINE・Discord ---------------- */

async function runNet(env, meta, jobs) {
  const out = [];
  for (const j of jobs) {
    try { out.push(j.kind === 'line' ? await sendLine(env, meta, j) : await sendDiscord(env, meta, j)); }
    catch (e) { out.push({ ok: false, error: e.message || String(e) }); }
  }
  return out;
}

/** LINE公式アカウント（Messaging API）から友だち全員に送る */
async function sendLine(env, meta, j) {
  // テスト中・切り替え前は本物を送らない
  if (env.TEST === '1' || meta.line !== 'live' || j.payload.dry) return { ok: true, result: 'dry' };
  if (!env.LINE_TOKEN) return { ok: false, permanent: true, error: 'LINEのトークンがありません' };
  const res = await fetch('https://api.line.me/v2/bot/message/broadcast', {
    method: 'POST', signal: AbortSignal.timeout(10000),
    // 同じ仕事をやり直しても二重に届かないよう、仕事のIDを付ける
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.LINE_TOKEN, 'X-Line-Retry-Key': j.id },
    body: JSON.stringify({ messages: [{ type: 'text', text: String(j.payload.text).slice(0, 4900) }] }),
  });
  if (res.status === 200 || res.status === 409) return { ok: true, result: 'sent' };
  const body = (await res.text()).slice(0, 200);
  return { ok: false, permanent: res.status >= 400 && res.status < 500 && res.status !== 429, error: 'LINE ' + res.status + ' ' + body };
}

async function sendDiscord(env, meta, j) {
  if (env.TEST === '1' || meta.line !== 'live' || j.payload.dry) return { ok: true, result: 'dry' };
  const url = (await env.DB.prepare("SELECT value FROM settings WHERE key = 'Discord Webhook URL' ORDER BY pos LIMIT 1").first() || {}).value;
  if (!url) return { ok: true, result: 'no webhook' };
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: j.payload.text }), signal: AbortSignal.timeout(10000) });
  return res.ok ? { ok: true, result: 'sent' } : { ok: false, permanent: res.status < 500 && res.status !== 429, error: 'Discord ' + res.status };
}

/* ---------------- 管理表_結（初回お打合せお申込みフォーム） ---------------- */

/** 管理表_結のウェブアプリへ送る。YUI_URL（vars）と YUI_KEY（秘密）がなければ送らずに終わる */
async function runYui(env, meta, jobs, timeLeft) {
  const out = [];
  for (const j of jobs) {
    if (!env.YUI_URL || !env.YUI_KEY) { out.push({ ok: true, result: 'skip（管理表の送り先が未設定）' }); continue; }
    // 申込み → キャンセルの順を守る：前の仕事が送れなかったら、後ろは送らずに待つ
    if (out.some(r => !r.ok)) { out.push({ ok: false, error: '前の送信を待っています' }); continue; }
    try {
      const res = await fetch(env.YUI_URL, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(Math.max(5000, Math.min(timeLeft, 60000))),
        body: JSON.stringify({ key: env.YUI_KEY, op: j.payload.op, data: j.payload.data, test: env.TEST === '1' || !!j.payload.dry }),
      });
      const text = await res.text();
      let r;
      try { r = JSON.parse(text); } catch (e) { out.push({ ok: false, error: '管理表の返事が読めません（http ' + res.status + '）' }); continue; }
      out.push(r.ok ? { ok: true, result: JSON.stringify(r.data || {}) } : { ok: false, permanent: !!r.permanent, error: '管理表: ' + r.error });
    } catch (e) { out.push({ ok: false, error: e.message || String(e) }); }
  }
  return out;
}

/* ---------------- Google（Apps Script の裏方） ---------------- */

async function runGoogle(env, meta, jobs, timeLeft) {
  const db = env.DB;
  const ops = [], out = new Array(jobs.length).fill(null);
  for (let i = 0; i < jobs.length; i++) {
    const op = await buildOp(db, jobs[i]);
    if (op) ops.push(Object.assign(op, { id: jobs[i].id, _i: i })); else out[i] = { ok: true, result: '対象なし' };
  }
  if (ops.length) {
    const results = await gas(env, ops.map(({ _i, ...o }) => o), Math.min(timeLeft, 240000));
    const post = [];
    ops.forEach((o, k) => {
      const r = results[k] || { ok: false, error: '結果がありません' };
      out[o._i] = r.ok ? { ok: true, result: JSON.stringify(r.data || {}) } : { ok: false, error: r.error };
      // 写真が保存できたら、URLを記録して、預かっていた写真を消す
      if (r.ok && o.op === 'photo' && r.data && r.data.url) {
        post.push(db.prepare('UPDATE punches SET photo = ? WHERE id = ?').bind(r.data.url, o.row));
        post.push(db.prepare('DELETE FROM photos WHERE punch_id = ?').bind(o.row));
      }
    });
    if (post.length) await db.batch(post);
  }
  return out;
}

/** 仕事1つ → 裏方への依頼1つ（送る直前に D1 の最新の内容を読む） */
async function buildOp(db, j) {
  const p = j.payload;
  if (j.kind === 'plan') {
    const r = await db.prepare('SELECT * FROM plans WHERE id = ?').bind(p.id).first();
    if (!r || r.id < 2) return null; // 1行目は見出し。そこには絶対に書かない
    const op = { op: 'plan', row: r.id, values: planRow(r), link: r.link || '', recreate: !!p.recreate };
    // 予約から入った予定は、形式・用件・連絡先・希望の場所・メモをGoogleカレンダーの説明に入れる（アプリの予定名には形式・用件・お名前だけ）
    const b = await db.prepare("SELECT guest, contact, note, purpose, meet, place FROM bookings WHERE plan_id = ? AND status = '予約' ORDER BY id LIMIT 1").bind(r.id).first();
    if (b) op.desc = '予約ページから' + (b.meet ? '\n形式: ' + b.meet : '') + (b.purpose ? '\n用件: ' + b.purpose : '') + '\nお名前: ' + b.guest + '\n連絡先: ' + b.contact +
      (b.place ? '\n希望の場所: ' + b.place : '') + (b.note ? '\nメモ: ' + b.note : '') + (r.link ? '\nZoom: ' + r.link : '');
    return op;
  }
  if (j.kind === 'row') {
    const t = TABS[p.tab];
    if (!t) return null;
    const r = await db.prepare(`SELECT * FROM ${p.tab} WHERE id = ?`).bind(p.id).first();
    if (!r || r.id < 2) return null; // 1行目は見出し。そこには絶対に書かない
    return { op: 'rows', tab: t.tab, row: r.id, values: [t.row(r)], text: t.text };
  }
  if (j.kind === 'todos') {
    const rows = (await db.prepare('SELECT * FROM todos ORDER BY rid').all()).results;
    return { op: 'tab', tab: 'ToDo', cols: 8, values: rows.map(todoRow), text: [1] };
  }
  if (j.kind === 'staff') {
    const r = await db.prepare('SELECT * FROM staff WHERE name = ?').bind(p.name).first();
    if (!r) return null;
    return { op: 'staffProfile', name: r.name, birthday: r.birthday, address: r.address, phone: r.phone, gmail: r.gmail, resync: !!p.resync };
  }
  if (j.kind === 'photo') {
    const ph = await db.prepare('SELECT data FROM photos WHERE punch_id = ?').bind(p.id).first();
    if (!ph) return null;
    return { op: 'photo', name: p.name, photo: ph.data, at: p.at, row: p.id };
  }
  if (j.kind === 'mail') return { op: 'mail', to: p.to, subject: p.subject, body: p.body, html: p.html || '', name: p.name || '', real: !!p.real };
  return null;
}

/** D1 の内容でタブを丸ごと書き直す（ずれを直すとき用）。予定申請のカレンダー列（I・J）には触らない */
export async function resyncOps(db, names) {
  const ops = [];
  const byId = (rows, f, cols) => {
    const out = [];
    for (const r of rows) { if (r.id < 2) continue; while (out.length < r.id - 2) out.push(new Array(cols).fill('')); out.push(f(r)); }
    return out;
  };
  for (const n of names) {
    if (n === 'todos') {
      const rows = (await db.prepare('SELECT * FROM todos ORDER BY rid').all()).results;
      ops.push({ id: 'resync-todos', op: 'tab', tab: 'ToDo', cols: 8, values: rows.map(todoRow), text: [1] });
    } else if (n === 'plans') {
      const rows = (await db.prepare('SELECT * FROM plans ORDER BY id').all()).results;
      ops.push({ id: 'resync-plans', op: 'tab', tab: '予定申請', cols: 8, values: byId(rows, planRow, 8), text: [4, 5, 6] });
      if (rows.length) ops.push({ id: 'resync-plans-link', op: 'rows', tab: '予定申請', row: 2, col: 11, values: byId(rows, r => [r.link || ''], 1) });
    } else if (TABS[n]) {
      const t = TABS[n];
      const rows = (await db.prepare(`SELECT * FROM ${n} ORDER BY id`).all()).results;
      ops.push({ id: 'resync-' + n, op: 'tab', tab: t.tab, cols: t.cols, values: byId(rows, t.row, t.cols), text: t.text });
    }
  }
  return ops;
}

/** 祝日を取り直す（内閣府の「国民の祝日」をもとにした一覧。行事は入っていない） */
export async function refreshHolidays(db) {
  const res = await fetch('https://holidays-jp.github.io/api/v1/date.json', { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error('祝日が取れませんでした（http ' + res.status + '）');
  const j = await res.json();
  const days = Object.keys(j).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  if (days.length < 10) throw new Error('祝日の一覧が短すぎます');
  const st = [db.prepare('DELETE FROM holidays')];
  for (let i = 0; i < days.length; i += 40) {
    const part = days.slice(i, i + 40);
    st.push(db.prepare('INSERT INTO holidays (date, name) VALUES ' + part.map(() => '(?, ?)').join(',')).bind(...part.flatMap(d => [d, String(j[d])])));
  }
  st.push(db.prepare("INSERT INTO meta (key, value) VALUES ('holidays_at', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1").bind(String(Date.now())));
  await db.batch(st);
  return { days: days.length, from: days[0], to: days[days.length - 1] };
}
