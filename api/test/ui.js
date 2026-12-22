// 画面（index.html / book.html）を本物のブラウザで動かして確かめる。相手はテスト用の Worker（テスト用のデータ）。
// 確かめること: ボタンを押した瞬間に画面が変わる / 送れなかったときは元に戻って知らせる / 起動時に前回の内容がすぐ出る /
//               家族の専用URL / 予約ページ（用件とオンライン／オフラインを選ぶ・メール必須・電話任意）とキャンセル
// 使い方: node test/ui.js <画面を置いたURL（例 http://localhost:8765/）> <playwright-core の場所> <chrome の実行ファイル> [本当にメールを送る宛先]
//   先に test/e2e.js new を流しておくこと（テスト用のデータが入る）。ADMIN_KEY は、本当にメールを送るときだけ使う。
const [base, pwPath, chromePath, realMailTo] = process.argv.slice(2);
const { chromium } = require(pwPath);
const path = require('path');
const FAM = 'e2e-family-key-0123456789ab', TOKEN = 'e2etoken12345678';
const results = [];
const ok = (label, cond, extra) => { results.push(!!cond); console.log(cond ? '✓' : '✗', label, extra == null ? '' : '（' + extra + '）'); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch({ executablePath: chromePath });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // API の返事をわざと遅らせる（回線が遅いときでも、押した瞬間に画面が変わることを確かめるため）
  let delay = 0, apiCalls = [];
  await page.route(/workers\.dev/, async route => {
    const body = route.request().postData() || '';
    let fn = ''; try { fn = JSON.parse(body).fn; } catch (e) {}
    apiCalls.push(fn);
    if (delay) await sleep(delay);
    await route.continue().catch(() => {});
  });
  const text = sel => page.locator(sel).innerText();
  /** ボタンを押してから、画面が望みの状態になるまでの時間（ミリ秒）をブラウザの中で測る */
  const timeUntil = (clickSel, cond) => page.evaluate(([clickSel, cond]) => new Promise(res => {
    const t0 = performance.now(), test = new Function('return ' + cond);
    document.querySelector(clickSel).click();
    const tick = () => { if (test()) res(Math.round(performance.now() - t0)); else if (performance.now() - t0 > 8000) res(-1); else setTimeout(tick, 1); };
    tick();
  }), [clickSel, cond]);

  // ---- ログイン ----
  await page.goto(base + 'index.html');
  await page.waitForFunction(() => document.querySelectorAll('#name option').length >= 3);
  const names = await page.locator('#name option').allInnerTexts();
  ok('ログイン画面に名前が出る（家族は出ない）', names.includes('テスト太郎') && !names.includes('テスト家族'), names.join('・'));
  await page.selectOption('#name', 'テスト太郎');
  await page.fill('#pin', '0000');
  await page.click('#loginView button');
  await page.waitForSelector('#msg.err');
  ok('PINが違うと入れない', /名前かPINが違います/.test(await text('#msg')));
  await page.fill('#pin', '7002');
  await page.click('#loginView button');
  await page.waitForSelector('#appView:not(.hidden)');
  await page.waitForFunction(() => document.querySelector('#status').textContent !== '-');
  ok('ログインできる', true, '状態: ' + await text('#status'));

  // ---- 打刻: 押した瞬間に変わる（返事を1.5秒遅らせても） ----
  if ((await text('#status')) !== '退勤済み' && (await text('#status')) !== '未出勤') throw new Error('テスト用データの状態が想定と違います: ' + await text('#status'));
  await page.setInputFiles('#photo', path.join(__dirname, '..', '..', 'icon-192.png'));
  await page.waitForSelector('#preview:not(.hidden)');
  delay = 1500;
  let ms = await timeUntil('#buttons button.b-出勤', `document.querySelector('#status').textContent === '勤務中'`);
  ok('出勤: 押した瞬間に「勤務中」になる', ms >= 0 && ms < 200, ms + ' ミリ秒（サーバーの返事は 1.5 秒遅らせている）');
  ok('出勤: すぐ「出勤しました」と出る', /出勤しました/.test(await text('#msg')));
  await page.waitForFunction(() => !document.querySelector('#buttons button').disabled, null, { timeout: 15000 });
  ok('出勤: サーバーの返事のあとも「勤務中」のまま', (await text('#status')) === '勤務中', await text('#hist'));
  // 送れなかったとき（圏外）
  delay = 0;
  await ctx.setOffline(true);
  ms = await timeUntil('#buttons button.b-休憩開始', `document.querySelector('#status').textContent === '休憩中'`);
  await page.waitForSelector('#msg.err', { timeout: 10000 });
  ok('圏外: いったん「休憩中」になり、送れないと元の「勤務中」に戻って知らせる', (await text('#status')) === '勤務中' && /記録できませんでした/.test(await text('#msg')), await text('#msg'));
  await ctx.setOffline(false);
  ms = await timeUntil('#buttons button.b-休憩開始', `document.querySelector('#status').textContent === '休憩中'`);
  await page.waitForFunction(() => !document.querySelector('#buttons button').disabled);
  ok('休憩開始', (await text('#status')) === '休憩中', ms + ' ミリ秒');
  await page.click('#buttons button.b-休憩終了');
  await page.waitForFunction(() => document.querySelector('#status').textContent === '勤務中' && !document.querySelector('#buttons button').disabled);
  await page.fill('#report', '画面テストのひとこと');
  await page.click('#buttons button.b-退勤');   // 1回目は確認
  ok('退勤は2回押して確定', (await text('#status')) === '勤務中' && /もう一度/.test(await text('#buttons button.b-退勤')));
  ms = await timeUntil('#buttons button.b-退勤', `document.querySelector('#status').textContent === '退勤済み'`);
  await page.waitForFunction(() => !document.querySelector('#buttons button').disabled);
  ok('退勤: 押した瞬間に「退勤済み」', ms >= 0 && ms < 200 && (await text('#status')) === '退勤済み', ms + ' ミリ秒');

  // ---- カレンダー ----
  delay = 1500;
  await page.click('.tabs button[data-tab="plan"]');
  await page.waitForSelector('#grid .day');
  ok('カレンダー: 覚えていた今月の予定がすぐ出る', (await page.locator('#grid .chip').count()) > 10, (await page.locator('#grid .chip').count()) + ' 件のチップ');
  await page.waitForFunction(() => document.querySelector('#pkind'));
  await page.selectOption('#pkind', 'その他');
  await page.fill('#pmemo', '画面テストの予定');
  const before = await page.locator('#detail .ent').count();
  ms = await timeUntil('#detail button.sub', `document.querySelectorAll('#detail .ent').length === ${before + 1}`);
  ok('予定の登録: 押した瞬間に一覧に出る', ms >= 0 && ms < 200, ms + ' ミリ秒');
  ok('予定の登録: 送っている間は修正・削除ボタンがない', (await page.locator('#detail .ent', { hasText: '画面テストの予定' }).locator('button').count()) === 0);
  await page.waitForFunction(() => [...document.querySelectorAll('#detail .ent')].some(e => /画面テストの予定/.test(e.textContent) && e.querySelector('button')), null, { timeout: 15000 });
  ok('予定の登録: サーバーの返事のあと、修正・削除ができる', true);
  delay = 0;
  // 修正
  await page.locator('#detail .ent', { hasText: '画面テストの予定' }).locator('button', { hasText: '修正' }).click();
  await page.fill('#pmemo', '画面テストの予定（修正）');
  await page.locator('#detail button.sub', { hasText: '修正する' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('#detail .ent')].some(e => /（修正）/.test(e.textContent) && e.querySelector('button')));
  ok('予定の修正', true);
  // 削除（2回押す）
  const del = page.locator('#detail .ent', { hasText: '画面テストの予定' }).locator('button.ng');
  await del.click(); await del.click();
  ok('予定の削除: 押した瞬間に消える', (await page.locator('#detail .ent', { hasText: '画面テストの予定' }).count()) === 0);
  await sleep(1200);
  ok('予定の削除: サーバーの返事のあとも消えたまま', (await page.locator('#detail .ent', { hasText: '画面テストの予定' }).count()) === 0);
  // サーバーが断る内容は、送る前に知らせる
  await page.selectOption('#pkind', '打ち合わせ');
  await page.fill('#pmemo', '');
  await page.click('#detail button.sub');
  ok('予定: 内容が空の打ち合わせは、送る前に知らせる', /内容を入れてください/.test(await text('#msg')));

  // ---- ToDo・日報 ----
  await page.click('.tabs button[data-tab="todo"]');
  await page.waitForSelector('#todoList li');
  delay = 1500;
  await page.fill('#tdText', '画面テストのToDo');
  const addBtn = '#tab-todo .card:first-child button.sub';
  ms = await timeUntil(addBtn, `[...document.querySelectorAll('#todoList li')].some(e => /画面テストのToDo/.test(e.textContent))`);
  ok('ToDoの追加: 押した瞬間に一覧に出る', ms >= 0 && ms < 200, ms + ' ミリ秒');
  await page.waitForFunction(() => { const li = [...document.querySelectorAll('#todoList li')].find(e => /画面テストのToDo/.test(e.textContent)); return li && !li.querySelector('input').disabled; }, null, { timeout: 15000 });
  delay = 0;
  await page.locator('#todoList li', { hasText: '画面テストのToDo' }).locator('input[type=checkbox]').click();   // 押すと一覧から消えるので check() ではなく click()
  ok('ToDoの完了: 押した瞬間に未完了の一覧から消える', (await page.locator('#todoList li', { hasText: '画面テストのToDo' }).count()) === 0);
  await sleep(800);
  await page.click('#tdDone');
  ok('ToDoの完了: 完了の一覧に入っている', (await page.locator('#todoList li', { hasText: '画面テストのToDo' }).count()) === 1);
  const tdel = page.locator('#todoList li', { hasText: '画面テストのToDo' }).locator('button.ng');
  await tdel.click(); await tdel.click();
  ok('ToDoの削除: 押した瞬間に消える', (await page.locator('#todoList li', { hasText: '画面テストのToDo' }).count()) === 0);
  await sleep(800);
  await page.click('#tdOpen');
  // 日報
  await page.fill('#rpDone', '画面テストでやったこと');
  await page.fill('#rpNext', '画面テストの明日');
  delay = 1500;
  ms = await timeUntil('#tab-todo .card:nth-child(2) button.sub', `/保存済み/.test(document.querySelector('#rpSaved').textContent) && /日報を保存しました/.test(document.querySelector('#msg').textContent)`);
  ok('日報の保存: 押した瞬間に「保存しました」', ms >= 0 && ms < 200, ms + ' ミリ秒');
  await page.fill('#rpMemo', '返事を待つ間に書き足したメモ');
  await page.waitForFunction(() => /画面テストでやったこと/.test(document.querySelector('#rpList').textContent), null, { timeout: 15000 });
  ok('日報の保存: 返事が来ても、書き足した内容は消えない', (await page.inputValue('#rpMemo')) === '返事を待つ間に書き足したメモ');
  delay = 0;

  // ---- マイページ ----
  await page.click('.tabs button[data-tab="month"]');
  await page.waitForFunction(() => document.querySelector('#mdays').textContent !== '-' && document.querySelectorAll('#company li').length > 0);
  ok('マイページ: 出勤日数・会社概要・名簿が出る', (await page.locator('#roster li').count()) === 3, await text('#mdays') + ' / ' + await text('#mhours'));
  await page.fill('#pfTel', '090-0000-7777');
  await page.locator('#tab-month button.sub', { hasText: '保存する' }).click();
  ok('プロフィールの保存: すぐ「保存しました」', /保存しました/.test(await text('#msg')));
  await page.waitForFunction(() => /090-0000-7777/.test(document.querySelector('#roster').textContent));
  ok('プロフィールの保存: 名簿に反映', true);

  // ---- 起動時: 前回の内容がすぐ出る（サーバーの返事を3秒遅らせる） ----
  delay = 3000; apiCalls = [];
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(300);
  ok('起動: 返事を待たずに、前回の状態が出ている', (await page.locator('#appView:not(.hidden)').count()) === 1 && (await text('#status')) === '退勤済み', await text('#status'));
  await page.click('.tabs button[data-tab="plan"]');
  await sleep(200);
  ok('起動: カレンダーも前回の内容がすぐ出る', (await page.locator('#grid .chip').count()) > 10);
  await page.click('.tabs button[data-tab="todo"]');
  await sleep(200);
  ok('起動: ToDo・日報も前回の内容がすぐ出る', (await page.locator('#todoList li').count()) >= 1 && (await page.inputValue('#rpDone')) === '画面テストでやったこと');
  await page.click('.tabs button[data-tab="month"]');
  await sleep(200);
  ok('起動: マイページも前回の内容がすぐ出る', (await text('#mdays')) !== '-' && (await page.locator('#company li').count()) > 0);
  delay = 0;
  await sleep(3500);
  // 元に戻す（プロフィール）
  await page.fill('#pfTel', '090-0000-0009');
  await page.locator('#tab-month button.sub', { hasText: '保存する' }).click();
  await sleep(800);
  // ログアウトすると、覚えていた内容も消える
  await page.click('#logout');
  await page.waitForSelector('#loginView:not(.hidden)');
  ok('ログアウト: 端末に覚えていた内容を消す', await page.evaluate(() => !localStorage.getItem('attendance-cache') && !localStorage.getItem('attendance-me')));

  // ---- 管理者 ----
  await page.waitForFunction(() => document.querySelectorAll('#name option').length >= 3);
  await page.selectOption('#name', 'テスト管理'); await page.fill('#pin', '7001'); await page.click('#loginView button');
  await page.waitForSelector('#nowCard:not(.hidden)');
  ok('管理者: いまの勤務状況が出る', (await page.locator('#nowList li').count()) === 3);
  await page.click('#logout');

  // ---- 家族の専用URL ----
  const fctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  const fam = await fctx.newPage();
  fam.on('pageerror', e => errors.push('family: ' + e.message));
  await fam.goto(base + 'index.html?k=' + FAM);
  await fam.waitForSelector('#appView:not(.hidden)');
  await fam.waitForSelector('#grid .day');
  const tabs = await fam.locator('.tabs button:not(.hidden)').allInnerTexts();
  ok('家族の専用URL: PINなしで入れて、カレンダーだけ出る', tabs.length === 1 && tabs[0] === 'カレンダー', tabs.join('・'));
  const kinds = await fam.locator('#pkind option').allInnerTexts();
  ok('家族: 入れられるのは「予定・日勤・子供」だけ', kinds.join('・') === '予定・日勤・子供', kinds.join('・'));
  await fam.goto(base + 'index.html?k=' + 'x'.repeat(24));
  await fam.waitForSelector('#msg.err');
  ok('家族の専用URL: 合言葉が違うと入れない', /URLが正しくありません/.test(await fam.locator('#msg').innerText()));
  await fctx.close();

  // ---- 予約ページ ----
  const bctx = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  const book = await bctx.newPage();
  book.on('pageerror', e => errors.push('book: ' + e.message));
  if (realMailTo) {
    // この予約だけ、確認メールを本当に送る（テスト用の合言葉つき）
    await book.route(/workers\.dev/, route => route.continue({ headers: Object.assign({}, route.request().headers(), { 'x-test-key': process.env.ADMIN_KEY, 'x-test-mail': 'real' }) }));
  }
  await book.goto(base + 'book.html?t=bad');
  await book.waitForSelector('#msg.err');
  ok('予約ページ: 合言葉が違うURLは使えない', /このURLは使えません/.test(await book.locator('#msg').innerText()));
  await book.goto(base + 'book.html?t=' + TOKEN);
  await book.waitForSelector('.slot');
  ok('予約ページ: 空いている時間が出る', true, (await book.locator('.slot').count()) + ' 枠');
  await book.locator('.slot').last().click();
  ok('予約ページ: 連絡先が「メール（必須）」と「電話（任意）」に分かれている', (await book.locator('#email').count()) === 1 && (await book.locator('#phone').count()) === 1 && (await book.locator('#contact').count()) === 0);
  const purposes = await book.locator('#purposes input[name="purpose"]').evaluateAll(xs => xs.map(x => x.value));
  ok('予約ページ: 用件が3つ出る', purposes.join('/') === '結 無料相談/結 打ち合わせ/結 最終打ち合わせ', purposes.join('／'));
  await book.fill('#guest', 'テスト（新サーバーの確認・対応不要）');
  await book.click('#send');
  ok('予約ページ: 用件を選ばないと予約できない', /ご用件を選んでください/.test(await book.locator('#msg').innerText()));
  await book.locator('.purpose', { hasText: '結 最終打ち合わせ' }).click();
  ok('予約ページ: 用件を選べる', (await book.locator('input[name="purpose"]:checked').inputValue()) === '結 最終打ち合わせ');
  await book.click('#send');
  // オンライン／オフライン（必須）。「ご希望の場所」はオフラインを選んだときだけ出る
  const meets = await book.locator('#meets input[name="meet"]').evaluateAll(xs => xs.map(x => x.value));
  ok('予約ページ: オンライン／オフラインの選択肢が出る', meets.join('/') === 'オンライン/オフライン', (await book.locator('#meets').innerText()).split('\n').join('／'));
  ok('予約ページ: オンライン／オフラインを選ばないと予約できない', /オンラインかオフラインかを選んでください/.test(await book.locator('#msg').innerText()));
  ok('予約ページ: 選ぶ前は「ご希望の場所」が出ない', !(await book.locator('#place').isVisible()));
  await book.locator('#meets .purpose', { hasText: 'オンライン' }).click();
  ok('予約ページ: オンラインでは「ご希望の場所」が出ず、メールの案内は Zoom', !(await book.locator('#place').isVisible()) && /ZoomのURL/.test(await book.locator('#mailHint').innerText()));
  await book.locator('#meets .purpose', { hasText: 'オフライン' }).click();
  ok('予約ページ: オフラインでは「ご希望の場所」が出て、メールの案内は場所', (await book.locator('#place').isVisible()) && /場所のご案内/.test(await book.locator('#mailHint').innerText()) && !/Zoom/.test(await book.locator('#mailHint').innerText()));
  await book.fill('#place', '岡山駅の近く（自動テスト）');
  await book.click('#send');
  ok('予約ページ: メールなしでは予約できない', /メールアドレスを入れてください/.test(await book.locator('#msg').innerText()));
  await book.fill('#email', 'aaa');
  await book.click('#send');
  ok('予約ページ: メールの形がおかしいと予約できない', /形が正しくありません/.test(await book.locator('#msg').innerText()));
  await book.fill('#email', realMailTo || 'guest@example.com');
  await book.fill('#phone', '090-0000-0000');
  await book.fill('#note', '新しい記録サーバーの確認用の予約です（自動テスト）。すぐキャンセルします。');
  await book.click('#send');
  await book.waitForSelector('#done:not(.hidden)');
  const done = await book.locator('#done').innerText();
  ok('予約ページ: 予約が確定し、用件・オフライン・確認メールの案内が出る', /予約が確定しました/.test(done) && /結 最終打ち合わせ（オフライン）/.test(done) && /確認メールを/.test(done) && /場所のご案内/.test(done) && !/Zoom/.test(done), done.split('\n').slice(0, 3).join(' '));
  const cancelUrl = await book.locator('#done input').inputValue();
  ok('予約ページ: キャンセル用URLが出る', /book\.html\?t=.+&c=[0-9a-f]{16}$/.test(cancelUrl));
  await book.goto(base + 'book.html' + cancelUrl.slice(cancelUrl.indexOf('?')));
  await book.waitForSelector('#cbtn');
  const cbox = await book.locator('#cancelBox').innerText();
  ok('キャンセル用URL: 予約の内容（お名前・用件・オフライン）が出る', /テスト（新サーバーの確認・対応不要） 様のご予約/.test(cbox) && /結 最終打ち合わせ（オフライン）/.test(cbox));
  await book.click('#cbtn'); await book.click('#cbtn');
  await book.waitForFunction(() => /キャンセルしました/.test(document.querySelector('#cancelBox').textContent));
  ok('キャンセル用URL: キャンセルできる', true);
  await book.reload();
  await book.waitForFunction(() => /キャンセル済み/.test(document.querySelector('#cancelBox').textContent));
  ok('キャンセル用URL: もう一度開くと「キャンセル済み」', true);
  await bctx.close();

  ok('画面でエラーが起きていない', errors.length === 0, errors.join(' / ') || 'なし');
  await browser.close();
  const bad = results.filter(x => !x).length;
  console.log('\n' + results.length + ' 項目中 ' + bad + ' 件が不合格');
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('中断:', e.message); process.exit(1); });
