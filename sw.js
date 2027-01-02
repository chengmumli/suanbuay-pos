// แคชไฟล์แอปไว้ในเครื่อง ให้เปิดได้แม้ไม่มีเน็ต
// เปลี่ยนเลขเวอร์ชันทุกครั้งที่อัปเดตไฟล์
const CACHE = 'suanbuay-pos-v30';
const ASSETS = ['./', 'index.html', 'qrcode.js', 'sync.js', 'shop.js', 'sync-config.js', 'manifest.webmanifest',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
  // รูปชุดเช่า
  ...["A01", "A02", "A03", "A04", "A05", "A06", "A07", "A08", "C01", "C02", "C03", "C04", "C05", "C06", "C07", "F01", "F02", "F03", "F04", "F05", "F06", "H01", "H02", "H03", "H04", "H05", "H06", "H07", "H08", "H09", "H10", "H11", "H12", "H13", "H14", "H15", "K01", "K02", "K03", "K04", "K05", "K06", "K07", "K08", "M01", "M02", "M03", "M04", "W01", "W02", "W03", "W04", "W05", "W06", "W07", "W08", "W09"].map(c => 'img/rent/' + c + '.jpg')];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(u => new Request(u, {cache: 'reload'})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('suanbuay-pos-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // หน้าเมนูลูกค้า (menu/) ไม่ใช่ตัวแอป POS: ให้โหลดจากเน็ตตามปกติ
  if (url.origin === location.origin && url.pathname.includes('/menu/')) return;
  // แอปคิดต้นทุน (cost/) เป็นอีกแอป มีตัวแคชของตัวเอง ห้าม POS แคชทับ
  if (url.origin === location.origin && url.pathname.includes('/cost/')) return;
  // ระบบออนไลน์ (Supabase): ต้องได้ข้อมูลสดจากเน็ตเสมอ ห้ามใช้ของในแคช
  if (url.hostname.endsWith('.supabase.co') || url.pathname.includes('/rest/v1/') || url.pathname.includes('/auth/v1/')) return;
  // ค่าตั้งและโค้ดระบบออนไลน์: ต้องเป็นรุ่นเดียวกับหน้าแอป โหลดใหม่ก่อน (รอไม่เกิน 3 วินาที) ไม่มีเน็ตใช้ของในเครื่อง
  if (url.origin === location.origin && /\/(sync|sync-config|shop)\.js$/.test(url.pathname)) {
    const name = url.pathname.split('/').pop();
    e.respondWith(caches.open(CACHE).then(async cache => {
      try {
        const res = await Promise.race([fetch(req, {cache: 'no-store'}), timeout(3000)]);
        if (res && res.ok) cache.put(name, res.clone());
        return res;
      } catch (err) {
        return (await cache.match(name)) || Response.error();
      }
    }));
    return;
  }
  const isPage = req.mode === 'navigate' || (url.origin === location.origin && /\/(index\.html)?$/.test(url.pathname));
  if (isPage) {
    // หน้าแอป: มีเน็ตโหลดของใหม่ก่อน (รอไม่เกิน 4 วินาที) ไม่มีเน็ตใช้ของในเครื่อง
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
  // ไฟล์อื่น: ใช้ของในเครื่องก่อน แล้วโหลดของใหม่เก็บไว้
  e.respondWith(caches.open(CACHE).then(async cache => {
    const cached = await cache.match(req, {ignoreSearch: true});
    const fresh = fetch(req).then(res => {
      if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
      return res;
    }).catch(() => cached);
    return cached || fresh;
  }));
});
