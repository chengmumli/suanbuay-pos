// แอปคิดต้นทุน: แคชไฟล์ไว้ในเครื่อง เปิดได้แม้ไม่มีเน็ต
// เปลี่ยนเลขเวอร์ชันทุกครั้งที่อัปเดตไฟล์
const CACHE = 'suanbuay-cost-v2';
const ASSETS = ['./', 'index.html', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  // ลบเฉพาะแคชเก่าของแอปนี้ ไม่แตะแคชของ POS
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('suanbuay-cost-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
const timeout = ms => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // ฟอนต์ ฯลฯ โหลดตามปกติ
  const isPage = req.mode === 'navigate' || /\/cost\/(index\.html)?$/.test(url.pathname);
  if (isPage) {
    // มีเน็ตโหลดของใหม่ก่อน (รอไม่เกิน 4 วินาที) ไม่มีเน็ตใช้ของในเครื่อง
    e.respondWith(caches.open(CACHE).then(async cache => {
      try {
        const res = await Promise.race([fetch(req, {cache: 'no-store'}), timeout(4000)]);
        if (res && res.ok) cache.put('index.html', res.clone());
        return res;
      } catch (err) {
        return (await cache.match('index.html')) || (await cache.match('./')) || Response.error();
      }
    }));
    return;
  }
  e.respondWith(caches.open(CACHE).then(async cache => {
    const cached = await cache.match(req, {ignoreSearch: true});
    const fresh = fetch(req).then(res => { if (res && res.ok) cache.put(req, res.clone()); return res; }).catch(() => cached);
    return cached || fresh;
  }));
});
