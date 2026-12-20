// 1回の呼び出しのあいだ使う入れ物: スタッフ・設定を最初に1度だけ読み、後から行う仕事（Google・LINE）をためる
import { AppError, uuid } from './lib.js';

// スタッフの列（スプレッドシートと同じ並び。0始まり）
export const P = { NAME: 0, PIN: 1, EMAIL: 2, ACTIVE: 3, ADMIN: 4, RNOTIFY: 5, PHOTO: 6, BIRTH: 7, ADDR: 8, TEL: 9, GMAIL: 10, ROLE: 11 };
const STAFF_COLS = ['name', 'pin', 'email', 'active', 'admin', 'report_notify', 'photo', 'birthday', 'address', 'phone', 'gmail', 'role'];
export const staffRow = o => STAFF_COLS.map(k => (o[k] == null ? '' : o[k]));

const FAIL_MAX = 20, FAIL_WINDOW = 10 * 60e3, FAIL_BLOCK = 10 * 60e3;

export class Ctx {
  constructor(env, ectx, req) {
    this.env = env; this.db = env.DB; this.ectx = ectx;
    this.now = Date.now();
    this.ip = (req && req.headers.get('CF-Connecting-IP')) || '';
    this.isTest = false;   // テスト用の呼び出し（本物のLINEを送らない）
    this.staff = []; this.settings = new Map(); this.meta = {};
    this.jobs = [];
    this.loaded = false;
  }

  /** スタッフ・設定・スイッチを1回で読む */
  async load() {
    const db = this.db;
    const [st, se, me, af] = await db.batch([
      db.prepare('SELECT * FROM staff ORDER BY pos'),
      db.prepare('SELECT key, value FROM settings ORDER BY pos'),
      db.prepare('SELECT key, value FROM meta'),
      db.prepare('SELECT blocked_until FROM auth_fail WHERE ip = ?').bind(this.ip),
    ]);
    this.staff = st.results.map(staffRow);
    this.settings = new Map();
    for (const r of se.results) if (!this.settings.has(r.key)) this.settings.set(r.key, r.value);
    this.meta = Object.fromEntries(me.results.map(r => [r.key, r.value]));
    this.loaded = true;
    if (af.results[0] && af.results[0].blocked_until > this.now) {
      throw new AppError('何度も間違えたため、しばらく使えません。10分ほどたってから、もう一度お試しください');
    }
  }

  getSetting(key) { const v = this.settings.get(key); return v == null ? '' : v; }
  staffRows() { return this.staff; }
  rowOf(name) { return this.staff.find(r => String(r[P.NAME]) === String(name)); }
  isAdmin(name) { const r = this.rowOf(name); return !!r && r[P.ADMIN] === 'はい'; }
  /** 区分が「家族」の人: カレンダーで自分と片山さんの予定だけを見る */
  isFamily(name) { const r = this.rowOf(name); return !!r && String(r[P.ROLE] || '').trim() === '家族'; }
  familyNames() { return this.staff.filter(r => r[P.NAME] && String(r[P.ROLE] || '').trim() === '家族').map(r => String(r[P.NAME])); }
  /** スタッフだけ（家族は除く）: 勤務状況・ToDo・名簿などに使う */
  staffNames() {
    return this.staff.filter(r => r[P.NAME] && r[P.ACTIVE] !== 'いいえ' && String(r[P.ROLE] || '').trim() !== '家族').map(r => String(r[P.NAME]));
  }
  /** 出勤時の写真が必要か。設定で全体をオフにできるほか、「写真」が「いいえ」の人は不要 */
  photoRequired(name) {
    if (this.getSetting('写真を必須にする') === 'いいえ') return false;
    const r = this.rowOf(name);
    return !r || String(r[P.PHOTO] || '').trim() !== 'いいえ';
  }
  /** 「日報通知」が「いいえ」の人は日報を書いても通知しない */
  reportNotify(name) { const r = this.rowOf(name); return !r || String(r[P.RNOTIFY] || '').trim() !== 'いいえ'; }

  auth(name, pin) {
    const r = this.rowOf(name);
    if (!r || r[P.ACTIVE] === 'いいえ' || String(r[P.PIN]) !== String(pin)) this.deny('名前かPINが違います');
  }
  /** 認証の失敗を数えてからエラーにする（同じ接続元から続けて間違えると、しばらく止める） */
  deny(message) {
    if (this.ip) {
      const now = this.now;
      this.ectx.waitUntil(this.db.prepare(
        `INSERT INTO auth_fail (ip, n, first_at, blocked_until) VALUES (?1, 1, ?2, 0)
         ON CONFLICT(ip) DO UPDATE SET
           n = CASE WHEN ?2 - first_at > ${FAIL_WINDOW} THEN 1 ELSE n + 1 END,
           first_at = CASE WHEN ?2 - first_at > ${FAIL_WINDOW} THEN ?2 ELSE first_at END,
           blocked_until = CASE WHEN ?2 - first_at <= ${FAIL_WINDOW} AND n + 1 >= ${FAIL_MAX} THEN ?2 + ${FAIL_BLOCK} ELSE blocked_until END`
      ).bind(this.ip, now).run().catch(e => console.error('auth_fail', e.message)));
    }
    throw new AppError(message);
  }

  /** 後から行う仕事をためる（返事のあとで片づける） */
  job(kind, payload) { this.jobs.push({ id: uuid(), kind, payload: payload || {} }); }
  async flushJobs() {
    if (!this.jobs.length) return 0;
    const jobs = this.jobs; this.jobs = [];
    const st = this.db.prepare('INSERT INTO outbox (id, kind, payload, created_at) VALUES (?, ?, ?, ?)');
    await this.db.batch(jobs.map(j => st.bind(j.id, j.kind, JSON.stringify(j.payload), this.now)));
    return jobs.length;
  }

  /** LINE公式アカウントから友だち全員に送る（後から）。テスト中は送らない */
  line(text, fallbackMail) { this.job('line', { text: String(text).slice(0, 4900), dry: this.isTest, fallback: fallbackMail || null }); }
  /** メール（後から）。html を付けると HTMLメールになる（body は HTMLを表示できないメーラー向けのテキスト版） */
  mail(to, subject, body, name, html) { if (to) this.job('mail', { to: String(to), subject, body, name: name || '', html: html || '', real: !!this.mailReal }); }
  mailStaff(name, subject, body) { const r = this.rowOf(name); if (r && r[P.EMAIL]) this.mail(r[P.EMAIL], '【出退勤】' + subject, body); }
  /** Discord（設定してあるときだけ） */
  notify(text) { if (this.getSetting('Discord Webhook URL')) this.job('discord', { text, dry: this.isTest }); }
}
