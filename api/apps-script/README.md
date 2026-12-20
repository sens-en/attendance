# Apps Script（Google 側の裏方）

記録の正は Cloudflare（Workers + D1）。この Apps Script は Google 側の仕事だけを受け持つ。

- Google カレンダーへの予定反映（片山さんは10分前ポップアップ、スタッフは Gmail をゲストに）
- 開始前写真のドライブ保存
- メール送信（予約の確認・キャンセル、却下・打ち忘れの連絡）
- スプレッドシートへの写し（片山さんが今までどおり表で見られるように）

Apps Script に貼る `Code.gs` は、元の Code.gs に `backstage.part.gs` と数か所の変更を足したもの。
元の Code.gs とできあがった `Code.gs` は、会社の情報が入っているのでこのリポジトリには置かない（`.gitignore` 済み）。
作り方: `node build.js <元のCode.gs> backstage.part.gs Code.gs`

## 反映のしかた（URL を変えないこと）

1. スプレッドシート「出退勤管理」を開き、メニュー「拡張機能 > Apps Script」
2. エディタの `Code.gs` の中身を、上で作った `Code.gs` で**全部**置き換えて保存
3. 右上「デプロイ > デプロイを管理」→ いまのウェブアプリ（URL が `AKfycbxRML…/exec` のもの）の鉛筆ボタン
   → バージョン「新バージョン」→「デプロイ」
   （「新しいデプロイ」ではなく、**いまのデプロイを編集**する。URL が変わると画面から届かなくなる）

Script Properties を手で入れる必要はない。合言葉は、設定シートの「裏方の合言葉」行から最初の1回だけ
自動で Script Properties（`BACKSTAGE_KEY`）に移り、シートからは消える。

## Script Properties

| 名前 | 中身 |
|---|---|
| `BACKSTAGE_KEY` | 裏方の合言葉（Cloudflare 側の secret と同じ値）。コードやシートには置かない |
| `MODE` | 空 = 今までどおり ／ `maint` = 切り替え作業中 ／ `proxy` = 切り替え後（古い画面の操作を新サーバーに渡す） |
| `WORKER_URL` | 新サーバーのURL（入れなければコードの中の既定値） |

## 受け口

`{"fn":"backstage","key":"合言葉","test":false,"ops":[{"id":"...","op":"rows",...}]}` を POST する。
`test:true` のときは「テスト_」で始まるタブだけを使い、LINE・メールは送らない。

| op | すること |
|---|---|
| `ping` | 動作確認 |
| `dump` | タブの中身をそのまま返す（移行・設定の取り込み） |
| `setMode` | `MODE` を切り替える |
| `rows` | 指定の行にそのまま書く |
| `tab` | タブの2行目から下を丸ごと書き直す |
| `plan` | 予定1件を表に書き、カレンダーに反映する |
| `staffProfile` | プロフィールをスタッフ表に書く |
| `resyncAlarms` | これからの予定の通知を付け直す |
| `photo` | 開始前写真をドライブに保存する |
| `mail` | メールを送る（`html` があれば HTMLメール。`body` はテキスト版として一緒に送る） |
| `testSetup` / `testTeardown` | テスト用のタブを作る／消す |
