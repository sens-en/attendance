// 本物のデータで、読むだけの操作が旧（元の Code.gs を模擬環境で実行）と新（Worker）で同じ結果になるか突き合わせる。
// 何も書き込まない操作だけを使う。結果の中身（個人の情報）は画面に出さず、一致したかどうかだけを出す。
// 使い方: BACKSTAGE_KEY=... ADMIN_KEY=... node test/parity-real.js <元のCode.gs> <WorkerのURL> [import]
//   import を付けると、いまのスプレッドシートの内容を Worker の D1 に入れ直してから比べる（切り替え前だけ使う）
const { loadGas } = require('./gas-mock.js');
const [codePath, url, doImport] = process.argv.slice(2);
const GAS = 'https://script.google.com/macros/s/AKfycbxRMLQMUaCvnX_pB_9JzUa-VWmDySjzlNwFhPpWkHgp1NaYVNn6hh8Ve_fwznF7Ym79/exec';
const BK = process.env.BACKSTAGE_KEY, AK = process.env.ADMIN_KEY;

(async () => {
  const r = await (await fetch(GAS, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ fn: 'backstage', key: BK, ops: [{ id: 'd', op: 'dump' }] }) })).json();
  const dump = r.data.results[0].data.tabs;
  const now = Date.now();
  const worker = (fn, args, at) => fetch(url, { method: 'POST', body: JSON.stringify({ fn, args }), headers: { 'X-Test-Key': AK, 'X-Test-Now': String(at || now) } }).then(x => x.json());
  if (doImport === 'import') {
    const imp = await worker('_admin', [AK, 'import', { tabs: dump }]);
    if (!imp.ok) throw new Error(imp.error);
    console.log('取り込み:', JSON.stringify(imp.data));
  }
  const tabs = Object.fromEntries(Object.keys(dump).map(n => [n, dump[n].map(row => row.map(c => (c && typeof c === 'object' ? new Date(c.t) : c)))]));
  const hol = await (await fetch('https://holidays-jp.github.io/api/v1/date.json')).json();
  const gas = loadGas(codePath, { tabs, now, holidays: hol });
  const staff = tabs['スタッフ'].slice(1).filter(x => x[0] && x[3] !== 'いいえ');
  const token = (tabs['設定'].find(x => x[0] === '予約ページの合言葉') || [])[1];
  const d = new Date(now + 9 * 3600e3), ymOf = k => { const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, 1)); return x.getUTCFullYear() + '-' + String(x.getUTCMonth() + 1).padStart(2, '0'); };
  const today = d.toISOString().slice(0, 10);
  let n = 0, bad = 0;
  async function cmp(label, fn, args, at) {
    n++;
    gas.setNow(at || now);
    const a = JSON.stringify(gas.post({ fn, args })), b = JSON.stringify(await worker(fn, args, at));
    if (a !== b) { bad++; let i = 0; while (i < a.length && a[i] === b[i]) i++; console.log('✗', label, '（' + i + '文字目から違う。旧 ' + a.length + ' 文字 / 新 ' + b.length + ' 文字）'); }
    else console.log('✓', label, '（' + a.length + ' 文字）');
  }
  await cmp('getStaffNames', 'getStaffNames', []);
  let k = 0;
  for (const s of staff) {
    const who = 'スタッフ' + (++k) + (s[4] === 'はい' ? '（管理者）' : String(s[11] || '').trim() === '家族' ? '（家族）' : ''), u = [String(s[0]), String(s[1])];
    if (String(s[11] || '').trim() === '家族') await cmp(who + ' keyLogin', 'keyLogin', [u[1]]);
    await cmp(who + ' login', 'login', [...u, ymOf(0)]);
    for (const q of [-1, 0, 1, 2]) await cmp(who + ' calendarMonth ' + ymOf(q), 'calendarMonth', [...u, ymOf(q)]);
    await cmp(who + ' todoList', 'todoList', u);
    await cmp(who + ' reportGet', 'reportGet', [...u, today]);
    await cmp(who + ' infoGet', 'infoGet', u);
    await cmp(who + ' myMonth', 'myMonth', u);
    await cmp(who + ' nowStatus', 'nowStatus', u);
  }
  // 予約の空き時間は、時刻や曜日で変わるので、いくつかの時点で比べる
  for (const h of [0, 7, 13, 26, 24 * 3 + 5, 24 * 9 + 11]) await cmp('bookSlots（' + h + '時間後の時点）', 'bookSlots', [token], now + h * 3600e3);
  const b = tabs['予約'].slice(1).filter(x => x[8]);
  for (const x of b) await cmp('bookInfo', 'bookInfo', [{ token, code: String(x[8]) }]);
  console.log('\n' + n + ' 件中 ' + bad + ' 件が不一致');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e.message); process.exit(1); });
