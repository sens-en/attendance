// 管理表_結の見張り（10分おき）: 自動処理が止まっていないか（管理表の op: health）と、お申込みなどが管理表へ届いているかを確かめ、管理者へメールで知らせる。
// 同じ内容は1日1回まで。直ったら1回だけ知らせる。覚えておくことは meta の yui_watch（JSON）に1つだけ。
import { fmt } from './lib.js';

const DOWN_TIMES = 3;        // 続けて3回（約30分）返事がなければ知らせる
const WAIT_MS = 3600e3;      // これ以上管理表へ入らずにたまっていたら知らせる
const AGAIN_MS = 864e5;

async function askHealth(env) {
  const res = await fetch(env.YUI_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(40000),
    body: JSON.stringify({ key: env.YUI_KEY, op: 'health', test: env.TEST === '1' }) });
  const text = await res.text();
  let r;
  try { r = JSON.parse(text); } catch (e) { throw new Error('返事が読めません（http ' + res.status + '）'); }
  if (!r.ok || !r.data || !Array.isArray(r.data.late)) throw new Error(String(r.error || '返事の形が違います').slice(0, 200));
  return r.data;
}

/** 知らせる相手: 管理表の「通知先（管理者）」（見張りのたびに覚え直す）。まだ分からなければ、アプリの管理者 */
export async function adminTo(db) {
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'yui_watch'").first();
  const to = row ? JSON.parse(row.value).to || [] : [];
  if (to.length) return to;
  return (await db.prepare("SELECT email FROM staff WHERE admin = 'はい' AND active <> 'いいえ' AND email <> ''").all()).results.map(r => r.email);
}

export async function watchYui(env, now = Date.now()) {
  if (!env.YUI_URL || !env.YUI_KEY) return null;
  const db = env.DB;
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'yui_watch'").first();
  const top = (await db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM outbox WHERE kind = 'yui' AND status = 'failed'").first()).n;
  const s = row ? JSON.parse(row.value) : { down: 0, told: [], at: 0, seq: top }; // はじめは、前からある失敗を数えない
  const found = []; // [印, 文]
  try {
    const h = await askHealth(env);
    if (Array.isArray(h.to) && h.to.length) s.to = h.to.map(String);
    for (const x of h.late) found.push(['late:' + x.job, '・' + x.label + '\n　最後に動いたのは ' + x.last + ' です']);
    s.down = 0;
  } catch (e) {
    s.down++;
    console.warn('yui health', s.down, e && e.message);
    if (s.down >= DOWN_TIMES) found.push(['down', '・管理表から返事がありません（' + (e && e.message || e) + '）']);
  }
  const wait = await db.prepare("SELECT COUNT(*) AS n, MIN(created_at) AS at FROM outbox WHERE kind = 'yui' AND status IN ('pending', 'running') AND created_at < ?").bind(now - WAIT_MS).first();
  if (wait.n) found.push(['wait', '・お申込みフォームなどからの送信が ' + wait.n + '件、管理表に入らずに待っています（' + fmt(wait.at, 'M/d H:mm') + ' から。自動でやり直しています）']);
  const lost = (await db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE kind = 'yui' AND status = 'failed' AND seq > ?").bind(s.seq).first()).n;

  // 返事がないだけでまだ3回目になっていないときは、「直った」とも「止まった」とも決めない
  const unsure = s.down > 0 && s.down < DOWN_TIMES;
  const keys = found.map(f => f[0]);
  const fresh = keys.some(k => !s.told.includes(k)) || lost > 0;
  const again = keys.length > 0 && now - s.at >= AGAIN_MS;
  const mails = [];
  if (fresh || again) {
    const lines = found.map(f => f[1]);
    if (lost) lines.push('・お申込みフォームなどからの送信が ' + lost + '件、管理表に入りませんでした（自動のやり直しは終わりました）。手で入れる必要があります');
    mails.push(['管理表の自動処理を確かめてください', ['管理表_結の自動処理に、止まっているものがあります。', '', ...lines, '', 'しばらくして自動で直ることもあります。直ったら、もう一度メールでお知らせします。',
      '直らないときは、管理表の「GASログ」シートを開いて、新しいエラーが出ていないか確かめてください。'].join('\n')]);
    s.told = unsure ? [...new Set([...s.told, ...keys])] : keys;
    s.at = now;
  } else if (!keys.length && s.told.length && !unsure) {
    mails.push(['管理表の自動処理が元に戻りました', '止まっていた管理表_結の自動処理が、また動いています。特にすることはありません。']);
    s.told = [];
  } else if (!unsure) s.told = keys;
  s.seq = Math.max(s.seq, top);

  const st = [db.prepare("INSERT INTO meta (key, value) VALUES ('yui_watch', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1").bind(JSON.stringify(s))];
  if (mails.length) {
    const to = s.to && s.to.length ? s.to : await adminTo(db);
    if (!to.length) console.error('watchYui: 知らせる相手がいません');
    for (const m of mails) for (const p of to) st.push(db.prepare("INSERT INTO outbox (id, kind, payload, created_at) VALUES (?, 'mail', ?, ?)")
      .bind(crypto.randomUUID(), JSON.stringify({ to: p, subject: '【結-yui-】' + m[0], body: m[1] }), now));
  }
  await db.batch(st); // 記録とメールをいっしょに（片方だけにならないように）
  return { found: keys, lost, mails: mails.length };
}
