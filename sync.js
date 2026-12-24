/* ระบบออนไลน์ของ POS (ขั้นที่ 1)
   - รับออเดอร์ที่ลูกค้าส่งจากหน้าเมนู (แท็บ "ออเดอร์" → ออเดอร์ใหม่)
   - ออเดอร์ที่รับแล้วแต่ยังไม่เสร็จ พนักงานทุกเครื่องเห็นเหมือนกัน (แท็บ "ออเดอร์" → รอจัดการ)
     ในฐานข้อมูล: status = accepted และ handled_at ว่าง = รอจัดการ, มี handled_at = เสร็จแล้ว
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
  st.outbox = st.outbox || []; st.remote = st.remote || {}; st.orders = st.orders || []; st.todo = st.todo || []; st.seen = st.seen || [];
  const keep = () => { try { localStorage.setItem(LK, JSON.stringify(st)) } catch (e) {} };

  let net = {ok: null, at: 0, err: ''}, busy = false, again = false, n = 0, lastNag = 0, loginBusy = false, rejArmed = '', sub = '', lastDone = null;

  const configured = () => !!(BASE && KEY);
  const enabled = () => configured() && st.on !== false;           // สวิตช์ในเครื่องนี้
  const active = () => enabled() && !!(st.session && st.session.refresh);

  /* ---------- เรียก Supabase ---------- */
  async function call(path, {method = 'GET', body, auth = true, prefer} = {}) {
    const h = {apikey: KEY, 'Content-Type': 'application/json'};
    if (auth) { const t = await token(); if (t) h.Authorization = 'Bearer ' + t }
    if (prefer) h.Prefer = prefer;
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 10000);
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
  // แยกออเดอร์ใหม่กับรอจัดการ โดยนับรายการที่กดในเครื่องนี้แต่ยังส่งไม่ถึงระบบด้วย (กันการ์ดเด้งกลับมา)
  function setOrders(rows) {
    const last = {}; st.outbox.forEach(j => { if (j.t === 'order') last[j.id] = j.status });
    const state = o => last[o.id] === 'undo' ? 'accepted' : last[o.id] || o.status;
    st.orders = rows.filter(o => state(o) === 'new');
    st.todo = rows.filter(o => state(o) === 'accepted');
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
      if (force || n % 3 === 0) {
        const rows = await call('/rest/v1/costume_status?select=code,is_out,rental_id,updated_at&order=updated_at.asc' + (st.since ? '&updated_at=gt.' + encodeURIComponent(st.since) : ''));
        (rows || []).forEach(r => { st.remote[r.code] = {out: r.is_out, rental: r.rental_id, at: r.updated_at}; st.since = r.updated_at });
      }
      if (force || n % 6 === 0) {
        const s = await call('/rest/v1/shop_state?id=eq.1&select=ordering_open');
        if (s && s[0]) st.open = !!s[0].ordering_open;
      }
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
        if (e.status && e.status >= 400 && e.status < 500 && e.status !== 401) { st.outbox.shift(); keep(); continue }  // ข้อมูลผิด ทิ้งไป ไม่ให้ค้างคิว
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
  let menuT = null;
  function menuTouch(delay = 1500) {
    if (!enabled() || !st.menuMain) return;
    clearTimeout(menuT);
    menuT = setTimeout(() => {
      try { if (hash(JSON.stringify(menuData())) === st.menuHash) return } catch (e) { return }
      if (!st.outbox.some(j => j.t === 'menu')) queue({t: 'menu'});
    }, delay);
  }

  /* ---------- ออเดอร์ ---------- */
  const who = o => (o.table_no ? 'โต๊ะ ' + o.table_no : '') + (o.customer ? (o.table_no ? ' · ' : '') + o.customer : '') || 'ไม่ระบุโต๊ะ';
  const ago = t => { const m = Math.max(0, Math.round((Date.now() - new Date(t)) / 60e3)); return m < 1 ? 'เมื่อกี้' : m < 60 ? m + ' นาทีที่แล้ว' : tm(new Date(t).getTime()) };
  function findLocal(it) {
    return (it.code && S.products.find(p => p.code === it.code)) || prod(it.id) || S.products.find(p => p.code === it.id) || S.products.find(p => p.name === it.name);
  }
  const LATE_MS = 15 * 60e3;   // รอเกิน 15 นาที ขึ้นสีเตือน
  function orderCard(o) {
    const lines = (o.items || []).map(it => {
      const p = findLocal(it), rent = p ? isRent(p.cat) : !!it.rent;
      const warn = !p ? 'ไม่พบในเครื่องนี้' : rent && (p.stock <= 0 || busyElsewhere(p)) ? 'ชุดไม่ว่าง' : !rent && p.stock < (it.qty || 1) ? 'ของไม่พอ' : '';
      return `<div class="kv"><span>${it.code ? `<b>${esc(it.code)}</b> ` : ''}${esc(it.name || (p && p.name) || '')} × ${Number(it.qty) || 1}${warn ? ` <span class="tag late">${warn}</span>` : ''}</span><span class="num">${p ? baht((p.price || 0) * (Number(it.qty) || 1)) : ''}</span></div>`;
    }).join('');
    return `<div class="panel stack" style="gap:8px"><div class="kv"><b>${esc(who(o))}</b><span class="note">${ago(o.created_at)}</span></div>
      ${lines}${o.note ? `<div class="warnbox">${esc(o.note)}</div>` : ''}
      <div class="row2"><button class="btn ghost" data-ordrej="${esc(o.id)}">${rejArmed === o.id ? 'แตะอีกครั้งเพื่อยืนยัน' : 'ไม่รับ'}</button><button class="btn primary" data-ordok="${esc(o.id)}">รับออเดอร์</button></div></div>`;
  }
  // การ์ดของออเดอร์ที่รับแล้ว: ให้พนักงานดูว่าต้องเตรียมอะไร ให้โต๊ะไหน
  function todoCard(o) {
    const at = new Date(o.created_at), old = at.toDateString() !== new Date().toDateString(), late = Date.now() - at > LATE_MS;
    const when = old ? at.toLocaleDateString('th-TH', {day: 'numeric', month: 'short'}) + ' ' + tm(at.getTime()) : ago(o.created_at);
    const lines = (o.items || []).map(it => {
      const p = findLocal(it);
      return `<div class="kv" style="font-size:16px"><span>${it.code ? `<b>${esc(it.code)}</b> ` : ''}${esc(it.name || (p && p.name) || '')}</span><b class="num">× ${Number(it.qty) || 1}</b></div>`;
    }).join('');
    return `<div class="panel stack" style="gap:8px"><div class="kv"><b style="font-size:18px">${esc(who(o))}</b><span class="${late ? 'tag late' : 'note'}">${when}</span></div>
      ${lines}${o.note ? `<div class="warnbox">${esc(o.note)}</div>` : ''}
      <button class="btn primary" data-orddone="${esc(o.id)}">เสร็จแล้ว</button></div>`;
  }
  function statusLine() {
    const on = net.ok === true, age = net.at ? Math.round((Date.now() - net.at) / 1000) : null;
    const txt = st.outbox.length ? `รอส่ง ${st.outbox.length} รายการ` : '';
    return `<div class="kv"><span><span class="tag ${on ? 'out' : 'late'}">${on ? 'ออนไลน์' : (net.err || 'กำลังเชื่อมต่อ…')}</span> ${txt ? `<span class="note">${txt}</span>` : ''}</span><span class="note">${age != null ? 'อัปเดต ' + (age < 10 ? 'เมื่อกี้' : tm(net.at)) : ''}</span></div>`;
  }
  function renderOrders() {
    if (!active()) return `<div class="panel"><div class="empty">ยังไม่ได้เข้าสู่ระบบออนไลน์ ไปที่ ตั้งค่า → ระบบออนไลน์</div></div>`;
    const tab = sub || (!st.orders.length && st.todo.length ? 'todo' : 'new');
    const seg = `<div class="seg" style="margin-bottom:14px">${[['new', 'ออเดอร์ใหม่', st.orders], ['todo', 'รอจัดการ', st.todo]].map(([k, name, l]) => `<button data-ordsub="${k}" aria-pressed="${tab === k}">${name}${l.length ? ` <b class="num">(${l.length})</b>` : ''}</button>`).join('')}</div>`;
    if (tab === 'todo') return `${seg}
      ${net.ok === true ? '' : `<div class="panel">${statusLine()}</div>`}
      ${lastDone ? `<div class="panel kv" style="align-items:center"><span>เสร็จแล้ว: ${esc(who(lastDone))}</span><button class="btn ghost sm" data-act="ordundo">เอาคืน</button></div>` : ''}
      ${st.todo.length ? st.todo.map(todoCard).join('') : '<div class="panel"><div class="empty">ไม่มีออเดอร์รอจัดการ</div></div>'}`;
    return `${seg}<div class="panel stack" style="gap:8px">${statusLine()}
      <div class="kv" style="align-items:center"><span>รับออเดอร์จากเมนูลูกค้า</span><button class="btn ${st.open !== false ? 'primary' : 'ghost'} sm" data-act="syncopen">${st.open !== false ? 'เปิดรับอยู่' : 'ปิดรับอยู่'}</button></div>
      <p class="note" style="margin:0">ออเดอร์ใหม่จะมีเสียงเตือนเฉพาะตอนเปิดแอปนี้ค้างไว้ ถ้าปิดจอหรือสลับแอป จะไม่มีเสียง</p></div>
      ${st.orders.length ? st.orders.map(orderCard).join('') : '<div class="panel"><div class="empty">ยังไม่มีออเดอร์ใหม่</div></div>'}`;
  }
  const byTime = l => l.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  function done(id) {
    const o = st.todo.find(x => x.id === id); if (!o) return;
    lastDone = o; setTimeout(() => { if (lastDone === o) { lastDone = null; if (view === 'orders' && !$('#layer').innerHTML) refresh() } }, 30e3); st.todo = st.todo.filter(x => x.id !== id); sub = 'todo'; keep();
    queue({t: 'order', id, status: 'done', at: Date.now()}); refresh();
  }
  function undoDone() {
    const o = lastDone; if (!o) return;
    lastDone = null; st.todo = byTime([...st.todo.filter(x => x.id !== o.id), o]); keep();
    queue({t: 'order', id: o.id, status: 'undo', at: Date.now()}); refresh();
  }
  let rentQueue = [];
  function accept(id) {
    const o = st.orders.find(x => x.id === id); if (!o) return;
    let added = 0; const miss = []; rentQueue = [];
    (o.items || []).forEach(it => {
      const p = findLocal(it), q = Math.max(1, Number(it.qty) || 1);
      if (!p) { miss.push(it.code || it.name); return }
      if (isRent(p.cat)) { if (p.stock > 0 && !busyElsewhere(p)) rentQueue.push(p.id); else miss.push(p.code || p.name); return }
      const c = cart.find(x => x.pid === p.id), have = c ? c.qty : 0, can = Math.max(0, Math.min(q, p.stock - have));
      if (can) { if (c) c.qty += can; else cart.push({pid: p.id, qty: can}); added += can }
      if (can < q) miss.push(p.name);
    });
    st.orders = st.orders.filter(x => x.id !== id); st.todo = byTime([...st.todo.filter(x => x.id !== id), o]); keep();
    queue({t: 'order', id, status: 'accepted', at: Date.now()});
    rentWho = who(o);
    view = 'sell'; render();
    toast((added ? `ใส่ตะกร้าแล้ว ${added} ชิ้น` : 'รับออเดอร์แล้ว') + (miss.length ? ` · ไม่ว่าง/ไม่พบ: ${miss.join(', ')}` : ''));
    nextRent();
  }
  let rentWho = '';
  // เปิดหน้าเช่าชุดทีละชุดจากออเดอร์ (เรียกซ้ำหลังรับเงินค่าเช่าแต่ละชุด)
  function nextRent() {
    const pid = rentQueue.shift(); if (!pid) return false;
    const p = prod(pid); if (!p || p.stock <= 0) return nextRent();
    rentForm = {pid, qty: 1, method: 'cash', hours: S.rentHours, customer: rentWho, phone: ''};
    rentSheet(); return true;
  }
  function reject(id) {
    if (rejArmed !== id) { rejArmed = id; refresh(); setTimeout(() => { if (rejArmed === id) { rejArmed = ''; if (view === 'orders') refresh() } }, 4000); return }
    rejArmed = ''; st.orders = st.orders.filter(x => x.id !== id); keep();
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
      <p class="note" style="margin:0">ปิดแล้วเครื่องนี้กลับไปทำงานแบบเดิม (ขายได้ปกติ ไม่รับออเดอร์ ไม่ส่งสถานะชุด) เปิดใหม่ได้ทุกเมื่อ ยอดขายยังเก็บในเครื่องเหมือนเดิม</p>
      ${enabled() ? `<div class="kv" style="align-items:center"><span>รับออเดอร์จากเมนูลูกค้า (ทั้งร้าน)</span><button class="btn ${st.open !== false ? 'primary' : 'ghost'} sm" data-act="syncopen">${st.open !== false ? 'เปิดรับอยู่' : 'ปิดรับอยู่'}</button></div>
      <p class="note" style="margin:0">ปิดรับแล้ว เมนูลูกค้าจะกลับไปเป็นแบบเลือกแล้วโชว์หน้าจอให้พนักงาน</p>` : ''}
      ${enabled() ? `<div class="kv" style="align-items:center"><span>ใช้เครื่องนี้อัปเดตเมนูลูกค้า</span><button class="btn ${st.menuMain ? 'primary' : 'ghost'} sm" data-act="syncmenu">${st.menuMain ? 'เปิดอยู่' : 'ปิดอยู่'}</button></div>
      <p class="note" style="margin:0">เพิ่ม แก้ ลบสินค้าหรือหมวดในเครื่องนี้ เมนูลูกค้าจะเปลี่ยนตามเองใน 1 นาที ควรเปิดเครื่องเดียว (เครื่องที่ใช้แก้สินค้า) เพราะแต่ละเครื่องยังมีรายการสินค้าของตัวเอง</p>` : ''}
      <button class="btn ghost" data-act="synclogout">ออกจากระบบในเครื่องนี้</button></div>`;
  }

  function click(d) {
    if (d.ordok) { accept(d.ordok); return true }
    if (d.orddone) { done(d.orddone); return true }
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
      case 'ordundo': undoDone(); return true;
      case 'synclogout': st.session = null; st.orders = []; st.todo = []; lastDone = null; sub = ''; keep(); render(); toast('ออกจากระบบแล้ว'); return true;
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
    active, panel, click, init, costume, goods, menuTouch, busyElsewhere, renderOrders, nextRent,
    showTab: () => active(),
    count: () => active() ? st.orders.length : 0,
    todoCount: () => active() ? st.todo.length : 0,
  };
})();
