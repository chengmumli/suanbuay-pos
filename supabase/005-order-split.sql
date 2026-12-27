-- ขั้นที่ 3: แยกออเดอร์จากเมนูลูกค้าไปตามร้าน (ใช้คู่กับ "ร้านค้า" ในหน้าตั้งค่าของ POS)
-- วิธีใช้: Supabase → SQL Editor → New query → วางทั้งไฟล์นี้ → Run (รันซ้ำได้ ไม่เสียข้อมูล)

-- กันสแปมเฉพาะลูกค้า: พนักงานที่เข้าสู่ระบบแล้วบันทึกบิลได้เสมอ แม้ปิดรับออเดอร์จากเมนูอยู่
create or replace function public.orders_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.status := 'new';
  new.handled_at := null;
  if current_setting('role', true) = 'authenticated' then return new; end if;
  if not (select ordering_open from shop_state where id = 1) then
    raise exception 'ordering closed';
  end if;
  if (select count(*) from orders where device = new.device and created_at > now() - interval '5 minutes') >= 3 then
    raise exception 'too many orders from this device';
  end if;
  if (select count(*) from orders where status = 'new' and created_at > now() - interval '30 minutes') >= 40 then
    raise exception 'too many pending orders';
  end if;
  new.created_at := now();
  return new;
end $$;

-- แยกออเดอร์ใหม่หนึ่งใบเป็นหลายใบในครั้งเดียว ถ้าเครื่องอื่นจัดการใบนี้ไปแล้วจะตอบ 'gone' และไม่แก้อะไร
-- p_keep = รายการที่เหลือในใบเดิม, p_status = สถานะใบเดิม, p_parts = [{items, status}, ...] ใบที่แยกออกมา
create or replace function public.order_split(p_id uuid, p_keep jsonb, p_status text, p_parts jsonb) returns text
language plpgsql security invoker set search_path = public as $$
declare o orders; x jsonb; v uuid;
begin
  select * into o from orders where id = p_id and status = 'new' for update;
  if not found then return 'gone'; end if;
  update orders set items = p_keep, status = p_status where id = p_id;
  for x in select * from jsonb_array_elements(p_parts) loop
    v := gen_random_uuid();
    insert into orders (id, created_at, table_no, customer, note, items, device)
      values (v, o.created_at, o.table_no, o.customer, o.note, x->'items', o.device);
    if x->>'status' <> 'new' then
      update orders set status = x->>'status', handled_at = case when x->>'status' = 'rejected' then now() end where id = v;
    end if;
  end loop;
  return 'ok';
end $$;
revoke all on function public.order_split(uuid, jsonb, text, jsonb) from public, anon;
grant execute on function public.order_split(uuid, jsonb, text, jsonb) to authenticated;
notify pgrst, 'reload schema';
