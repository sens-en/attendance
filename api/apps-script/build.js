// 元の Code.gs に裏方用の変更を入れて、Apps Script に貼る Code.gs を作る。
// 使い方: node build.js <元のCode.gs> backstage.part.gs Code.gs
// （元の Code.gs と、できあがった Code.gs は、会社の情報が入っているのでこのリポジトリには置かない）
const fs = require('fs');
const [src, part, out] = process.argv.slice(2);
let s = fs.readFileSync(src, 'utf8');
const rep = (a, b) => {
  if (!s.includes(a)) throw new Error('not found: ' + a.slice(0, 60));
  if (s.split(a).length !== 2) throw new Error('not unique: ' + a.slice(0, 60));
  s = s.replace(a, () => b);
};

// --- doPost ---
rep(`function doPost(e) {
  let out;
  try {
    const req = JSON.parse(e.postData.contents);
    const f = API_FUNCS[req.fn];`, `function doPost(e) {
  let out;
  try {
    const req = JSON.parse(e.postData.contents);
    // 裏方（Cloudflare の新しい記録サーバーからの依頼）
    if (req.fn === 'backstage') return json_(backstage_(req));
    if (req.test === true) {
      // テスト用: 「テスト_」で始まるタブだけを使い、LINE・メールは送らない（合言葉が必要）
      const key = backstageKey_();
      if (!key || String(req.key || '') !== key) throw new Error('forbidden');
      _test = true; _prefix = TEST_PREFIX;
    } else {
      const mode = prop_('MODE');
      if (mode === 'maint') throw new Error('ただいま切り替え作業中です。1〜2分たってから、もう一度お試しください');
      // 切り替え後: 古い画面からの操作は、新しい記録サーバーにそのまま渡す
      if (mode === 'proxy') return ContentService.createTextOutput(proxy_(e.postData.contents)).setMimeType(ContentService.MimeType.JSON);
    }
    const f = API_FUNCS[req.fn];`);
rep(`  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/** ログイン`, `  return json_(out);
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

/** ログイン`);

// --- onEditInstalled ---
rep(`function onEditInstalled(e) {
  const name = e.range.getSheet().getName();
`, `function onEditInstalled(e) {
  const name = e.range.getSheet().getName();
  if (prop_('MODE') === 'proxy') {
    // 切り替え後: 記録の正は Cloudflare 側。表で直した設定・スタッフ・会社概要と、予定の「承認」列だけを新サーバーに伝える
    if ([SH.STAFF, SH.SETTINGS, COMPANY].indexOf(name) >= 0) hook_({ type: 'config', tabs: dumpTabs_([SH.STAFF, SH.SETTINGS, COMPANY]) });
    else if (name === SH.PLAN && e.range.getColumn() === 8 && e.range.getNumRows() === 1 && e.range.getNumColumns() === 1) {
      hook_({ type: 'planStatus', row: e.range.getRow(), status: String(e.range.getValue()) });
    }
    return;
  }
`);

// --- applyApprovals を予定と修正に分ける ---
rep(`function applyApprovals() {
  // 予定 → カレンダー（承認で登録、承認以外になったら削除）
  const plan = sheet_(SH.PLAN);`, `function applyApprovals() {
  applyPlans_();
  applyFixes_();
  flush_();
}

/** 予定 → カレンダー（承認で登録、承認以外になったら削除） */
function applyPlans_() {
  const plan = sheet_(SH.PLAN);`);
rep(`      plan.getRange(i + 1, 9, 1, 2).setValues([['', '']]);
    }
  }
  // 修正申請 → 打刻ログ
  const fix = sheet_(SH.FIX);`, `      plan.getRange(i + 1, 9, 1, 2).setValues([['', '']]);
    }
  }
  flush_();
}

/** 修正申請 → 打刻ログ */
function applyFixes_() {
  const fix = sheet_(SH.FIX);`);

// --- 日報のメール ---
rep(`      try { MailApp.sendEmail(admin, '【日報】' + p.name + '（' + p.date + '）' + (k >= 0 ? ' 更新' : ''), body); } catch (e) { console.warn(e); }`,
    `      try { if (!_test) MailApp.sendEmail(admin, '【日報】' + p.name + '（' + p.date + '）' + (k >= 0 ? ' 更新' : ''), body); } catch (e) { console.warn(e); }`);

// --- 時間トリガー ---
rep(`function checkMissedClockOut() {
`, `function checkMissedClockOut() {
  if (prop_('MODE') === 'proxy') return; // 切り替え後は Cloudflare 側が毎時チェックする
`);
rep(`function checkBirthdays() {
`, `function checkBirthdays() {
  if (prop_('MODE') === 'proxy') return; // 切り替え後は Cloudflare 側が毎朝8時に送る
`);

// --- 写真 ---
rep(`function savePhoto_(name, dataUrl) {
  const m = dataUrl.match(/^data:(image\\/\\w+);base64,(.+)$/);
  if (!m) throw new Error('写真の形式が読めませんでした');
  const now = new Date();`, `function savePhoto_(name, dataUrl, when) {
  const m = dataUrl.match(/^data:(image\\/\\w+);base64,(.+)$/);
  if (!m) throw new Error('写真の形式が読めませんでした');
  const now = when || new Date();`);
rep(`  return person.createFile(blob).getUrl();
}`, `  const file = person.createFile(blob);
  if (_test) { file.setTrashed(true); if (/^テスト/.test(name)) person.setTrashed(true); } // テストの写真は残さない
  return file.getUrl();
}`);

// --- LINE・Discord・メール（テストでは送らない） ---
rep(`function notifyLine_(text) {
`, `function notifyLine_(text) {
  if (_test) return true; // テストでは本物のLINEを送らない
`);
rep(`function notify_(text) {
`, `function notify_(text) {
  if (_test) return;
`);
rep(`function mailStaff_(name, subject, body) {
`, `function mailStaff_(name, subject, body) {
  if (_test) return;
`);
rep(`    if (/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(contact)) {
      try {`, `    if (!_test && /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(contact)) {
      try {`);

// --- タブの取り出し（テストは「テスト_」のタブだけ） ---
rep(`let _ss = null, _memo = {};
function sheet_(name) { _ss = _ss || SpreadsheetApp.getActive(); return _ss.getSheetByName(name); }`, `let _ss = null, _memo = {};
// テストのときは「テスト_」で始まるタブだけを使う（本物のタブには触らない）
const TEST_PREFIX = 'テスト_';
let _test = false, _prefix = '';
function sheet_(name) {
  _ss = _ss || SpreadsheetApp.getActive();
  const sh = _ss.getSheetByName(_prefix + name);
  if (_test && !sh) throw new Error('テスト用のタブがありません: ' + name);
  return sh;
}`);

s += fs.readFileSync(part, 'utf8');
fs.writeFileSync(out, s);
console.log('ok', s.length);
