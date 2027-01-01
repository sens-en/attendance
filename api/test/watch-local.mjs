// 管理表_結の見張り（src/watch.js）を node:sqlite で確かめる: node test/watch-local.mjs
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { watchYui } from '../src/watch.js';
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const wrap = (sql, args = []) => ({ sql, args, bind: (...a) => wrap(sql, a), async first() { return sqlite.prepare(sql).get(...args) || null; }, async all() { return { results: sqlite.prepare(sql).all(...args) }; } });
// D1 の ?1 は node:sqlite でも番号つきの引数として使える
const DB = { prepare: s => wrap(s), async batch(l) { for (const s of l) sqlite.prepare(s.sql).run(...s.args); } };
const env = { DB, YUI_URL: 'https://x.example/exec', YUI_KEY: 'k'.repeat(40), TEST: '0' };
let failed = 0;
const check = (l, ok, d) => { console.log((ok ? '✅ ' : '❌ ') + l + (ok || d === undefined ? '' : '\n   → ' + JSON.stringify(d))); if (!ok) failed++; };
const add = (kind, status, at) => sqlite.prepare('INSERT INTO outbox (id, kind, payload, status, created_at) VALUES (?, ?, ?, ?, ?)').run(crypto.randomUUID(), kind, '{}', status, at);
const mails = () => sqlite.prepare("SELECT payload FROM outbox WHERE kind = 'mail' ORDER BY seq").all().map(r => JSON.parse(r.payload));
sqlite.prepare("INSERT INTO staff (pos, name, email, admin, active) VALUES (1, '片山', 'boss@example.com', 'はい', 'はい'), (2, '岸本', 'st@example.com', '', 'はい')").run();
let mode = 'ok', late = [];
globalThis.fetch = async (u, o) => { const b = JSON.parse(o.body); if (b.op !== 'health' || b.key !== env.YUI_KEY) throw new Error('bad');
  if (mode === 'down') throw new Error('timeout'); return new Response(mode === 'html' ? '<html>' : JSON.stringify({ ok: true, data: { late } })); };
let t = Date.parse('2027-01-05T10:00:00+09:00'); const M = 60e3, run = (min = 10) => watchYui(env, t += min * M);

add('yui', 'failed', t - 864e5);
await run(); check('ふだんは何も送らない（前からある失敗も数えない）', mails().length === 0, mails());
mode = 'down'; await run(); mode = 'html'; await run(); check('2回返事がないだけでは送らない', mails().length === 0);
mode = 'down'; await run(); check('3回続いたら、管理者だけにメール', mails().length === 1 && mails()[0].to === 'boss@example.com' && /返事がありません/.test(mails()[0].body), mails());
await run(); await run(); check('続いていても、くり返し送らない', mails().length === 1);
await run(24 * 60); check('1日たっても直らなければ、もう一度', mails().length === 2);
mode = 'ok'; await run(); check('直ったら1回だけ知らせる', mails().length === 3 && /元に戻りました/.test(mails()[2].subject));
await run(); check('そのあとは送らない', mails().length === 3);
late = [{ job: 'DAILY', label: '毎日の更新（朝4時）', last: '1/4 4:10' }]; await run();
check('止まっている処理の名前と、最後に動いた時刻', mails().length === 4 && /毎日の更新（朝4時）\n　最後に動いたのは 1\/4 4:10/.test(mails()[3].body), mails()[3]);
mode = 'down'; await run(); mode = 'ok'; await run(); check('途中で1回返事がなくても、「直った」にも「新しく止まった」にもしない', mails().length === 4, mails().slice(4));
late.push({ job: 'APPLY', label: 'お申込みの処理', last: '1/5 8:00' }); await run(); check('止まっている処理が増えたら、すぐ知らせる', mails().length === 5);
late = []; await run(); check('全部直ったら知らせる', mails().length === 6 && /元に戻りました/.test(mails()[5].subject));
add('yui', 'failed', t); await run(); check('お申込みなどが管理表に入らなかったら、1回だけ知らせる', mails().length === 7 && /1件、管理表に入りませんでした/.test(mails()[6].body), mails()[6]);
await run(); check('同じ失敗は、くり返し知らせない（「戻りました」も出さない）', mails().length === 7);
add('yui', 'pending', t - 30 * M); await run(); check('待っているだけ（1時間まで）なら送らない', mails().length === 7);
await run(30); check('1時間を過ぎても入らなければ知らせる', mails().length === 8 && /待っています/.test(mails()[7].body), mails()[7]);
check('メールにお客様の情報や鍵を入れない', !JSON.stringify(mails()).includes(env.YUI_KEY));
console.log(failed ? '\n❌ ' + failed + '件失敗' : '\nすべて成功'); process.exit(failed ? 1 : 0);
