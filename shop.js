/* ซิงก์ทั้งร้าน (ขั้นที่ 2): สินค้า รูป หมวด สต๊อก ยอดขาย การเช่า ตรงกันทุกเครื่อง
   หลักการ
   - ทุกเครื่องขายจากข้อมูลในเครื่องเสมอ (S) ไม่มีเน็ตก็ขายได้ การแก้ไขเข้าคิว แล้วส่งเมื่อมีเน็ต
   - ทุกครั้งที่ save() ระบบเทียบ S กับ "ภาพล่าสุดที่ส่งแล้ว" ใน S.sync แล้วสร้างรายการแก้ไขเอง หน้าอื่นไม่ต้องเรียกเพิ่ม
   - สต๊อกส่งเป็นจำนวนที่เปลี่ยน (+/−) ไม่ใช่ยอดคงเหลือ สองเครื่องขายพร้อมกันจึงหักครบ
   - S.sync อยู่ใน S เพื่อบันทึกพร้อมกันในครั้งเดียว ถ้าแอปถูกปิดกลางทาง คิวกับข้อมูลจะไม่คลาดกัน
   S.sync = {dev, no, cur: ลำดับล่าสุดที่ดึง, p/k/c: ภาพล่าสุดของสินค้า/สต๊อก/หมวด, out: คิวรอส่ง, cut: ยอดก่อนเวลานี้ดูจากระบบ, start: กำลังเป็นเครื่องตั้งต้น, menu: ต้องอัปเดตเมนูลูกค้า, old: มีสำเนาก่อนเชื่อม, v: รุ่นของช่องข้อมูลที่ดึงแล้ว}
   sale.q / rental.q = เข้าคิวหรืออยู่บนระบบแล้ว
   ถ้ายังไม่ได้เริ่มซิงก์ (ไม่มี S.sync) ไฟล์นี้ไม่แตะข้อมูลใดๆ
   ฐานข้อมูล: supabase/004-shop-sync.sql */
window.Shop = (() => {
  const DAY = 864e5, KEEP_DAYS = 31, MIN_DAYS = 7;
  const PF = ['cat', 'name', 'price', 'deposit', 'code', 'img', 'o', 'fav'], CF = ['name', 'color', 'rent', 'o', 'shop', 'shopName'];
  let info = null, noSql = false, err = '', n = 0, plan = null, working = '', dirtyView = false, hist = {}, fullCopy = null;

  const rpc = (fn, body, timeout) => Sync.call('/rest/v1/rpc/' + fn, {method: 'POST', body, timeout});
  const joined = () => !!S.sync;
  const dayStart = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() };
  const bare = x => { const {q, id, ...d} = x; return d };

  /* ---------- หาว่าอะไรเปลี่ยนในเครื่องนี้ ---------- */
  function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) } return (h >>> 0).toString(36) + s.length }
  const seenImg = {};   // จำรูปที่คำนวณแล้ว จะได้ไม่คำนวณใหม่ทุกครั้งที่ขาย
  function imgKey(p) {
    const s = p.img || ''; if (!s.startsWith('data:')) return s;
    const m = seenImg[p.id]; if (m && m.s === s) return m.h;
    const h = '#' + hash(s); seenImg[p.id] = {s, h}; return h;
  }
  const prodView = p => ({cat: p.cat, name: p.name, price: Number(p.price) || 0, deposit: Number(p.deposit) || 0, code: p.code || '', img: imgKey(p), o: p.o, fav: p.fav ? 1 : ''});
  const catView = c => ({name: c.name, color: c.color, rent: !!c.rent, o: c.o, shop: c.shop || '', shopName: c.shopName || ''});
  const stockOf = p => Number(p.stock) || 0;
  // คืนเฉพาะช่องที่เปลี่ยน (รูปใส่ '@' แล้วค่อยหยิบรูปจริงตอนส่ง คิวจะได้ไม่กินที่)
  function diff(fields, now, was) {
    let d = null;
    // ช่องที่เพิ่งเพิ่มในรุ่นใหม่และยังว่าง ไม่นับว่าแก้ จะได้ไม่ไปลบค่าที่เครื่องอื่นตั้งไว้
    fields.forEach(k => { if (!was || was[k] !== now[k] && !(was[k] === undefined && now[k] === '')) (d = d || {})[k] = k === 'img' && now[k][0] === '#' ? '@' : now[k] });
    return d;
  }
  function capture() {
    const y = S.sync; if (!y || !Array.isArray(S.products)) return false;
    const ops = [], add = o => { ops.push({id: uid() + uid() + uid(), ...o}); return ops[ops.length - 1] };
    const stock = {}; let host = null;
    if (S.cats && S.cats.length) {
      const live = new Set();
      S.cats.forEach((c, i) => { c.o = i; live.add(c.id); const v = catView(c), d = diff(CF, v, y.c[c.id]); if (d) { add({k: 'cat', i: c.id, d}); y.c[c.id] = v } });
      Object.keys(y.c).forEach(id => { if (!live.has(id)) { add({k: 'cat', i: id, del: true}); delete y.c[id] } });
    }
    const live = new Set(); let top = S.products.reduce((a, p) => Math.max(a, typeof p.o === 'number' ? p.o : -1), -1);
    S.products.forEach(p => {
      if (typeof p.o !== 'number') p.o = ++top;
      live.add(p.id);
      const v = prodView(p), d = diff(PF, v, y.p[p.id]); if (d) { add({k: 'product', i: p.id, d}); y.p[p.id] = v }
      const by = stockOf(p) - (y.k[p.id] || 0); if (by) stock[p.id] = by;
      y.k[p.id] = stockOf(p);
    });
    Object.keys(y.p).forEach(id => { if (!live.has(id)) { add({k: 'product', i: id, del: true}); delete y.p[id]; delete y.k[id] } });
    if (ops.length) y.menu = true;
    (S.sales || []).forEach(s => { if (!s.q) { s.q = 1; host = add({k: 'sale', i: s.id}) } });
    (S.rentals || []).forEach(r => {
      if (r.q === r.status) return;
      if (r.q) host = add({k: 'rental', i: r.id, d: {status: r.status, returnTime: r.returnTime, deduct: r.deduct, refundMethod: r.refundMethod}});
      else host = add(r.status === 'returned' ? {k: 'rental', i: r.id} : {k: 'rental', i: r.id, d: bare(r)});
      r.q = r.status;
    });
    // สต๊อกไปพร้อมบิลหรือการคืนชุดที่ทำให้เปลี่ยน ถ้าคืนชุดซ้ำสองเครื่อง ระบบจะข้ามทั้งคู่
    if (Object.keys(stock).length) (host || add({})).s = stock;
    if (!ops.length) return false;
    y.out.push(...ops); return true;
  }
  // เติมข้อมูลเต็มให้รายการในคิวก่อนส่ง
  function fill(op) {
    if (!op.k || op.del) return op;
    if (!op.d) { const x = (op.k === 'sale' ? S.sales : S.rentals).find(v => v.id === op.i); return {...op, d: x ? bare(x) : {}} }
    if (op.d.img !== '@') return op;
    const p = S.products.find(v => v.id === op.i), d = {...op.d};
    if (p) d.img = p.img || ''; else delete d.img;
    return {...op, d};
  }

  /* ---------- ส่ง ---------- */
  async function push() {
    const y = S.sync;
    while (y.out.length) {
      const ops = []; let size = 0;
      for (const op of y.out) { const f = fill(op), len = JSON.stringify(f).length; if (ops.length && (size + len > 250e3 || ops.length >= 100)) break; ops.push(f); size += len }
      const r = await rpc('shop_push', {p_dev: y.dev, p_ops: ops}, 45000);
      if (r !== 'ok') { const e = new Error('ระบบยังไม่พร้อมรับข้อมูล'); e.status = 409; throw e }
      const sent = new Set(ops.map(o => o.id));
      y.out = y.out.filter(o => !sent.has(o.id)); save();
      if (y.start && view === 'set') paint(true);
    }
  }

  /* ---------- ดึง ---------- */
  async function fetchRows(cur) {
    const all = [];
    for (;;) {
      const rows = await Sync.call(`/rest/v1/shop_docs?seq=gt.${cur}&order=seq.asc&limit=200&select=kind,id,data,deleted,t,seq`, {timeout: 45000});
      if (!Array.isArray(rows) || !rows.length) return {rows: all, cur};
      all.push(...rows); cur = rows[rows.length - 1].seq;
      if (rows.length < 200) return {rows: all, cur};
    }
  }
  // มีหน้าต่างคิดเงิน/แก้สินค้าเปิดอยู่: รอปิดก่อน ราคาบนจอจะได้ไม่เปลี่ยนระหว่างรับเงิน (หน้าใบเสร็จไม่ต้องรอ)
  const sheetOpen = () => !!$('#layer').innerHTML && !$('#rcpt');
  async function pull() {
    if (sheetOpen()) return;
    // เครื่องที่เพิ่งอัปเดตจากรุ่นก่อนมีร้านค้า: ดึงหมวดใหม่ครั้งเดียว เผื่อเครื่องอื่นจัดร้านไว้ก่อนแล้ว
    if (!(S.sync.v >= 2)) {
      const cats = await Sync.call('/rest/v1/shop_docs?kind=eq.cat&select=kind,id,data,deleted,t,seq');
      if (sheetOpen()) return;
      ingest(cats || []); S.sync.v = 2; save(); dirtyView = true;
    }
    // เครื่องที่เพิ่งอัปเดตจากรุ่นก่อนมีรายการโปรด: ดึงสินค้าที่เครื่องอื่นติดดาวไว้แล้วครั้งเดียว
    if (!(S.sync.v >= 3)) {
      const favs = await Sync.call('/rest/v1/shop_docs?kind=eq.product&data->>fav=eq.1&select=kind,id,data,deleted,t,seq');
      if (sheetOpen()) return;
      ingest(favs || []); S.sync.v = 3; save(); dirtyView = true;
    }
    // เครื่องที่เพิ่งอัปเดตจากรุ่นก่อนมีแก้ไขบิล: ดึงบิลที่เครื่องอื่นแก้ไว้แล้วครั้งเดียว
    if (!(S.sync.v >= 4)) {
      const eds = await Sync.call('/rest/v1/shop_docs?kind=eq.sale&data->>ed=not.is.null&select=kind,id,data,deleted,t,seq');
      if (sheetOpen()) return;
      ingest(eds || []); S.sync.v = 4; save(); dirtyView = true;
    }
    const got = await fetchRows(S.sync.cur);
    if (!got.rows.length || sheetOpen()) return;
    const was = {}; S.products.forEach(p => was[p.id] = p.stock > 0);
    ingest(got.rows); S.sync.cur = got.cur;
    save(); dirtyView = true;
    const flip = S.products.filter(p => !isRent(p.cat) && was[p.id] !== p.stock > 0);
    if (flip.length) Sync.goods(flip);
  }
  // รวมข้อมูลจากระบบเข้าเครื่องนี้ โดยวางรายการที่ยังรอส่งทับไว้ข้างบน
  function ingest(rows) {
    const y = S.sync, of = kind => rows.filter(r => r.kind === kind);
    const waiting = (k, i) => y.out.filter(o => o.k === k && o.i === i);
    const merge = (list, r, fields) => {
      const ops = waiting(r.kind, r.id), at = list.findIndex(x => x.id === r.id);
      if (r.deleted || ops.some(o => o.del)) { if (at >= 0) list.splice(at, 1); return null }
      const x = at >= 0 ? list[at] : {id: r.id}, keepImg = x.img;
      fields.forEach(k => { if (k in r.data) x[k] = r.data[k] });
      ops.forEach(o => Object.assign(x, o.d, o.d && o.d.img === '@' ? {img: keepImg} : {}));
      if (at < 0) list.push(x);
      return x;
    };
    of('cat').forEach(r => { const c = merge(S.cats, r, CF); if (c) y.c[r.id] = catView(c); else delete y.c[r.id] });
    of('product').forEach(r => {
      const p = merge(S.products, r, PF);
      if (!p) { delete y.p[r.id]; delete y.k[r.id]; return }
      if (p.stock == null) { p.stock = 0; y.k[p.id] = 0 }
      y.p[r.id] = prodView(p);
    });
    of('stock').forEach(r => {
      const p = S.products.find(x => x.id === r.id); if (!p) return;
      p.stock = y.k[r.id] = Number(r.data.n || 0) + y.out.reduce((a, o) => a + (o.s && o.s[r.id] || 0), 0);
    });
    of('sale').forEach(r => { 
      const x = S.sales.find(s => s.id === r.id);
      // บิลถูกแก้หรือลบรายการจากเครื่องอื่น: ใช้ของใหม่ ยกเว้นเครื่องนี้มีการแก้ที่ยังไม่ได้ส่ง
      if (x) { if (x.q && r.data.ed && !waiting('sale', r.id).length) Object.assign(x, r.data) }
      else if (r.t >= y.cut) S.sales.push({...r.data, id: r.id, q: 1});
    });
    of('rental').forEach(r => {
      let x = S.rentals.find(v => v.id === r.id);
      if (!x) { if (r.data.status === 'returned' && r.data.returnTime < y.cut) return; S.rentals.push(x = {id: r.id}) }
      Object.assign(x, r.data);
      if (r.data.status !== 'returned') waiting('rental', r.id).forEach(o => Object.assign(x, o.d));
      x.q = x.status;
    });
    const byO = (a, b) => a.o - b.o || (a.id < b.id ? -1 : 1);
    S.cats.sort(byO); S.products.sort(byO);
    // หมวดถูกลบจากเครื่องหนึ่งขณะที่อีกเครื่องเพิ่งใส่สินค้า: ย้ายไปหมวดแรก สินค้าไม่หาย
    if (S.cats.length) S.products.forEach(p => { if (!S.cats.some(c => c.id === p.cat)) p.cat = S.cats[0].id });
    syncCats();
    cart = cart.filter(c => c.extra || S.products.some(p => p.id === c.pid));
    if (filter !== 'all' && !CATS[filter]) filter = 'all';
  }

  /* ---------- ยอดเก่า: เก็บในเครื่องเฉพาะช่วงหลัง ที่เหลือดูจากระบบ (พื้นที่ในเครื่องมีแค่ ~5 MB) ---------- */
  function prune(days) {
    const y = S.sync; if (!y || y.start) return false;
    const cut = dayStart(Date.now() - days * DAY); if (cut <= y.cut) return false;
    const wait = new Set(y.out.map(o => o.i)), size = S.sales.length + S.rentals.length;
    S.sales = S.sales.filter(s => s.time >= cut || !s.q || wait.has(s.id));
    S.rentals = S.rentals.filter(r => r.status !== 'returned' || r.returnTime >= cut || !r.q || wait.has(r.id));
    y.cut = cut; return S.sales.length + S.rentals.length < size;
  }
  async function fetchKind(kind, where) {
    const all = [];
    for (;;) {
      const rows = await Sync.call(`/rest/v1/shop_docs?kind=eq.${kind}${where}&deleted=is.false&order=seq.asc&limit=500&offset=${all.length}&select=id,data`, {timeout: 45000});
      all.push(...rows.map(r => ({...r.data, id: r.id, q: kind === 'sale' ? 1 : r.data.status})));
      if (rows.length < 500) return all;
    }
  }
  // ข้อมูลของวันที่เลือกในหน้าสรุปยอด: วันเก่าดึงจากระบบ คืน null = ใช้ข้อมูลในเครื่องได้เลย
  function history(day) {
    if (!joined()) return null;
    const from = dayStart(day); if (from >= S.sync.cut) return null;
    const h = hist[from]; if (h && (h.state !== 'err' || Date.now() - h.at < 5000)) return h;
    const x = hist[from] = {state: 'load', sales: [], rentals: [], at: Date.now()};
    Promise.all([fetchKind('sale', `&t=gte.${from}&t=lt.${from + DAY}`), fetchKind('rental', `&t=gte.${from - 30 * DAY}&t=lt.${from + DAY}`)])
      .then(([sales, rentals]) => Object.assign(x, {state: 'ok', sales, rentals}), () => Object.assign(x, {state: 'err', at: Date.now()}))
      .then(() => { if (view === 'sum') paint() });
    return x;
  }
  const histNote = h => !h || h.state === 'ok' ? '' : `<div class="warnbox" style="margin-bottom:12px">${h.state === 'load' ? 'กำลังโหลดยอดเก่าจากระบบ…' : 'ยอดเก่ากว่า 1 เดือนเก็บไว้ในระบบออนไลน์ ต่อเน็ตแล้วเปิดวันนี้อีกครั้ง'}</div>`;
  const find = (kind, id) => (kind === 's' ? S.sales : S.rentals).find(x => x.id === id) || Object.values(hist).flatMap(h => kind === 's' ? h.sales : h.rentals).find(x => x.id === id);

  /* ---------- รอบซิงก์ (เรียกจาก Sync ทุก 5 วินาที หรือทันทีหลังขาย) ---------- */
  async function tick(force) {
    if (working) return;
    try {
      const y = S.sync;
      if (!y) {
        if (force || !info || n++ % 6 === 0) { const before = JSON.stringify(info), r = await Sync.call('/rest/v1/shop_sync?id=eq.1&select=ready'); info = (r && r[0]) || {ready: false}; noSql = false; if (before !== JSON.stringify(info)) dirtyView = true }
        err = ''; return;
      }
      capture();   // เผื่อแอปถูกปิดก่อนสร้างคิวครั้งก่อน
      if (y.start && await rpc('shop_start', {p_dev: y.dev}) === 'taken') { leave(); info = {ready: true}; toast('มีเครื่องอื่นเป็นเครื่องตั้งต้นแล้ว ให้กดเชื่อมเครื่องนี้แทน'); return }
      await push();
      if (y.start && !y.out.length) {
        if (await rpc('shop_ready', {p_dev: y.dev}) !== true) return;
        delete y.start; save(); dirtyView = true; toast('ส่งข้อมูลร้านครบแล้ว เครื่องอื่นเชื่อมได้เลย');
      }
      await pull();
      if (!y.out.length && prune(KEEP_DAYS)) save();
      if (y.menu) { y.menu = false; save(); Sync.menuPush() }
      err = '';
    } catch (e) {
      if (!e.status || e.status === 401) throw e;
      if (e.status === 404) noSql = true;
      err = noSql ? 'ยังไม่ได้ติดตั้งส่วนซิงก์ทั้งร้านในฐานข้อมูล' : String(e.message || e);
    } finally { if (dirtyView) paint() }
  }
  function paint(quick) {
    const typing = document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    if (typing || sheetOpen()) { dirtyView = dirtyView || !quick; return }
    dirtyView = false; const y = $('#main').scrollTop; render(); $('#main').scrollTop = y;
  }

  /* ---------- เริ่มซิงก์ / เชื่อมเครื่อง ---------- */
  const fresh = (dev, no) => ({dev, no, v: 4, cur: 0, p: {}, k: {}, c: {}, out: [], cut: 0});
  function leave() { S.sales.forEach(s => delete s.q); S.rentals.forEach(r => delete r.q); delete S.sync; save() }
  const letter = no => no <= 26 ? String.fromCharCode(64 + no) : 'D' + no + '-';
  const myDev = () => Sync.device();
  async function run(label, job) {
    if (working) return; working = label; render();
    try { await job() } catch (e) {
      if (e.status === 404) noSql = true;
      toast(e.status === 404 ? 'ต้องติดตั้งส่วนซิงก์ในฐานข้อมูลก่อน' : e.status ? String(e.message) : e instanceof TypeError || e.name === 'AbortError' ? 'ไม่มีสัญญาณ ลองใหม่อีกครั้ง' : String(e.message || e));
    } finally { working = ''; render() }
  }
  function startSheet() {
    openSheet(head('เริ่มซิงก์ทั้งร้าน', 'ใช้ข้อมูลในเครื่องนี้เป็นตัวตั้งต้น') + `<div class="stack">
      <div class="kv"><span class="m">สินค้า</span><span class="num">${S.products.length} รายการ (มีรูป ${S.products.filter(p => p.img).length})</span></div>
      <div class="kv"><span class="m">บิลขาย</span><span class="num">${S.sales.length} บิล</span></div>
      <div class="kv"><span class="m">รายการเช่าชุด</span><span class="num">${S.rentals.length} รายการ</span></div>
      <div class="warnbox">กดในเครื่องที่สินค้า รูป ราคา และสต๊อกถูกต้องที่สุดเครื่องเดียว เครื่องอื่นจะใช้รายการสินค้าและเลขสต๊อกจากเครื่องนี้</div>
      <button class="btn primary block" data-act="shopstart2">ใช้เครื่องนี้เป็นตัวตั้งต้น</button></div>`);
  }
  const start = () => run('start', async () => {
    const no = await rpc('shop_device', {p_dev: myDev()});
    if (await rpc('shop_start', {p_dev: myDev()}) !== 'ok') { info = {ready: true}; toast('มีเครื่องอื่นเริ่มไว้แล้ว ให้กดเชื่อมเครื่องนี้แทน'); return }
    S.sales.forEach(s => delete s.q); S.rentals.forEach(r => delete r.q);
    S.sync = {...fresh(myDev(), no), start: true};
    if (!save()) { leave(); toast('พื้นที่ในเครื่องเต็ม สำรองข้อมูลแล้วลบรูปที่ไม่ใช้ก่อน'); return }
    toast('กำลังส่งข้อมูลร้านขึ้นระบบ');
  }).then(() => Sync.kick());

  // จับคู่สินค้าในเครื่องกับของร้าน: รหัสภายใน > รหัสชุด > ชื่อ (เฉพาะของที่ไม่มีรหัสชุด)
  const key = s => String(s || '').trim().toLowerCase();
  function match(p, list) {
    return list.find(x => x.id === p.id) || (key(p.code) ? list.find(x => key(x.code) === key(p.code)) : list.find(x => !key(x.code) && key(x.name) === key(p.name)));
  }
  const ownPhoto = p => String(p.img || '').startsWith('data:');
  const prepare = () => run('join', async () => {
    if (Sync.billWho()) { toast('คิดเงินบิลที่เปิดอยู่ให้เสร็จก่อน'); return }
    const no = await rpc('shop_device', {p_dev: myDev()}), got = await fetchRows(0);
    const shop = got.rows.filter(r => r.kind === 'product' && !r.deleted).map(r => ({...r.data, id: r.id}));
    if (!shop.length) { toast('ยังไม่มีข้อมูลร้านในระบบ'); return }
    const has = new Set(got.rows.filter(r => r.kind === 'sale' || r.kind === 'rental').map(r => r.id));
    plan = {no, ...got, shop,
      only: S.products.filter(p => !match(p, shop)),
      photos: S.products.filter(p => { const m = match(p, shop); return m && ownPhoto(p) && !ownPhoto(m) }).length,
      sales: S.sales.filter(s => !has.has(s.id)).length, rentals: S.rentals.filter(r => !has.has(r.id)).length, extra: false};
    joinSheet();
  });
  function joinSheet() {
    const o = plan.only, names = o.slice(0, 12).map(p => esc((p.code ? p.code + ' ' : '') + p.name)).join(', ') + (o.length > 12 ? ` และอีก ${o.length - 12} รายการ` : '');
    openSheet(head('เชื่อมเครื่องนี้กับร้าน', 'ตรวจก่อนยืนยัน') + `<div class="stack">
      <div class="kv"><span class="m">สินค้าของร้าน</span><span class="num">${plan.shop.length} รายการ</span></div>
      <div class="kv"><span class="m">บิลขายในเครื่องนี้ที่จะรวมเข้าร้าน</span><span class="num">${plan.sales} บิล</span></div>
      <div class="kv"><span class="m">รายการเช่าในเครื่องนี้ที่จะรวมเข้าร้าน</span><span class="num">${plan.rentals} รายการ</span></div>
      ${plan.photos ? `<div class="kv"><span class="m">รูปที่มีเฉพาะเครื่องนี้ จะเพิ่มให้ร้าน</span><span class="num">${plan.photos} รูป</span></div>` : ''}
      ${o.length ? `<div class="stack" style="gap:6px"><span>สินค้าที่มีเฉพาะเครื่องนี้ ${o.length} รายการ</span><span class="note">${names}</span>
        <div class="seg"><button data-shopextra="0" aria-pressed="${!plan.extra}">ไม่เอา</button><button data-shopextra="1" aria-pressed="${plan.extra}">เพิ่มเข้าร้าน</button></div></div>` : ''}
      <div class="warnbox">ชื่อ ราคา รูป และเลขสต๊อกในเครื่องนี้จะเปลี่ยนเป็นของร้าน ยอดขายไม่หาย ระบบเก็บสำเนาข้อมูลเดิมของเครื่องนี้ไว้ให้ก่อน</div>
      <button class="btn primary block" data-act="shopjoin2">ยืนยัน เชื่อมเครื่องนี้</button></div>`);
  }
  const join = () => run('join', async () => {
    const pl = plan; if (!pl) return; plan = null;
    const before = JSON.stringify(S);
    try { await oldCopy(before) } catch (e) { throw new Error('เก็บสำเนาข้อมูลเดิมไม่สำเร็จ ยังไม่ได้เชื่อม') }
    if (JSON.stringify(S) !== before || Sync.billWho()) { closeSheet(); toast('ข้อมูลเพิ่งเปลี่ยน กดเชื่อมอีกครั้ง'); return }
    const old = {products: S.products, cats: S.cats || [], sales: S.sales, rentals: S.rentals}, oldCart = cart;
    S.products = []; S.cats = []; S.sales = []; S.rentals = [];
    S.sync = {...fresh(myDev(), pl.no), old: 1, cut: dayStart(Date.now() - KEEP_DAYS * DAY)};
    cart = []; ingest(pl.rows); S.sync.cur = pl.cur;
    const cats = {}, pids = {};
    old.cats.forEach(c => { const m = S.cats.find(x => x.id === c.id) || S.cats.find(x => key(x.name) === key(c.name)); if (m) cats[c.id] = m.id });
    const shop = S.products.slice();
    old.products.forEach(p => {
      const m = match(p, shop);
      if (m) { pids[p.id] = m.id; if (ownPhoto(p) && !ownPhoto(m)) m.img = p.img; return }
      if (!pl.extra) return;
      if (!cats[p.cat]) { const c = old.cats.find(x => x.id === p.cat); if (c) { S.cats.push({...c}); cats[c.id] = c.id } }
      const {o, ...x} = p; S.products.push({...x, cat: cats[p.cat] || S.cats[0].id});
    });
    const has = new Set(pl.rows.filter(r => r.kind === 'sale' || r.kind === 'rental').map(r => r.id));
    old.sales.forEach(s => { if (!has.has(s.id)) { const {q, ...x} = s; S.sales.push({...x, items: s.items.map(i => ({...i, pid: pids[i.pid] || i.pid, cat: cats[i.cat] || i.cat}))}) } });
    old.rentals.forEach(r => {
      if (has.has(r.id)) return;
      const {q, ...x} = r; x.pid = pids[r.pid] || r.pid; S.rentals.push(x);
      const p = pids[r.pid] && S.products.find(v => v.id === x.pid); if (p && r.status === 'out') p.stock -= r.qty;   // ชุดยังอยู่กับลูกค้า
    });
    cart = oldCart.map(c => ({...c, pid: pids[c.pid] || c.pid})).filter(c => c.extra || S.products.some(p => p.id === c.pid));
    syncCats();
    if (!save()) { S = JSON.parse(before); cart = oldCart; syncCats(); save(); throw new Error('พื้นที่ในเครื่องเต็ม ยังไม่ได้เชื่อม') }
    closeSheet(); toast('เชื่อมกับร้านแล้ว');
  }).then(() => Sync.kick());

  // สำเนาข้อมูลก่อนเชื่อม เก็บใน IndexedDB (แยกจากพื้นที่ 5 MB) ใส่ค่า = เก็บ ไม่ใส่ = อ่าน
  function oldCopy(value) {
    return new Promise((ok, no) => {
      const r = indexedDB.open('suanbuay-pos', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onerror = () => no(r.error);
      r.onsuccess = () => {
        const tx = r.result.transaction('kv', value ? 'readwrite' : 'readonly'), s = tx.objectStore('kv');
        const q = value ? s.put({at: Date.now(), data: value}, 'before-join') : s.get('before-join');
        tx.oncomplete = () => { r.result.close(); ok(q.result) }; tx.onerror = tx.onabort = () => no(tx.error);
      };
    });
  }

  /* ---------- สำรองข้อมูล: รวมยอดเก่าที่อยู่บนระบบด้วย ---------- */
  function exportData() { const {sync, ...d} = fullCopy || S; return d }
  // true = เปิดหน้าโหลดยอดเก่าแล้ว (ให้แตะบันทึกอีกครั้ง เพราะ iPhone เปิดหน้าแชร์ได้เฉพาะตอนแตะ)
  function needFull(act, title) {
    if (!$('#layer').innerHTML) fullCopy = null;   // ปิดหน้าต่างไปก่อนบันทึก: รวมใหม่
    if (!joined() || !S.sync.cut || fullCopy) return false;
    openSheet(head(title) + '<div class="stack"><p class="note" id="fulltxt" style="margin:0">กำลังรวมยอดเก่าจากระบบ…</p></div>');
    const box = html => { const el = $('#fulltxt'); if (el) el.parentNode.innerHTML = html };
    const btn = t => `<button class="btn primary block" data-act="${act}">${t}</button>`;
    Promise.all([fetchKind('sale', ''), fetchKind('rental', '')]).then(([sales, rentals]) => {
      const join = (a, b) => [...b, ...a.filter(x => !b.some(v => v.id === x.id))];
      fullCopy = {...S, sales: join(sales, S.sales), rentals: join(rentals, S.rentals)};
      box(`<span>รวมแล้ว ${fullCopy.sales.length} บิล ${fullCopy.rentals.length} รายการเช่า</span>${btn('บันทึกไฟล์')}`);
    }, () => { fullCopy = {...S}; box(`<div class="warnbox">ไม่มีสัญญาณ ไฟล์นี้จะมียอดเฉพาะที่อยู่ในเครื่อง ตั้งแต่ ${new Date(S.sync.cut).toLocaleDateString('th-TH')}</div>${btn('บันทึกไฟล์')}`) });
    return true;
  }
  const doneFull = () => { if (fullCopy) { fullCopy = null; closeSheet() } };

  /* ---------- หน้าจอ ---------- */
  function panel() {
    if (!Sync.active()) return joined() ? '<div class="panel stack"><h2>ซิงก์ทั้งร้าน</h2><div class="warnbox">เครื่องนี้หยุดซิงก์อยู่ ขายได้ตามปกติ เข้าสู่ระบบหรือเปิดระบบออนไลน์ แล้วข้อมูลจะส่งให้เอง</div></div>' : '';
    const y = S.sync, h = '<div class="panel stack"><h2>ซิงก์ทั้งร้าน</h2>', warn = err ? `<div class="warnbox">${esc(err)}</div>` : '';
    if (!y) {
      if (noSql) return `${h}<p class="note" style="margin:0">ยังไม่ได้ติดตั้งส่วนซิงก์ในฐานข้อมูล (ไฟล์ supabase/004-shop-sync.sql) ตอนนี้แต่ละเครื่องยังเก็บข้อมูลแยกกัน</p></div>`;
      if (!info) return `${h}<p class="note" style="margin:0">กำลังตรวจสอบ…</p>${warn}</div>`;
      if (working) return `${h}<p class="note" style="margin:0">กำลังทำงาน…</p></div>`;
      return info.ready ? `${h}<p class="note" style="margin:0">ร้านเริ่มซิงก์แล้ว แต่เครื่องนี้ยังเก็บข้อมูลแยกอยู่ เชื่อมแล้วจะเห็นสินค้า รูป สต๊อก และยอดขายตรงกับเครื่องอื่น</p>${warn}<button class="btn primary" data-act="shopjoin">เชื่อมเครื่องนี้</button></div>`
        : `${h}<p class="note" style="margin:0">ให้ทุกเครื่องเห็นสินค้า รูป สต๊อก และยอดขายตรงกัน เริ่มจากเครื่องที่ข้อมูลถูกต้องที่สุดก่อนหนึ่งเครื่อง แล้วค่อยเชื่อมเครื่องอื่น</p>${warn}<button class="btn primary" data-act="shopstart">เริ่มซิงก์จากเครื่องนี้</button></div>`;
    }
    return `${h}<div class="kv"><span class="tag ${err ? 'late' : 'out'}">${y.start ? 'กำลังส่งข้อมูลร้าน' : 'เชื่อมแล้ว'}</span><span class="note">${y.out.length ? `รอส่ง ${y.out.length} รายการ` : 'ส่งครบแล้ว'} · เครื่อง ${letter(y.no)}</span></div>
      <p class="note" style="margin:0">${y.start ? 'เปิดแอปค้างไว้จนส่งครบ แล้วค่อยเชื่อมเครื่องอื่น' : 'สินค้า รูป หมวด สต๊อก ยอดขาย และการเช่า ตรงกันทุกเครื่อง ไม่มีเน็ตก็ขายได้ พอเน็ตมาจะส่งให้เอง ส่วนพร้อมเพย์ โลโก้ PIN และเวลาเช่าเริ่มต้น ยังตั้งแยกแต่ละเครื่อง'}</p>${warn}
      ${y.old ? '<button class="btn ghost" data-act="shopold">ดาวน์โหลดข้อมูลเดิมก่อนเชื่อม</button>' : ''}</div>`;
  }
  const strip = () => Sync.active() && !joined() && info && info.ready ? '<div class="bkstrip"><div class="msg"><b>เครื่องนี้ยังไม่ได้เชื่อมกับร้าน</b>สินค้า สต๊อก และยอดขายยังแยกจากเครื่องอื่น</div><div class="btns"><button class="btn primary sm" data-act="shopgo">ไปเชื่อม</button></div></div>' : '';

  function click(d) {
    if (d.shopextra) { plan.extra = d.shopextra === '1'; joinSheet(); return true }
    switch (d.act) {
      case 'shopgo': view = 'set'; render(); $('#main').scrollTop = 0; return true;
      case 'shopstart': startSheet(); return true;
      case 'shopstart2': closeSheet(); start(); return true;
      case 'shopjoin': prepare(); return true;
      case 'shopjoin2': join(); return true;
      case 'shopold': oldCopy().then(x => {
        if (!x) { toast('เครื่องนี้ไม่มีสำเนาก่อนเชื่อม'); return }
        shareOrDownload(new File([JSON.stringify({app: 'suanbuay-pos', v: 1, exported: x.at, data: JSON.parse(x.data)})], `ก่อนเชื่อม-POS-${dayKey(new Date(x.at))}.json`, {type: 'application/json'}));
      }, () => toast('เปิดสำเนาไม่ได้')); return true;
    }
    return false;
  }

  return {
    capture, tick, panel, strip, click, history, histNote, find, exportData, needFull, doneFull, joined,
    shrink: () => prune(MIN_DAYS),                        // พื้นที่เต็ม: ตัดยอดเก่าที่อยู่บนระบบแล้วออกจากเครื่อง
    pending: () => S.sync ? S.sync.out.length : 0,
    noPrefix: () => S.sync ? letter(S.sync.no) : '',      // เลขใบเสร็จแยกตามเครื่อง ไม่ซ้ำกัน
    ownMenu: () => !joined() && !(info && info.ready),    // ยังใช้เมนูลูกค้าแบบเครื่องหลักเครื่องเดียว
  };
})();
