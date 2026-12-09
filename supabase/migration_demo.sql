-- ============================================================
-- Хэн авчваа: demo migration (changes only, safe order)
-- Run this in Supabase -> SQL Editor after the original schema.sql
-- ============================================================

-- 1. Drop equipment_qr table and its policies (QR removed)
drop table if exists equipment_qr cascade;

-- 2. Drop notifications table and its policies (notifications removed)
drop table if exists notifications cascade;

-- 3. Make student_code nullable, drop unique constraint
alter table profiles
  alter column student_code drop not null;

do $$
begin
  if exists (
    select 1 from pg_constraint
    where conrelid = 'profiles'::regclass
      and conname = 'profiles_student_code_key'
      and contype = 'u'
  ) then
    alter table profiles drop constraint profiles_student_code_key;
  end if;
end $$;

-- 4. Rewrite handle_new_user(): demo mode, any email, roles by username
create or replace function handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  declare new_role text := 'BORROWER';
  if coalesce(new.raw_user_meta_data->>'full_name', new.email) ilike 'custodian' then
    new_role := 'CUSTODIAN';
  elsif coalesce(new.raw_user_meta_data->>'full_name', new.email) ilike 'admin' then
    new_role := 'CUSTODIAN';
  end if;

  insert into profiles (id, email, full_name, student_code, role)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'full_name', new.email),
    null,
    new_role
  );
  return new;
end $$;
-- 5. Rewrite create_borrow_request(): remove notifications
create or replace function create_borrow_request(p_equipment_id bigint, p_purpose text, p_days int)
returns text
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  eq equipment%rowtype;
  req_id bigint;
begin
  if my_role() is null then raise exception 'Account is suspended or not logged in'; end if;
  if p_days < 1 or p_days > 7 then raise exception 'Days must be between 1 and 7'; end if;

  select * into eq from equipment where id = p_equipment_id for update;
  if eq.id is null then raise exception 'Equipment not found'; end if;

  if eq.status <> 'AVAILABLE' then
    insert into borrow_requests (equipment_id, borrower_id, purpose, days, status)
    values (p_equipment_id, me, p_purpose, p_days, 'REJECTED');
    return 'REJECTED';
  end if;

  insert into borrow_requests (equipment_id, borrower_id, purpose, days, status)
  values (p_equipment_id, me, p_purpose, p_days, 'PENDING') returning id into req_id;

  return 'PENDING';
end $$;

-- 6. Rewrite decide_request(): staff-only, verify availability on approve, remove notifications
create or replace function decide_request(p_request_id bigint, p_approve boolean)
returns void
language plpgsql security definer set search_path = public as $$
declare
  req borrow_requests%rowtype;
  eq equipment%rowtype;
begin
  if my_role() not in ('CUSTODIAN', 'ADMIN') then raise exception 'Staff only'; end if;

  select * into req from borrow_requests where id = p_request_id for update;
  if req.id is null or req.status <> 'PENDING' then raise exception 'Request is not pending'; end if;

  select * into eq from equipment where id = req.equipment_id for update;

  if p_approve then
    if eq.status <> 'AVAILABLE' then
      update borrow_requests set status = 'REJECTED' where id = p_request_id;
      return;
    end if;
    update borrow_requests set status = 'APPROVED' where id = p_request_id;
  else
    update borrow_requests set status = 'REJECTED' where id = p_request_id;
  end if;
end $$;

-- 7. Replace confirm_handover with handover(request_id): staff-only, no QR
create or replace function handover(p_request_id bigint)
returns void
language plpgsql security definer set search_path = public as $$
declare
  req borrow_requests%rowtype;
  eq equipment%rowtype;
begin
  if my_role() not in ('CUSTODIAN', 'ADMIN') then raise exception 'Staff only'; end if;

  select * into req from borrow_requests where id = p_request_id for update;
  if req.id is null then raise exception 'Request not found'; end if;
  if req.status <> 'APPROVED' then raise exception 'Request is not approved'; end if;

  select * into eq from equipment where id = req.equipment_id for update;
  if eq.id is null then raise exception 'Equipment not found'; end if;
  if eq.status <> 'AVAILABLE' then raise exception 'Device is no longer available'; end if;

  update equipment
     set status = 'IN_USE', current_holder = req.borrower_id,
         due_date = now() + make_interval(days => req.days)
   where id = eq.id;

  update borrow_requests
     set status = 'COMPLETED', due_date = now() + make_interval(days => req.days)
   where id = req.id;

  insert into transactions (equipment_id, borrower_id, request_id, type)
  values (eq.id, req.borrower_id, req.id, 'HANDOVER');
end $$;
-- 8. Rewrite process_return(equipment_id, note, damaged): no trust score, no notifications
create or replace function process_return(p_equipment_id bigint, p_note text, p_damaged boolean)
returns text
language plpgsql security definer set search_path = public as $$
declare
  eq equipment%rowtype;
  new_status text;
begin
  if my_role() not in ('CUSTODIAN', 'ADMIN') then raise exception 'Staff only'; end if;

  select * into eq from equipment where id = p_equipment_id for update;
  if eq.id is null then raise exception 'Equipment not found'; end if;
  if eq.status <> 'IN_USE' then raise exception 'This device is not checked out'; end if;

  if p_damaged then
    new_status := 'REPAIR';
  else
    new_status := 'AVAILABLE';
  end if;

  update equipment
     set status = new_status, current_holder = null, due_date = null
   where id = eq.id;

  insert into transactions (equipment_id, borrower_id, request_id, type, condition_note)
  values (eq.id, eq.current_holder, null, 'RETURN', coalesce(p_note, ''));

  return new_status;
end $$;

-- 9. Drop send_due_reminders() and its revoke (not needed in demo)
drop function if exists send_due_reminders() cascade;

-- 10. Drop equipment_qr and notifications policies (tables already dropped by cascade)
drop policy if exists "qr: staff read" on equipment_qr;
drop policy if exists "qr: staff insert" on equipment_qr;
drop policy if exists "notifications: read own" on notifications;
drop policy if exists "notifications: mark own read" on notifications;

-- 11. Revoke anon execute on remaining RPC functions
revoke execute on function create_borrow_request(bigint, text, int) from anon;
revoke execute on function decide_request(bigint, boolean) from anon;
revoke execute on function handover(bigint) from anon;
revoke execute on function process_return(bigint, text, boolean) from anon;

-- 12. Table-level permissions for authenticated users (RLS policies still apply row-level)
grant select, update on profiles to authenticated;
grant select, insert, update on equipment to authenticated;
grant select, update on borrow_requests to authenticated;
grant select on transactions to authenticated;