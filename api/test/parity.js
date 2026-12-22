// 旧サーバー（元の Code.gs を模擬環境で動かす）と新サーバー（Worker）に同じ操作をして、結果が同じか突き合わせる。
// 使い方: ADMIN_KEY=... node test/parity.js <元のCode.gsのパス> <WorkerのURL>
// 注意: Worker 側のデータを入れ直すので、テスト用の Worker（attendance-api-test）にだけ使うこと。
const { loadGas } = require('./gas-mock.js');
const [codePath, url] = process.argv.slice(2);
const ADMIN_KEY = process.env.ADMIN_KEY;
if (!codePath || !url || !ADMIN_KEY) { console.error('usage: ADMIN_KEY=... node test/parity.js <Code.gs> <worker url>'); process.exit(2); }
if (!/test|localhost|127\.0\.0\.1/.test(url)) { console.error('テスト用の Worker にだけ使えます'); process.exit(2); }

const D = s => new Date(s + '+09:00');
const pad = n => String(n).padStart(2, '0');
const jst = ms => { const d = new Date(ms + 9 * 3600e3); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()); };
const cell = v => (v instanceof Date ? { t: v.getTime(), s: jst(v.getTime()) } : v);
const dumpOf = tabs => Object.fromEntries(Object.keys(tabs).map(n => [n, tabs[n].map(r => r.map(cell))]));

// ---- テスト用のデータ（2026-12-18 金曜 10:00 から始める） ----
const FAM_KEY = 'famkey-0123456789abcdefgh', TOKEN = 'testtoken1234567';
const A = ['テスト管理', '9001'], T = ['テスト太郎', '9002'], H = ['テスト花子', '9003'], F = ['テスト家族', FAM_KEY];
const tabs = {
  'スタッフ': [['名前', 'PIN(4桁)', 'メール(任意)', '有効', '管理者', '日報通知', '写真', '誕生日', '住所', '電話番号', '予定の通知用Gmail', '区分'],
    ['テスト太郎', '9002', 'taro@example.com', 'はい', 'いいえ', 'はい', 'はい', '1990-05-05', '岡山市1-1', '090-1111-2222', 'taro@gmail.com', ''],
    ['テスト管理', '9001', '', 'はい', 'はい', 'はい', 'はい', '1980-01-01', '', '', '', ''],
    ['テスト花子', '9003', '', 'はい', 'いいえ', 'いいえ', 'いいえ', '1995-12-18', '倉敷市2-2', '080-3333-4444', '', ''],
    ['テスト退職', '9004', '', 'いいえ', 'いいえ', 'はい', 'はい', '1991-12-20', '', '', '', ''],
    ['テスト家族', FAM_KEY, '', 'はい', 'いいえ', 'いいえ', 'いいえ', '1985-12-25', '', '', '', '家族']],
  '設定': [['項目', '値', '説明'], ['写真フォルダID', 'folder', ''], ['カレンダーID', 'cal', ''], ['Discord Webhook URL', '', ''], ['職場の緯度', '', ''], ['職場の経度', '', ''],
    ['打刻できる半径(m)', 300, ''], ['所定労働時間(時間)', 8, ''], ['打ち忘れ判定(時間)', 14, ''], ['管理者メール', 'owner@example.com', ''], ['写真を必須にする', 'はい', ''],
    ['LINEチャネルアクセストークン', '', ''], ['予約ページの合言葉', TOKEN, ''], ['予約の曜日', '月火水木金', ''], ['予約の受付時間', '09:00-12:00,13:00-17:00', ''],
    ['予約の枠(分)', 60, ''], ['予約できる日数', 14, ''], ['予約ページの見出し', 'テスト管理との打ち合わせ予約', ''], ['予約できない時間', '火14:00-16:00,毎日12:00-13:00', ''],
    ['予約のZoom URL', '', ''], ['予約のZoom ID・パスコード', '', '']],
  '会社概要': [['項目', '内容', 'リンク'], ['会社名', '株式会社テスト', 'https://example.com/'], ['連絡先', '090-0000-0000', 'tel:09000000000'], ['', '空の行', '']],
  '打刻ログ': [['日時', '日付', '名前', '種別', '写真', '緯度', '経度', '距離(m)', '日報', '状態', '備考'],
    // 太郎: 12/15 ふつうの日（休憩あり）、12/16 夜勤（日またぎ）、12/17 2回勤務
    [D('2026-12-15T09:00:10'), '2026-12-15', 'テスト太郎', '出勤', 'https://drive.example/a', '', '', '', '', '有効', ''],
    [D('2026-12-15T12:00:20'), '2026-12-15', 'テスト太郎', '休憩開始', '', '', '', '', '', '有効', ''],
    [D('2026-12-15T13:00:30'), '2026-12-15', 'テスト太郎', '休憩終了', '', '', '', '', '', '有効', ''],
    [D('2026-12-15T18:30:40'), '2026-12-15', 'テスト太郎', '退勤', '', '', '', '', '見積もりを作成', '有効', ''],
    [D('2026-12-16T21:00:00'), '2026-12-16', 'テスト太郎', '出勤', '', '', '', '', '', '有効', ''],
    [D('2026-12-17T02:30:00'), '2026-12-16', 'テスト太郎', '退勤', '', '', '', '', '夜の撮影', '有効', ''],
    [D('2026-12-17T10:00:00'), '2026-12-17', 'テスト太郎', '出勤', '', '', '', '', '', '有効', ''],
    [D('2026-12-17T12:00:00'), '2026-12-17', 'テスト太郎', '退勤', '', '', '', '', '', '有効', ''],
    [D('2026-12-17T20:00:00'), '2026-12-17', 'テスト太郎', '出勤', '', '', '', '', '', '有効', ''],
    [D('2026-12-17T23:15:00'), '2026-12-17', 'テスト太郎', '退勤', '', '', '', '', '2回目', '有効', ''],
    // 花子: 12/17 に出勤したまま（退勤なし）、修正済の行もある
    [D('2026-12-16T09:05:00'), '2026-12-16', 'テスト花子', '出勤', '', '', '', '', '', '修正済', ''],
    [D('2026-12-16T09:00:00'), '2026-12-16', 'テスト花子', '出勤', '', '', '', '', '', '有効', '修正申請で追加（押し忘れ）'],
    [D('2026-12-16T17:00:00'), '2026-12-16', 'テスト花子', '退勤', '', '', '', '', '花子のひとこと', '有効', ''],
    [D('2026-12-17T08:00:00'), '2026-12-17', 'テスト花子', '出勤', '', '', '', '', '', '有効', ''],
    // 管理: 先月の勤務
    [D('2026-11-30T09:00:00'), '2026-11-30', 'テスト管理', '出勤', '', '', '', '', '', '有効', ''],
    [D('2026-11-30T19:00:00'), '2026-11-30', 'テスト管理', '退勤', '', '', '', '', '', '有効', '']],
  '予定申請': [['申請日時', '名前', '種類', '日付', '開始', '終了', 'メモ', '承認', 'カレンダー反映', '予定ID', 'リンク'],
    [D('2026-12-10T10:00:00'), 'テスト太郎', '勤務可能', '2026-12-18', '9:00', '18:00', '', '承認', '', '', ''],
    [D('2026-12-10T10:01:00'), 'テスト太郎', '勤務可能', '2026-12-18', '21:00', '00:00', '', '承認', '', '', ''],
    [D('2026-12-10T10:02:00'), 'テスト花子', '休み希望', '2026-12-18', '', '', '通院', '承認', '', '', ''],
    [D('2026-12-10T10:03:00'), 'テスト管理', '打ち合わせ', '2026-12-21', '10:00', '11:00', 'A社と定例', '承認', '', '', 'https://zoom.us/j/1'],
    [D('2026-12-10T10:04:00'), '全員', '打ち合わせ', '2026-12-22', '13:00', '14:00', '全体会議', '承認', '', '', ''],
    [D('2026-12-10T10:05:00'), 'テスト管理', '撮影', '2026-12-23', '', '', '〇〇邸', '承認', '', '', ''],
    [D('2026-12-10T10:06:00'), 'テスト管理', 'その他', '2026-12-24', '', '', '結婚式', '承認', '', '', ''],
    [D('2026-12-10T10:07:00'), 'テスト家族', '日勤', '2026-12-21', '', '', '', '承認', '', '', ''],
    [D('2026-12-10T10:08:00'), 'テスト家族', '子供', '2026-12-22', '15:00', '16:00', '習い事', '承認', '', '', ''],
    [D('2026-12-10T10:09:00'), 'テスト管理', '子供', '2026-12-25', '', '', '終業式', '承認', '', '', ''],
    [D('2026-12-10T10:10:00'), 'テスト太郎', '休み希望', '2026-12-26', '', '', '', '削除', '', '', ''],
    [D('2026-12-10T10:11:00'), 'テスト管理', '打ち合わせ', '2026-12-28', '22:00', '01:00', '深夜の打ち合わせ', '承認', '', '', ''],
    [D('2026-12-10T10:12:00'), 'テスト太郎', '撮影', '2026-12-18', '14:00', '16:00', '△△ホール', '承認', '', '', ''],
    [D('2026-12-10T10:13:00'), 'テスト花子', 'その他', '2027-01-05', '10:00', '11:00', '研修', '却下', '', '', ''],
    [D('2026-12-10T10:14:00'), 'テスト管理', '休み希望', '2026-12-30', '', '', '', '承認', '', '', ''],
    [D('2026-12-10T10:15:00'), 'テスト管理', '打ち合わせ', '2026-12-21', '15:00', '16:00', '予約：既存様', '承認', '', '', '']],
  '修正申請': [['申請日時', '名前', '日付', '種別', '正しい時刻', '理由', '承認', '反映済み'],
    [D('2026-12-16T12:00:00'), 'テスト花子', '2026-12-16', '出勤', '09:00', '押し忘れ', '承認', '反映済み 12/16 12:00']],
  'ToDo': [['ID', '作成日時', '名前', '内容', '期限', '完了', '完了日時', '作成者'],
    ['aaaa1111', D('2026-12-14T09:00:00'), 'テスト太郎', '見積書を送る', '2026-12-20', '', '', 'テスト管理'],
    ['bbbb2222', D('2026-12-14T09:01:00'), '全員', '大掃除', '', '', '', 'テスト管理'],
    ['cccc3333', D('2026-12-14T09:02:00'), 'テスト管理', '税理士に連絡', '2026-12-16', '済', D('2026-12-16T15:00:00'), 'テスト管理'],
    ['dddd4444', D('2026-12-14T09:03:00'), 'テスト花子', '名刺を発注', '', '', '', 'テスト花子']],
  '日報': [['日付', '名前', 'やったこと', '明日やること', 'メモ', '更新日時'],
    ['2026-12-15', 'テスト太郎', '編集\n2行目', '撮影準備', '', D('2026-12-15T18:40:00')],
    ['2026-12-16', 'テスト花子', '経理', '', 'メモです', D('2026-12-16T17:10:00')],
    ['2026-12-17', 'テスト太郎', '撮影', '編集', '', D('2026-12-17T23:20:00')]],
  '予約': [['受付日時', '日付', '開始', '終了', 'お名前', '連絡先', 'ご用件', '予定の行', 'キャンセル用コード', '状態'],
    [D('2026-12-10T10:15:00'), '2026-12-21', '15:00', '16:00', '既存', 'kizon@example.com', '相談', 17, 'existingcode12345', '予約']],
};

let now = D('2026-12-18T10:00:00').getTime();
const PHOTO = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ';
const PURPOSE = '結 無料相談', MEET = 'オンライン'; // 予約の用件と、オンライン／オフライン（新サーバーだけ）

async function worker(fn, args, at) {
  const res = await fetch(url, { method: 'POST', body: JSON.stringify({ fn, args }), headers: { 'X-Test-Key': ADMIN_KEY, 'X-Test-Now': String(at) } });
  return res.json();
}
const admin = (op, p) => worker('_admin', [ADMIN_KEY, op, p || {}], now);

(async () => {
  const hol = await (await fetch('https://holidays-jp.github.io/api/v1/date.json')).json();
  const gas = loadGas(codePath, { tabs, now, holidays: hol });
  const imp = await admin('import', { tabs: dumpOf(tabs) });
  if (!imp.ok) throw new Error('import: ' + imp.error);
  await admin('holidays');
  console.log('取り込み:', JSON.stringify(imp.data));

  let n = 0, bad = 0;
  const idMap = {}; // 旧のToDo ID・予約コード → 新
  // 意図した違い: 新サーバーは予約で用件とオンライン／オフラインを選ぶ（旧にはない）。そこを除いて比べる
  const norm = o => JSON.stringify(o).replace(/,"purposes":\[[^\]]*\]/g, '').replace(/,"purpose":"[^"]*"/g, '').replace(/,"meet":"[^"]*"/g, '')
    .split('【' + MEET + '】' + PURPOSE + '：').join('予約：');
  /** 同じ操作を両方に送って比べる。opt.newArgs = 新サーバーにだけ違う引数、opt.expect = わざと変えた所の確かめ方 */
  async function step(label, fn, args, opt = {}) {
    now += 61000; gas.setNow(now); n++;
    const a = gas.post({ fn, args: typeof args === 'function' ? args('old') : args });
    const b = await worker(fn, opt.newArgs || (typeof args === 'function' ? args('new') : args), now);
    if (opt.map) opt.map(a, b);
    let sa = norm(a), sb = norm(b);
    for (const k of Object.keys(idMap)) sa = sa.split(k).join(idMap[k]);
    if (opt.tweak) { sa = opt.tweak(sa); sb = opt.tweak(sb); }
    if (opt.expect) {
      const msg = opt.expect(a, b);
      if (msg) { bad++; console.log('✗', label, '—', msg, '\n   旧', sa.slice(0, 200), '\n   新', sb.slice(0, 200)); } else console.log('✓', label, '（意図した違い）', (b.ok ? '' : b.error));
      return [a, b];
    }
    if (sa !== sb) {
      bad++;
      let i = 0; while (i < sa.length && sa[i] === sb[i]) i++;
      console.log('✗', label, '\n   旧', sa.slice(Math.max(0, i - 80), i + 160), '\n   新', sb.slice(Math.max(0, i - 80), i + 160));
    } else console.log('✓', label, a.ok ? '' : '→ ' + a.error);
    return [a, b];
  }
  const both = async (label, fn, argsList) => { for (const [l, args] of argsList) await step(label + ' ' + l, fn, args); };
  const users = [['管理', A], ['太郎', T], ['花子', H], ['家族', F]];
  const readAll = async tag => {
    for (const [l, u] of users) {
      await step(tag + ' login ' + l, 'login', [...u, '2026-12']);
      await step(tag + ' calendarMonth 12月 ' + l, 'calendarMonth', [...u, '2026-12']);
      await step(tag + ' calendarMonth 1月 ' + l, 'calendarMonth', [...u, '2027-01']);
      await step(tag + ' calendarMonth 11月 ' + l, 'calendarMonth', [...u, '2026-11']);
      await step(tag + ' todoList ' + l, 'todoList', u);
      await step(tag + ' reportGet ' + l, 'reportGet', [...u, '2026-12-17']);
      await step(tag + ' infoGet ' + l, 'infoGet', u);
      await step(tag + ' myMonth ' + l, 'myMonth', u);
      await step(tag + ' nowStatus ' + l, 'nowStatus', u);
    }
    await step(tag + ' bookSlots', 'bookSlots', [TOKEN]);
  };

  // ---- 読むだけの操作 ----
  await step('getStaffNames', 'getStaffNames', []);
  await step('不明な操作', 'nope', []);
  await step('keyLogin 正しい', 'keyLogin', [FAM_KEY]);
  await step('keyLogin 違う', 'keyLogin', ['x'.repeat(24)]);
  await step('keyLogin 短い', 'keyLogin', ['short']);
  await step('keyLogin スタッフのPINでは入れない', 'keyLogin', ['9002']);
  await step('login PIN違い', 'login', [T[0], '0000', '2026-12']);
  await step('login 退職者', 'login', ['テスト退職', '9004', '2026-12']);
  await step('login いない人', 'login', ['だれか', '9004', '2026-12']);
  await step('login ymなし', 'login', [...T]);
  await readAll('最初');
  await step('bookSlots 合言葉違い', 'bookSlots', ['bad']);
  await step('bookInfo 既存', 'bookInfo', [{ token: TOKEN, code: 'existingcode12345' }]);
  await step('bookInfo ない', 'bookInfo', [{ token: TOKEN, code: 'nonexistent123456' }]);
  await step('bookInfo 短い', 'bookInfo', [{ token: TOKEN, code: 'x' }]);

  // ---- 打刻 ----
  const P = (u, o) => [Object.assign({ name: u[0], pin: u[1] }, o)];
  await step('punch 家族は不可', 'punch', P(F, { action: '出勤' }));
  await step('punch PIN違い', 'punch', P([T[0], 'x'], { action: '出勤' }));
  await step('punch 写真なし', 'punch', P(T, { action: '出勤' }));
  await step('punch 写真の形がおかしい', 'punch', P(T, { action: '出勤', photo: 'hello' }));
  await step('punch 今は押せない', 'punch', P(T, { action: '退勤' }));
  await step('punch 出勤（写真あり）', 'punch', P(T, { action: '出勤', photo: PHOTO }));
  await step('punch 二重の出勤', 'punch', P(T, { action: '出勤', photo: PHOTO }));
  await step('punch 休憩開始', 'punch', P(T, { action: '休憩開始' }));
  await step('punch 休憩中に退勤', 'punch', P(T, { action: '退勤' }));
  await step('punch 休憩終了', 'punch', P(T, { action: '休憩終了' }));
  await step('login 太郎（勤務中）', 'login', [...T, '2026-12']);
  await step('nowStatus 管理', 'nowStatus', A);
  await step('punch 花子は前日から出勤したまま → 退勤', 'punch', P(H, { action: '退勤', report: '花子の退勤メモ' }));
  await step('punch 花子 出勤（写真不要）', 'punch', P(H, { action: '出勤' }));
  now += 3 * 3600e3;
  await step('punch 太郎 退勤（日報つき）', 'punch', P(T, { action: '退勤', report: '今日のまとめ' }));
  await step('punch 太郎 もう一度出勤', 'punch', P(T, { action: '出勤', photo: PHOTO }));
  await step('punch 管理 出勤', 'punch', P(A, { action: '出勤', photo: PHOTO, lat: 34.6, lng: 133.9 }));

  // ---- 打刻の修正 ----
  await step('requestFix 足りない', 'requestFix', P(T, { date: '2026-12-18', action: '出勤' }));
  await step('requestFix 理由なし', 'requestFix', P(T, { date: '2026-12-18', action: '出勤', time: '09:30' }));
  await step('requestFix 太郎 出勤を09:30に', 'requestFix', P(T, { date: '2026-12-18', action: '出勤', time: '09:30', reason: '押すのが遅れた' }));
  await step('requestFix 太郎 夜勤の退勤（翌日扱い）', 'requestFix', P(T, { date: '2026-12-16', action: '退勤', time: '03:00', reason: '時刻違い' }));
  await step('requestFix 花子 近い打刻がない', 'requestFix', P(H, { date: '2026-12-14', action: '出勤', time: '9:00', reason: '入れ忘れ' }));
  await step('requestFix 花子 退勤も追加', 'requestFix', P(H, { date: '2026-12-14', action: '退勤', time: '18:00', reason: '入れ忘れ' }));

  // ---- 予定 ----
  const S = (u, o) => [Object.assign({ name: u[0], pin: u[1], date: '2026-12-29', memo: '' }, o)];
  await step('savePlan 種類なし', 'savePlan', S(T, { kind: 'へん' }));
  await step('savePlan 家族は勤務可能を入れられない', 'savePlan', S(F, { kind: '勤務可能', start: '09:00', end: '18:00' }));
  await step('savePlan スタッフは子供を入れられない', 'savePlan', S(T, { kind: '子供', memo: '運動会' }));
  await step('savePlan 子供は内容が必要', 'savePlan', S(F, { kind: '子供' }));
  await step('savePlan 日勤は家族だけ', 'savePlan', S(T, { kind: '日勤' }));
  await step('savePlan 日付なし', 'savePlan', S(T, { kind: '休み希望', date: '' }));
  await step('savePlan 時刻なし', 'savePlan', S(T, { kind: '勤務可能', start: '09:00' }));
  await step('savePlan 同じ時刻', 'savePlan', S(T, { kind: '勤務可能', start: '09:00', end: '09:00' }));
  await step('savePlan 打ち合わせは内容が必要', 'savePlan', S(T, { kind: '打ち合わせ', start: '10:00', end: '11:00' }));
  await step('savePlan リンクがおかしい', 'savePlan', S(T, { kind: '打ち合わせ', start: '10:00', end: '11:00', memo: 'x', link: 'zoom.us' }));
  await step('savePlan 全員は打ち合わせだけ', 'savePlan', S(A, { kind: '休み希望', forName: '全員' }));
  await step('savePlan 太郎 勤務可能', 'savePlan', S(T, { kind: '勤務可能', start: '09:00', end: '14:00' }));          // 行18
  await step('savePlan 太郎 勤務可能（2つ目・日またぎ）', 'savePlan', S(T, { kind: '勤務可能', start: '21:00', end: '00:00' })); // 19
  await step('savePlan 太郎 forName は無視される', 'savePlan', S(T, { kind: '休み希望', date: '2026-12-31', forName: 'テスト花子' })); // 20
  await step('savePlan 花子 打ち合わせ（リンク）', 'savePlan', S(H, { kind: '打ち合わせ', start: '10:00', end: '11:00', memo: 'B社', link: ' https://meet.example/x ' })); // 21
  await step('savePlan 花子 その他（終日）', 'savePlan', S(H, { kind: 'その他', memo: '病院', link: 'https://x.example' })); // 22
  await step('savePlan 花子 撮影（時間あり）', 'savePlan', S(H, { kind: '撮影', start: '13:00', end: '15:00', memo: '△△邸' })); // 23
  await step('savePlan 管理 全員あて打ち合わせ', 'savePlan', S(A, { kind: '打ち合わせ', start: '16:00', end: '17:00', memo: '納会', forName: '全員' })); // 24
  await step('savePlan 管理 太郎の分を入れる', 'savePlan', S(A, { kind: '休み希望', date: '2027-01-04', forName: 'テスト太郎' })); // 25
  await step('savePlan 管理 家族の日勤', 'savePlan', S(A, { kind: '日勤', date: '2027-01-05', forName: 'テスト家族' })); // 26
  await step('savePlan 管理 子供', 'savePlan', S(A, { kind: '子供', date: '2027-01-06', start: '09:00', end: '10:00', memo: '始業式' })); // 27
  await step('savePlan 家族 予定（その他）', 'savePlan', S(F, { kind: 'その他', date: '2027-01-07', memo: '買い物' })); // 28
  await step('savePlan 家族 日勤', 'savePlan', S(F, { kind: '日勤', date: '2027-01-08' })); // 29
  await step('savePlan 家族 子供', 'savePlan', S(F, { kind: '子供', date: '2027-01-08', memo: 'お迎え', start: '15:00', end: '15:30' })); // 30
  await step('savePlan 管理 撮影（終日）＝予約をふさぐ', 'savePlan', S(A, { kind: '撮影', date: '2026-12-24', memo: '終日ロケ' })); // 31
  await step('savePlan 修正 太郎が自分の予定を', 'savePlan', S(T, { row: 18, kind: '勤務可能', start: '10:00', end: '15:00', memo: '変更' }));
  await step('savePlan 修正 太郎が花子の予定を（不可）', 'savePlan', S(T, { row: 21, kind: '打ち合わせ', start: '10:00', end: '11:00', memo: 'のっとり' }));
  await step('savePlan 修正 管理が花子の予定を', 'savePlan', S(A, { row: 21, kind: '打ち合わせ', start: '11:00', end: '12:00', memo: 'B社（時間変更）', forName: 'テスト花子' }));
  await step('deletePlan 太郎が花子の予定を（不可）', 'deletePlan', [...T, 22]);
  await step('deletePlan 花子が自分の予定を', 'deletePlan', [...H, 22]);
  await step('deletePlan 管理が太郎の予定を', 'deletePlan', [...A, 19]);
  await step('decidePlan 太郎は不可', 'decidePlan', [...T, 25, '却下']);
  await step('decidePlan おかしな指示', 'decidePlan', [...A, 25, 'へん']);
  await step('decidePlan 管理 却下', 'decidePlan', [...A, 25, '却下']);
  await step('decidePlan 管理 承認に戻す', 'decidePlan', [...A, 25, '承認']);

  // ---- ToDo ----
  const todoMap = (a, b) => { if (a.ok && b.ok) a.data.list.forEach((x, i) => { if (b.data.list[i] && x.id !== b.data.list[i].id) idMap[x.id] = b.data.list[i].id; }); };
  const last = r => r.data.list[r.data.list.length - 1].id;
  await step('todoSave 内容なし', 'todoSave', P(T, { text: '' }));
  const [o1, n1] = await step('todoSave 太郎 自分の', 'todoSave', P(T, { text: '領収書をまとめる', due: '2026-12-25' }), { map: todoMap });
  const [o2, n2] = await step('todoSave 管理 花子あて', 'todoSave', P(A, { text: '年賀状', due: '', forName: 'テスト花子' }), { map: todoMap });
  const [o3, n3] = await step('todoSave 管理 全員あて', 'todoSave', P(A, { text: '忘年会の出欠', due: '2026-12-22', forName: '全員' }), { map: todoMap });
  const id = (o, nw) => w => (w === 'old' ? last(o) : last(nw));
  await step('todoSave 修正 太郎', 'todoSave', w => P(T, { id: id(o1, n1)(w), text: '領収書をまとめる（12月分）', due: '2026-12-26' }));
  await step('todoSave 修正 太郎が花子のを（不可）', 'todoSave', w => P(T, { id: id(o2, n2)(w), text: 'x' }));
  await step('todoToggle 花子 自分あて', 'todoToggle', w => [...H, id(o2, n2)(w)]);
  await step('todoToggle 花子 もう一度（戻す）', 'todoToggle', w => [...H, id(o2, n2)(w)]);
  await step('todoToggle 太郎 全員あて', 'todoToggle', w => [...T, id(o3, n3)(w)]);
  await step('todoToggle 太郎 花子のは不可', 'todoToggle', [...T, 'dddd4444']);
  await step('todoToggle ない', 'todoToggle', [...T, 'zzzzzzzz']);
  await step('todoDelete 太郎 全員あては不可', 'todoDelete', [...T, 'bbbb2222']);
  await step('todoDelete 花子 自分の', 'todoDelete', [...H, 'dddd4444']);
  await step('todoDelete 管理 太郎の', 'todoDelete', [...A, 'aaaa1111']);
  await step('todoList 家族', 'todoList', F);

  // ---- 日報 ----
  await step('reportSave 日付なし', 'reportSave', P(T, { done: 'a' }));
  await step('reportSave 何も書いていない', 'reportSave', P(T, { date: '2026-12-18' }));
  await step('reportSave 太郎 新規', 'reportSave', P(T, { date: '2026-12-18', done: '編集と納品', next: '撮影', memo: '' }));
  await step('reportSave 太郎 更新', 'reportSave', P(T, { date: '2026-12-18', done: '編集と納品（追記）', next: '撮影', memo: 'メモ' }));
  await step('reportSave 花子（通知なし）', 'reportSave', P(H, { date: '2026-12-18', memo: 'メモだけ' }));
  await step('reportSave 管理', 'reportSave', P(A, { date: '2026-12-18', done: '営業' }));
  await step('reportGet 管理 12/18', 'reportGet', [...A, '2026-12-18']);
  await step('reportGet 太郎 ない日', 'reportGet', [...T, '2026-12-01']);

  // ---- プロフィール ----
  await step('profileSave 誕生日がおかしい', 'profileSave', P(T, { birthday: '12/18' }));
  await step('profileSave メールがおかしい', 'profileSave', P(T, { birthday: '1990-05-05', gmail: 'x@' }));
  await step('profileSave 太郎 自分', 'profileSave', P(T, { birthday: '1990-05-06', address: '岡山市9-9', phone: '090-9999-0000', gmail: 'taro2@gmail.com' }));
  await step('profileSave 太郎 target は無視', 'profileSave', P(T, { target: 'テスト花子', birthday: '1990-05-07', address: 'a', phone: 'b' }));
  await step('profileSave 管理 花子の分', 'profileSave', P(A, { target: 'テスト花子', birthday: '1995-12-19', address: '倉敷市', phone: '080', gmail: 'hanako@gmail.com' }));
  await step('profileSave 管理 自分（gmailなし）', 'profileSave', P(A, { birthday: '1980-01-02', address: '本社', phone: '086' }));
  await step('profileSave 管理 いない人', 'profileSave', P(A, { target: 'だれか', birthday: '' }));

  // ---- 予約 ----
  const [, slots] = await step('bookSlots', 'bookSlots', [TOKEN]);
  const day = slots.data.days.find(d => d.slots.length >= 2), t1 = day.slots[0], t2 = day.slots[1];
  const B = o => Object.assign({ token: TOKEN, date: day.date, time: t1, purpose: PURPOSE, meet: MEET, guest: '山田 太郎', note: '撮影の相談' }, o);
  await step('bookCreate 合言葉違い', 'bookCreate', [B({ token: 'x' })]);
  await step('bookCreate 名前なし', 'bookCreate', [B({ guest: ' ', contact: 'a@example.com' })]);
  await step('bookCreate 日時がおかしい', 'bookCreate', [B({ contact: 'a@example.com', time: '9:00' })]);
  await step('bookCreate 空いていない時間', 'bookCreate', [B({ contact: 'a@example.com', date: '2026-12-21', time: '15:00' })]);
  const codeMap = (a, b) => { if (a.ok && b.ok) idMap[a.data.cancelUrl.split('&c=')[1]] = b.data.cancelUrl.split('&c=')[1]; };
  // 意図した違い: 連絡先は「メール（必須）＋電話（任意）」に分かれた
  await step('bookCreate 連絡先なし', 'bookCreate', [B({})], { expect: (a, b) => (!a.ok && !b.ok && /メールアドレス/.test(b.error) ? '' : '想定と違う') });
  await step('bookCreate 古い画面: 連絡先が電話だけ', 'bookCreate', [B({ contact: '090-1234-5678' })],
    { expect: (a, b) => (a.ok && !b.ok && /メールアドレス/.test(b.error) ? '' : '想定と違う') });
  // 上の旧サーバー側の予約は入ってしまうので、取り消して状態をそろえる
  { const pl = gas.tab('予定申請'), bk = gas.tab('予約'); pl.pop(); bk.pop(); for (const k of Object.keys(gas.log.events)) if (/山田/.test(gas.log.events[k].title)) delete gas.log.events[k]; }
  const [oc, nc] = await step('bookCreate 新しい画面: メール＋電話', 'bookCreate', [B({ contact: 'yamada@example.com' })],
    { newArgs: [B({ email: 'yamada@example.com', phone: '' })], map: codeMap });
  await step('bookCreate 古い画面: 連絡先がメール', 'bookCreate', [B({ contact: 'suzuki@example.com', time: t2, guest: '鈴木' })], { map: codeMap });
  await step('bookCreate 同じ枠にもう一度', 'bookCreate', [B({ contact: 'b@example.com' })], { newArgs: [B({ email: 'b@example.com' })] });
  await step('bookSlots 予約のあと', 'bookSlots', [TOKEN]);
  const code = w => (w === 'old' ? oc : nc).data.cancelUrl.split('&c=')[1];
  await step('bookInfo', 'bookInfo', w => [{ token: TOKEN, code: code(w) }]);
  await step('bookCancel', 'bookCancel', w => [{ token: TOKEN, code: code(w) }]);
  await step('bookCancel もう一度', 'bookCancel', w => [{ token: TOKEN, code: code(w) }]);
  await step('bookSlots キャンセルのあと', 'bookSlots', [TOKEN]);
  now = D('2026-12-21T15:30:00').getTime();
  await step('bookCancel 開始後は不可', 'bookCancel', [{ token: TOKEN, code: 'existingcode12345' }]);

  // ---- 3日後にもう一度、全員の画面を読む ----
  await readAll('最後');

  // ---- 記録そのものを突き合わせる（旧のシート と 新の D1） ----
  const dump = dumpOf(Object.fromEntries(Object.keys(tabs).map(k => [k, gas.tab(k)])));
  let s = JSON.stringify(dump);
  for (const k of Object.keys(idMap)) s = s.split(k).join(idMap[k]);
  const v = await admin('verify', { tabs: JSON.parse(s) });
  console.log('\n記録の突き合わせ（旧のシート／新のD1）');
  // 意図した違い: 写真のURLは後から入る（打刻ログ）、予約の連絡先（電話だけの予約は新では入らない）、
  //               予約の用件とオンライン／オフライン（新だけ。予約の表の用件・形式の列と、予定名の「【オンライン】用件：お名前様」）
  for (const [k, r] of Object.entries(v.data)) console.log(' ', r.diff ? '△' : '✓', k, '旧', r.sheet, '件 / 新', r.d1, '件', r.diff ? '違い ' + r.diff + ' ' + JSON.stringify(r.examples) : '');
  const st = await admin('status');
  console.log('たまった仕事:', JSON.stringify(st.data.outbox));
  console.log('\n' + n + ' 操作中 ' + bad + ' 件が不一致');
  // 旧サーバーが外に出したもの（比べる材料）
  console.log('旧: メール', gas.log.mail.length, '通 / カレンダー予定', Object.keys(gas.log.events).length, '件 / 写真', gas.log.files.length, '枚');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
