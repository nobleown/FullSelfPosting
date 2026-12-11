// 설치형 앱(서비스 워커): 화면 파일은 항상 서버 최신본을 먼저 받고(배포 직후 옛 코드가 실행되지 않게),
// 인터넷이 끊겼을 때만 저장해 둔 껍데기를 보여 준다. API·로그인·게시 요청은 건드리지 않는다.
const CACHE = 'ta-shell-v1';
const SHELL = ['/', '/css/app.css', '/js/boot-check.js', '/js/app.js', '/icons/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()).catch(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/m/') || url.pathname.startsWith('/mi/') || url.pathname === '/healthz') return; // 서버 응답 그대로
  if (req.headers.has('range')) return; // 영상 구간 요청
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok && (url.pathname.match(/\.(?:js|css|png|webmanifest)$/) || req.mode === 'navigate')) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req.mode === 'navigate' ? '/' : req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const hit = await caches.match(req.mode === 'navigate' ? '/' : req);
      if (hit) return hit;
      throw err;
    }
  })());
});
