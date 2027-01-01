-- 出退勤アプリの記録（D1）。スプレッドシートの各タブに対応する。
-- 打刻ログ・予定申請・修正申請・日報・予約は「id = スプレッドシートの行番号」（表への写しでそのまま使う）。

CREATE TABLE IF NOT EXISTS staff (
  pos INTEGER PRIMARY KEY,           -- 表の並び順
  name TEXT NOT NULL, pin TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '',
  active TEXT NOT NULL DEFAULT '', admin TEXT NOT NULL DEFAULT '', report_notify TEXT NOT NULL DEFAULT '', photo TEXT NOT NULL DEFAULT '',
  birthday TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', gmail TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS settings (pos INTEGER PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS company (pos INTEGER PRIMARY KEY, label TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '', link TEXT NOT NULL DEFAULT '');

CREATE TABLE IF NOT EXISTS punches (
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, date TEXT NOT NULL, name TEXT NOT NULL, action TEXT NOT NULL,
  photo TEXT NOT NULL DEFAULT '', lat TEXT NOT NULL DEFAULT '', lng TEXT NOT NULL DEFAULT '', dist TEXT NOT NULL DEFAULT '',
  report TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '有効', note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS punches_name_at ON punches(name, at);
CREATE INDEX IF NOT EXISTS punches_date ON punches(date);

CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY, created_at INTEGER, name TEXT NOT NULL, kind TEXT NOT NULL, date TEXT NOT NULL,
  start_t TEXT NOT NULL DEFAULT '', end_t TEXT NOT NULL DEFAULT '', memo TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', link TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS plans_date ON plans(date);

CREATE TABLE IF NOT EXISTS fixes (
  id INTEGER PRIMARY KEY, created_at INTEGER, name TEXT NOT NULL, date TEXT NOT NULL, action TEXT NOT NULL, time TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', applied TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS todos (
  rid INTEGER PRIMARY KEY, id TEXT NOT NULL, created_at INTEGER, name TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '',
  due TEXT NOT NULL DEFAULT '', done TEXT NOT NULL DEFAULT '', done_at INTEGER, by TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS todos_id ON todos(id);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY, date TEXT NOT NULL, name TEXT NOT NULL, done TEXT NOT NULL DEFAULT '', next TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '', updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS reports_date_name ON reports(date, name);

CREATE TABLE IF NOT EXISTS bookings (
  id INTEGER PRIMARY KEY, created_at INTEGER, date TEXT NOT NULL, start_t TEXT NOT NULL, end_t TEXT NOT NULL, guest TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', plan_id INTEGER, code TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',  -- 予約ページで選んだ用件（note は自由記入のメモ）
  meet TEXT NOT NULL DEFAULT '',     -- オンライン／オフライン
  place TEXT NOT NULL DEFAULT '',    -- オフラインのときの「ご希望の場所」（任意）
  via TEXT NOT NULL DEFAULT '',      -- どこから入った予約か（'yui' = 申し込みページ。お客様へのメールは管理表_結が wedding@ から送る）
  moved_to TEXT NOT NULL DEFAULT ''  -- 日時を変更したとき、新しい予約の code（status は '変更'）
);
-- purpose・meet・place・via は後から足した列。前からある D1 には1回だけ:
--   wrangler d1 execute <名前> --remote --command "ALTER TABLE bookings ADD COLUMN purpose TEXT NOT NULL DEFAULT ''"
--   wrangler d1 execute <名前> --remote --command "ALTER TABLE bookings ADD COLUMN meet TEXT NOT NULL DEFAULT ''"
--   wrangler d1 execute <名前> --remote --command "ALTER TABLE bookings ADD COLUMN place TEXT NOT NULL DEFAULT ''"
--   wrangler d1 execute <名前> --remote --command "ALTER TABLE bookings ADD COLUMN via TEXT NOT NULL DEFAULT ''"
--   wrangler d1 execute <名前> --remote --command "ALTER TABLE bookings ADD COLUMN moved_to TEXT NOT NULL DEFAULT ''"
CREATE INDEX IF NOT EXISTS bookings_code ON bookings(code);
-- 同じ枠に予約が2つ入らないようにする
CREATE UNIQUE INDEX IF NOT EXISTS bookings_slot ON bookings(date, start_t) WHERE status = '予約';

-- 開始前写真（Googleドライブに保存できたら消す）
CREATE TABLE IF NOT EXISTS photos (punch_id INTEGER PRIMARY KEY, data TEXT NOT NULL);

-- 祝日（予約を受け付けない日）
CREATE TABLE IF NOT EXISTS holidays (date TEXT PRIMARY KEY, name TEXT NOT NULL);

-- 後から行う仕事（Google・LINE）。返事を先に返し、あとでここから順に片づける
CREATE TABLE IF NOT EXISTS outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER, created_at INTEGER NOT NULL, done_at INTEGER, result TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status, next_at);

-- 切り替えスイッチなど
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');

-- PINの総当たりを防ぐ（同じ接続元からの失敗の回数）
CREATE TABLE IF NOT EXISTS auth_fail (ip TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, first_at INTEGER NOT NULL DEFAULT 0, blocked_until INTEGER NOT NULL DEFAULT 0);

-- 申し込みページ・ご契約お申込みフォームで、何ステップ目まで進んだか（お名前・メールなどは持たない。sid はページを開くたびに作る乱数）
-- 毎朝、日ごとの人数にまとめて管理表_結へ送る。60日で消す
CREATE TABLE IF NOT EXISTS yui_steps (sid TEXT NOT NULL, page TEXT NOT NULL, step INTEGER NOT NULL, day TEXT NOT NULL, PRIMARY KEY (sid, page, step));
CREATE INDEX IF NOT EXISTS yui_steps_day ON yui_steps (day);

-- 経費入力：領収書の読み取りの枚数（1日の上限のため。u はスタッフの番号）
CREATE TABLE IF NOT EXISTS yui_reads (day TEXT NOT NULL, u TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, u));

-- 経費入力を速くする（src/expense.js）：管理表から受け取った一覧・これから管理表へ入れる入力・預かった領収書（base64。分けて入れる）
CREATE TABLE IF NOT EXISTS yui_exp_info (u TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS yui_exp_jobs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, u TEXT NOT NULL, code TEXT NOT NULL, op TEXT NOT NULL, payload TEXT NOT NULL, rid TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',  -- pending / running / done / failed（管理表が断った） / seen（断られたことを本人が見た） / skipped
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER, created_at INTEGER NOT NULL, done_at INTEGER, result TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS yui_exp_jobs_u ON yui_exp_jobs (u, status);
CREATE INDEX IF NOT EXISTS yui_exp_jobs_status ON yui_exp_jobs (status, next_at);
CREATE UNIQUE INDEX IF NOT EXISTS yui_exp_jobs_rid ON yui_exp_jobs (u, rid) WHERE rid <> '';
CREATE TABLE IF NOT EXISTS yui_exp_files (u TEXT NOT NULL, pid TEXT NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (u, pid, n));
