/* ระบบออนไลน์ของ POS (ขั้นที่ 1)
   - รับออเดอร์ที่ลูกค้าส่งจากหน้าเมนู (แท็บ "ออเดอร์" → ออเดอร์ใหม่)
   - ออเดอร์ที่รับแล้ว และรายการที่พนักงานคีย์แล้วเก็บไว้ เป็นบิลรอคิดเงิน แยกตามโต๊ะ/ชื่อ เห็นเหมือนกันทุกเครื่อง (แท็บ "ออเดอร์" → รอคิดเงิน)
     ในฐานข้อมูล: status = accepted และ handled_at ว่าง = ยังไม่จ่าย, มี handled_at = จ่ายแล้วหรือยกเลิก
     บิลที่พนักงานคีย์เองมี device ขึ้นต้นด้วย "pos-"
     บิลที่ไม่ได้ใส่โต๊ะ/ชื่อ ได้เลข 1 2 3 ของวันนั้น (อยู่ใน customer) มี device "pos-nปีเดือนวัน-รหัสบิล-รหัสออเดอร์"
     แยกบิลด้วยรหัสบิล กันเลขชนกันแล้วบิลรวมกัน (ท้ายต้องไม่ซ้ำ เพราะฐานข้อมูลรับได้ 3 ออเดอร์ต่อ device ใน 5 นาที)
   - ส่งสถานะชุดเช่า (เช่าอยู่/ว่าง) ขึ้นไปให้หน้าเมนูโชว์ "ไม่ว่าง" และกันเช่าซ้อนข้ามเครื่อง
   ถ้าไม่ได้ตั้งค่า sync-config.js หรือปิดสวิตช์ในหน้าตั้งค่า แอปทำงานแบบเดิมทุกอย่าง (ข้อมูลยังอยู่ในเครื่อง)
   ใช้ตัวแปรจากสคริปต์หลักใน index.html: S, prod, isRent, cart, view, render, renderTabs, toast, beep, esc, baht, tm, openSheet ฯลฯ */
const Sync = (() => {
  const CFG = window.SUANBUAY_SYNC || {};
  const BASE = String(CFG.url || '').replace(/\/+$/, '');
  const KEY = String(CFG.key || '');
  const LK = 'suanbuay-sync-v1';
  const POLL_MS = 5000;

  let st = {};
  try { st = JSON.parse(localStorage.getItem(LK) || '{}') || {} } catch (e) { st = {} }
  st.outbox = st.outbox || []; st.remote = st.remote || {}; st.orders = st.orders || []; st.todo = st.todo || []; st.held = st.held || []; st.seen = st.seen || [];
  const keep = () => { try { localStorage.setItem(LK, JSON.stringify(st)) } catch (e) {} };

  let net = {ok: null, at: 0, err: ''}, busy = false, again = false, n = 0, lastNag = 0, loginBusy = false, rejArmed = '', sub = '', lastDone = null, bill = null;

  const configured = () => !!(BASE && KEY);
  const enabled = () => configured() && st.on !== false;           // สวิตช์ในเครื่องนี้
  const active = () => enabled() && !!(st.session && st.session.refresh);

  /* ---------- เรียก Supabase ---------- */
  async function call(path, {method = 'GET', body, auth = true, prefer, timeout = 10000} = {}) {
    const h = {apikey: KEY, 'Content-Type': 'application/json'};
    if (auth) { const t = await token(); if (t) h.Authorization = 'Bearer ' + t }
    if (prefer) h.Prefer = prefer;
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(BASE + path, {method, headers: h, body: body == null ? undefined : JSON.stringify(body), signal: ctl.signal, cache: 'no-store'});
      const txt = await r.text(); let data = null; try { data = txt ? JSON.parse(txt) : null } catch (e) { data = txt }
      if (!r.ok) { const err = new Error((data && (data.message || data.error_description || data.msg || data.error)) || ('HTTP ' + r.status)); err.status = r.status; throw err }
      return data;
    } finally { clearTimeout(to) }
  }
  async function token() {
    const s = st.session; if (!s) return '';
    if (s.exp && Date.now() < s.exp - 60e3) return s.access;
    try {
      const d = await call('/auth/v1/token?grant_type=refresh_token', {method: 'POST', body: {refresh_token: s.refresh}, auth: false});
      setSession(d); return d.access_token;
    } catch (e) {
      if (e.status >= 400 && e.status < 500) { st.session = null; keep(); net.err = 'ต้องเข้าสู่ระบบใหม่'; render() }
      throw e;
    }
  }
  function setSession(d) {
    st.session = {access: d.access_token, refresh: d.refresh_token, exp: Date.now() + (d.expires_in || 3600) * 1000, email: (d.user && d.user.email) || (st.session && st.session.email) || ''};
    keep();
  }
  async function login(email, password) {
    const d = await call('/auth/v1/token?grant_type=password', {method: 'POST', body: {email, password}, auth: false});
    setSession(d); st.on = true; st.since = ''; st.goodsSent = false; st.menuMain = null; st.menuHash = ''; keep();
  }

  /* ---------- วนเช็กทุก 5 วินาที ---------- */
  const snap = () => JSON.stringify([st.orders.map(o => o.id), st.todo.map(o => o.id), st.open]);
  const byStaff = o => /^pos-/.test(o.device || '');
  /* เลขบิลอัตโนมัติ: นับต่อกันทุกเครื่อง เริ่ม 1 ใหม่ทุกวัน */
  const autoKey = o => (/^pos-n\d{8}-[a-z0-9]+/.exec(o.device || '') || [''])[0];
  const isAuto = o => !!autoKey(o);
  const autoDay = () => { const d = new Date(); return 'pos-n' + (d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate()) + '-' };
  function sawNo(rows) {
    const day = autoDay(); if (!st.num || st.num.day !== day) st.num = {day, n: 0};
    rows.forEach(o => { if (String(o.device || '').startsWith(day)) st.num.n = Math.max(st.num.n, parseInt(o.customer, 10) || 0) });
    return st.num.n + 1;
  }
  // ร้านของแต่ละรายการ (ว่าง = ยังไม่จัดร้านหรือไม่รู้จัก)
  const itemShop = it => { const p = it.extra ? null : findLocal(it); return p && catShop(p.cat) || it.shop || '' };
  // เครื่องของร้าน: เห็นออเดอร์ที่มีของร้านตัวเอง และออเดอร์ที่ไม่รู้ว่าเป็นของร้านไหน (จะได้ไม่ตกหล่น)
  function forMe(o) {
    const me = typeof curShop === 'function' ? curShop() : ''; if (!me) return true;
    const s = (o.items || []).map(itemShop); return s.includes(me) || !s.some(Boolean);
  }
  // แบ่งรายการเป็นกลุ่มตามร้าน รายการที่ไม่รู้ร้านไปกับกลุ่มแรก
  function byShop(o) {
    const m = new Map(), items = o.items || [], first = items.map(itemShop).find(Boolean) || '';
    items.forEach(it => { const s = itemShop(it) || first; if (!m.has(s)) m.set(s, []); m.get(s).push(it) });
    return m;
  }
  // แยกออเดอร์ใหม่กับบิลรอคิดเงิน โดยนับรายการที่กดในเครื่องนี้แต่ยังส่งไม่ถึงระบบด้วย (กันการ์ดเด้งกลับมา)
  function setOrders(rows) {
    sawNo(rows);
    const last = {}; st.outbox.forEach(j => { if (j.t === 'order') last[j.id] = j.status; if (j.t === 'split') last[j.id] = j.status === 'new' ? 'rejected' : j.status });
    const state = o => last[o.id] === 'undo' ? 'accepted' : last[o.id] || o.status;
    rows = rows.filter(o => !(o.status === 'new' && byStaff(o)) && forMe(o));   // บิลของพนักงานที่ยังส่งไม่ครบขั้น
    st.orders = rows.filter(o => state(o) === 'new');
    st.todo = byTime([...rows, ...st.held.filter(forMe).filter(h => !rows.some(o => o.id === h.id))].filter(o => state(o) === 'accepted'));
  }
  async function poll(force) {
    if (busy) { if (force) again = true; return }
    if (!active() || (!force && document.hidden)) return;
    busy = true;
    const before = snap();
    try {
      await flush();
      const orders = await call('/rest/v1/orders?or=(status.eq.new,and(status.eq.accepted,handled_at.is.null))&order=created_at.asc&select=*');
      if (Array.isArray(orders)) setOrders(orders);
      if (force || n % 3 === 0) {   // เลขบิลล่าสุดของวันนี้ รวมบิลที่จ่ายไปแล้วจากเครื่องอื่น (ไม่มีเน็ตใช้เลขที่เครื่องนี้รู้)
        const rows = await call('/rest/v1/orders?device=like.' + autoDay() + '*&select=device,customer');
        if (Array.isArray(rows)) sawNo(rows);
        const el = $('#hno'); if (el) el.textContent = 'บิล ' + sawNo([]);
      }
      if (force || n % 3 === 0) {
        const rows = await call('/rest/v1/costume_status?select=code,is_out,rental_id,updated_at&order=updated_at.asc' + (st.since ? '&updated_at=gt.' + encodeURIComponent(st.since) : ''));
        (rows || []).forEach(r => { st.remote[r.code] = {out: r.is_out, rental: r.rental_id, at: r.updated_at}; st.since = r.updated_at });
      }
      if (force || n % 6 === 0) {
        const s = await call('/rest/v1/shop_state?id=eq.1&select=ordering_open');
        if (s && s[0]) st.open = !!s[0].ordering_open;
        // บิลที่ระบบเคยไม่รับ (เช่น ตอนปิดรับออเดอร์) ลองส่งใหม่เมื่อเปิดรับ
        if (st.open) st.held.filter(h => h.local && !st.outbox.some(j => j.t === 'hold' && j.id === h.id)).forEach(h => st.outbox.push({t: 'hold', id: h.id}));
      }
      if (window.Shop) await Shop.tick(force);
      net = {ok: true, at: Date.now(), err: ''};
      if (st.menuMain == null) {   // เครื่องแรกที่เข้าสู่ระบบ (ยังไม่มีเมนูบนระบบ) เป็นเครื่องอัปเดตเมนู
        const m = await call('/rest/v1/menu_catalog?id=eq.1&select=updated_at');
        st.menuMain = !(m && m.length); keep(); menuTouch(0);
      }
      if (!st.goodsSent) { st.goodsSent = true; keep(); goods(S.products) }  // ส่งสถานะของทุกชิ้นครั้งแรกหลังเข้าสู่ระบบ
    } catch (e) {
      net = {ok: false, at: net.at, err: e.name === 'AbortError' || e instanceof TypeError ? 'ไม่มีสัญญาณ' : String(e.message || e)};
    }
    n++; busy = false;
    if (again) { again = false; setTimeout(() => poll(true), 300) }
    const fresh = st.orders.filter(o => !st.seen.includes(o.id));
    if (fresh.length) {
      st.seen = [...st.seen, ...fresh.map(o => o.id)].slice(-200);
      beep(); toast('ออเดอร์ใหม่จากเมนู ' + fresh.map(who).join(', '));
      if (view !== 'orders') st.unseen = true;
    }
    if (view === 'orders') st.unseen = false;
    else if (st.unseen && st.orders.length && Date.now() - lastNag > 60e3) { lastNag = Date.now(); beep() }  // เตือนซ้ำทุก 1 นาทีจนกว่าจะเปิดดู
    if (!st.orders.length) st.unseen = false;
    keep();
    const changed = before !== snap();
    const typing = document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    if (!$('#layer').innerHTML && !typing && (changed || view === 'orders')) refresh(); else renderTabs();
  }
  function refresh() { const y = $('#main').scrollTop; render(); $('#main').scrollTop = y }
  async function flush() {
    while (st.outbox.length) {
      const job = st.outbox[0];
      try {
        if (job.t === 'costume') {
          const res = await call('/rest/v1/rpc/set_costume', {method: 'POST', body: {p_code: job.code, p_out: job.out, p_rental: job.rental}});
          if (res === 'conflict') toast(`ชุด ${job.code} ถูกเช่าจากเครื่องอื่นอยู่แล้ว ตรวจสอบชุดอีกครั้ง`);
        } else if (job.t === 'order') {
          // เช็กสถานะเดิมด้วย กันเครื่องที่ข้อมูลเก่ามาทับออเดอร์ที่เครื่องอื่นจัดการไปแล้ว
          const at = new Date(job.at).toISOString();
          const [from, body] = {
            accepted: ['new', {status: 'accepted', handled_at: null}],
            rejected: ['new', {status: 'rejected', handled_at: at}],
            done: ['accepted', {handled_at: at}],
            undo: ['accepted', {handled_at: null}],
          }[job.status];
          await call('/rest/v1/orders?id=eq.' + encodeURIComponent(job.id) + '&status=eq.' + from, {method: 'PATCH', body, prefer: 'return=minimal'});
        } else if (job.t === 'split') {
          try { await call('/rest/v1/rpc/order_split', {method: 'POST', body: {p_id: job.id, p_keep: job.keep, p_status: job.status, p_parts: job.parts}}) }
          catch (e) {
            if (e.status !== 404) throw e;
            // ยังไม่ได้รัน 005-order-split.sql: รับทั้งใบแบบเดิม ส่วนไม่รับจะไม่ทำอะไร กันของร้านอื่นหาย
            if (job.status === 'accepted') await call('/rest/v1/orders?id=eq.' + encodeURIComponent(job.id) + '&status=eq.new', {method: 'PATCH', body: {status: 'accepted', handled_at: null}, prefer: 'return=minimal'});
            toast('ยังแยกออเดอร์ตามร้านไม่ได้ ต้องรันไฟล์ 005-order-split.sql ใน Supabase');
          }
        } else if (job.t === 'hold') {
          const h = st.held.find(x => x.id === job.id);
          if (h) {
            const {id, table_no, customer, note, items, device} = h;
            try { await call('/rest/v1/orders', {method: 'POST', body: {id, table_no, customer, note, items, device}, prefer: 'return=minimal'}) }
            catch (e) { if (e.status !== 409) throw e }   // 409 = ส่งถึงแล้วในรอบก่อน
            await call('/rest/v1/orders?id=eq.' + encodeURIComponent(id) + '&status=eq.new', {method: 'PATCH', body: {status: 'accepted', handled_at: null}, prefer: 'return=minimal'});
            st.held = st.held.filter(x => x.id !== id);
          }
        } else if (job.t === 'items') {
          await call('/rest/v1/item_status?on_conflict=key', {method: 'POST', body: job.rows, prefer: 'resolution=merge-duplicates,return=minimal'});
        } else if (job.t === 'menu') {
          const data = menuData(), h = hash(JSON.stringify(data));
          if (h !== st.menuHash) {
            await call('/rest/v1/menu_catalog?on_conflict=id', {method: 'POST', body: {id: 1, data}, prefer: 'resolution=merge-duplicates,return=minimal'});
            st.menuHash = h; keep();
          }
        } else if (job.t === 'open') {
          await call('/rest/v1/shop_state?id=eq.1', {method: 'PATCH', body: {ordering_open: job.open}, prefer: 'return=minimal'});
        }
      } catch (e) {
        if (e.status && e.status >= 400 && e.status < 500 && e.status !== 401) {
          if (job.t === 'hold') {   // ระบบไม่รับ: เก็บบิลไว้ในเครื่องนี้ ไม่ให้หาย (ถ้าปิดบิลไปแล้วก็ไม่ต้องเก็บ)
            const h = st.held.find(x => x.id === job.id), later = st.outbox.filter(j => j.t === 'order' && j.id === job.id).pop();
            if (h) h.local = true;
            if (later && later.status === 'done') st.held = st.held.filter(x => x !== h);
          }
          st.outbox.shift(); keep(); continue }  // ข้อมูลผิด ทิ้งไป ไม่ให้ค้างคิว
        throw e;
      }
      st.outbox.shift(); keep();
    }
  }
  const queue = job => { if (!enabled()) return; st.outbox.push(job); keep(); poll(true) };

  /* ---------- ชุดเช่า ---------- */
  // เรียกหลังเช่าหรือคืนชุด
  function costume(p, rentalId) {
    if (!p || !p.code || !isRent(p.cat)) return;
    const out = p.stock <= 0;
    st.remote[p.code] = {out, rental: out ? rentalId : '', at: st.remote[p.code]?.at || ''};
    queue({t: 'costume', code: p.code, out, rental: out ? rentalId : ''});
  }
  // ชุดนี้ถูกเช่าจากเครื่องอื่นอยู่ (ไม่ใช่รายการเช่าในเครื่องนี้)
  function busyElsewhere(p) {
    if (!active() || !p || !p.code) return false;
    const r = st.remote[p.code]; if (!r || !r.out) return false;
    return !S.rentals.some(x => x.status === 'out' && (x.id === r.rental || x.pid === p.id));
  }

  /* ---------- สินค้าหมด (ไม่ใช่ชุดเช่า) ---------- */
  // เรียกหลังขาย หรือแก้สต็อก: ให้หน้าเมนูโชว์ "สินค้าหมด" เมื่อสต็อกเหลือ 0
  const itemKey = p => 'n:' + String(p.name || '').trim();
  function goods(list) {
    const rows = (Array.isArray(list) ? list : [list]).filter(p => p && p.name && !isRent(p.cat)).map(p => ({key: itemKey(p), is_out: !(p.stock > 0)}));
    if (rows.length) queue({t: 'items', rows});
  }

  /* ---------- รายการสินค้าในเมนูลูกค้า ---------- */
  // เรียกทุกครั้งที่บันทึกข้อมูล: ถ้าสินค้า/หมวด/ราคา/รูปเปลี่ยน จะส่งรายการใหม่ให้เมนู (เฉพาะเครื่องที่ตั้งเป็นเครื่องอัปเดตเมนู)
  function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) } return (h >>> 0).toString(36) + ':' + str.length }
  let menuT = null, kickT = null;
  function menuTouch(delay = 1500) {
    if (!enabled() || !st.menuMain || !Shop.ownMenu()) return;   // ซิงก์ทั้งร้านแล้ว: เครื่องที่แก้สินค้าเป็นคนส่งเมนู (menuPush)
    clearTimeout(menuT);
    menuT = setTimeout(() => {
      try { if (hash(JSON.stringify(menuData())) === st.menuHash) return } catch (e) { return }
      if (!st.outbox.some(j => j.t === 'menu')) queue({t: 'menu'});
    }, delay);
  }

  function menuPush() { st.menuHash = ''; if (!st.outbox.some(j => j.t === 'menu')) queue({t: 'menu'}); else keep() }
  // รหัสประจำเครื่อง ใช้กับการซิงก์ทั้งร้าน
  function device() { if (!st.dev) { st.dev = 'd' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36); keep() } return st.dev }

  /* ---------- ออเดอร์ ---------- */
  const who = o => isAuto(o) ? 'บิล ' + o.customer : (o.table_no ? 'โต๊ะ ' + o.table_no : '') + (o.customer ? (o.table_no ? ' · ' : '') + o.customer : '') || 'ไม่ระบุโต๊ะ';
  const ago = t => { const m = Math.max(0, Math.round((Date.now() - new Date(t)) / 60e3)); return m < 1 ? 'เมื่อกี้' : m < 60 ? m + ' นาทีที่แล้ว' : tm(new Date(t).getTime()) };
  function findLocal(it) {
    return (it.code && S.products.find(p => p.code === it.code)) || (it.id && (prod(it.id) || S.products.find(p => p.code === it.id))) || S.products.find(p => p.name === it.name);
  }
  function orderCard(o) {
    const me = curShop(), items = me && byShop(o).get(me) || o.items || [], rest = (o.items || []).length - items.length;
    const lines = items.map(it => {
      const p = findLocal(it), rent = p ? isRent(p.cat) : !!it.rent;
      const warn = !p ? 'ไม่พบในเครื่องนี้' : rent && (p.stock <= 0 || busyElsewhere(p)) ? 'ชุดไม่ว่าง' : !rent && p.stock < (it.qty || 1) ? 'ของไม่พอ' : '';
      return `<div class="kv"><span>${it.code ? `<b>${esc(it.code)}</b> ` : ''}${esc(it.name || (p && p.name) || '')} × ${Number(it.qty) || 1}${warn ? ` <span class="tag late">${warn}</span>` : ''}</span><span class="num">${p ? baht((p.price || 0) * (Number(it.qty) || 1)) : ''}</span></div>`;
    }).join('');
    return `<div class="panel stack" style="gap:8px"><div class="kv"><b>${esc(who(o))}</b><span class="note">${ago(o.created_at)}</span></div>
      ${lines}${rest ? `<span class="note">ลูกค้าสั่งของร้านอื่นด้วย ${rest} รายการ ร้านนั้นจะรับเอง</span>` : ''}${o.note ? `<div class="warnbox">${esc(o.note)}</div>` : ''}
      <div class="row2"><button class="btn ghost" data-ordrej="${esc(o.id)}">${rejArmed === o.id ? 'แตะอีกครั้งเพื่อยืนยัน' : 'ไม่รับ'}</button><button class="btn primary" data-ordok="${esc(o.id)}">รับออเดอร์</button></div></div>`;
  }
  /* ---------- บิลรอคิดเงิน ---------- */
  const byTime = l => l.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  // รวมออเดอร์ของโต๊ะ/ชื่อเดียวกันในวันเดียวกันเป็นบิลเดียว
  function bills() {
    const m = new Map();
    st.todo.forEach(o => {
      const k = [o.table_no, o.customer].map(x => String(x || '').trim().toLowerCase()).join('|');
      const key = autoKey(o) || (k === '|' ? o.id : k) + '|' + new Date(o.created_at).toDateString();
      if (!m.has(key)) m.set(key, []); m.get(key).push(o);
    });
    return [...m.values()].map(orders => ({id: orders[0].id, who: who(orders[0]), at: orders[0].created_at, orders, lines: billLines(orders)}));
  }
  function billLines(orders) {
    const out = [];
    orders.forEach(o => (o.items || []).forEach(it => {
      const extra = !!it.extra && byStaff(o), p = extra ? null : findLocal(it), qty = Math.max(1, Number(it.qty) || 1);   // ราคานอกเมนูเชื่อเฉพาะที่พนักงานคีย์
      const price = extra ? Number(it.price) || 0 : p ? p.price || 0 : null, name = it.name || (p && p.name) || '';
      const key = p ? p.id : name + '|' + price, same = out.find(l => l.key === key);
      if (same) same.qty += qty; else out.push({key, p, extra, shop: extra ? it.shop || '' : '', name, code: it.code || '', price, qty, rent: p ? isRent(p.cat) : !!it.rent});
    }));
    return out;
  }
  function billCard(b) {
    const at = new Date(b.at), old = at.toDateString() !== new Date().toDateString();
    const when = old ? at.toLocaleDateString('th-TH', {day: 'numeric', month: 'short'}) + ' ' + tm(at.getTime()) : ago(b.at);
    const lines = b.lines.map(l => `<div class="kv" style="font-size:16px"><span>${l.code ? `<b>${esc(l.code)}</b> ` : ''}${esc(l.name)} <b class="num">× ${l.qty}</b>${l.price == null ? ' <span class="tag late">ไม่พบในเครื่องนี้</span>' : ''}</span><span class="num">${l.price == null ? '' : baht(l.price * l.qty)}</span></div>`).join('');
    const total = b.lines.reduce((a, l) => a + (l.price || 0) * l.qty, 0), notes = b.orders.map(o => o.note).filter(Boolean);
    return `<div class="panel stack" style="gap:8px"><div class="kv"><b style="font-size:18px">${esc(b.who)}</b><span class="${old ? 'tag late' : 'note'}">${when}</span></div>
      ${b.orders.some(o => o.local) ? '<span class="note">บิลนี้เห็นเฉพาะเครื่องนี้ เพราะตอนนี้ปิดรับออเดอร์อยู่</span>' : ''}
      ${lines}${notes.map(t => `<div class="warnbox">${esc(t)}</div>`).join('')}
      <div class="kv big"><span>รวม${b.lines.some(l => l.rent) ? ' <small class="note">(ไม่รวมมัดจำ)</small>' : ''}</span><b class="num">${baht(total)}</b></div>
      <div class="row2"><button class="btn ghost" data-billcancel="${esc(b.id)}">ยกเลิกบิล</button><button class="btn primary" data-billpay="${esc(b.id)}">คิดเงิน</button></div></div>`;
  }
  // เปิดบิลมาคิดเงิน: ของใส่ตะกร้า ชุดเช่าเปิดหน้าเช่าทีละชุด (ต้องจัดการชุดก่อน การรับเงินค่าของเป็นขั้นสุดท้าย)
  function charge(id) {
    const b = bills().find(x => x.id === id); if (!b) return;
    if (cart.length || bill) { toast(bill ? `กำลังคิดเงิน ${bill.who} อยู่` : 'มีของค้างในตะกร้า จัดการก่อนนะ'); view = 'sell'; render(); return }
    const miss = []; bill = {who: b.who, orders: b.orders, rents: [], miss, loaded: {}}; clearedCart = null;
    b.lines.forEach(l => {
      if (l.extra) { const pid = 'x' + uid(); cart.push({pid, extra: true, shop: l.shop, name: l.name, price: l.price, qty: l.qty}); bill.loaded[pid] = l.qty; return }
      if (!l.p) { miss.push(`${l.name} × ${l.qty} (ไม่พบในเครื่องนี้)`); return }
      if (l.rent) { if (l.p.stock > 0 && !busyElsewhere(l.p)) bill.rents.push(l.p.id); else miss.push(`${l.p.code || l.name} (ชุดไม่ว่าง)`); return }
      const can = Math.min(l.qty, Math.max(0, l.p.stock));
      if (can) { cart.push({pid: l.p.id, qty: can}); bill.loaded[l.p.id] = can }
      if (can < l.qty) miss.push(`${l.name} × ${l.qty - can} (สต็อกไม่พอ)`);
    });
    view = 'sell'; render(); $('#main').scrollTop = 0;
    if (bill.rents.length) openRent(); else if (cart.length) { pay = {method: 'cash', received: ''}; checkoutSheet() }
  }
  const missBox = () => bill && bill.miss.length ? `<div class="warnbox">ยังไม่ได้คิดเงิน: ${esc(bill.miss.join(', '))}</div>` : '';
  function bar() {
    if (!bill) return '';
    const gone = !bill.orders.some(o => st.todo.some(x => x.id === o.id));
    const rents = bill.rents.map(id => prod(id)).filter(Boolean).map(p => p.code || p.name).join(', ');
    return `<div class="panel stack" style="gap:8px"><div class="kv" style="align-items:center"><span>กำลังคิดเงิน <b>${esc(bill.who)}</b></span><button class="btn ghost sm" data-act="billback">ยังไม่จ่าย เก็บไว้ก่อน</button></div>
      ${gone ? '<div class="warnbox">บิลนี้ถูกปิดจากเครื่องอื่นแล้ว เช็กก่อนรับเงินซ้ำ</div>' : ''}${missBox()}
      ${rents ? `<div class="kv" style="align-items:center"><span>ชุดเช่าในบิล: ${esc(rents)}</span><span style="display:flex;gap:6px"><button class="btn ghost sm" data-act="billnorent">ไม่เช่า</button><button class="btn primary sm" data-act="billrent">เช่าชุด</button></span></div>` : ''}</div>`;
  }
  function openRent() {
    while (bill && bill.rents.length) {
      const p = prod(bill.rents[0]);
      if (!p || p.stock <= 0) { bill.rents.shift(); continue }
      rentForm = {pid: p.id, qty: 1, method: 'cash', hours: S.rentHours, customer: bill.who, phone: ''};
      rentSheet(); return true;
    }
    return false;
  }
  // เรียกหลังรับเงินค่าเช่าแต่ละชุด: คืน true ถ้าเปิดหน้าเช่าชุดถัดไปของบิลแล้ว
  function nextRent(pid) {
    if (!bill || !bill.rents.includes(pid)) return false;
    bill.rents = bill.rents.filter(x => x !== pid);
    if (openRent()) return true;
    if (!cart.length) settle(); else render();
    return false;
  }
  // เรียกหลังรับเงินค่าของในตะกร้า
  function settle() { if (!bill) return; const b = bill; bill = null; lastDone = null; closeOrders(b.orders); render() }
  function closeOrders(orders) {
    orders.forEach(o => {
      st.todo = st.todo.filter(x => x.id !== o.id);
      if (st.held.some(h => h.id === o.id && h.local)) st.held = st.held.filter(h => h.id !== o.id);
      else st.outbox.push({t: 'order', id: o.id, status: 'done', at: Date.now()});
    });
    keep(); poll(true);
  }
  function cancelBill(id) {
    const b = bills().find(x => x.id === id); if (!b) return;
    if (bill && bill.orders.some(o => b.orders.some(x => x.id === o.id))) { toast('กำลังคิดเงินบิลนี้อยู่'); return }
    const d = lastDone = b; sub = 'todo';
    setTimeout(() => { if (lastDone === d) { lastDone = null; if (view === 'orders' && !$('#layer').innerHTML) refresh() } }, 30e3);
    closeOrders(b.orders); refresh();
  }
  function undoCancel() {
    const b = lastDone; if (!b) return; lastDone = null;
    b.orders.forEach(o => {
      st.todo = byTime([...st.todo.filter(x => x.id !== o.id), o]);
      if (o.local) st.held.push(o); else st.outbox.push({t: 'order', id: o.id, status: 'undo', at: Date.now()});
    });
    keep(); poll(true); refresh();
  }
  // เก็บบิลไว้ก่อน: ของที่เพิ่มระหว่างคิดเงินจะต่อเข้าบิลเดิม
  function back() {
    if (!bill) return;
    const o = bill.orders[0], more = cart.map(c => ({...c, qty: c.qty - (bill.loaded[c.pid] || 0)})).filter(c => c.qty > 0);
    if (more.length) saveHeld(more, o.table_no, o.customer, '', autoKey(o));
    toast(more.length ? 'เพิ่มรายการใหม่ลงบิลแล้ว' : 'เก็บบิลไว้แล้ว ยังไม่จ่าย');
    bill = null; cart = []; view = 'orders'; sub = 'todo'; render();
  }
  function saveHeld(list, table, customer, note, auto) {
    const id = crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));   // iOS เก่ากว่า 15.4
    const items = list.map(c => { const p = cartItem(c); return c.extra ? {id: '', code: '', name: p.name, price: p.price, qty: c.qty, extra: true, shop: c.shop || curShop()} : {id: p.id, code: p.code || '', name: p.name, price: p.price, qty: c.qty, rent: false} });
    const o = {id, created_at: new Date().toISOString(), table_no: table || '', customer: customer || '', note, items, device: (auto ? auto + '-' : 'pos-') + id.slice(0, 8), status: 'accepted', handled_at: null};
    st.held.push(o); st.todo = byTime([...st.todo, o]); sawNo([o]); queue({t: 'hold', id});
    return o;
  }
  function holdSheet() {
    const open = bills().filter(b => b.orders[0].table_no || b.orders[0].customer);
    openSheet(head('เก็บเป็นบิลรอคิดเงิน', `${cartCount()} ชิ้น · ${baht(cartTotal())}`) + `<div class="stack">
      <button class="btn primary block" data-act="holdsave">เก็บบิล ยังไม่จ่าย</button>
      <span class="note">ไม่ต้องกรอกอะไรก็ได้ จะเป็น <b id="hno">บิล ${sawNo([])}</b> ให้เอง</span>
      <label class="f">โต๊ะ (ถ้ามี)<input id="htable" maxlength="20" autocomplete="off"></label>
      <label class="f">ชื่อลูกค้า (ถ้ามี)<input id="hname" maxlength="40" autocomplete="off"></label>
      <label class="f">หมายเหตุ (ถ้ามี)<input id="hnote" maxlength="200" autocomplete="off"></label>
      ${open.length ? `<span class="note">หรือเพิ่มในบิลที่เปิดอยู่</span><div class="quick">${open.map(b => `<button data-holdto="${esc(b.id)}">${esc(b.who)}</button>`).join('')}</div>` : ''}</div>`);
  }
  function hold(table, customer, note, auto) {
    if (!cart.length) return;
    if (!table && !customer) { customer = String(sawNo([])); auto = autoDay() + uid() }
    const o = saveHeld(cart, table, customer, note, auto); cart = []; closeSheet(); render();
    toast(`${isAuto(o) ? 'เก็บเป็น' : 'เก็บบิล'} ${who(o)} แล้ว ดูที่ ออเดอร์ → รอคิดเงิน`);
  }
  function statusLine() {
    const on = net.ok === true, age = net.at ? Math.round((Date.now() - net.at) / 1000) : null;
    const wait = st.outbox.length + (Number(Shop.pending()) || 0), txt = wait ? `รอส่ง ${wait} รายการ` : '';
    return `<div class="kv"><span><span class="tag ${on ? 'out' : 'late'}">${on ? 'ออนไลน์' : (net.err || 'กำลังเชื่อมต่อ…')}</span> ${txt ? `<span class="note">${txt}</span>` : ''}</span><span class="note">${age != null ? 'อัปเดต ' + (age < 10 ? 'เมื่อกี้' : tm(net.at)) : ''}</span></div>`;
  }
  function renderOrders() {
    if (!active()) return `<div class="panel"><div class="empty">ยังไม่ได้เข้าสู่ระบบออนไลน์ ไปที่ ตั้งค่า → ระบบออนไลน์</div></div>`;
    const list = bills();
    const tab = sub || (!st.orders.length && st.todo.length ? 'todo' : 'new');
    const seg = `<div class="seg" style="margin-bottom:14px">${[['new', 'ออเดอร์ใหม่', st.orders], ['todo', 'รอคิดเงิน', list]].map(([k, name, l]) => `<button data-ordsub="${k}" aria-pressed="${tab === k}">${name}${l.length ? ` <b class="num">(${l.length})</b>` : ''}</button>`).join('')}</div>`;
    if (tab === 'todo') return `${seg}
      ${net.ok === true ? '' : `<div class="panel">${statusLine()}</div>`}
      ${lastDone ? `<div class="panel kv" style="align-items:center"><span>ยกเลิกบิลแล้ว: ${esc(lastDone.who)}</span><button class="btn ghost sm" data-act="ordundo">เอาคืน</button></div>` : ''}
      ${list.length ? list.map(billCard).join('') : '<div class="panel"><div class="empty">ไม่มีบิลรอคิดเงิน</div></div>'}`;
    return `${seg}<div class="panel stack" style="gap:8px">${statusLine()}
      ${curShop() ? '' : `<div class="kv" style="align-items:center"><span>รับออเดอร์จากเมนูลูกค้า</span><button class="btn ${st.open !== false ? 'primary' : 'ghost'} sm" data-act="syncopen">${st.open !== false ? 'เปิดรับอยู่' : 'ปิดรับอยู่'}</button></div>`}
      <p class="note" style="margin:0">ออเดอร์ใหม่จะมีเสียงเตือนเฉพาะตอนเปิดแอปนี้ค้างไว้ ถ้าปิดจอหรือสลับแอป จะไม่มีเสียง</p></div>
      ${st.orders.length ? st.orders.map(orderCard).join('') : '<div class="panel"><div class="empty">ยังไม่มีออเดอร์ใหม่</div></div>'}`;
  }
  // รับออเดอร์ = เก็บเป็นบิลรอคิดเงิน ยังไม่ใส่ตะกร้า
  function accept(id) {
    const o = st.orders.find(x => x.id === id); if (!o) return;
    const groups = byShop(o), me = curShop();
    if (groups.size > 1) {
      // มีของหลายร้าน: เครื่องของร้านรับเฉพาะของตัวเอง ที่เหลือยังเป็นออเดอร์ใหม่ให้ร้านอื่น เครื่องเจ้าของรับทั้งหมด แยกใบให้แต่ละร้าน
      const mine = me ? groups.get(me) || [...groups.values()][0] : [...groups.values()][0], others = [...groups.values()].filter(g => g !== mine);
      st.orders = st.orders.filter(x => x.id !== id); sub = '';
      st.todo = byTime([...st.todo.filter(x => x.id !== id), {...o, items: me ? mine : o.items}]); keep();
      queue({t: 'split', id, keep: mine, status: 'accepted', parts: me ? [{items: others.flat(), status: 'new'}] : others.map(items => ({items, status: 'accepted'}))});
      refresh(); toast(`รับแล้ว ${who(o)} อยู่ในรอคิดเงิน`); return;
    }
    st.orders = st.orders.filter(x => x.id !== id); st.todo = byTime([...st.todo.filter(x => x.id !== id), o]); sub = ''; keep();
    queue({t: 'order', id, status: 'accepted', at: Date.now()});
    refresh(); toast(`รับแล้ว ${who(o)} อยู่ในรอคิดเงิน`);
  }
  function reject(id) {
    if (rejArmed !== id) { rejArmed = id; refresh(); setTimeout(() => { if (rejArmed === id) { rejArmed = ''; if (view === 'orders') refresh() } }, 4000); return }
    const o = st.orders.find(x => x.id === id), groups = o ? byShop(o) : new Map(), me = curShop();
    rejArmed = ''; st.orders = st.orders.filter(x => x.id !== id); keep();
    if (me && groups.size > 1 && groups.has(me)) {   // ไม่รับเฉพาะของร้านนี้ ร้านอื่นยังรับของตัวเองได้
      queue({t: 'split', id, keep: [...groups].filter(([s]) => s !== me).flatMap(([, g]) => g), status: 'new', parts: [{items: groups.get(me), status: 'rejected'}]});
      refresh(); toast('ไม่รับของร้านนี้แล้ว'); return;
    }
    queue({t: 'order', id, status: 'rejected', at: Date.now()}); refresh(); toast('ไม่รับออเดอร์แล้ว');
  }

  /* ---------- หน้าตั้งค่า ---------- */
  function panel() {
    const h = '<h2>ระบบออนไลน์ (ออเดอร์จากเมนู)</h2>';
    if (!configured()) return `<div class="panel stack">${h}<p class="note" style="margin:0">ยังไม่ได้ตั้งค่า ตอนนี้แอปเก็บข้อมูลในเครื่องอย่างเดียวแบบเดิม</p></div>`;
    if (!st.session) return `<div class="panel stack">${h}
      <p class="note" style="margin:0">เข้าสู่ระบบด้วยอีเมลร้าน ครั้งเดียวต่อเครื่อง เพื่อรับออเดอร์จากเมนูลูกค้าและส่งสถานะชุดให้เมนูโชว์ "ไม่ว่าง"</p>
      ${net.err ? `<div class="warnbox">${esc(net.err)}</div>` : ''}
      <label class="f">อีเมลร้าน<input id="syemail" type="email" autocomplete="username" autocapitalize="off" value="${esc(st.lastEmail || '')}"></label>
      <label class="f">รหัสผ่าน<input id="sypass" type="password" autocomplete="current-password"></label>
      <button class="btn primary" data-act="synclogin" ${loginBusy ? 'disabled' : ''}>${loginBusy ? 'กำลังเข้าสู่ระบบ…' : 'เข้าสู่ระบบ'}</button></div>`;
    return `<div class="panel stack">${h}
      <div class="kv"><span class="m">บัญชีร้าน</span><span>${esc(st.session.email)}</span></div>
      ${enabled() ? statusLine() : ''}
      <div class="kv" style="align-items:center"><span>ระบบออนไลน์ในเครื่องนี้</span><button class="btn ${enabled() ? 'primary' : 'ghost'} sm" data-act="syncon">${enabled() ? 'เปิดอยู่' : 'ปิดอยู่'}</button></div>
      <p class="note" style="margin:0">ปิดแล้วเครื่องนี้กลับไปทำงานแบบเดิม (ขายได้ปกติ ไม่รับออเดอร์ ไม่ส่งสถานะชุด) เปิดใหม่ได้ทุกเมื่อ${Shop.joined() ? ' ยอดขายระหว่างปิดจะส่งให้ตอนเปิด' : ' ยอดขายยังเก็บในเครื่องเหมือนเดิม'}</p>
      ${enabled() ? `<div class="kv" style="align-items:center"><span>รับออเดอร์จากเมนูลูกค้า (ทั้งร้าน)</span><button class="btn ${st.open !== false ? 'primary' : 'ghost'} sm" data-act="syncopen">${st.open !== false ? 'เปิดรับอยู่' : 'ปิดรับอยู่'}</button></div>
      <p class="note" style="margin:0">ปิดรับแล้ว เมนูลูกค้าจะกลับไปเป็นแบบเลือกแล้วโชว์หน้าจอให้พนักงาน</p>` : ''}
      ${enabled() && Shop.ownMenu() ? `<div class="kv" style="align-items:center"><span>ใช้เครื่องนี้อัปเดตเมนูลูกค้า</span><button class="btn ${st.menuMain ? 'primary' : 'ghost'} sm" data-act="syncmenu">${st.menuMain ? 'เปิดอยู่' : 'ปิดอยู่'}</button></div>
      <p class="note" style="margin:0">เพิ่ม แก้ ลบสินค้าหรือหมวดในเครื่องนี้ เมนูลูกค้าจะเปลี่ยนตามเองใน 1 นาที ควรเปิดเครื่องเดียว (เครื่องที่ใช้แก้สินค้า) เพราะแต่ละเครื่องยังมีรายการสินค้าของตัวเอง</p>` : ''}
      <button class="btn ghost" data-act="synclogout">ออกจากระบบในเครื่องนี้</button></div>`;
  }

  function click(d) {
    if (d.ordok) { accept(d.ordok); return true }
    if (d.billpay) { charge(d.billpay); return true }
    if (d.billcancel) { cancelBill(d.billcancel); return true }
    if (d.holdto) { const b = bills().find(x => x.id === d.holdto), o = b && b.orders[0]; if (o) hold(o.table_no, o.customer, ($('#hnote')?.value || '').trim(), autoKey(o)); return true }
    if (d.ordsub) { sub = d.ordsub; lastDone = null; render(); $('#main').scrollTop = 0; return true }
    if (d.ordrej) { reject(d.ordrej); return true }
    switch (d.act) {
      case 'synclogin': {
        const email = ($('#syemail')?.value || '').trim(), pw = $('#sypass')?.value || '';
        if (!email || !pw) { toast('ใส่อีเมลและรหัสผ่าน'); return true }
        st.lastEmail = email; loginBusy = true; render();
        login(email, pw).then(() => { loginBusy = false; net.err = ''; render(); toast('เข้าสู่ระบบแล้ว'); poll(true) })
          .catch(e => { loginBusy = false; net.err = e.status === 400 ? 'อีเมลหรือรหัสผ่านไม่ถูกต้อง' : e instanceof TypeError || e.name === 'AbortError' ? 'ไม่มีสัญญาณ ลองใหม่อีกครั้ง' : String(e.message); render() });
        return true;
      }
      case 'syncmenu': st.menuMain = !st.menuMain; keep(); render(); if (st.menuMain) { st.menuHash = ''; menuTouch(0); toast('เครื่องนี้จะอัปเดตเมนูลูกค้า') } return true;
      case 'ordundo': undoCancel(); return true;
      case 'billback': back(); return true;
      case 'billrent': openRent(); return true;
      case 'billnorent': if (bill) { bill.rents = []; render() } return true;
      case 'checkout': return !!bill && openRent();   // ยังมีชุดเช่าในบิล ให้จัดการชุดก่อน
      case 'hold': hold('', '', ''); return true;   // กดครั้งเดียว ได้เลขบิลอัตโนมัติ
      case 'holdmore': holdSheet(); return true;
      case 'holdsave': {
        const v = q => ($(q)?.value || '').trim(), t = v('#htable'), c = v('#hname');
        hold(t, c, v('#hnote')); return true;
      }
      case 'synclogout': st.session = null; st.orders = []; st.todo = []; bill = null; lastDone = null; sub = ''; keep(); render(); toast('ออกจากระบบแล้ว'); return true;
      case 'syncon': st.on = !enabled(); keep(); if (!enabled() && view === 'orders') view = 'sell'; render(); if (enabled()) poll(true); return true;
      case 'syncopen': st.open = st.open === false; keep(); queue({t: 'open', open: st.open}); refresh(); toast(st.open ? 'เปิดรับออเดอร์จากเมนูแล้ว' : 'ปิดรับออเดอร์จากเมนูแล้ว'); return true;
    }
    return false;
  }

  function init() {
    if (!configured()) return;
    setInterval(() => poll(false), POLL_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(true) });
    addEventListener('online', () => poll(true));
    poll(true);
  }

  return {
    active, call, device, menuPush, kick: () => { clearTimeout(kickT); kickT = setTimeout(() => poll(true), 150) }, panel, click, init, costume, goods, menuTouch, busyElsewhere, renderOrders, nextRent, settle, bar, missBox,
    billWho: () => bill ? bill.who : '',
    showTab: () => active(),
    count: () => active() ? st.orders.length : 0,
    todoCount: () => active() ? bills().length : 0,
  };
})();
