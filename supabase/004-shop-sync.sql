-- ขั้นที่ 2: ซิงก์ทั้งร้าน (สินค้า รูป หมวด สต๊อก ยอดขาย การเช่า) ให้ทุกเครื่องเห็นตรงกัน
-- วิธีใช้: Supabase → SQL Editor → New query → วางทั้งไฟล์นี้ → Run (รันซ้ำได้ ไม่เสียข้อมูล)
-- อ่านได้เฉพาะบัญชีร้านที่เข้าสู่ระบบ ลูกค้าอ่านไม่ได้ และทุกการเขียนต้องผ่านฟังก์ชันด้านล่าง

-- ข้อมูลร้านทีละรายการ: kind = product | cat | stock | sale | rental
create table if not exists public.shop_docs (
  kind text not null check (kind in ('product', 'cat', 'stock', 'sale', 'rental')),
  id text not null check (char_length(id) between 1 and 60),
  data jsonb not null default '{}'::jsonb,
  deleted boolean not null default false,
  t bigint,                -- เวลาขาย/เช่า (มิลลิวินาที) ใช้ดูยอดย้อนหลัง
  seq bigint not null,     -- ลำดับการแก้ไข แต่ละเครื่องดึงเฉพาะที่ใหม่กว่าครั้งก่อน
  updated_at timestamptz not null default now(),
  primary key (kind, id)
);
create index if not exists shop_docs_seq_idx on public.shop_docs (seq);
create index if not exists shop_docs_time_idx on public.shop_docs (kind, t);
create sequence if not exists public.shop_docs_seq;

-- รหัสรายการที่รับแล้ว: ส่งซ้ำตอนเน็ตหลุดจะไม่ตัดสต๊อกหรือบันทึกบิลซ้ำ
create table if not exists public.shop_ops (id text primary key, at timestamptz not null default now());

-- สถานะการซิงก์ และหมายเลขเครื่อง (ใช้เป็นตัวอักษรในเลขใบเสร็จ ไม่ให้ซ้ำกัน)
create table if not exists public.shop_sync (
  id int primary key default 1 check (id = 1),
  ready boolean not null default false,
  by_dev text,
  at timestamptz not null default now()
);
insert into public.shop_sync (id) values (1) on conflict (id) do nothing;
create table if not exists public.shop_devices (
  dev text primary key check (char_length(dev) between 1 and 60),
  n int not null unique,
  at timestamptz not null default now()
);

-- ลงทะเบียนเครื่อง คืนหมายเลขเครื่อง 1, 2, 3, ...
create or replace function public.shop_device(p_dev text) returns int
language plpgsql security definer set search_path = public as $$
declare v int;
begin
  perform pg_advisory_xact_lock(7316001);
  select n into v from shop_devices where dev = p_dev;
  if v is null then
    insert into shop_devices (dev, n) values (p_dev, (select coalesce(max(n), 0) + 1 from shop_devices)) returning n into v;
  end if;
  return v;
end $$;

-- เครื่องตั้งต้น: จองสิทธิ์เริ่มซิงก์ (ได้เครื่องเดียว) ถ้าเครื่องก่อนหน้าเริ่มแล้วส่งไม่จบ เครื่องใหม่เริ่มแทนได้
create or replace function public.shop_start(p_dev text) returns text
language plpgsql security definer set search_path = public as $$
declare s shop_sync;
begin
  perform pg_advisory_xact_lock(7316001);
  select * into s from shop_sync where id = 1;
  if s.ready then return 'taken'; end if;
  if s.by_dev is distinct from p_dev then
    delete from shop_docs where true;
    delete from shop_ops where true;
    update shop_sync set by_dev = p_dev, at = now() where id = 1;
  end if;
  return 'ok';
end $$;

-- เครื่องตั้งต้นส่งข้อมูลครบแล้ว เครื่องอื่นเข้าร่วมได้
create or replace function public.shop_ready(p_dev text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update shop_sync set ready = true, at = now() where id = 1 and by_dev = p_dev;
  return found;
end $$;

-- รับรายการแก้ไขจากเครื่องขาย ทั้งชุดสำเร็จพร้อมกันหรือไม่บันทึกเลย
-- แต่ละรายการ: {id, k: kind, i: รหัส, d: ข้อมูลที่เปลี่ยน, del: true, s: {รหัสสินค้า: จำนวนที่บวก/ลบ}}
create or replace function public.shop_push(p_dev text, p_ops jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare o jsonb; cur shop_docs; st record; s shop_sync;
begin
  -- ทีละเครื่อง: ทำให้ลำดับ seq ตรงกับลำดับที่บันทึกจริง เครื่องอื่นจะไม่ดึงข้ามรายการ
  perform pg_advisory_xact_lock(7316001);
  select * into s from shop_sync where id = 1;
  if not s.ready and s.by_dev is distinct from p_dev then return 'not_started'; end if;
  for o in select * from jsonb_array_elements(p_ops) loop
    insert into shop_ops (id) values (o->>'id') on conflict do nothing;
    if not found then continue; end if;
    if o ? 'k' then
      select * into cur from shop_docs where kind = o->>'k' and id = o->>'i';
      if found and cur.deleted then
        null;   -- ลบไปแล้วจากเครื่องอื่น ไม่ปลุกกลับมา
      elsif coalesce((o->>'del')::boolean, false) then
        update shop_docs set deleted = true, seq = nextval('shop_docs_seq'), updated_at = now() where kind = o->>'k' and id = o->>'i';
      else
        -- คืนชุดเดียวกันจากสองเครื่อง: นับครั้งแรกครั้งเดียว ไม่บวกสต๊อกซ้ำ
        if o->>'k' = 'rental' and cur.data->>'status' = 'returned' then continue; end if;
        insert into shop_docs (kind, id, data, t, seq)
          values (o->>'k', o->>'i', coalesce(o->'d', '{}'::jsonb), (o->'d'->>'time')::numeric::bigint, nextval('shop_docs_seq'))
          on conflict (kind, id) do update set data = shop_docs.data || excluded.data, t = coalesce(excluded.t, shop_docs.t),
            seq = excluded.seq, updated_at = now();
      end if;
    end if;
    -- สต๊อกส่งเป็นจำนวนที่เปลี่ยน ไม่ใช่ยอดคงเหลือ สองเครื่องขายพร้อมกันจึงหักครบทั้งคู่
    for st in select key, value from jsonb_each_text(coalesce(o->'s', '{}'::jsonb)) loop
      insert into shop_docs (kind, id, data, seq) values ('stock', st.key, jsonb_build_object('n', st.value::numeric), nextval('shop_docs_seq'))
        on conflict (kind, id) do update set data = jsonb_build_object('n', coalesce((shop_docs.data->>'n')::numeric, 0) + st.value::numeric),
          seq = excluded.seq, updated_at = now();
    end loop;
  end loop;
  return 'ok';
end $$;

-- ===== สิทธิ์ (RLS) =====
alter table public.shop_docs enable row level security;
alter table public.shop_ops enable row level security;
alter table public.shop_sync enable row level security;
alter table public.shop_devices enable row level security;
drop policy if exists "shop reads docs" on public.shop_docs;
create policy "shop reads docs" on public.shop_docs for select to authenticated using (true);
drop policy if exists "shop reads sync" on public.shop_sync;
create policy "shop reads sync" on public.shop_sync for select to authenticated using (true);

revoke all on public.shop_docs, public.shop_ops, public.shop_sync, public.shop_devices from anon, authenticated;
revoke all on sequence public.shop_docs_seq from anon, authenticated;
grant select on public.shop_docs, public.shop_sync to authenticated;
revoke all on function public.shop_device(text), public.shop_start(text), public.shop_ready(text), public.shop_push(text, jsonb) from public, anon;
grant execute on function public.shop_device(text), public.shop_start(text), public.shop_ready(text), public.shop_push(text, jsonb) to authenticated;
notify pgrst, 'reload schema';
