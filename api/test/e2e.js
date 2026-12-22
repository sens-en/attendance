// 主要な操作を、旧サーバー（Apps Script）と新サーバー（Worker）の両方で実際に動かして、応答時間を測る。
// どちらも本物のデータには触らない: スプレッドシートは「テスト_」で始まるタブだけ、LINE・メールは送らない。
// 使い方:
//   BACKSTAGE_KEY=... ADMIN_KEY=... node test/e2e.js old <結果.json>   … 旧サーバー（テスト用タブ）
//   BACKSTAGE_KEY=... ADMIN_KEY=... node test/e2e.js new <結果.json>   … 新サーバー（テスト用 Worker）＋表への写しの確認
//   node test/e2e.js table <旧.json> <新.json>                          … 新旧の応答時間の表
const fs = require('fs');
const GAS = 'https://script.google.com/macros/s/AKfycbxRMLQMUaCvnX_pB_9JzUa-VWmDySjzlNwFhPpWkHgp1NaYVNn6hh8Ve_fwznF7Ym79/exec';
const WORKER = process.env.WORKER_URL || 'https://attendance-api-test.shiny-smoke-8cd0.workers.dev/';
const [mode, outFile, outFile2] = process.argv.slice(2);
const BK = process.env.BACKSTAGE_KEY, AK = process.env.ADMIN_KEY;

const pad = n => String(n).padStart(2, '0');
const jstNow = () => new Date(Date.now() + 9 * 3600e3);
const ymd = d => d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
const today = ymd(jstNow()), ym = today.slice(0, 7);
const T = s => ({ t: new Date(s + '+09:00').getTime() });

const FAM = 'e2e-family-key-0123456789ab', TOKEN = 'e2etoken12345678';
// 予約のテスト用: Zoom のURL（オンラインの予定にだけ付く）と、お客様が書く「ご希望の場所」
const ZOOM = 'https://example.com/zoom-e2e', PLACE = '岡山駅の近く（テスト）';
const A = ['テスト管理', '7001'], U = ['テスト太郎', '7002'], H = ['テスト花子', '7003'], F = ['テスト家族', FAM];
const staff = [
  ['テスト太郎', '7002', '', 'はい', 'いいえ', 'はい', 'はい', '1990-05-05', '岡山市1-1', '090-0000-0001', '', ''],
  ['テスト管理', '7001', '', 'はい', 'はい', 'はい', 'はい', '', '', '', '', ''],
  ['テスト花子', '7003', '', 'はい', 'いいえ', 'いいえ', 'いいえ', '1995-12-01', '倉敷市2-2', '090-0000-0002', '', ''],
  ['テスト家族', FAM, '', 'はい', 'いいえ', 'いいえ', 'いいえ', '', '', '', '', '家族'],
];

/** 本番と同じくらいの量のテスト用データ（今月の打刻と、今月・来月の予定） */
function dataset() {
  const punches = [], plans = [];
  const [y, m] = ym.split('-').map(Number), last = Number(today.slice(8));
  for (let d = 1; d < last; d++) {
    const ds = ym + '-' + pad(d);
    for (const n of ['テスト太郎', 'テスト花子', 'テスト管理']) {
      if ((d + n.length) % 3 === 0) continue;
      punches.push([T(ds + 'T09:0' + (d % 10) + ':11'), ds, n, '出勤', '', '', '', '', '', '有効', '']);
      punches.push([T(ds + 'T18:1' + (d % 10) + ':22'), ds, n, '退勤', '', '', '', '', d % 4 ? '' : 'ひとこと' + d, '有効', '']);
    }
  }
  // カレンダー反映の列に仮の印を入れておく（テストで本物のカレンダーに大量の予定を作らない）
  const add = (n, kind, ds, st, en, memo) => plans.push([T(ym + '-01T08:00:00'), n, kind, ds, st, en, memo, '承認', '反映済み', 'e2e-dummy-' + plans.length, '']);
  for (let k = 0; k < 2; k++) {
    const mm = new Date(Date.UTC(y, m - 1 + k, 1)), days = new Date(Date.UTC(mm.getUTCFullYear(), mm.getUTCMonth() + 1, 0)).getUTCDate();
    for (let d = 1; d <= days; d++) {
      const ds = mm.getUTCFullYear() + '-' + pad(mm.getUTCMonth() + 1) + '-' + pad(d);
      add('テスト太郎', '勤務可能', ds, '09:00', '18:00', '');
      if (d % 2) add('テスト花子', '勤務可能', ds, '10:00', '19:00', '');
      if (d % 5 === 0) add('テスト管理', '打ち合わせ', ds, '10:00', '11:00', '定例' + d);
      if (d % 9 === 0) add('テスト花子', '休み希望', ds, '', '', '');
    }
  }
  const todos = [['e2e00001', T(ym + '-02T09:00:00'), 'テスト太郎', '見積書を送る', '', '', '', 'テスト管理'], ['e2e00002', T(ym + '-02T09:01:00'), '全員', '大掃除', '', '', '', 'テスト管理'],
    ['e2e00003', T(ym + '-02T09:02:00'), 'テスト管理', '税理士に連絡', '', '済', T(ym + '-03T09:02:00'), 'テスト管理']];
  const reports = [[ym + '-01', 'テスト太郎', '編集', '撮影', '', T(ym + '-01T18:30:00')], [ym + '-02', 'テスト花子', '経理', '', 'メモ', T(ym + '-02T18:30:00')]];
  return { punches, plans, todos, reports };
}

async function gas(ops) {
  const r = await fetch(GAS, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ fn: 'backstage', key: BK, test: true, ops }) });
  const j = await r.json();
  if (!j.ok) throw new Error('GAS: ' + j.error);
  const bad = j.data.results.find(x => !x.ok);
  if (bad) throw new Error('GAS op: ' + bad.error);
  return j.data.results;
}
async function setup() {
  const d = dataset();
  await gas([{ id: 's1', op: 'testSetup', staff, settings: { '予約ページの合言葉': TOKEN, '予約の受付時間': '09:00-12:00,13:00-17:00', '予約できる日数': 21, '管理者メール': '', 'Discord Webhook URL': '',
    // 本番の設定に左右されないように: 用件は空（＝決まった3つ）、Zoom はテスト用、オフラインの場所は空（＝「追ってご連絡します」）
    '予約の用件': '', '予約のZoom URL': ZOOM, '予約のZoom ID・パスコード': 'ID 000 / パスコード e2e', 'オフラインの場所': '' } }]);
  await gas([
    { id: 's2', op: 'tab', tab: '打刻ログ', cols: 11, values: d.punches, text: [2] },
    { id: 's3', op: 'tab', tab: '予定申請', cols: 11, values: d.plans, text: [4, 5, 6] },
    { id: 's4', op: 'tab', tab: 'ToDo', cols: 8, values: d.todos, text: [1] },
    { id: 's5', op: 'tab', tab: '日報', cols: 6, values: d.reports, text: [1] },
  ]);
  return { punches: d.punches.length, plans: d.plans.length, todos: d.todos.length, reports: d.reports.length };
}

const callers = {
  old: (fn, args) => fetch(GAS, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ fn, args, test: true, key: BK }) }).then(r => r.json()),
  // 新サーバーは、サーバーの中でかかった時間（Server-Timing）も受け取る（回線の速さに左右されない数字）
  new: (fn, args, headers) => fetch(WORKER, { method: 'POST', body: JSON.stringify({ fn, args }), headers: Object.assign({ 'X-Test-Key': AK }, headers || {}) })
    .then(async r => Object.assign(await r.json(), { srv: Number((/dur=(\d+)/.exec(r.headers.get('Server-Timing') || '') || [])[1]) })),
};
const admin = (op, p) => callers.new('_admin', [AK, op, p || {}]);

async function scenario(which) {
  const call = callers[which], times = [], problems = [];
  /** 1回呼んで時間を測る。expectErr = わざと失敗させる操作 */
  async function t(label, fn, args, o = {}) {
    const t0 = performance.now();
    const r = await call(fn, args, o.headers);
    const ms = Math.round(performance.now() - t0);
    const okay = o.expectErr ? !r.ok : r.ok;
    if (!okay) problems.push(label + ': ' + (r.error || '成功してしまった'));
    if (o.check && r.ok) { const msg = o.check(r.data); if (msg) problems.push(label + ': ' + msg); }
    times.push({ label, fn, ms, srv: r.srv, ok: okay });
    console.log((okay ? '✓' : '✗'), label.padEnd(34, '　'), String(ms).padStart(6) + ' ms', r.srv >= 0 ? '（サーバー内 ' + r.srv + ' ms）' : '', r.ok ? '' : '→ ' + r.error);
    return r.data;
  }
  const P = (u, o) => [Object.assign({ name: u[0], pin: u[1] }, o)];
  // 本物の写真と同じくらいの大きさ（約120KB）
  const photo = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/' + Buffer.alloc(90000, 7).toString('base64');

  await t('名前の一覧（起動時）', 'getStaffNames', []);
  await t('家族の専用URL ?k= ログイン', 'keyLogin', [FAM], { check: d => (d === 'テスト家族' ? '' : '名前が違う') });
  await t('家族のログイン（カレンダーつき）', 'login', [...F, ym], { check: d => (d.isFamily && d.cal && d.cal.worked.length === 0 ? '' : '家族の見え方が違う') });
  await t('ログイン（スタッフ・1回目）', 'login', [...U, ym], { check: d => (d.state.status === '未出勤' ? '' : '状態が ' + d.state.status) });
  await t('ログイン（スタッフ・2回目）', 'login', [...U, ym]);
  await t('ログイン（管理者）', 'login', [...A, ym], { check: d => (d.isAdmin && d.now.length === 3 ? '' : '管理者の内容が違う') });
  await t('ログイン（PIN違い）', 'login', [U[0], '0000', ym], { expectErr: true });
  await t('カレンダー（今月）', 'calendarMonth', [...U, ym]);
  await t('いまの勤務状況（管理者）', 'nowStatus', A);
  await t('今月の勤務時間', 'myMonth', U);
  await t('ToDo一覧', 'todoList', U);
  await t('日報を開く', 'reportGet', [...U, today]);
  await t('マイページ（会社概要・名簿）', 'infoGet', U);

  await t('打刻: 出勤（写真つき）', 'punch', P(U, { action: '出勤', photo }), { check: d => (d.status === '勤務中' ? '' : d.status) });
  await t('打刻: 休憩開始', 'punch', P(U, { action: '休憩開始' }), { check: d => (d.status === '休憩中' ? '' : d.status) });
  await t('打刻: 休憩終了', 'punch', P(U, { action: '休憩終了' }));
  await t('打刻: 退勤（ひとこと日報）', 'punch', P(U, { action: '退勤', report: 'テストの退勤メモ' }), { check: d => (d.status === '退勤済み' ? '' : d.status) });
  await t('打刻の修正', 'requestFix', P(U, { date: today, action: '出勤', time: '08:30', reason: 'テストの修正' }));

  // 予定（遠い先の日付: 2027-06）
  const row = d => d.plans.filter(p => p.date.slice(0, 7) === '2027-06').map(p => p.row).sort((a, b) => b - a)[0];
  let d = await t('予定を保存（勤務可能）', 'savePlan', P(U, { kind: '勤務可能', date: '2027-06-01', start: '09:00', end: '18:00', memo: '' }));
  const r1 = row(d);
  await t('予定を修正', 'savePlan', P(U, { row: r1, kind: '勤務可能', date: '2027-06-01', start: '10:00', end: '19:00', memo: '変更' }));
  d = await t('予定を保存（管理者・打ち合わせ・リンク）', 'savePlan', P(A, { kind: '打ち合わせ', date: '2027-06-02', start: '10:00', end: '11:00', memo: 'テストの打ち合わせ', link: 'https://example.com/meet', forName: 'テスト管理' }));
  const r2 = row(d);
  d = await t('予定を保存（家族・子供）', 'savePlan', P(F, { kind: '子供', date: '2027-06-03', memo: 'テストの行事' }));
  const r3 = row(d);
  await t('スタッフには子供の予定が見えない', 'calendarMonth', [...U, '2027-06'], { check: x => (x.plans.some(p => p.kind === '子供' || p.name === 'テスト家族') ? '見えてしまった' : x.plans.length === 2 ? '' : '件数 ' + x.plans.length) });
  await t('家族には自分と管理者の予定だけ見える', 'calendarMonth', [...F, '2027-06'], { check: x => (x.plans.length === 2 && !x.plans.some(p => p.name === 'テスト太郎') ? '' : '件数 ' + x.plans.length) });
  await t('予定の却下（管理者）', 'decidePlan', [...A, r1, '却下']);
  await t('予定を削除（本人）', 'deletePlan', [...U, r1]);
  await t('予定を削除（管理者）', 'deletePlan', [...A, r2]);
  await t('予定を削除（家族）', 'deletePlan', [...F, r3]);
  await t('他人の予定は消せない', 'deletePlan', [...U, r2], { expectErr: true });

  d = await t('ToDoを追加', 'todoSave', P(U, { text: 'テストのToDo', due: today }));
  const tid = d.list[d.list.length - 1].id;
  await t('ToDoを完了', 'todoToggle', [...U, tid]);
  await t('ToDoを削除', 'todoDelete', [...U, tid]);
  await t('日報を保存（LINE通知あり）', 'reportSave', P(U, { date: today, done: 'テストのやったこと', next: 'テストの明日', memo: '' }));
  await t('プロフィールを保存', 'profileSave', P(U, { birthday: '1990-05-06', address: '岡山市9-9', phone: '090-0000-0009', gmail: '' }));

  // 予約ページ
  // 用件（新サーバーだけ）: 設定に「予約の用件」が無ければ決まった3つ。選んだ用件が、予定名・予約の内容に出る
  // オンライン／オフライン（新サーバーだけ）: どちらかを必ず選ぶ。予定名は「【オンライン】用件：お名前様」
  const isNew = which === 'new', PURPOSE = '結 無料相談', MEET = 'オンライン';
  const s = await t('予約ページを開く（空き時間）', 'bookSlots', [TOKEN], { check: x => (!x.days.length ? '空きがない'
    : isNew && (x.purposes || []).join('/') !== '結 無料相談/結 打ち合わせ/結 最終打ち合わせ' ? '用件が ' + JSON.stringify(x.purposes) : '') });
  const day = s.days[s.days.length - 1], time = day.slots[day.slots.length - 1];
  const b = await t('予約する', 'bookCreate', [which === 'old'
    ? { token: TOKEN, date: day.date, time, guest: 'テスト（自動）', contact: 'guest@example.com', note: 'テストの予約' }
    : { token: TOKEN, date: day.date, time, purpose: PURPOSE, meet: MEET, guest: 'テスト（自動）', email: 'guest@example.com', phone: '090-0000-0000', note: 'テストの予約' }],
    { check: x => (isNew && x.purpose !== PURPOSE ? '用件が ' + x.purpose : isNew && x.meet !== MEET ? '形式が ' + x.meet : '') });
  const code = b.cancelUrl.split('&c=')[1];
  await t('同じ枠はもう予約できない', 'bookCreate', [{ token: TOKEN, date: day.date, time, purpose: PURPOSE, meet: MEET, guest: '別の人', contact: 'x@example.com', email: 'x@example.com' }], { expectErr: true });
  await t('予約の確認（キャンセル用URL）', 'bookInfo', [{ token: TOKEN, code }], { check: x => (isNew && x.purpose !== PURPOSE ? '用件が ' + x.purpose : isNew && x.meet !== MEET ? '形式が ' + x.meet : '') });
  // 予定名と、予定に付く Zoom のURL（オンラインだけ）
  const planOf = (x, memo) => x.plans.find(q => q.date === day.date && q.memo === memo);
  if (isNew) {
    await t('予定名は「【オンライン】用件：お名前様」（Zoomつき）', 'calendarMonth', [...A, day.date.slice(0, 7)],
      { check: x => { const q = planOf(x, '【オンライン】' + PURPOSE + '：テスト（自動）様'); return !q ? '予定名が違う' : q.link !== ZOOM ? 'Zoom のURLが付いていない' : ''; } });
  }
  await t('予約をキャンセル', 'bookCancel', [{ token: TOKEN, code }], { check: x => (x.cancelled ? '' : 'キャンセルになっていない') });
  await t('キャンセル後は枠が空く', 'bookSlots', [TOKEN], { check: x => (x.days.some(q => q.date === day.date && q.slots.indexOf(time) >= 0) ? '' : '枠が戻っていない') });
  if (isNew) {
    const B = o => [Object.assign({ token: TOKEN, date: day.date, time, guest: 'テスト（自動）', email: 'guest@example.com' }, o)];
    await t('用件を選ばないと予約できない', 'bookCreate', B({ meet: MEET }), { expectErr: true });
    await t('設定にない用件では予約できない', 'bookCreate', B({ purpose: 'ほかの用件', meet: MEET }), { expectErr: true });
    await t('オンライン／オフラインを選ばないと予約できない', 'bookCreate', B({ purpose: PURPOSE }), { expectErr: true });
    await t('オンライン・オフライン以外では予約できない', 'bookCreate', B({ purpose: PURPOSE, meet: 'どちらでも' }), { expectErr: true });
    // オフライン: 予定名は「【オフライン】…」、Zoom は付かない。希望の場所（任意）を受け取る
    const OFF = 'オフライン', P2 = '結 打ち合わせ';
    const b2 = await t('予約する（オフライン・希望の場所つき）', 'bookCreate', B({ purpose: P2, meet: OFF, place: PLACE, guest: 'テスト（自動・対面）', phone: '090-0000-0000', note: 'テストの予約（対面）' }),
      { check: x => (x.meet !== OFF ? '形式が ' + x.meet : '') });
    const code2 = b2.cancelUrl.split('&c=')[1];
    await t('予約の確認（オフライン）', 'bookInfo', [{ token: TOKEN, code: code2 }], { check: x => (x.purpose !== P2 || x.meet !== OFF ? '内容が ' + JSON.stringify(x) : '') });
    await t('予定名は「【オフライン】用件：お名前様」（Zoomなし）', 'calendarMonth', [...A, day.date.slice(0, 7)],
      { check: x => { const q = planOf(x, '【オフライン】' + P2 + '：テスト（自動・対面）様'); return !q ? '予定名が違う' : q.link ? 'Zoom のURLが付いている' : ''; } });
    await t('予約をキャンセル（オフライン）', 'bookCancel', [{ token: TOKEN, code: code2 }], { check: x => (x.cancelled && x.meet === OFF ? '' : 'キャンセルになっていない') });
    await t('キャンセル後は枠が空く（オフライン）', 'bookSlots', [TOKEN], { check: x => (x.days.some(q => q.date === day.date && q.slots.indexOf(time) >= 0) ? '' : '枠が戻っていない') });
  }
  return { times, problems };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  if (mode === 'table') {
    // 旧は何回か測った中のいちばん速い回（旧に有利な数字）、新は「全体（回線こみ）」と「サーバー内」
    const olds = outFile.split(',').map(f => JSON.parse(fs.readFileSync(f, 'utf8')).times), n = JSON.parse(fs.readFileSync(outFile2, 'utf8')).times;
    const o = olds[0].map((x, i) => Object.assign({}, x, { ms: Math.min(...olds.map(r => r[i].ms)), max: Math.max(...olds.map(r => r[i].ms)) }));
    console.log('| 操作 | 関数 | 旧（最速〜最遅） | 新（全体） | 新（サーバー内） | 速さ |\n|---|---|---:|---:|---:|---:|');
    o.forEach((x, i) => { const y = n[i]; console.log('| ' + x.label + ' | ' + x.fn + ' | ' + (x.ms / 1000).toFixed(1) + '〜' + (x.max / 1000).toFixed(1) + ' 秒 | ' + (y.ms / 1000).toFixed(2) + ' 秒 | ' + (y.srv / 1000).toFixed(2) + ' 秒 | ' + Math.round(x.ms / y.ms) + ' 倍 |'); });
    const so = o.reduce((s, x) => s + x.ms, 0), sn = n.reduce((s, x) => s + x.ms, 0), ss = n.reduce((s, x) => s + x.srv, 0);
    console.log('| **合計（' + o.length + ' 操作）** | | ' + (so / 1000).toFixed(0) + ' 秒 | ' + (sn / 1000).toFixed(1) + ' 秒 | ' + (ss / 1000).toFixed(1) + ' 秒 | ' + Math.round(so / sn) + ' 倍 |');
    return;
  }
  if (!BK || !AK || !/^(old|new)$/.test(mode)) { console.error('usage: 上のコメントを見てください'); process.exit(2); }
  console.log('テスト用のタブを用意:', JSON.stringify(await setup()));
  const out = { mode, at: new Date().toISOString() };
  if (mode === 'new') {
    const imp = await admin('import');
    if (!imp.ok) throw new Error('import: ' + imp.error);
    console.log('テスト用の D1 に取り込み:', JSON.stringify(imp.data));
    await admin('holidays');
    await admin('set', { key: 'google', value: 'on' });
    out.imported = imp.data;
  }
  Object.assign(out, await scenario(mode));
  if (mode === 'new') {
    // 後から行う仕事（カレンダー・写真・メール・表への写し）が全部片づくのを待って、表と D1 を突き合わせる
    let st;
    for (let i = 0; i < 20; i++) {
      await admin('drain', { budget: 60000 });
      st = (await admin('status')).data;
      const left = st.outbox.filter(x => x.status !== 'done').reduce((s, x) => s + x.n, 0);
      console.log('残りの仕事:', left, JSON.stringify(st.outbox.filter(x => x.status !== 'done')));
      if (!left) break;
      await sleep(5000);
    }
    out.outbox = st.outbox; out.waiting = st.waiting;
    if (st.waiting.length) out.problems.push('片づいていない仕事: ' + JSON.stringify(st.waiting));
    const v = (await admin('verify')).data;
    out.verify = v;
    console.log('\n表（テスト_のタブ）と D1 の突き合わせ');
    for (const [k, r] of Object.entries(v)) {
      console.log(' ', r.diff ? '✗' : '✓', k, '表', r.sheet, '件 / D1', r.d1, '件', r.diff ? JSON.stringify(r.examples) : '');
      if (r.diff) out.problems.push('表と D1 が違う: ' + k + ' ' + JSON.stringify(r.examples));
    }
  }
  fs.writeFileSync(outFile, JSON.stringify(out, null, 1));
  console.log('\n問題:', out.problems.length ? out.problems : 'なし');
  process.exit(out.problems.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
