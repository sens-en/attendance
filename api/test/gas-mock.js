// Apps Script のコード（Code.gs）を Node の上で動かすための模擬環境。
// 目的: (1) 裏方（backstage）の動作確認 (2) 旧サーバーと新サーバー（Worker）の結果を突き合わせる
// 使い方: const gas = loadGas(codePath, { tabs: {タブ名: [[...]]}, now: ミリ秒, holidays: {'2026-12-28': '名前'} })
process.env.TZ = 'Asia/Tokyo';
const fs = require('fs');
const crypto = require('crypto');

function loadGas(codePath, opt = {}) {
  let nowMs = opt.now || Date.now();
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(nowMs); else super(...a); }
    static now() { return nowMs; }
  }
  const toFake = v => (v instanceof RealDate ? new FakeDate(v.getTime()) : v);
  const log = { mail: [], fetch: [], events: {}, files: [], trashed: [] };

  class Range {
    constructor(sh, r, c, nr, nc) { Object.assign(this, { sh, r, c, nr, nc }); }
    getSheet() { return this.sh; } getRow() { return this.r; } getColumn() { return this.c; }
    getNumRows() { return this.nr; } getNumColumns() { return this.nc; }
    getValues() {
      const out = [];
      for (let i = 0; i < this.nr; i++) { const row = []; for (let j = 0; j < this.nc; j++) row.push(this.sh.cell(this.r + i, this.c + j)); out.push(row); }
      return out;
    }
    getValue() { return this.sh.cell(this.r, this.c); }
    setValues(v) {
      if (v.length !== this.nr || v.some(r => r.length !== this.nc)) throw new Error('setValues: 大きさが合いません ' + this.sh.name + ' ' + v.length + 'x' + (v[0] || []).length + ' != ' + this.nr + 'x' + this.nc);
      if (this.r + this.nr - 1 > this.sh.getMaxRows()) throw new Error('範囲がシートの外です');
      v.forEach((row, i) => row.forEach((x, j) => this.sh.set(this.r + i, this.c + j, x)));
      return this;
    }
    setValue(x) { this.sh.set(this.r, this.c, x); return this; }
    clearContent() { for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) this.sh.set(this.r + i, this.c + j, ''); return this; }
    setNumberFormat() { return this; } setFontWeight() { return this; } setBackground() { return this; } setDataValidation() { return this; }
  }
  class Sheet {
    constructor(name, values) { this.name = name; this.v = (values || []).map(r => r.map(toFake)); this.max = 1000; }
    getName() { return this.name; }
    cell(r, c) { const row = this.v[r - 1]; const x = row ? row[c - 1] : ''; return x == null ? '' : x; }
    set(r, c, x) { while (this.v.length < r) this.v.push([]); const row = this.v[r - 1]; while (row.length < c) row.push(''); row[c - 1] = x == null ? '' : toFake(x); }
    getLastRow() { for (let i = this.v.length; i > 0; i--) if (this.v[i - 1].some(x => x !== '' && x != null)) return i; return 0; }
    getLastColumn() { let m = 0; this.v.forEach(r => r.forEach((x, j) => { if (x !== '' && x != null) m = Math.max(m, j + 1); })); return m; }
    getMaxRows() { return Math.max(this.max, this.v.length); }
    insertRowsAfter(_, n) { this.max = this.getMaxRows() + n; }
    getRange(a, b, c, d) {
      if (typeof a === 'string') return new Range(this, 1, 1, 1, 1); // 'A:A' などは書式用（何もしない）
      return new Range(this, a, b, c || 1, d || 1);
    }
    getDataRange() { return new Range(this, 1, 1, Math.max(this.getLastRow(), 1), Math.max(this.getLastColumn(), 1)); }
    appendRow(r) { const n = this.getLastRow() + 1; r.forEach((x, j) => this.set(n, j + 1, x)); }
    deleteRow(i) { this.v.splice(i - 1, 1); }
    setFrozenRows() {} setColumnWidth() {} autoResizeColumns() {} clear() { this.v = []; }
  }
  const sheets = Object.keys(opt.tabs || {}).map(n => new Sheet(n, opt.tabs[n]));
  const ss = {
    getSheetByName: n => sheets.find(s => s.name === n) || null,
    insertSheet: n => { const s = new Sheet(n, []); sheets.push(s); return s; },
    deleteSheet: s => { sheets.splice(sheets.indexOf(s), 1); },
    getSheets: () => sheets.slice(), getNumSheets: () => sheets.length, setSpreadsheetTimeZone() {},
  };

  const jp = ms => new RealDate(ms + 9 * 3600e3);
  const Utilities = {
    formatDate(d, tz, f) {
      const x = jp(d.getTime()), p = (n, l = 2) => String(n).padStart(l, '0');
      const map = { yyyy: x.getUTCFullYear(), MM: p(x.getUTCMonth() + 1), M: x.getUTCMonth() + 1, dd: p(x.getUTCDate()), d: x.getUTCDate(),
        HH: p(x.getUTCHours()), H: x.getUTCHours(), mm: p(x.getUTCMinutes()), ss: p(x.getUTCSeconds()), u: x.getUTCDay() || 7 };
      return f.replace(/yyyy|MM|M|dd|d|HH|H|mm|ss|u/g, t => map[t]);
    },
    getUuid: () => crypto.randomUUID(),
    base64Decode: s => Buffer.from(s, 'base64'),
    newBlob: (bytes, type, name) => ({ bytes, type, name }),
  };
  let evSeq = 0;
  const makeEvent = (kind, title, a, b, o) => {
    const ev = { id: 'ev' + (++evSeq), kind, title, start: a, end: b, opt: o || {}, reminders: [], guests: [], desc: (o && o.description) || '',
      getId() { return this.id; }, removeAllReminders() { this.reminders = []; }, addPopupReminder(n) { this.reminders.push(n); },
      getGuestList() { return this.guests.map(m => ({ getEmail: () => m })); }, addGuest(m) { this.guests.push(m); }, removeGuest(m) { this.guests = this.guests.filter(x => x !== m); },
      setGuestsCanSeeGuests() {}, setGuestsCanInviteOthers() {}, setDescription(t) { this.desc = t; },
      deleteEvent() { delete log.events[this.id]; }, getStartTime() { return this.start; }, getTitle() { return this.title; }, getDescription() { return this.desc; } };
    log.events[ev.id] = ev; return ev;
  };
  const holidayCal = { getEvents: (from, to) => Object.keys(opt.holidays || {}).map(d => { const [y, m, dd] = d.split('-').map(Number); return { start: new FakeDate(y, m - 1, dd), name: opt.holidays[d] }; })
    .filter(h => h.start >= from && h.start <= to).map(h => ({ getDescription: () => '祝日', getStartTime: () => h.start, getTitle: () => h.name })) };
  const CalendarApp = {
    getCalendarById: id => (/holiday/.test(id) ? holidayCal : {
      createEvent: (t, a, b, o) => makeEvent('timed', t, a, b, o), createAllDayEvent: (t, a, o) => makeEvent('allday', t, a, null, o),
      getEventById: i => log.events[i] || null }),
    createCalendar: () => ({ getId: () => 'cal' }), subscribeToCalendar: () => holidayCal,
  };
  const folder = name => ({ name, getFoldersByName: () => ({ hasNext: () => false }), createFolder: n => folder(n),
    createFile: blob => { const f = { name: blob.name, getUrl: () => 'https://drive.example/' + blob.name, setTrashed: () => log.trashed.push(blob.name) }; log.files.push(blob.name); return f; },
    setTrashed: () => log.trashed.push('folder:' + name), getId: () => 'folder' });
  const DriveApp = { getFolderById: () => folder('root'), createFolder: n => folder(n) };
  const MailApp = { sendEmail: (to, subject, body, o) => log.mail.push({ to, subject, body, opt: o }), getRemainingDailyQuota: () => 1500 };
  const fetchImpl = opt.fetch || (() => ({ code: 200, text: '{}' }));
  const UrlFetchApp = { fetch: (url, o) => { log.fetch.push({ url, opt: o }); const r = fetchImpl(url, o) || {}; return { getResponseCode: () => r.code || 200, getContentText: () => r.text || '{}' }; } };
  const props = Object.assign({}, opt.props), cache = {};
  const PropertiesService = { getScriptProperties: () => ({ getProperty: k => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; } }) };
  const CacheService = { getScriptCache: () => ({ get: k => (k in cache ? cache[k] : null), put: (k, v) => { cache[k] = v; } }) };
  const LockService = { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) };
  const ContentService = { MimeType: { JSON: 'json' }, createTextOutput: text => ({ text, setMimeType() { return this; } }) };
  const SpreadsheetApp = { getActive: () => ss, getUi: () => { throw new Error('no ui'); },
    newDataValidation: () => ({ requireValueInList() { return this; }, build() { return {}; } }) };
  const Session = { getScriptTimeZone: () => 'Asia/Tokyo', getActiveUser: () => ({ getEmail: () => 'owner@example.com' }) };
  const ScriptApp = { getProjectTriggers: () => [], deleteTrigger() {}, newTrigger: () => ({}) };
  const HtmlService = {};
  const consoleQuiet = { log() {}, warn(...a) { if (opt.verbose) console.warn(...a); }, error: console.error };

  const names = ['SpreadsheetApp', 'Utilities', 'CalendarApp', 'DriveApp', 'MailApp', 'UrlFetchApp', 'PropertiesService', 'CacheService',
    'LockService', 'ContentService', 'Session', 'ScriptApp', 'HtmlService', 'Date', 'console'];
  const code = fs.readFileSync(codePath, 'utf8');
  const get = new Function(...names, code + '\n;return function (__n) { return eval(__n); };')(
    SpreadsheetApp, Utilities, CalendarApp, DriveApp, MailApp, UrlFetchApp, PropertiesService, CacheService, LockService, ContentService, Session, ScriptApp, HtmlService, FakeDate, consoleQuiet);

  return {
    get, log, props, ss, sheets,
    setNow(ms) { nowMs = ms; },
    tab(n) { const s = ss.getSheetByName(n); return s ? s.v : null; },
    /** 画面と同じ形で呼ぶ: {fn, args} → {ok, data|error} */
    post(body) {
      // 1回の呼び出しごとに覚え書きを消す（本物は毎回まっさらで始まる）
      get('flush_')(); get('_ss = null'); get('_test = false'); get('_prefix = ""');
      const out = get('doPost')({ postData: { contents: JSON.stringify(body) } });
      return JSON.parse(out.text);
    },
  };
}

module.exports = { loadGas };
