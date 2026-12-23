# 出退勤アプリの記録サーバー（Cloudflare Workers + D1）

画面（`index.html` / `book.html`）から `{fn, args}` を POST すると `{ok, data}` か `{ok:false, error}` を返す。
記録の正は D1。Google 側（カレンダー・ドライブ・メール・スプレッドシートへの写し）は、返事のあとで裏から行う。

```
画面 ──POST──▶ Worker（src/）──▶ D1（記録の正）
                  │  返事のあと（waitUntil）と毎分（cron）
                  ├──▶ LINE（日報・誕生日・予約／キャンセル）
                  └──▶ Apps Script の裏方（apps-script/）──▶ カレンダー・ドライブ・Gmail・スプレッドシート
```

| ファイル | 中身 |
|---|---|
| `src/api.js` | 画面から呼ぶ関数（権限・見え方・予約できない時間などは元の Apps Script と同じ動き） |
| `src/ctx.js` | 1回の呼び出しで使うもの（スタッフ・設定の読み込み、PIN の確認、後から行う仕事の登録） |
| `src/jobs.js` | 後から行う仕事（`outbox` 表）。失敗したら時間をあけてやり直す。祝日の取り込み |
| `src/import.js` | スプレッドシート → D1 の取り込みと、突き合わせ |
| `src/index.js` | 受け口、管理用の操作（`_admin`）、時間で動く処理 |
| `schema.sql` | D1 の表 |
| `apps-script/` | Google 側の裏方（[README](apps-script/README.md)） |
| `test/` | 元の Apps Script との突き合わせ・通しテスト・画面テスト |

## 置いてある場所

- 本番: Worker `attendance-api` ／ D1 `attendance`
- テスト用: Worker `attendance-api-test` ／ D1 `attendance-test`（`--env test`。LINE は送らず、表は「テスト_」のタブだけを使う）

## 秘密（リポジトリには置かない。`wrangler secret put <名前>`）

| 名前 | 中身 |
|---|---|
| `LINE_TOKEN` | LINE公式アカウントのチャネルアクセストークン（本番だけ）。**トークンを変えたらここも入れ直す** |
| `BACKSTAGE_KEY` | Apps Script の裏方と共有する合言葉（Script Properties の `BACKSTAGE_KEY` と同じ値） |
| `ADMIN_KEY` | 管理用の操作とテスト用の合言葉 |
| `YUI_KEY` | 管理表_結（申し込みページの回答の送り先）と共有する合言葉（管理表の Script Properties の `APPLY_HOOK_KEY` と同じ値） |

## 反映

```sh
export CLOUDFLARE_ACCOUNT_ID=<会社アカウントのID>
wrangler d1 execute attendance --remote --file schema.sql   # 表を足したとき
wrangler deploy                                              # 本番
wrangler deploy --env test                                   # テスト用
```

## データの流れ

- 打刻・予定・修正・ToDo・日報・予約: D1 に書き、スプレッドシートへ写す（D1 の id ＝ シートの行番号）
- スタッフ・設定・会社概要: スプレッドシートを直すと D1 に入る（直したとき＋10分おき）。
  アプリのプロフィール保存だけは D1 → シート
- 予定申請の「承認」列をシートで直すと、D1 にも入る
- 予約ページで選ぶ用件: 設定タブの「予約の用件」行（カンマ区切り。無ければ「結 無料相談」「結 打ち合わせ」「結 最終打ち合わせ」）。
  選んだ用件は、予定名・カレンダー・メール・LINE・予約の表の「用件」列に出る
- 予約ページではオンライン／オフラインも選ぶ（必須。空き枠はどちらも同じ）。予定名は「【オンライン】用件：お名前様」。
  カレンダーの説明・メール・LINE・予約の表の「形式」列にも出る
  - オンライン: 確認メールに Zoom のURLとID・パスコード
  - オフライン: Zoom は書かない。確認メールには設定タブの「オフラインの場所」行の内容（無ければ「場所は追ってご連絡します」）。
    お客様が書いた「ご希望の場所」（任意）は、カレンダーの説明・LINE・予約の表の「希望の場所」列に出る
- 申し込みページ（`yui.html?t=<予約ページの合言葉>`）: 結の初回アンケートと初回打合せの予約を1ページで。空き枠は予約ページと同じ
  - 予約を入れてから（埋まっていたら何も保存しない）、回答を管理表_結のウェブアプリ（`YUI_URL`）へ送る（後から行う仕事 `yui`。届くまでやり直す。順番を守る）
  - 用件は設定タブの「申し込みページの用件」行（無ければ「結 無料相談」）。オンライン（Zoom）だけ
  - 確認メールには Zoom のURLを書かない（管理表がお客様ごとのZoomを作って、別のメールで送る）
  - キャンセル用のURLでキャンセルされたら、管理表にも知らせる（申し込みページ以外の予約は管理表が無視する）
  - お客様へのメール（予約確定・キャンセル）は、ここからは送らず、中身を管理表へ渡して管理表が送り主「結 <wedding@yui.en-products.com>」で送る
    （予約の表の `via` 列が `yui` の予約だけ。`YUI_URL` か `YUI_KEY` が無いときは今までどおりここから送る）
  - `YUI_URL` か `YUI_KEY` が無ければ管理表へは送らない。テスト用の環境からは `test: true`（管理表は確かめるだけで書かない）

## 管理用の操作

`{"fn":"_admin","args":["<ADMIN_KEY>","<操作>",{…}]}` を POST する。

| 操作 | すること |
|---|---|
| `status` | 件数・たまっている仕事・切り替えの状態 |
| `import` | スプレッドシートの全タブを D1 に入れ直す（切り替えのときだけ） |
| `verify` | スプレッドシートと D1 を突き合わせる |
| `config` | スタッフ・設定・会社概要を取り込む |
| `set` | `google`（on で Google 側へ送る）／`line`（live で本当に送る）／`cron`（on で毎日の処理を動かす） |
| `drain` / `retry` | たまっている仕事を片づける／失敗した仕事をやり直す |
| `resync` | D1 の内容でスプレッドシートのタブを書き直す（ずれを直すとき。`{"tables":["plans",…]}`） |
| `holidays` | 祝日を取り込み直す |

## 時間で動く処理

| いつ | すること |
|---|---|
| 毎分 | たまっている仕事の片づけ（10分おきに設定の取り込み） |
| 毎時 | 退勤の打ち忘れの確認 |
| 毎日 8:00（日本時間） | 誕生日のお知らせ、祝日の取り込み、古い記録の掃除 |

## テスト

```sh
ADMIN_KEY=… node test/parity.js <元のCode.gs> <テスト用WorkerのURL>   # 元の Apps Script（Node の中で動かす）と同じ操作で突き合わせる
BACKSTAGE_KEY=… ADMIN_KEY=… node test/e2e.js old 旧.json    # 旧サーバーの応答時間（テスト用タブ）
BACKSTAGE_KEY=… ADMIN_KEY=… node test/e2e.js new 新.json    # 新サーバーの通しテストと応答時間
node test/e2e.js table 旧.json 新.json                       # 新旧の応答時間の表
node test/ui.js <画面のURL> <playwright-core> <chrome>       # 画面テスト（押した瞬間に変わるか、など）
node test/yui-local.mjs                                      # 申し込みページの処理（node:sqlite で。Worker・D1 は使わない）
```

テストは「テスト_」で始まるタブとテスト用の D1 だけを使い、LINE・メールは送らない。
