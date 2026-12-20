

/* ---------------- 裏方（Cloudflare の新しい記録サーバーとのやりとり） ---------------- */
// 記録の正は Cloudflare（D1）。このスクリプトは Google 側の仕事だけを受け持つ:
//   カレンダーへの予定反映 / 開始前写真のドライブ保存 / メール送信 / スプレッドシートへの写し
// 合言葉（BACKSTAGE_KEY）は Script Properties に置く。コードやシートには残さない。
// MODE（Script Properties）: 空=今までどおり / maint=切り替え作業中 / proxy=切り替え後（古い画面の操作を新サーバーに渡す）

const WORKER_URL_DEFAULT = 'https://attendance-api.shiny-smoke-8cd0.workers.dev/';
const ALL_TABS = ['スタッフ', '設定', '会社概要', '打刻ログ', '予定申請', '修正申請', 'ToDo', '日報', '予約'];

function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k) || ''; }
function workerUrl_() { return prop_('WORKER_URL') || WORKER_URL_DEFAULT; }

/** 合言葉。最初の1回だけ、設定シートの「裏方の合言葉」行から Script Properties に移して、シートからは消す */
function backstageKey_() {
  const ps = PropertiesService.getScriptProperties();
  let k = ps.getProperty('BACKSTAGE_KEY') || '';
  if (!k) {
    const sh = SpreadsheetApp.getActive().getSheetByName(SH.SETTINGS);
    const v = sh.getDataRange().getValues();
    const i = v.findIndex(r => r[0] === '裏方の合言葉');
    if (i > 0 && String(v[i][1]).length >= 32) {
      k = String(v[i][1]);
      ps.setProperty('BACKSTAGE_KEY', k);
      sh.deleteRow(i + 1);
    }
  }
  return k;
}

/** 古い画面からの操作を、新しい記録サーバーにそのまま渡す */
function proxy_(body) {
  const res = UrlFetchApp.fetch(workerUrl_(), { method: 'post', contentType: 'text/plain', payload: body, muteHttpExceptions: true });
  const text = res.getContentText();
  if (text.charAt(0) !== '{') return JSON.stringify({ ok: false, error: '通信できませんでした。少し待ってからもう一度お試しください' });
  return text;
}

/** 表を手で直したことを新しい記録サーバーに知らせる */
function hook_(data) {
  try {
    UrlFetchApp.fetch(workerUrl_(), { method: 'post', contentType: 'text/plain', muteHttpExceptions: true,
      payload: JSON.stringify({ fn: '_hook', args: [backstageKey_(), data] }) });
  } catch (e) { console.warn(e); }
}

// 日時のセルは {t: ミリ秒, s: 'yyyy-MM-dd HH:mm:ss'} の形でやりとりする
function cell_(v) { return v instanceof Date ? { t: v.getTime(), s: fmt_(v, 'yyyy-MM-dd HH:mm:ss') } : v; }
function uncell_(v) { return v && typeof v === 'object' && typeof v.t === 'number' ? new Date(v.t) : (v == null ? '' : v); }
function dumpTabs_(names) {
  const out = {};
  names.forEach(n => {
    const sh = sheet_(n);
    out[n] = sh && sh.getLastRow() > 0 ? sh.getDataRange().getValues().map(r => r.map(cell_)) : [];
  });
  return out;
}
function ensureRows_(sh, lastRow) {
  if (lastRow > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), lastRow - sh.getMaxRows());
}

/**
 * 受け口。送られてくる形: {"fn":"backstage","key":"合言葉","test":false,"ops":[{"id":"...","op":"rows",...}, ...]}
 * 返す形: {"ok":true,"data":{"results":[{"id":"...","ok":true,"data":{...}}, ...]}}
 */
function backstage_(req) {
  const key = backstageKey_();
  if (!key || String(req.key || '') !== key) return { ok: false, error: 'forbidden' };
  _test = req.test === true; _prefix = _test ? TEST_PREFIX : '';
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const results = (req.ops || []).map(o => {
      flush_();
      try { return { id: o.id, ok: true, data: runOp_(o) }; }
      catch (err) { return { id: o.id, ok: false, error: err.message || String(err) }; }
    });
    return { ok: true, data: { results: results } };
  } finally { lock.releaseLock(); }
}

// やり直しで二重にならないよう、メールと写真は「済んだ仕事」を6時間覚えておく
const OPS_ONCE = { mail: 1, photo: 1 };
function runOp_(o) {
  const f = OPS[o.op];
  if (!f) throw new Error('unknown op: ' + o.op);
  const cache = CacheService.getScriptCache();
  const ck = 'job:' + o.id;
  if (OPS_ONCE[o.op] && o.id) { const hit = cache.get(ck); if (hit) return JSON.parse(hit); }
  const data = f(o) || {};
  if (OPS_ONCE[o.op] && o.id) cache.put(ck, JSON.stringify(data), 21600);
  return data;
}

const OPS = {
  ping: function () {
    return { mode: prop_('MODE'), test: _test, now: Date.now(), tz: Session.getScriptTimeZone(), mailQuota: MailApp.getRemainingDailyQuota() };
  },
  /** 全タブ（または指定タブ）の中身をそのまま返す（移行・設定の取り込み用） */
  dump: function (o) { return { tabs: dumpTabs_(o.tabs || ALL_TABS) }; },
  setMode: function (o) {
    if (['', 'maint', 'proxy'].indexOf(o.mode) < 0) throw new Error('bad mode');
    if (_test) throw new Error('テストでは切り替えられません');
    PropertiesService.getScriptProperties().setProperty('MODE', o.mode);
    return { mode: o.mode };
  },
  /** 指定の行にそのまま書く: {tab, row, col(省略=1), values:[[...]], text:[文字のままにする列番号]} */
  rows: function (o) {
    const sh = sheet_(o.tab);
    const vals = o.values.map(r => r.map(uncell_));
    const n = vals.length, m = vals[0].length, col = o.col || 1;
    ensureRows_(sh, o.row + n - 1);
    (o.text || []).forEach(c => sh.getRange(o.row, c, n, 1).setNumberFormat('@'));
    sh.getRange(o.row, col, n, m).setValues(vals);
    return { rows: n };
  },
  /** タブの2行目から下を丸ごと書き直す: {tab, cols, values:[[...]], text:[...]} */
  tab: function (o) {
    const sh = sheet_(o.tab);
    const vals = o.values.map(r => r.map(uncell_));
    const last = sh.getLastRow();
    if (last > 1) sh.getRange(2, 1, last - 1, o.cols).clearContent();
    if (vals.length) {
      ensureRows_(sh, vals.length + 1);
      (o.text || []).forEach(c => sh.getRange(2, c, vals.length, 1).setNumberFormat('@'));
      sh.getRange(2, 1, vals.length, o.cols).setValues(vals);
    }
    return { rows: vals.length };
  },
  /**
   * 予定1件を表に書き、Googleカレンダーに反映する。
   * {row, values:[申請日時,名前,種類,日付,開始,終了,メモ,承認], link, recreate, desc}
   * recreate=true（内容を直したとき）は、古いカレンダー予定を消して作り直す
   */
  plan: function (o) {
    const sh = sheet_(SH.PLAN), row = o.row;
    ensureRows_(sh, row);
    const cur = sh.getRange(row, 1, 1, 11).getValues()[0];
    const cal = CalendarApp.getCalendarById(getSetting_('カレンダーID'));
    sh.getRange(row, 4, 1, 3).setNumberFormat('@');
    sh.getRange(row, 1, 1, 8).setValues([o.values.map(uncell_)]);
    sh.getRange(row, 11).setValue(o.link || '');
    if (cur[9] && (o.recreate || o.values[7] !== '承認')) {
      removeEvent_(cal, cur[9]);
      sh.getRange(row, 9, 1, 2).setValues([['', '']]);
    }
    flush_();
    applyPlans_();
    const evId = String(sh.getRange(row, 10).getValue() || '');
    if (o.desc && evId) {
      try { const ev = cal.getEventById(evId); if (ev) ev.setDescription(o.desc); } catch (e) { console.warn(e); }
    }
    return { evId: evId };
  },
  /** プロフィール（誕生日・住所・電話・通知用Gmail）をスタッフ表に書く。Gmailが変わったら通知を付け直す */
  staffProfile: function (o) {
    const sh = ensureProfileCols_();
    const i = staffRows_().findIndex(r => String(r[0]) === String(o.name));
    if (i < 0) throw new Error('スタッフが見つかりません');
    sh.getRange(i + 2, P_BIRTH + 1, 1, 3).setNumberFormat('@').setValues([[o.birthday || '', o.address || '', o.phone || '']]);
    if (o.gmail !== undefined && o.gmail !== null) sh.getRange(i + 2, P_GMAIL + 1).setValue(o.gmail);
    flush_();
    if (o.resync) resyncAlarms();
    return {};
  },
  resyncAlarms: function () { resyncAlarms(); return {}; },
  /** 開始前写真をドライブに保存し、打刻ログの写真列にURLを書く: {name, photo(dataURL), at(ミリ秒), row} */
  photo: function (o) {
    const url = savePhoto_(o.name, o.photo, o.at ? new Date(o.at) : null);
    if (o.row) { const sh = sheet_(SH.LOG); ensureRows_(sh, o.row); sh.getRange(o.row, 5).setValue(url); }
    return { url: url };
  },
  /**
   * メール送信: {to, subject, body, html, name(差出人名)}。テストでは real=true のときだけ本当に送る。
   * html があれば HTMLメールにする（body は HTMLを表示できないメーラー向けのテキスト版として一緒に送る）
   */
  mail: function (o) {
    if (_test && !o.real) return { dry: true, quota: MailApp.getRemainingDailyQuota() };
    const opt = {};
    if (o.name) opt.name = String(o.name);
    if (o.html) opt.htmlBody = String(o.html);
    MailApp.sendEmail(String(o.to), String(o.subject), String(o.body), opt);
    return { sent: true, html: !!o.html };
  },
  /** テスト用のタブを作る（「テスト_」で始まる9つ）。{staff:[[...]], settings:{項目:値}} */
  testSetup: function (o) {
    if (!_test) throw new Error('test only');
    const ss = SpreadsheetApp.getActive();
    ALL_TABS.forEach(n => {
      const src = ss.getSheetByName(n);
      let sh = ss.getSheetByName(TEST_PREFIX + n);
      if (sh) ss.deleteSheet(sh);
      sh = ss.insertSheet(TEST_PREFIX + n, ss.getNumSheets());
      const copyAll = n === SH.SETTINGS || n === COMPANY;
      const v = src.getRange(1, 1, copyAll ? src.getLastRow() : 1, Math.max(src.getLastColumn(), 1)).getValues();
      sh.getRange(1, 1, sh.getMaxRows(), 12).setNumberFormat('@');
      if (n === SH.LOG) sh.getRange('A:A').setNumberFormat('yyyy-mm-dd hh:mm');
      if (n === SH.PLAN || n === SH.FIX || n === BOOK) sh.getRange('A:A').setNumberFormat('yyyy/mm/dd h:mm:ss');
      if (n === TODO) { sh.getRange('B:B').setNumberFormat('yyyy/mm/dd h:mm:ss'); sh.getRange('E:E').setNumberFormat('General'); sh.getRange('G:G').setNumberFormat('yyyy/mm/dd h:mm:ss'); }
      if (n === REPORT) sh.getRange('F:F').setNumberFormat('yyyy/mm/dd h:mm:ss');
      sh.getRange(1, 1, v.length, v[0].length).setValues(v);
    });
    if (o.staff && o.staff.length) ss.getSheetByName(TEST_PREFIX + SH.STAFF).getRange(2, 1, o.staff.length, o.staff[0].length).setValues(o.staff);
    if (o.settings) {
      const sh = ss.getSheetByName(TEST_PREFIX + SH.SETTINGS);
      const v = sh.getDataRange().getValues();
      Object.keys(o.settings).forEach(k => {
        const i = v.findIndex(r => r[0] === k);
        if (i >= 0) sh.getRange(i + 1, 2).setValue(o.settings[k]); else sh.appendRow([k, o.settings[k], '']);
      });
    }
    return { tabs: ALL_TABS.map(n => TEST_PREFIX + n) };
  },
  /** テスト用のタブを消す */
  testTeardown: function () {
    if (!_test) throw new Error('test only');
    const ss = SpreadsheetApp.getActive();
    const gone = [];
    ss.getSheets().forEach(sh => { if (sh.getName().indexOf(TEST_PREFIX) === 0) { gone.push(sh.getName()); ss.deleteSheet(sh); } });
    return { deleted: gone };
  },
};
