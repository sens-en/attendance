// 初回お打合せお申込みフォーム（yuiSlots / yuiApply / bookCancel → 管理表_結）を node:sqlite で確かめる（Worker も D1 も使わない）: node test/yui-local.mjs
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
const hold = { on: false }; // 経費入力：返事のあとの片づけを、テストで決めたときだけ動かす
const DB = { prepare: sql => wrap(hold.on && /SET status = 'running'/.test(sql) && /yui_exp_jobs/.test(sql) ? sql.replace('RETURNING', 'AND 0 RETURNING') : sql), async batch(list) { sqlite.exec('BEGIN'); try { const o = list.map(runOne); sqlite.exec('COMMIT'); return o; } catch (e) { sqlite.exec('ROLLBACK'); throw e; } } };

const { Ctx } = await import('../src/ctx.js');
const { API } = await import('../src/api.js');
const jobs = await import('../src/jobs.js');
let failed = 0;
const check = (l, ok, d) => { console.log((ok ? '✅ ' : '❌ ') + l + (ok || !d ? '' : '\n   → ' + d)); if (!ok) failed++; };

// 片山さん（管理者）と設定
sqlite.prepare("INSERT INTO staff (pos, name, pin, admin, active) VALUES (1, '片山', '1234', 'はい', 'はい')").run();
const set = (k, v, i) => sqlite.prepare('INSERT INTO settings (pos, key, value) VALUES (?, ?, ?)').run(i, k, v);
set('予約ページの合言葉', 'TOKEN123', 1); set('予約の曜日', '月火水木金土日', 2); set('予約の受付時間', '10:00-12:00', 3);
set('予約の枠(分)', '60', 4); set('予約できる日数', '7', 5); set('予約のZoom URL', 'https://zoom.us/j/fixed', 6); set('結のLINE ID', '@123abcde', 7);
const env = { DB, APP_URL: 'https://sens-en.github.io/attendance/', TEST: '0', YUI_URL: 'https://script.google.com/macros/s/X/exec', YUI_KEY: 'k'.repeat(40) };
const ectx = { waitUntil() {} };
const ctx = async () => { const c = new Ctx(env, ectx, null); await c.load(); return c; };
const callApi = async (fn, ...a) => { const c = await ctx(); const out = await API[fn](c, ...a); await c.flushJobs(); return { out, jobs: c.jobs }; };
const outbox = kind => sqlite.prepare('SELECT * FROM outbox WHERE kind = ? ORDER BY seq').all(kind).map(r => Object.assign(r, { payload: JSON.parse(r.payload) }));

const s = (await callApi('yuiSlots', 'TOKEN123')).out;
check('空き時間と質問の選択肢を返す', s.days.length > 0 && s.choices.menus.indexOf('エンドロール') >= 0 && s.choices.sources.length === 4, JSON.stringify(s).slice(0, 200));
let bad = null; try { await callApi('yuiSlots', 'WRONG'); } catch (e) { bad = e.message; }
check('合言葉が違えば開けない', /使えません/.test(bad || ''));

const day = s.days[s.days.length - 1], slot = day.slots[0];
const survey = { groom: 'たろう', bride: 'はなこ', account: '@yui', weddingDate: '2027-10-10', menus: ['オープニング', 'ドローン'], image: '感動的', source: 'Instagram', consult: 'よろしく', agree: true };
const req = extra => Object.assign({ token: 'TOKEN123', date: day.date, time: slot, email: 'g@example.com', phone: '090', survey } /* 電話番号を送ってきても使わない */, extra || {});
const err = async p => { try { await callApi('yuiApply', p); return ''; } catch (e) { return e.message; } };
check('同意がなければ受け付けない', /プライバシー/.test(await err(req({ survey: Object.assign({}, survey, { agree: false }) }))));
check('メニューを選ばなければ受け付けない', /メニュー/.test(await err(req({ survey: Object.assign({}, survey, { menus: [] }) }))));
check('メールアドレスの形が違えば受け付けない', /形/.test(await err(req({ email: 'x' }))));
check('日時を選ばなければ受け付けない', /日時/.test(await err(req({ time: '' }))));
check('ここまで予約は1件も入っていない', sqlite.prepare('SELECT COUNT(*) n FROM bookings').get().n === 0);

const r1 = (await callApi('yuiApply', req({ survey: Object.assign({}, survey, { groom: 'た ろう', bride: 'はな　こ' }) }))).out;
const b = sqlite.prepare('SELECT * FROM bookings').all();
const pl = sqlite.prepare('SELECT * FROM plans').all();
check('予約が入る（用件「結 無料相談」・オンライン・お名前は「たろう・はなこ」）', b.length === 1 && b[0].purpose === '結 無料相談' && b[0].meet === 'オンライン' && b[0].guest === 'たろう・はなこ' && r1.start === slot && !('code' in r1), JSON.stringify(b[0]));
check('片山さんの予定に入る（固定のZoomのURLは付けない）', pl.length === 1 && pl[0].name === '片山' && pl[0].link === '' && /結 無料相談：たろう・はなこ様/.test(pl[0].memo), JSON.stringify(pl[0]));
const y = outbox('yui');
check('管理表へ送る仕事（回答・予約番号・日時）', y.length === 1 && y[0].payload.op === 'apply' && y[0].payload.data.code === b[0].code && y[0].payload.data.survey.groom === 'たろう' &&
  y[0].payload.data.date === day.date && y[0].payload.data.time === slot && y[0].payload.data.email === 'g@example.com' && !('phone' in y[0].payload.data) && b[0].phone === '' && b[0].contact === 'g@example.com', JSON.stringify(y[0] && y[0].payload));
const mail = y[0].payload.data.mail;
check('確認メールは予約サーバーからは送らず、中身を管理表に渡す（管理表が wedding@ から送る）', outbox('mail').length === 0 && b[0].via === 'yui' && mail && mail.to === 'g@example.com' &&
  /^【結-yui-】ご予約確定 結 無料相談/.test(mail.subject) && /<a /.test(mail.html), JSON.stringify(mail).slice(0, 300));
check('確認メール：Zoomは「このあと別のメールで」（固定のURLは書かない）・変更とキャンセルのURL（初回お打合せお申込みフォーム）・結-yui-', mail && /別のメールでお送りします/.test(mail.text) && mail.text.indexOf('zoom.us/j/fixed') === -1 &&
  mail.text.indexOf('yui.html?t=TOKEN123&c=' + b[0].code) !== -1 && /予約の変更・キャンセル/.test(mail.html) && /結-yui-/.test(mail.text), mail && mail.text);
check('サプライズでなければ survey.surprise は false・メモに印なし', y[0].payload.data.survey.surprise === false && !/サプライズ/.test(b[0].note));
check('公式LINEを受付番号つきで開くURL（完了画面・確認メール）', r1.lineUrl === 'https://line.me/R/oaMessage/%40123abcde/?' + encodeURIComponent('LINEでのご案内を希望します（受付番号 ' + b[0].code + '）') &&
  mail.text.indexOf(r1.lineUrl) !== -1 && /公式LINEのご登録のお願い/.test(mail.text) && mail.html.indexOf('oaMessage') !== -1, r1.lineUrl);
check('確認メール：うまく開かないとき用に「@123abcde」と受付番号そのもの', mail.text.indexOf('LINEで「@123abcde」を友だち追加し、「受付番号 ' + b[0].code + '」と送ってください') !== -1, mail.text.slice(-400));
check('LINE：予約とメモ（挙式日・メニュー）', /【予約】結 無料相談（オンライン）/.test(outbox('line').pop().payload.text) && /挙式 2027-10-10/.test(outbox('line').pop().payload.text));
check('同じ時間にもう一度申し込むと「埋まって」（何も保存しない）', /埋まって/.test(await err(req({ email: 'h@example.com' }))) && sqlite.prepare('SELECT COUNT(*) n FROM bookings').get().n === 1 && outbox('yui').length === 1);
const s2 = (await callApi('yuiSlots', 'TOKEN123')).out;
check('予約した時間は空き時間から消える', !s2.days.some(d => d.date === day.date && d.slots.indexOf(slot) >= 0));

// 予約ページ（今まで）も変わらず動く
const day2 = s2.days[0], slot2 = day2.slots[0];
const r2 = (await callApi('bookCreate', { token: 'TOKEN123', date: day2.date, time: slot2, purpose: '結 打ち合わせ', meet: 'オンライン', guest: '山田', email: 'y@example.com' })).out;
const mail2 = outbox('mail').pop();
check('予約ページ（今まで）：確認メールは予約サーバーから（株式会社Sens）・固定のZoomのURLを書く・予約番号は返さない・管理表へは送らない', mail2 && mail2.payload.name === '株式会社Sens' &&
  mail2.payload.body.indexOf('zoom.us/j/fixed') !== -1 && !('code' in r2) && outbox('yui').length === 1 && sqlite.prepare('SELECT via FROM bookings ORDER BY id DESC').get().via === '' &&
  sqlite.prepare('SELECT link FROM plans ORDER BY id DESC').get().link === 'https://zoom.us/j/fixed');
check('確認メール：公式LINEの登録の3ステップ（追加→消さない→送信ボタン）と返事で完了', /「追加」を押す/.test(mail.text) && /消さずにそのまま/.test(mail.text) && /送信ボタン（➤）/.test(mail.text) && /返事が届けば、ご登録は完了/.test(mail.text));
check('予約ページ（今まで）：公式LINEのURLは出さない', !r2.lineUrl && mail2.payload.body.indexOf('oaMessage') === -1);

// キャンセル → 管理表へも
const cx = (await callApi('bookCancel', { token: 'TOKEN123', code: b[0].code })).out;
const y2 = outbox('yui');
const cm = y2[1] && y2[1].payload.data.mail;
check('キャンセル：管理表へ送る仕事（予約番号・キャンセルのメールの中身）', cx.cancelled && y2.length === 2 && y2[1].payload.op === 'cancel' && y2[1].payload.data.code === b[0].code &&
  cm && cm.to === 'g@example.com' && /^【結-yui-】ご予約のキャンセル /.test(cm.subject) && /キャンセルしました/.test(cm.text), JSON.stringify(y2[1] && y2[1].payload).slice(0, 300));
check('キャンセルのメールも予約サーバーからは送らない', !outbox('mail').some(j => /キャンセル/.test(j.payload.subject || '')));
await callApi('bookCancel', { token: 'TOKEN123', code: b[0].code });
check('同じキャンセルを2回押しても、管理表へは1回だけ', outbox('yui').length === 2);

// 管理表へ送る（ウェブアプリの返事を模型で）
const sent = []; let failNext = true;
globalThis.fetch = async (url, o) => { sent.push({ url, body: JSON.parse(o.body) }); const b = JSON.parse(o.body);
  const res = b.op === 'apply' && failNext ? (failNext = false, null) ||  { ok: false, error: '一時的なエラー' } : b.key !== env.YUI_KEY ? { ok: false, permanent: true, error: '合言葉が違います' } : { ok: true, data: { row: 5 } };
  return { status: 200, text: async () => JSON.stringify(res) }; };
const sum1 = await jobs.drain(env, 30000);
check('1回目は失敗 → 申込みもキャンセルもやり直しに回す', sum1.retry === 2 && sent[0].url === env.YUI_URL && sent[0].body.key === env.YUI_KEY && sent[0].body.test === false && sent[0].body.op === 'apply', JSON.stringify(sum1));
sqlite.prepare("UPDATE outbox SET next_at = 0 WHERE kind = 'yui'").run();
const sum2 = await jobs.drain(env, 30000);
check('1件目が送れなければ後ろ（キャンセル）は送らずに待ち、やり直しで順番どおり届く', sum2.done >= 2 && sent.map(x => x.body.op).join(',') === 'apply,apply,cancel', JSON.stringify(sum2) + JSON.stringify(sent.map(x => x.body.op)));
check('届いたら、仕事に残した個人情報を消す', outbox('yui').every(j => j.status === 'done' && JSON.stringify(j.payload) === '{}'));

// テスト用の環境 → 管理表には「確かめるだけ」
env.TEST = '1'; sent.length = 0;
const s3 = (await callApi('yuiSlots', 'TOKEN123')).out;
await callApi('yuiApply', req({ date: s3.days[0].date, time: s3.days[0].slots[0] }));
await jobs.drain(env, 30000);
check('テスト用の環境からは test: true（管理表は書かない）', sent.length === 1 && sent[0].body.test === true);
// 送り先が未設定なら送らずに終わる
env.TEST = '0'; delete env.YUI_URL; sent.length = 0;
const s4 = (await callApi('yuiSlots', 'TOKEN123')).out;
await callApi('yuiApply', req({ date: s4.days[0].date, time: s4.days[0].slots[0] }));
const lastMail = outbox('mail').pop();
const sum4 = await jobs.drain(env, 30000);
check('管理表の送り先が未設定なら送らない（たまらない）', sent.length === 0 && outbox('yui').every(j => j.status === 'done'), JSON.stringify(sum4));
check('管理表の送り先が未設定なら、確認メールは今までどおり予約サーバーから送る（止めない）', lastMail && /^【結-yui-】ご予約確定 /.test(lastMail.payload.subject) && lastMail.payload.name === '結-yui-', JSON.stringify(lastMail));

// ───── 正式契約アンケート（yui-contract.html） ─────
const nodeCrypto = await import('node:crypto');
env.YUI_URL = 'https://script.google.com/macros/s/X/exec'; env.TEST = '0';
const cid = 'Y-202612-001';
const csig = nodeCrypto.createHmac('sha256', env.YUI_KEY).update(cid).digest('hex').slice(0, 32); // 管理表と同じ作り方
const asked = [];
globalThis.fetch = async (url, o) => { const b = JSON.parse(o.body); asked.push(b);
  const res = b.op === 'contractInfo' ? (b.data.id === cid ? { ok: true, data: { found: true, weddingDate: '2027-10-10', email: 'g@example.com', contact: '新婦様', submitted: false } } : { ok: true, data: { found: false } }) : { ok: true, data: {} };
  return { status: 200, text: async () => JSON.stringify(res) }; };
const cerr = async (fn, p) => { try { await callApi(fn, p); return ''; } catch (e) { return e.message; } };
check('署名が違うURLは開けない（管理IDを書き換えても使えない）', /使えません/.test(await cerr('yuiContractInfo', { id: cid, s: csig.replace(/^./, csig[0] === 'a' ? 'b' : 'a') })) &&
  /使えません/.test(await cerr('yuiContractInfo', { id: 'Y-202612-002', s: csig })) && asked.length === 0);
const ci = (await callApi('yuiContractInfo', { id: cid, s: csig })).out;
check('ご契約フォーム：管理表が返した代表者（サプライズのご依頼の方）を渡す', ci.contact === '新婦様');
check('開いたとき：管理表から挙式予定日・メールアドレスを読んで返す（都道府県の一覧つき）', ci.weddingDate === '2027-10-10' && ci.email === 'g@example.com' && ci.prefectures.length === 47 &&
  asked.length === 1 && asked[0].op === 'contractInfo' && asked[0].key === env.YUI_KEY && asked[0].data.id === cid, JSON.stringify(ci).slice(0, 200));
const cans = (x) => Object.assign({ groomKanji: '山田 太郎', groomKana: 'ヤマダ タロウ', brideKanji: '佐藤 花子', brideKana: 'サトウ ハナコ', weddingDate: '2027-10-10', venue: 'ホテル結',
  contact: '新郎様', postal: '060-0001', prefecture: '北海道', address: '札幌市中央区1-1', building: 'ゆい荘 101', phone: '090-1234-5678', email: 'g@example.com', agree: true, consent: '2026年12月版' }, x || {});
check('足りない・形が違う回答は受け付けない（郵便番号・都道府県・電話・同意）', /郵便番号/.test(await cerr('yuiContract', { id: cid, s: csig, answers: cans({ postal: '12' }) })) &&
  /都道府県/.test(await cerr('yuiContract', { id: cid, s: csig, answers: cans({ prefecture: '東京' }) })) && /携帯電話番号/.test(await cerr('yuiContract', { id: cid, s: csig, answers: cans({ phone: '12' }) })) &&
  /プライバシー/.test(await cerr('yuiContract', { id: cid, s: csig, answers: cans({ agree: false }) })));
check('撮影同意書・誓約書：同意がない・古い版のページからの送信は受け付けない', /撮影同意書・誓約書を最後まで/.test(await cerr('yuiContract', { id: cid, s: csig, answers: cans({ consent: '' }) })) &&
  /新しくなっています/.test(await cerr('yuiContract', { id: cid, s: csig, answers: cans({ consent: '2025年1月版' }) })));
const yBefore = outbox('yui').length;
await callApi('yuiContract', { id: cid, s: csig, answers: cans() });
const cj = outbox('yui').slice(yBefore);
check('送信：管理表へ送る仕事（受付番号・管理ID・ハイフンを外した郵便番号と電話番号）', cj.length === 1 && cj[0].payload.op === 'contract' && /^[0-9a-f]{16}$/.test(cj[0].payload.data.code) &&
  cj[0].payload.data.id === cid && cj[0].payload.data.answers.postal === '0600001' && cj[0].payload.data.answers.phone === '09012345678' && cj[0].payload.data.answers.consent === '2026年12月版', JSON.stringify(cj[0] && cj[0].payload));
check('建物名・部屋番号を別に送る（任意）', cj[0].payload.data.answers.building === 'ゆい荘 101' && cj[0].payload.data.answers.address === '札幌市中央区1-1');
check('お名前のスペースは消す（漢字・フリガナ）', cj[0].payload.data.answers.groomKanji === '山田太郎' && cj[0].payload.data.answers.brideKana === 'サトウハナコ', JSON.stringify(cj[0].payload.data.answers));
// 姓・名を分けた新しいページ：つなげたお名前も送る・入籍済みなら旧姓
const nmSp = { groomSei: '山田', groomMei: '太郎', groomSeiKana: 'ヤマダ', groomMeiKana: 'タロウ', brideSei: '山田', brideMei: '花子', brideSeiKana: 'ヤマダ', brideMeiKana: 'ハナコ' };
const nmAns = (x) => cans(Object.assign({}, nmSp, x));
const nmY2 = outbox('yui').length;
await callApi('yuiContract', { id: cid, s: csig, answers: nmAns({ married: '入籍済み', brideOld: '佐藤', brideOldKana: 'ｻﾄｳ', groomKanji: 'x' }) });
const nmA = outbox('yui').slice(nmY2)[0].payload.data.answers;
check('姓・名を分けたページ：つなげたお名前（今までの欄）と姓・名・旧姓を送る', nmA.groomKanji === '山田太郎' && nmA.brideKana === 'ヤマダハナコ' && nmA.brideSei === '山田' && nmA.married === '入籍済み' && nmA.brideOld === '佐藤' && nmA.brideOldKana === 'サトウ' && nmA.groomOld === '', JSON.stringify(nmA));
const nmY3 = outbox('yui').length;
await callApi('yuiContract', { id: cid, s: csig, answers: nmAns({ brideOld: '佐藤', brideOldKana: 'サトウ' }) });
check('入籍済みでなければ旧姓は送らない', outbox('yui').slice(nmY3)[0].payload.data.answers.brideOld === '');
check('姓・名・旧姓の入れ忘れは受け付けない', /新郎様の名（漢字）/.test(await cerr('yuiContract', { id: cid, s: csig, answers: nmAns({ groomMei: '' }) })) &&
  /旧姓を入れて/.test(await cerr('yuiContract', { id: cid, s: csig, answers: nmAns({ married: '入籍済み' }) })) &&
  /漢字とフリガナの両方/.test(await cerr('yuiContract', { id: cid, s: csig, answers: nmAns({ married: '入籍済み', brideOld: '佐藤' }) })));
asked.length = 0;
await jobs.drain(env, 30000);
check('管理表へ届ける（合言葉つき）', asked.some(b => b.op === 'contract' && b.key === env.YUI_KEY && b.data.answers.venue === 'ホテル結'));

// ───── 撮影後アンケート・納品後アンケート（yui-survey.html） ─────
const ssig = k => nodeCrypto.createHmac('sha256', env.YUI_KEY).update(cid + ':' + k).digest('hex').slice(0, 32);
asked.length = 0;
globalThis.fetch = async (url, o) => { const b = JSON.parse(o.body); asked.push(b);
  const res = b.op === 'surveyInfo' ? { ok: true, data: b.data.id === cid ? { found: true, label: '山田太郎様・佐藤花子様', submitted: false } : { found: false } } : { ok: true, data: {} };
  return { status: 200, text: async () => JSON.stringify(res) }; };
check('アンケート：ご契約のURLの署名や、別のアンケートの署名では開けない', /使えません/.test(await cerr('yuiSurveyInfo', { k: 'shoot', id: cid, s: csig })) &&
  /使えません/.test(await cerr('yuiSurveyInfo', { k: 'shoot', id: cid, s: ssig('delivery') })) && /使えません/.test(await cerr('yuiSurveyInfo', { k: 'other', id: cid, s: ssig('shoot') })) && asked.length === 0);
const si = (await callApi('yuiSurveyInfo', { k: 'delivery', id: cid, s: ssig('delivery') })).out;
check('アンケート：開いたときにお名前（宛名）を管理表から読む', si.k === 'delivery' && si.label === '山田太郎様・佐藤花子様' && si.submitted === false && asked[0].op === 'surveyInfo' && asked[0].data.kind === 'delivery', JSON.stringify(si));
const sans = x => Object.assign({ s1: 5, s2: 4, s3: 5, good: ' 楽しかった ', improve: '', message: 'ありがとう', snsComment: 'はい', snsVideo: '相談したい' }, x || {});
check('アンケート：評価が足りない・ご紹介の選択がないと受け付けない', /5段階/.test(await cerr('yuiSurvey', { k: 'delivery', id: cid, s: ssig('delivery'), answers: sans({ s2: 0 }) })) &&
  /ご紹介/.test(await cerr('yuiSurvey', { k: 'delivery', id: cid, s: ssig('delivery'), answers: sans({ snsVideo: '' }) })) &&
  /5段階/.test(await cerr('yuiSurvey', { k: 'shoot', id: cid, s: ssig('shoot'), answers: { s1: 6, s2: 1, s3: 1 } })));
const sBefore = outbox('yui').length;
await callApi('yuiSurvey', { k: 'delivery', id: cid, s: ssig('delivery'), answers: sans() });
await callApi('yuiSurvey', { k: 'shoot', id: cid, s: ssig('shoot'), answers: { s1: '3', s2: 4, s3: 5, good: 'x', snsComment: 'はい' } });
const sj = outbox('yui').slice(sBefore).map(j => j.payload);
check('アンケート：管理表へ送る仕事（種類・評価は数字・前後の空白は消す・撮影後にはご紹介の項目を入れない）', sj.length === 2 && sj[0].op === 'survey' && sj[0].data.kind === 'delivery' &&
  sj[0].data.answers.good === '楽しかった' && sj[0].data.answers.snsVideo === '相談したい' && sj[1].data.kind === 'shoot' && sj[1].data.answers.s1 === 3 && !('snsComment' in sj[1].data.answers), JSON.stringify(sj));

// ───── 経費入力（yui-expense.html。スタッフごとのURL） ─────
{
  const u = 'ab'.repeat(8), xs = nodeCrypto.createHmac('sha256', env.YUI_KEY).update('expense:' + u).digest('hex').slice(0, 32), au = { u, s: xs }, code = 'k' + '1'.repeat(15);
  let reply = { ok: true, data: { staff: '片山', entries: [] } };
  asked.length = 0;
  globalThis.fetch = async (url, o) => { asked.push(JSON.parse(o.body)); if (reply === 'down') throw new Error('timeout'); return { status: 200, text: async () => JSON.stringify(reply) }; };
  const ent = x => Object.assign({ id: cid, date: '2027-04-10', amounts: { 新幹線代: 26240, 雑費: 0 }, detail: ' 東京 ' }, x);
  const sv = x => Object.assign({}, au, { code, isNew: true, entry: ent(), keep: [] }, x);
  check('経費：署名が違えば開けない・送れない（管理表にも聞かない）', /使えません/.test(await cerr('yuiExpenseInfo', { u, s: csig })) && /使えません/.test(await cerr('yuiExpenseSave', sv({ s: 'x' }))) && /使えません/.test(await cerr('yuiExpenseDelete', { u: 'zz', s: xs, code })) && asked.length === 0);
  check('経費：開いたとき', (await callApi('yuiExpenseInfo', au)).out.staff === '片山' && asked[0].op === 'expenseInfo' && asked[0].data.u === u && asked[0].key === env.YUI_KEY);
  asked.length = 0;
  check('経費：足りない・おかしい入力は管理表へ送らない', /お客様/.test(await cerr('yuiExpenseSave', sv({ entry: ent({ id: '' }) }))) && /使った日/.test(await cerr('yuiExpenseSave', sv({ entry: ent({ date: '' }) }))) && /1つ以上/.test(await cerr('yuiExpenseSave', sv({ entry: ent({ amounts: {} }) }))) &&
    /数字/.test(await cerr('yuiExpenseSave', sv({ entry: ent({ amounts: { 雑費: -5 } }) }))) && /内容/.test(await cerr('yuiExpenseSave', sv({ entry: ent({ detail: ' ' }) }))) && /読み込み直して/.test(await cerr('yuiExpenseSave', sv({ code: '1' }))) && asked.length === 0);
  await callApi('yuiExpenseSave', sv({ keep: ['F1', '../x'] }));
  check('経費：送る中身（0円は除く・前後の空白は消す）', JSON.stringify(asked[0].data) === JSON.stringify({ u, code, isNew: true, entry: { id: cid, date: '2027-04-10', amounts: { 新幹線代: 26240 }, detail: '東京' }, keep: ['F1'] }), JSON.stringify(asked[0]));
  asked.length = 1;
  const ln = l => sv({ entry: ent({ amounts: { 在来線代: 560 }, lines: { 在来線代: l } }) });
  check('経費：乗り換え・往復の計算が合わなければ送らない', /合いません/.test(await cerr('yuiExpenseSave', ln([{ memo: '', amount: 200, round: false }]))) && /合いません/.test(await cerr('yuiExpenseSave', ln([{ amount: 560.5 }, { amount: -0.5 }]))) && asked.length === 1);
  await callApi('yuiExpenseSave', ln([{ memo: ' 渋谷〜\n新宿 ', amount: 200, round: false }, { memo: '', amount: 180, round: true, x: 1 }]));
  check('経費：乗り換え・往復の計算も送る', JSON.stringify(asked[1].data.entry.lines) === JSON.stringify({ 在来線代: [{ memo: '渋谷〜 新宿', amount: 200, round: false }, { memo: '', amount: 180, round: true }] }), JSON.stringify(asked[1]));
  asked.length = 0;
  const pv = x => sv({ entry: ent({ amounts: { 新幹線代: 100, 雑費: 5 }, ...x }) });
  check('経費：ない支払い方法は送らない', /支払い方法/.test(await cerr('yuiExpenseSave', pv({ pay: '' }))) && /支払い方法/.test(await cerr('yuiExpenseSave', pv({ pay: '会社のカード', pays: { 雑費: 'x' } }))) && asked.length === 0);
  await callApi('yuiExpenseSave', pv({ pay: '会社のカード', pays: { 雑費: '立て替え', 新幹線代: '会社のカード', ない項目: 'x' }, noReceipt: 'なくした' }));
  check('経費：支払い方法・領収書がない理由も送る', JSON.stringify([asked[0].data.entry.pay, asked[0].data.entry.pays, asked[0].data.entry.noReceipt]) === JSON.stringify(['会社のカード', { 雑費: '立て替え' }, 'なくした']), JSON.stringify(asked[0]));
  asked.length = 0; await callApi('yuiExpenseSave', pv({ pay: '会社のカード', noReceipts: { 雑費: 'なくした', ない項目: 'x', 新幹線代: '' } }));
  check('経費：領収書がない理由は、使った項目の分だけ送る', JSON.stringify(asked[0].data.entry.noReceipts) === JSON.stringify({ 雑費: 'なくした' }), JSON.stringify(asked[0]));
  asked.length = 0; await callApi('yuiExpensePhoto', Object.assign({}, au, { code, photoId: 'a'.repeat(16), data: 'data:image/jpeg;base64,/9j/AAAA', item: '駐車場代' }));
  check('経費：写真に項目名を付けて送る', asked[0].data.item === '駐車場代', JSON.stringify(asked[0]));
  asked.length = 0;
  const lp = w => pv({ amounts: { 雑費: 300 }, pay: '会社のカード', pays: {}, lines: { 雑費: [{ memo: '電池', amount: 100, pay: '会社のカード' }, { memo: '紙', amount: 200, pay: w }] } });
  check('経費：1件ごとの支払い方法も、ないものは送らない', /支払い方法/.test(await cerr('yuiExpenseSave', lp('x'))) && asked.length === 0);
  await callApi('yuiExpenseSave', lp('会社の振込')); check('経費：会社の振込も送れる', asked.length === 1 && asked[0].data.entry.lines.雑費[1].pay === '会社の振込'); asked.length = 0;
  await callApi('yuiExpenseSave', lp('渡された現金'));
  check('経費：1件ごとの支払い方法を送る（ふだんと同じなら付けない）', JSON.stringify(asked[0].data.entry.lines) === JSON.stringify({ 雑費: [{ memo: '電池', amount: 100, round: false }, { memo: '紙', amount: 200, round: false, pay: '渡された現金' }] }), JSON.stringify(asked[0]));
  asked.length = 0; await callApi('yuiExpenseSave', sv({ entry: { id: cid, date: '2027-04-10', none: true, amounts: { 雑費: 5 } } }));
  check('経費：「経費なし」は金額を送らない', JSON.stringify(asked[0].data.entry) === JSON.stringify({ id: cid, date: '2027-04-10', none: true }) && /お客様/.test(await cerr('yuiExpenseSave', sv({ entry: { none: true, date: '2027-04-10' } }))));
  asked.length = 1;
  await callApi('yuiExpensePhoto', Object.assign({}, au, { code, photoId: 'a'.repeat(16), data: 'data:image/jpeg;base64,/9j/AAAA' }));
  check('経費：写真はJPEGだけ', asked[1].op === 'expensePhoto' && asked[1].data.data === '/9j/AAAA' && /送れません/.test(await cerr('yuiExpensePhoto', Object.assign({}, au, { code, photoId: 'a'.repeat(16), data: 'data:text/html;base64,AAAA' }))) && asked.length === 2);
  asked.length = 0;
  const vw = x => Object.assign({}, au, { photo: 'F-1_a' }, x);
  reply = { ok: true, data: { data: '/9j/AAAA' } };
  check('経費：送った写真を見る', (await callApi('yuiExpenseView', vw())).out.data === 'data:image/jpeg;base64,/9j/AAAA' && JSON.stringify(asked[0].data) === JSON.stringify({ u, photo: 'F-1_a' }) && asked[0].op === 'expenseView');
  check('経費：おかしい番号・署名違いは管理表に聞かない', /見られません/.test(await cerr('yuiExpenseView', vw({ photo: '../x' }))) && /使えません/.test(await cerr('yuiExpenseView', vw({ s: 'x' }))) && asked.length === 1);
  reply = { ok: true, data: { data: 'JVBERi0xLjc=' } }; check('経費：PDFはPDFとして見せる', (await callApi('yuiExpenseView', vw({ photo: 'F-2' }))).out.data === 'data:application/pdf;base64,JVBERi0xLjc=');
  asked.length = 0; await callApi('yuiExpensePhoto', Object.assign({}, au, { code, photoId: 'b'.repeat(16), data: 'data:application/pdf;base64,JVBERi0xLjc=' }));
  check('経費：PDFも送れる・PDFのふりは送らない', asked[0].data.data === 'JVBERi0xLjc=' && /送れません/.test(await cerr('yuiExpensePhoto', Object.assign({}, au, { code, photoId: 'b'.repeat(16), data: 'data:application/pdf;base64,PHNjcmlwdD4=' }))) && asked.length === 1);
  reply = { ok: true, data: { data: 'PHNjcmlwdD4=' } }; check('経費：JPEG以外は見せない', /表示できません/.test(await cerr('yuiExpenseView', vw({ photo: 'F-3' }))));
  reply = { ok: false }; check('経費：写真を読み込めないとき', /もう一度押して/.test(await cerr('yuiExpenseView', vw({ photo: 'F-4' }))));
  reply = { ok: true, data: { error: '実費のご入金が済んでいるため、直せません' } };
  check('経費：管理表が書いた理由はそのまま見せる', /ご入金/.test(await cerr('yuiExpenseSave', sv())));
  reply = { ok: false, error: '内部のエラー' };
  check('経費：内部のエラーは見せない', /確認できませんでした/.test(await cerr('yuiExpenseSave', sv())) && /読み込めません/.test(await cerr('yuiExpenseInfo', au)));
  reply = 'down';
  // 領収書の読み取り
  const rd = x => Object.assign({}, au, { data: 'data:image/jpeg;base64,/9j/AAAA', titles: ['新幹線代', '雑費'] }, x);
  asked.length = 0;
  check('読み取り：鍵がなければ使わない', /手で入れて/.test(await cerr('yuiExpenseRead', rd())) && asked.length === 0);
  env.ANTHROPIC_API_KEY = 'test-key';
  let answer = { readable: true, date: '2026-01-05', items: [{ title: '新幹線代', amount: 26240, detail: '東京〜 軽井沢' }, { title: 'ない項目', amount: 5, detail: '' }, { title: '雑費', amount: -3, detail: '' }] }, stop = 'end_turn', status = 200, seen = [];
  const f0 = globalThis.fetch;
  globalThis.fetch = async (url, o) => { if (!/api\.anthropic\.com/.test(String(url))) return f0(url, o); seen.push({ body: JSON.parse(o.body), key: new Headers(o.headers).get('authorization'), beta: new Headers(o.headers).get('anthropic-beta') });
    return new Response(JSON.stringify(status === 200 ? { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-6', stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: JSON.stringify(answer) }] } : { type: 'error', error: { type: 'authentication_error', message: 'x' } }), { status, headers: { 'content-type': 'application/json' } }); };
  reply = { ok: true, data: { staff: '片山', entries: [] } };
  check('読み取り：使えるときはページに知らせる', (await callApi('yuiExpenseInfo', au)).out.read === true);
  const got = (await callApi('yuiExpenseRead', rd())).out;
  check('読み取り：日付・金額・内訳（ない項目・おかしい金額は捨てる）', JSON.stringify(got) === JSON.stringify({ readable: true, date: '2026-01-05', items: [{ title: '新幹線代', amount: 26240, detail: '東京〜 軽井沢' }] }), JSON.stringify(got));
  check('読み取り：Claudeへ送る形', seen[0].key === 'Bearer test-key' && seen[0].body.model === 'claude-opus-5-6' && seen[0].body.messages[0].content[0].source.data === '/9j/AAAA' && seen[0].body.output_config.format.schema.properties.items.items.properties.title.enum.join() === '新幹線代,雑費' && !JSON.stringify(seen[0].body).includes(u), JSON.stringify([seen[0].key, seen[0].beta, seen[0].body.messages[0].content[0].source, seen[0].body.output_config.format.schema.properties.items.items.properties.title]));
  answer = { readable: true, date: '2999-01-01', items: [{ title: '雑費', amount: 300, detail: '' }] };
  check('読み取り：先の日付は使わない', (await callApi('yuiExpenseRead', rd())).out.date === '');
  await callApi('yuiExpenseRead', rd({ data: 'data:application/pdf;base64,JVBERi0xLjc=' })); const doc = seen[seen.length - 1].body.messages[0].content[0];
  check('読み取り：PDFは書類として送る', doc.type === 'document' && doc.source.media_type === 'application/pdf' && doc.source.data === 'JVBERi0xLjc=');
  stop = 'schema_enforcement_failed'; check('読み取り：途中で終わった返事は使わない', /手で入れて/.test(await cerr('yuiExpenseRead', rd()))); stop = 'end_turn';
  status = 401; check('読み取り：鍵が違うときも、手で入れる案内だけ', /手で入れて/.test(await cerr('yuiExpenseRead', rd()))); status = 200;
  const before = seen.length; check('読み取り：署名違い・JPEG以外は送らない', /使えません/.test(await cerr('yuiExpenseRead', rd({ s: csig }))) && /手で入れて/.test(await cerr('yuiExpenseRead', rd({ data: 'data:text/html;base64,AAAA' }))) && seen.length === before);
  sqlite.prepare('UPDATE yui_reads SET n = 60').run();
  check('読み取り：1日の上限で止まる', /上限/.test(await cerr('yuiExpenseRead', rd())) && seen.length === before);
  delete env.ANTHROPIC_API_KEY; globalThis.fetch = f0; reply = 'down';
  check('経費：返事がなければ、送り直しを案内', /二重にはなりません/.test(await cerr('yuiExpenseSave', sv())));
}

// ───── 経費入力（管理表の返事を待たない形。src/expense.js） ─────
{
  const ex = await import('../src/expense.js');
  const u = 'ef'.repeat(8), xs = nodeCrypto.createHmac('sha256', env.YUI_KEY).update('expense:' + u).digest('hex').slice(0, 32), au = { u, s: xs };
  const q = (sql, ...a) => sqlite.prepare(sql).all(...a), K = n => 'k' + String(n).repeat(15), P = n => String(n).repeat(16), img = 'data:image/jpeg;base64,/9j/AAAA';
  // 管理表の模型：本物と同じく、受付番号・写真の番号が同じなら二重にしない
  const G = { entries: [], n: 0, log: [], mode: 'ok', files: {}, customers: [{ id: cid, label: '山田様', dates: [] }], pending: [{ id: cid, label: '山田様', date: '2027-04-10' }] };
  const gInfo = () => JSON.parse(JSON.stringify({ staff: '片山', items: [{ key: '雑費', group: 'その他' }, { key: '在来線代', group: '交通' }, { key: '配送料', group: '配送' }], customers: G.customers, entries: G.entries, cash: { given: 10000, used: 0, left: 10000, low: false }, pending: G.pending }));
  globalThis.fetch = async (url, o) => {
    const b = JSON.parse(o.body), d = b.data; G.log.push(b);
    const re = x => ({ status: 200, text: async () => JSON.stringify(x) });
    if (G.mode === 'down') throw new Error('timeout');
    if (G.mode === 'revoked') return re({ ok: true, data: { error: 'このURLは使えません。管理者に新しいURLを聞いてください' } });
    if (b.op === 'expenseInfo') return re({ ok: true, data: gInfo() });
    if (b.op === 'expenseView') return re({ ok: true, data: { data: '/9j/BBBB' } });
    const at = G.entries.findIndex(e => e.code === d.code), old = G.entries[at];
    if (old && old.state === 'paid') return re({ ok: true, data: { error: '実費のご入金が済んでいるため、直せません。管理者へ連絡してください' } });
    if (b.op === 'expenseDelete') { if (old) G.entries.splice(at, 1); return re({ ok: true, data: gInfo() }); }
    if (b.op === 'expenseSave') {
      const e = Object.assign({ code: d.code, label: '山田様', photos: [], pays: {}, lines: {}, noReceipts: {}, state: 'open', settled: '', cash: 0 }, old, d.entry, { total: Object.values(d.entry.amounts || {}).reduce((x, y) => x + y, 0) });
      e.photos = e.photos.filter(x => d.keep.includes(x.id)); if (old) G.entries[at] = e; else G.entries.push(e);
      if (G.mode === 'lost') { G.mode = 'ok'; throw new Error('timeout'); } // 入ったのに返事が届かない
      return re({ ok: true, data: gInfo() });
    }
    if (!old) return re({ ok: true, data: { error: 'この入力は、すでに取り消されています' } });
    const id = G.files[d.photoId] || (G.files[d.photoId] = 'DRIVE' + (++G.n)); if (!old.photos.some(x => x.id === id)) old.photos.push({ id, item: d.item || '' });
    return re({ ok: true, data: Object.assign(gInfo(), { photo: id }) });
  };
  const drainNow = async () => { hold.on = false; const r = await ex.drainExpense(env, 27000); hold.on = true; return r; };
  const go = () => { sqlite.exec('UPDATE yui_exp_jobs SET next_at = 0'); return drainNow(); }; hold.on = true;
  const ent = x => Object.assign({ id: cid, date: '2027-04-10', amounts: { 雑費: 300 }, detail: '電池', pay: '渡された現金' }, x);
  const put = (n, rid, x) => Object.assign({}, au, { code: K(n), isNew: true, entry: ent(), keep: [], photos: [], rid: P(rid) }, x);
  const home = async x => (await callApi('yuiExpenseHome', Object.assign({}, au, x))).out;
  const ops = () => G.log.map(b => b.op).join();

  check('速い経費：署名が違えば何もできない', (await Promise.all(['yuiExpenseHome', 'yuiExpenseFile', 'yuiExpensePut', 'yuiExpenseDrop', 'yuiExpenseAck'].map(f => cerr(f, Object.assign(put(1, 1), { s: csig }))))).every(m => /使えません/.test(m)) && G.log.length === 0);
  check('速い経費：はじめは「なし」。取り直すと、次からは管理表に聞かずに出る', (await home()).none === true && (await home({ fresh: true })).staff === '片山' && (await home()).customers.length === 1 && G.log.length === 1);
  G.log.length = 0;
  await callApi('yuiExpenseFile', Object.assign({}, au, { photoId: P('a'), data: img }));
  check('速い経費：預けていない写真は、送り直してもらう（受け付けない）', JSON.stringify((await callApi('yuiExpensePut', put(1, 1, { photos: [{ id: P('a'), item: '雑費' }, { id: P('b') }] }))).out) === JSON.stringify({ missing: [P('b')] }) && q('SELECT * FROM yui_exp_jobs').length === 0);
  const one = put(1, 1, { photos: [{ id: P('a'), item: '雑費' }] });
  let d = (await callApi('yuiExpensePut', one)).out;
  check('速い経費：送ると、管理表を待たずに一覧に出る（写真・現金の残り・「まだの撮影」も）', G.log.length === 0 && d.entries.length === 1 && d.entries[0].label === '山田様' && d.entries[0].total === 300 && d.entries[0].photos[0].id === 'q' + P('a') && d.cash.left === 9700 && d.pending.length === 0 && d.wait === 2, JSON.stringify(d));
  await callApi('yuiExpensePut', one);
  check('速い経費：返事が届かず送り直しても、受け付けは1回', q('SELECT * FROM yui_exp_jobs').length === 2);
  check('速い経費：送ったばかりの写真は管理表に聞かずに見られる', (await callApi('yuiExpenseView', Object.assign({}, au, { photo: 'q' + P('a') }))).out.data === img && G.log.length === 0);
  await go(); d = await home();
  check('速い経費：裏で順に管理表へ（入力 → 写真）・写真の番号はドライブのものに', ops() === 'expenseSave,expensePhoto' && G.log[1].data.data === '/9j/AAAA' && G.log[1].data.item === '雑費' && d.wait === 0 && d.entries.length === 1 && d.entries[0].photos.length === 1 && d.entries[0].photos[0].id === 'DRIVE1', ops() + JSON.stringify(d.entries));
  G.log.length = 0;
  check('速い経費：ドライブの番号でも、預かっている写真をすぐ見せる', (await callApi('yuiExpenseView', Object.assign({}, au, { photo: 'DRIVE1' }))).out.data === img && G.log.length === 0);
  // 前の番号（q…）のまま直しても写真が残る
  d = (await callApi('yuiExpensePut', put(1, 2, { isNew: false, entry: ent({ amounts: { 雑費: 500 } }), keep: ['q' + P('a')] }))).out;
  check('速い経費：直した内容がすぐ出て、写真は残る', d.entries[0].total === 500 && d.entries[0].photos.length === 1 && d.entries[0].photos[0].id === 'DRIVE1', JSON.stringify(d.entries));
  await go(); check('速い経費：管理表へは本当の写真の番号で', JSON.stringify(G.log[0].data.keep) === '["DRIVE1"]' && G.entries[0].photos.length === 1 && G.entries[0].amounts.雑費 === 500, JSON.stringify(G.log[0].data));
  // 管理表が止まっている間に続けて送る → 順番を守り、写真だけ先に行かない
  G.log.length = 0; G.mode = 'down';
  await callApi('yuiExpenseFile', Object.assign({}, au, { photoId: P('c'), data: img }));
  await callApi('yuiExpensePut', put(2, 3, { photos: [{ id: P('c'), item: '雑費' }] })); await callApi('yuiExpensePut', put(3, 4, { entry: ent({ date: '2027-05-01' }) }));
  let s1 = await drainNow(); check('速い経費：つながらないときは、後ろを先に送らずにやり直しを待つ', s1.retry === 1 && G.log.length === 1 && q("SELECT * FROM yui_exp_jobs WHERE status = 'pending'").length === 3 && (await home()).entries.length === 3, JSON.stringify(s1));
  await drainNow(); check('速い経費：間をあけてやり直す', G.log.length === 1);
  G.mode = 'lost'; await go(); await go();
  check('速い経費：返事が届かなかった入力をやり直しても二重にならない', G.entries.length === 3 && G.entries[1].photos.length === 1 && (await home()).wait === 0, JSON.stringify(G.entries));
  // 取り消し
  G.log.length = 0; d = (await callApi('yuiExpenseDrop', Object.assign({}, au, { code: K(3) }))).out;
  check('速い経費：取り消しもすぐ', d.entries.length === 2 && G.log.length === 0); await go(); check('速い経費：取り消しを管理表へ', G.entries.length === 2 && ops() === 'expenseDelete');
  // 確かめて断る
  check('速い経費：取り消された入力・担当でないお客様・ない項目・多すぎる写真は受け付けない', /取り消され/.test(await cerr('yuiExpensePut', put(7, 5, { isNew: false }))) && /担当/.test(await cerr('yuiExpensePut', put(7, 5, { entry: ent({ id: 'Y-209901-009' }) }))) && /新しくなって/.test(await cerr('yuiExpensePut', put(7, 5, { entry: ent({ amounts: { 昔の項目: 5 } }) }))) &&
    /10枚/.test(await cerr('yuiExpensePut', put(7, 5, { keep: 'abcdefghij'.split(''), photos: [{ id: P('a') }] }))) && /使った日/.test(await cerr('yuiExpensePut', put(7, 5, { entry: ent({ date: '' }) }))) && q("SELECT * FROM yui_exp_jobs WHERE status = 'pending'").length === 0);
  sqlite.exec('UPDATE yui_exp_info SET at = at - 60000'); G.customers.push({ id: 'Y-202705-001', label: '佐藤様', dates: [] });
  check('速い経費：さっき担当になったお客様にも送れる（一覧を取り直して確かめる）', (await callApi('yuiExpensePut', put(4, 6, { entry: ent({ id: 'Y-202705-001' }) }))).out.entries.some(e => e.label === '佐藤様')); await go();
  // 手元の一覧が古く、管理表では入金済みになっていた
  G.entries[0].state = 'paid'; G.log.length = 0; const mails = outbox('mail').length;
  await callApi('yuiExpenseFile', Object.assign({}, au, { photoId: P('d'), data: img }));
  await callApi('yuiExpensePut', put(1, 7, { isNew: false, entry: ent({ amounts: { 雑費: 999 } }), keep: ['DRIVE1'], photos: [{ id: P('d') }] })); await go(); d = await home({ fresh: true });
  check('速い経費：管理表が断ったら、続きの写真は送らず、元の内容に戻してお知らせ', ops().startsWith('expenseSave') && !/expensePhoto/.test(ops()) && d.entries[0].total === 500 && d.problems.length === 1 && /ご入金/.test(d.problems[0].why) && d.problems[0].label === '山田様' && d.problems[0].total === 999, JSON.stringify(d.problems));
  const m1 = outbox('mail').slice(mails);
  sqlite.exec("UPDATE staff SET email = 'a@example.com' WHERE name = '片山'");
  check('速い経費：一覧で入金済みと分かっていれば、その場で断る', /ご入金/.test(await cerr('yuiExpensePut', put(1, 8, { isNew: false }))) && /ご入金/.test(await cerr('yuiExpenseDrop', Object.assign({}, au, { code: K(1) }))));
  check('速い経費：お知らせを消せる', (await callApi('yuiExpenseAck', Object.assign({}, au, { seq: d.problems[0].seq }))).out.problems.length === 0);
  // 管理者へのメール
  sqlite.exec("UPDATE yui_exp_info SET data = replace(data, '\"state\":\"paid\"', '\"state\":\"open\"')"); await callApi('yuiExpensePut', put(1, 9, { isNew: false, entry: ent({ amounts: { 雑費: 999 } }) })); await go();
  const m2 = outbox('mail').slice(mails); check('速い経費：断られたら管理者へメール（宛先がなければ送らない）', m1.length === 0 && m2.length === 1 && m2[0].payload.to === 'a@example.com' && /山田様/.test(m2[0].payload.body) && /¥999/.test(m2[0].payload.body) && /ご入金/.test(m2[0].payload.body), JSON.stringify(m2));
  // 聞いている間に管理表へ入った入力が、古い返事で消えない
  G.customers[0].label = '山田様'; const f0 = globalThis.fetch, before = gInfo(); let open; const wait = new Promise(r => { open = r; });
  globalThis.fetch = async (a, o) => { if (JSON.parse(o.body).op !== 'expenseInfo') return f0(a, o); await wait; return { text: async () => JSON.stringify({ ok: true, data: before }) }; };
  const slow = home({ fresh: true }); await new Promise(r => setTimeout(r, 20));
  await callApi('yuiExpensePut', put(5, 'e')); await new Promise(r => setTimeout(r, 5)); await go(); open(); d = await slow; globalThis.fetch = f0;
  check('速い経費：取り直しと送信が重なっても、送った入力は消えない', d.entries.filter(e => e.code === K(5)).length === 1 && d.wait === 0, JSON.stringify(d.entries.map(e => e.code)));
  // 大きいPDFは分けて預かる
  const big = 'JVBERi0' + 'A'.repeat(2400001); await ex.putFile(env.DB, u, P('f'), big, Date.now());
  check('速い経費：大きいPDFも元のまま戻る', (await ex.getFile(env.DB, u, P('f'))) === big && q('SELECT * FROM yui_exp_files WHERE pid = ?', P('f')).length === 3);
  check('速い経費：ほかの人の預かった写真は見えない', (await ex.getFile(env.DB, 'ab'.repeat(8), P('f'))) === '');
  // 古くなった一覧・使えなくなったURL
  sqlite.exec('UPDATE yui_exp_info SET at = at - 90000000'); check('速い経費：1日より古い一覧は出さない', (await home()).none === true);
  await home({ fresh: true }); G.mode = 'revoked'; check('速い経費：URLが使えなくなったら、手元の一覧も消す', /使えません/.test(await cerr('yuiExpenseHome', Object.assign({}, au, { fresh: true }))) && q('SELECT * FROM yui_exp_info WHERE u = ?', u).length === 0);
  G.mode = 'down'; check('速い経費：確かめられないときは受け付けない（送り直しを案内）', /もう一度ボタン/.test(await cerr('yuiExpensePut', put(6, 'd'))) && q("SELECT * FROM yui_exp_jobs WHERE status = 'pending'").length === 0);
  await ex.cleanExpense(env.DB, Date.now() + 8 * 864e5); check('速い経費：預かった写真は1週間で消す', q('SELECT * FROM yui_exp_files').length === 0);
  sqlite.exec("UPDATE staff SET email = '' WHERE name = '片山'"); hold.on = false;
}

// ───── 動画の納品（yui-delivery.html。URLの番号・署名は経費入力と同じ） ─────
{
  const u = 'cd'.repeat(8), xs = nodeCrypto.createHmac('sha256', env.YUI_KEY).update('expense:' + u).digest('hex').slice(0, 32), au = { u, s: xs }, f0 = globalThis.fetch;
  let reply = { ok: true, data: { staff: '片山', customers: [] } }; asked.length = 0;
  globalThis.fetch = async (url, o) => { asked.push(JSON.parse(o.body)); if (reply === 'down') throw new Error('timeout'); return { status: 200, text: async () => JSON.stringify(reply) }; };
  const sd = x => Object.assign({}, au, { id: cid, sendId: '1'.repeat(32), movies: ['OP', 'X1'], url: ' https://84.gigafile.nu/a ', expire: '2027-04-10', to: 'x', message: ' お待たせ ', check: true, x: 1 }, x);
  check('納品：署名が違えば何もできない（管理表にも聞かない）', (await Promise.all(['yuiDeliveryInfo', 'yuiDeliverySend', 'yuiDeliveryCancel', 'yuiDeliveryMovie'].map(fn => cerr(fn, sd({ s: csig, name: 'x' }))))).every(e => /使えません/.test(e)) && asked.length === 0);
  check('納品：開いたとき', (await callApi('yuiDeliveryInfo', au)).out.staff === '片山' && asked[0].op === 'deliveryInfo' && asked[0].data.u === u && asked[0].key === env.YUI_KEY);
  asked.length = 0;
  const badSend = [[{ id: '' }, /お客様/], [{ sendId: '1' }, /読み込み直して/], [{ movies: ['../x'] }, /ムービー/], [{ url: 'http://x.jp' }, /URL/], [{ expire: '' }, /期限/]];
  let okBad = true; for (const [x, re] of badSend) okBad = okBad && re.test(await cerr('yuiDeliverySend', sd(x)));
  check('納品：足りない・おかしい入力は管理表へ送らない', okBad && asked.length === 0);
  await callApi('yuiDeliverySend', sd());
  check('納品：決めた項目だけを渡す（確かめていないものは false）', JSON.stringify(asked[0].data) === JSON.stringify({ u, id: cid, sendId: '1'.repeat(32), movies: ['OP', 'X1'], url: 'https://84.gigafile.nu/a', expire: '2027-04-10', message: 'お待たせ', check: true, checked: false, last: false, sameOk: false, secretOk: false, knownOk: false }), JSON.stringify(asked[0].data));
  asked.length = 0; await callApi('yuiDeliveryCancel', sd()); await callApi('yuiDeliveryMovie', Object.assign({}, au, { id: cid, name: '生い立ち' })); await callApi('yuiDeliveryMovie', Object.assign({}, au, { id: cid, remove: 'X1' }));
  check('納品：取り消し・ムービーを足す・消す', asked.map(a => a.op).join() === 'deliveryCancel,deliveryMovie,deliveryMovie' && asked[1].data.name === '生い立ち' && asked[2].data.remove === 'X1' && /名前/.test(await cerr('yuiDeliveryMovie', Object.assign({}, au, { id: cid }))));
  reply = { ok: true, data: { error: 'このURLは、鈴木様に送ったものと同じです' } }; check('納品：管理表が書いた理由はそのまま見せる', /鈴木様/.test(await cerr('yuiDeliverySend', sd())));
  { // 撮影表の「動画を送信」のURL（そのお客様だけ）
    const os = nodeCrypto.createHmac('sha256', env.YUI_KEY).update('delivery:' + u + ':' + cid).digest('hex').slice(0, 32), oa = { u, only: cid, s: os }, keep = reply; reply = { ok: true, data: { staff: '片山', customers: [] } }; asked.length = 0;
    await callApi('yuiDeliveryInfo', oa); await callApi('yuiDeliverySend', sd(oa));
    check('納品：お客様だけのURLで開く・送る（管理IDも管理表に渡す）', asked.length === 2 && asked.every(a => a.data.only === cid && a.data.u === u)); asked.length = 0;
    const ng = await Promise.all([cerr('yuiDeliveryInfo', { u, s: os }), cerr('yuiDeliveryInfo', { u, only: 'Y-209901-001', s: os }), cerr('yuiDeliveryInfo', { u, only: cid, s: xs }), cerr('yuiDeliverySend', sd(Object.assign({}, oa, { id: 'Y-209901-001' }))), cerr('yuiExpenseInfo', oa), cerr('yuiExpenseInfo', { u, s: os })]);
    check('納品：お客様だけのURLは、ほかのお客様・経費入力・一覧には使えない', ng.every(e => /使えません/.test(e)) && asked.length === 0, ng.join('／')); reply = keep;
  }
  { // 前の一覧を覚えておいて、すぐ返す
    const D = (n, x) => ({ ok: true, data: Object.assign({ staff: '片山', today: '2020-01-01', days: 10, customers: [{ id: cid, label: '版' + n }] }, x) }), oa = { u, only: cid, s: nodeCrypto.createHmac('sha256', env.YUI_KEY).update('delivery:' + u + ':' + cid).digest('hex').slice(0, 32) };
    const home = a => callApi('yuiDeliveryHome', a || au).then(r => r.out), label = async a => ((await home(a)).customers || [{}])[0].label; sqlite.exec("DELETE FROM yui_exp_info WHERE u LIKE 'd:%'");
    check('納品の速い一覧：まだなければ none', (await home()).none === true);
    reply = D(1); await callApi('yuiDeliveryInfo', au); asked.length = 0; const h = await home();
    check('納品の速い一覧：覚えた一覧をすぐ返す（管理表に聞かない・今日の日付は今のもの）', h.customers[0].label === '版1' && h.today > '2020-01-01' && asked.length === 0, JSON.stringify(h));
    check('納品の速い一覧：ほかの人・お客様だけのURLには出さない', (await home(oa)).none === true && /使えません/.test(await cerr('yuiDeliveryHome', { u, s: csig })) && /使えません/.test(await cerr('yuiDeliveryHome', { u, only: 'Y-209901-001', s: oa.s })));
    await callApi('yuiDeliveryInfo', oa); reply = D(2, { sent: true, review: { to: 'x' } }); await callApi('yuiDeliverySend', sd({ check: false }));
    check('納品の速い一覧：送ったら新しくなり、お客様だけの前の一覧は消える', await label() === '版2' && (await home()).sent === undefined && (await home(oa)).none === true);
    const f1 = globalThis.fetch; let open; const wait = new Promise(r => { open = r; }); globalThis.fetch = async (a, o) => { const b = JSON.parse(o.body); if (b.op === 'deliveryInfo') { await wait; return { text: async () => JSON.stringify(D('古い')) }; } return f1(a, o); };
    const slow = callApi('yuiDeliveryInfo', au); await new Promise(r => setTimeout(r, 20)); reply = D(3); await callApi('yuiDeliveryCancel', sd()); open(); await slow; globalThis.fetch = f1;
    check('納品の速い一覧：取り消しと重なった古い返事で戻らない', await label() === '版3');
    reply = { ok: true, data: { error: '貼り間違い' } }; await cerr('yuiDeliverySend', sd()); check('納品の速い一覧：送る前の確かめで断られても一覧は残る', await label() === '版3');
    check('納品の速い一覧：経費の一覧とは混ざらない', sqlite.prepare('SELECT * FROM yui_exp_info WHERE u = ?').all(u).length === 0);
    reply = { ok: true, data: { error: 'このURLは使えません' } }; await cerr('yuiDeliveryInfo', au); check('納品の速い一覧：使えなくなったら消す', (await home()).none === true);
  }
  reply = 'down'; check('納品：返事がなければ、送り直しを案内', /二重には届きません/.test(await cerr('yuiDeliverySend', sd())) && /読み込めません/.test(await cerr('yuiDeliveryInfo', au)));
  globalThis.fetch = f0;
}

// ───── 楽曲の証書（yui-license.html。URLの番号・署名は経費入力と同じ） ─────
{
  const u = 'ce'.repeat(8), sig = x => nodeCrypto.createHmac('sha256', env.YUI_KEY).update(x).digest('hex').slice(0, 32), xs = sig('expense:' + u), au = { u, s: xs }, f0 = globalThis.fetch;
  let reply = { ok: true, data: { staff: '片山', choices: { c: ['JASRAC'] }, customers: [{ id: cid, label: '版1' }] } }; asked.length = 0;
  globalThis.fetch = async (url, o) => { asked.push(JSON.parse(o.body)); if (reply === 'down') throw new Error('timeout'); return { status: 200, text: async () => JSON.stringify(reply) }; };
  const FNS = ['yuiLicenseHome', 'yuiLicenseInfo', 'yuiLicenseSave', 'yuiLicenseFile', 'yuiLicenseSend', 'yuiLicenseCancel'], pdf = 'JVBERi0xLjQK', jpg = '/9j/4AAQSkZJRg==', f1 = '1'.repeat(16), f2 = '2'.repeat(16);
  const sd = x => Object.assign({}, au, { id: cid, sendId: '2'.repeat(32), certs: [{ k: 'c', songs: [' 曲1 ', '曲2'], files: [f1, f2], x: 1 }, { k: 'n', songs: ['曲1'], files: [f1] }], message: ' どうぞ ', x: 1 }, x);
  check('証書：署名が違えば何もできない（管理表にも聞かない）', (await Promise.all(FNS.map(fn => cerr(fn, sd({ s: csig, photoId: f1, data: 'data:application/pdf;base64,' + pdf, song: '曲1', k: 'c', state: '申請中' }))))).every(e => /使えません/.test(e)) && asked.length === 0);
  check('証書の速い一覧：まだなければ none → 開いたあとは、すぐ返す（選択肢も）', (await callApi('yuiLicenseHome', au)).out.none === true && (await callApi('yuiLicenseInfo', au)).out.staff === '片山' && (await callApi('yuiLicenseHome', au)).out.choices.c[0] === 'JASRAC' && asked.length === 1 && asked[0].op === 'licenseInfo' && (await callApi('yuiDeliveryHome', au)).out.none === true);
  asked.length = 0; await callApi('yuiLicenseSave', Object.assign({}, au, { id: cid, song: '曲1', k: 'n', to: '日本レコード協会', x: 1 })); await callApi('yuiLicenseSave', Object.assign({}, au, { id: cid, song: '曲1', k: 'c', state: '申請中' }));
  check('証書：申請先・状況を変える（決めた項目だけを渡す）', JSON.stringify(asked.map(a => a.data)) === JSON.stringify([{ u, id: cid, song: '曲1', k: 'n', to: '日本レコード協会' }, { u, id: cid, song: '曲1', k: 'c', state: '申請中' }]) && /読み込み直して/.test(await cerr('yuiLicenseSave', Object.assign({}, au, { id: cid, song: '曲1', k: 'z', state: 'x' }))), JSON.stringify(asked.map(a => a.data)));
  check('証書：JPEGとPDFだけ預かる', /送れません/.test(await cerr('yuiLicenseFile', Object.assign({}, au, { photoId: f1, data: 'data:image/png;base64,iVBORw0KGgo=' }))) && /送れません/.test(await cerr('yuiLicenseFile', Object.assign({}, au, { photoId: 'x', data: 'data:application/pdf;base64,' + pdf }))));
  asked.length = 0; let r = (await callApi('yuiLicenseSend', sd({ check: true }))).out; check('証書：「内容を確認する」は、ファイルの中身を渡さない', asked.length === 1 && asked[0].data.check === true && asked[0].data.certs[0].files[0].data === undefined && asked[0].data.certs[0].songs.join() === '曲1,曲2', JSON.stringify(asked[0]));
  asked.length = 0; r = (await callApi('yuiLicenseSend', sd({ checked: true }))).out; check('証書：預かっていないファイルは、ページに送り直してもらう（管理表には聞かない）', r.missing.join() === [f1, f2, f1].join() && asked.length === 0, JSON.stringify(r));
  await callApi('yuiLicenseFile', Object.assign({}, au, { photoId: f1, data: 'data:application/pdf;base64,' + pdf })); await callApi('yuiLicenseFile', Object.assign({}, au, { photoId: f2, data: 'data:image/jpeg;base64,' + jpg }));
  reply = { ok: true, data: { staff: '片山', customers: [{ id: cid, label: '版2' }], sent: true } }; r = (await callApi('yuiLicenseSend', sd({ checked: true }))).out;
  check('証書：預かった中身を付けて渡す・一覧も新しくなる', r.sent && JSON.stringify(asked[0].data) === JSON.stringify({ u, id: cid, sendId: '2'.repeat(32), certs: [{ k: 'c', songs: ['曲1', '曲2'], files: [{ id: f1, data: pdf }, { id: f2, data: jpg }] }, { k: 'n', songs: ['曲1'], files: [{ id: f1, data: pdf }] }], message: 'どうぞ', check: false, checked: true, secretOk: false, knownOk: false }) && (await callApi('yuiLicenseHome', au)).out.customers[0].label === '版2', JSON.stringify(asked[0].data));
  asked.length = 0; const ngs = [[{ id: '' }, /お客様/], [{ sendId: '1' }, /読み込み直して/], [{ certs: [] }, /証書を付けて/], [{ certs: [{ k: 'c', songs: [], files: [f1] }] }, /どの曲/], [{ certs: [{ k: 'c', songs: ['曲1'], files: [] }] }, /証書を付けて/], [{ certs: [{ k: 'c', songs: ['曲1'], files: ['../x'] }] }, /証書を付けて/]];
  let okBad = true; for (const [x, re] of ngs) okBad = okBad && re.test(await cerr('yuiLicenseSend', sd(x))); check('証書：足りない・おかしい入力は管理表へ送らない', okBad && asked.length === 0);
  { const os = sig('license:' + u + ':' + cid), oa = { u, only: cid, s: os }; asked.length = 0; await callApi('yuiLicenseInfo', oa); await callApi('yuiLicenseFile', Object.assign({}, oa, { photoId: f1, data: 'data:application/pdf;base64,' + pdf })); await callApi('yuiLicenseCancel', sd(oa));
    check('証書：お客様だけのURLで開く・付ける・取り消す', asked.length === 2 && asked.every(a => a.data.only === cid) && asked[1].op === 'licenseCancel'); asked.length = 0;
    const ng = await Promise.all([cerr('yuiLicenseInfo', { u, s: os }), cerr('yuiLicenseInfo', { u, only: 'Y-209901-001', s: os }), cerr('yuiLicenseInfo', { u, only: cid, s: sig('delivery:' + u + ':' + cid) }), cerr('yuiDeliveryInfo', oa), cerr('yuiLicenseSend', sd(Object.assign({}, oa, { id: 'Y-209901-001' }))), cerr('yuiExpenseInfo', { u, s: os })]);
    check('証書：お客様だけのURLは、ほかのお客様・動画を送信・経費入力には使えない', ng.every(e => /使えません/.test(e)) && asked.length === 0 && /楽曲申請表の「証書を送信」/.test(await cerr('yuiLicenseInfo', { u, only: 'x', s: os })) && /撮影表の「動画を送信」/.test(await cerr('yuiDeliveryInfo', { u, only: 'x', s: os })), ng.join('／')); }
  reply = { ok: true, data: { error: 'このURLは使えません' } }; await cerr('yuiLicenseInfo', au); check('証書の速い一覧：使えなくなったら消す', (await callApi('yuiLicenseHome', au)).out.none === true);
  reply = 'down'; check('証書：返事がなければ、送り直しを案内', /もう一度ボタンを押して/.test(await cerr('yuiLicenseSend', sd({ checked: true }))) && /読み込めません/.test(await cerr('yuiLicenseInfo', au)));
  globalThis.fetch = f0;
}

// ───── 初回お打合せお申込みフォームの予約の日時を変える（yuiReschedule） ─────
env.TEST = '0'; env.YUI_URL = 'https://script.google.com/macros/s/X/exec';
const sr = (await callApi('yuiSlots', 'TOKEN123')).out;
const open = []; sr.days.forEach(d => d.slots.forEach(t => open.push({ date: d.date, time: t })));
const A = open[0], B = open[1], C = open[2];
await callApi('yuiApply', req({ date: A.date, time: A.time, email: 'r@example.com' }));
const ob = sqlite.prepare("SELECT * FROM bookings WHERE email = 'r@example.com'").get();
const info0 = (await callApi('bookInfo', { token: 'TOKEN123', code: ob.code })).out;
check('予約の内容に「初回お打合せお申込みフォームの予約」の印と予約番号', info0.yui === true && info0.code === ob.code && !info0.cancelled);
const rerr = async q => { try { await callApi('yuiReschedule', Object.assign({ token: 'TOKEN123', code: ob.code }, q)); return ''; } catch (e) { return e.message; } };
check('同じ日時には変えられない・合言葉が違えば使えない', /同じ日時/.test(await rerr({ date: A.date, time: A.time })) && /使えません/.test(await rerr({ token: 'X', date: B.date, time: B.time })));
const yBeforeR = outbox('yui').length;
const rr = (await callApi('yuiReschedule', { token: 'TOKEN123', code: ob.code, date: B.date, time: B.time })).out;
const all = sqlite.prepare("SELECT * FROM bookings WHERE email = 'r@example.com' ORDER BY id").all();
const nb = all[1];
check('変更：公式LINEのURLは新しい受付番号', rr.lineUrl && rr.lineUrl.indexOf(encodeURIComponent('受付番号 ' + nb.code)) !== -1, rr.lineUrl);
check('変更：新しい予約が入り、前の予約は「変更」（新しい予約番号をたどれる）・前の予定は消える', all.length === 2 && all[0].status === '変更' && all[0].moved_to === nb.code &&
  nb.status === '予約' && nb.via === 'yui' && nb.date === B.date && nb.guest === ob.guest && nb.note === ob.note && rr.start === B.time &&
  sqlite.prepare('SELECT status FROM plans WHERE id = ?').get(ob.plan_id).status === '削除', JSON.stringify(all));
const yr = outbox('yui').slice(yBeforeR);
const rm = yr[0] && yr[0].payload.data.mail;
check('管理表へ op: reschedule（前と新しい予約番号・日時・変更のメール）', yr.length === 1 && yr[0].payload.op === 'reschedule' && yr[0].payload.data.oldCode === ob.code && yr[0].payload.data.code === nb.code &&
  yr[0].payload.data.date === B.date && rm && rm.to === 'r@example.com' && /^【結-yui-】ご予約の日時変更 /.test(rm.subject) && /変更前：/.test(rm.text) && rm.text.indexOf('yui.html?t=TOKEN123&c=' + nb.code) !== -1, JSON.stringify(yr[0] && yr[0].payload).slice(0, 400));
check('LINE：予約変更（変更前の日時つき）', /【予約変更】/.test(outbox('line').pop().payload.text) && /変更前/.test(outbox('line').pop().payload.text));
const fs2 = (await callApi('yuiSlots', 'TOKEN123')).out;
check('前の時間は空き、新しい時間はふさがる', fs2.days.some(d => d.date === A.date && d.slots.indexOf(A.time) >= 0) && !fs2.days.some(d => d.date === B.date && d.slots.indexOf(B.time) >= 0));
const infoOld = (await callApi('bookInfo', { token: 'TOKEN123', code: ob.code })).out;
check('前のメールのURL（前の予約番号）を開いても、今の予約が出る', infoOld.code === nb.code && infoOld.start === B.time && !infoOld.cancelled);
// 前の予約番号のままキャンセル → 今の予約がキャンセルされる
await callApi('bookCancel', { token: 'TOKEN123', code: ob.code });
const nbc = sqlite.prepare('SELECT status FROM bookings WHERE id = ?').get(nb.id).status;
const ylast = outbox('yui').pop();
check('前の予約番号のURLからのキャンセルも、今の予約をキャンセル（管理表へは今の予約番号）・別の日時はアンケートなしで選び直せるURL', nbc === 'キャンセル' && ylast.payload.op === 'cancel' && ylast.payload.data.code === nb.code &&
  ylast.payload.data.mail.text.indexOf('yui.html?t=TOKEN123&c=' + nb.code) !== -1 && /結-yui-/.test(ylast.payload.data.mail.text), JSON.stringify(ylast.payload).slice(0, 300));
// キャンセルしたあとの取り直し
const rr2 = (await callApi('yuiReschedule', { token: 'TOKEN123', code: nb.code, date: C.date, time: C.time })).out;
const all2 = sqlite.prepare("SELECT * FROM bookings WHERE email = 'r@example.com' ORDER BY id").all();
const yl2 = outbox('yui').pop();
check('キャンセル後の取り直し：新しい予約・キャンセルした予約は「変更」・メールは「あらためて」', all2.length === 3 && all2[1].status === '変更' && all2[2].status === '予約' && rr2.start === C.time &&
  yl2.payload.op === 'reschedule' && yl2.payload.data.oldCode === nb.code && /^【結-yui-】ご予約確定 /.test(yl2.payload.data.mail.subject) && /あらためて/.test(yl2.payload.data.mail.text), JSON.stringify(all2.map(x => x.status)));
const pastB = sqlite.prepare("INSERT INTO bookings (id, created_at, date, start_t, end_t, guest, code, status, email, via) VALUES (9999, 0, '2020-01-01', '10:00', '11:00', 'む', 'pastpastpast0001', '予約', 'p@example.com', 'yui')").run();
check('開始時刻を過ぎた予約は変えられない', /過ぎた/.test(await (async () => { try { await callApi('yuiReschedule', { token: 'TOKEN123', code: 'pastpastpast0001', date: C.date, time: C.time }); return ''; } catch (e) { return e.message; } })()));
const bk = sqlite.prepare("SELECT code FROM bookings WHERE via = '' ORDER BY id LIMIT 1").get();
check('予約ページ（初回お打合せお申込みフォーム以外）の予約はここから変えられない', /変更できません/.test(await (async () => { try { await callApi('yuiReschedule', { token: 'TOKEN123', code: bk.code, date: C.date, time: C.time }); return ''; } catch (e) { return e.message; } })()));

// ───── 何ステップ目まで進んだか（yuiStep → 毎朝まとめて管理表へ） ─────
{
  const { yuiStepsSend } = await import('../src/api.js');
  const stepErr = async p => { try { await callApi('yuiStep', p); return ''; } catch (e) { return e.message; } };
  const sidA = 'a'.repeat(24), sidB = 'b'.repeat(24);
  await callApi('yuiStep', { page: 'apply', step: 1, sid: sidA }); await callApi('yuiStep', { page: 'apply', step: 1, sid: sidA }); // 同じ人の2回目は数えない
  await callApi('yuiStep', { page: 'apply', step: 2, sid: sidA }); await callApi('yuiStep', { page: 'apply', step: 1, sid: sidB });
  await callApi('yuiStep', { page: 'contract', step: 6, sid: sidB });
  check('同じページ・同じ人・同じステップは1回だけ数える', sqlite.prepare("SELECT COUNT(*) n FROM yui_steps WHERE page = 'apply' AND step = 1").get().n === 2);
  check('おかしな値は受け付けない（ページ名・ステップ・乱数）', /不明/.test(await stepErr({ page: 'x', step: 1, sid: sidA })) && /不明/.test(await stepErr({ page: 'apply', step: 5, sid: sidA })) &&
    /不明/.test(await stepErr({ page: 'apply', step: 1, sid: 'たろう@example.com' })) && /不明/.test(await stepErr({ page: 'contract', step: 0, sid: sidA })));
  check('お名前・メールなどは持たない（列は sid・page・step・day だけ）', sqlite.prepare('PRAGMA table_info(yui_steps)').all().map(x => x.name).join() === 'sid,page,step,day');
  // きのうの分として数え、古い分は消える
  sqlite.exec("UPDATE yui_steps SET day = date('now', '+9 hours', '-1 day')");
  sqlite.prepare("INSERT INTO yui_steps VALUES ('c'||hex(randomblob(10)), 'apply', 1, '2000-01-01')").run();
  const c0 = await ctx(); const rows = await yuiStepsSend(c0); await c0.flushJobs();
  const yest = rows[rows.length - 1], job = outbox('yui').pop();
  check('毎朝：きのうまでの8日分を日ごとにまとめる（申込み 開いた2・Step2 1 / ご契約 送信完了1）', rows.length === 8 && yest.apply.join() === '2,1,0,0' && yest.contract.join() === '0,0,0,0,0,1', JSON.stringify(yest));
  check('管理表へ送る仕事（op: funnel）', job.payload.op === 'funnel' && job.payload.data.rows.length === 8);
  check('60日より前は消す', sqlite.prepare("SELECT COUNT(*) n FROM yui_steps WHERE day = '2000-01-01'").get().n === 0);
}

// サプライズ（お相手に内緒）
{
  const sv = (await callApi('yuiSlots', 'TOKEN123')).out, dd = sv.days[0];
  const before = outbox('yui').length;
  await callApi('yuiApply', { token: 'TOKEN123', date: dd.date, time: dd.slots[0], email: 'sp@example.com', survey: Object.assign({}, survey, { surprise: true }) });
  const job = outbox('yui').slice(before).find(j => j.payload.op === 'apply');
  const bk = sqlite.prepare("SELECT note FROM bookings WHERE email = 'sp@example.com'").get();
  check('サプライズ：管理表へ surprise: true・予定のメモに【サプライズ・お相手に内緒】', job && job.payload.data.survey.surprise === true && /^【サプライズ・お相手に内緒】/.test(bk.note), JSON.stringify(bk));
  const by = async (i, x) => { const n = outbox('yui').length; await callApi('yuiApply', { token: 'TOKEN123', date: sv.days[i].date, time: sv.days[i].slots[0], email: 'sp' + i + '@example.com', survey: Object.assign({}, survey, x) });
    return outbox('yui').slice(n).find(j => j.payload.op === 'apply').payload.data.survey.surpriseBy; };
  const got = [job.payload.data.survey.surpriseBy, await by(1, { surprise: true, surpriseBy: '新郎様' }), await by(2, { surprise: true, surpriseBy: '=X' }), await by(3, { surprise: false, surpriseBy: '新郎様' })];
  check('サプライズ：ご依頼の方を渡す（前のページは空で受け付ける・決まった2つ以外とサプライズでないときは空）', got.join('/') === '/新郎様//', got.join('/'));
  check('予定のメモにもご依頼の方', /^【サプライズ・お相手に内緒】ご依頼は新郎様 \//.test(sqlite.prepare("SELECT note FROM bookings WHERE email = 'sp1@example.com'").get().note));
}
console.log(failed ? '\n❌ ' + failed + '件失敗' : '\nすべて成功');
