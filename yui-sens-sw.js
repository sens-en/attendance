// Sensツール（経費入力・動画を送信・証書を送信）：ページを端末に置いておき、次からすぐ開く。データは入れない（ページの形だけ）
// 登録する範囲（scope）は1ページずつ。ほかのページには関わらない
const PAGE = new URL(self.registration.scope).pathname, NAME = 'yui-sens:' + PAGE;
const get = () => fetch(PAGE, { cache: 'no-cache', credentials: 'omit' }).then(r => { if (!r.ok || r.redirected) throw new Error('http ' + r.status); return r; });
async function renew(tell) {
  const c = await caches.open(NAME), old = await c.match(PAGE), now = await get(), text = await now.clone().text();
  if (old && await old.text() === text) return;
  await c.put(PAGE, now);
  if (old && tell) for (const w of await self.clients.matchAll({ type: 'window' })) if (new URL(w.url).pathname === PAGE) w.postMessage('yui-new');
}
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(renew()); });
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate' || e.request.method !== 'GET' || new URL(e.request.url).pathname !== PAGE) return;
  const hit = caches.open(NAME).then(c => c.match(PAGE));
  e.respondWith(hit.then(r => r || fetch(e.request)));
  e.waitUntil(hit.then(() => renew(true)).catch(() => {}));
});
