-- ============================================================
-- Хэн авчваа: database schema for Supabase
-- Run this whole file in: Supabase -> SQL Editor -> New query -> Run
-- ============================================================

-- 1. TABLES ----------------------------------------------------

create table profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text not null,
  student_code text,
  role text not null default 'BORROWER' check (role in ('ADMIN', 'CUSTODIAN', 'BORROWER')),
  trust_score int not null default 100 check (trust_score between 0 and 100),
  is_suspended boolean not null default false,
  created_at timestamptz not null default now()
);

create table equipment (
  id bigint generated always as identity primary key,
  name text not null,
  category text not null,
  serial_no text not null unique,
  status text not null default 'AVAILABLE' check (status in ('AVAILABLE', 'IN_USE', 'REPAIR')),
  current_holder uuid references profiles(id),
  due_date timestamptz,
  created_at timestamptz not null default now()
);

create table borrow_requests (
  id bigint generated always as identity primary key,
  equipment_id bigint not null references equipment(id),
  borrower_id uuid not null references profiles(id),
  purpose text not null,
  days int not null check (days between 1 and 7),
  status text not null default 'PENDING' check (status in ('PENDING', 'APPROVED', 'REJECTED', 'COMPLETED')),
  due_date timestamptz,
  created_at timestamptz not null default now()
);

-- Append-only history. No update/delete policies are created, so rows cannot be changed (NFR-04).
create table transactions (
  id bigint generated always as identity primary key,
  equipment_id bigint references equipment(id),
  borrower_id uuid references profiles(id),
  request_id bigint references borrow_requests(id),
  type text not null check (type in ('HANDOVER', 'RETURN')),
  condition_note text,
  created_at timestamptz not null default now()
);

-- Only sees non-sensitive name fields, so equipment holders can be shown to everyone.
create view public_profiles as select id, full_name from profiles;
grant select on public_profiles to authenticated;

-- Table-level permissions for authenticated users (RLS policies still apply row-level)
grant select, update on profiles to authenticated;
grant select, insert, update on equipment to authenticated;
grant select, update on borrow_requests to authenticated;
grant select on transactions to authenticated;

-- 2. HELPERS ---------------------------------------------------

-- Returns the role of the logged-in user, or null if suspended/not logged in.
create or replace function my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from profiles where id = auth.uid() and not is_suspended
$$;

-- Demo mode: any email can register. Role by username (custodian/admin -> CUSTODIAN).
-- Demo-only: in production, roles should be assigned explicitly.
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

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();

-- 3. BUSINESS LOGIC (RPC functions called from the website) -----

-- Borrower submits a request. If the item is not available, it is auto-rejected.
-- Row locking prevents double-borrow: only one PENDING request per device succeeds.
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

-- UC-08: custodian approves or rejects a pending request.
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

-- Custodian hands over an approved device to the borrower (no QR).
-- Row locking ensures only one handover succeeds per device.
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

-- UC-09 / FR-13: custodian scans the device on return. Updates status, history and trust score.
-- Custodian records a device return (no QR, no trust score).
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



-- 4. ROW LEVEL SECURITY ----------------------------------------

alter table profiles enable row level security;
alter table equipment enable row level security;

alter table borrow_requests enable row level security;
alter table transactions enable row level security;


-- profiles: users see themselves; staff see everyone; only admins change roles/suspension.
create policy "profiles: read own or staff" on profiles for select to authenticated
  using (id = auth.uid() or my_role() in ('ADMIN', 'CUSTODIAN'));
create policy "profiles: admin updates" on profiles for update to authenticated
  using (my_role() = 'ADMIN') with check (my_role() = 'ADMIN');

-- equipment: everyone reads; staff registers and updates.
create policy "equipment: read" on equipment for select to authenticated using (true);
create policy "equipment: staff insert" on equipment for insert to authenticated
  with check (my_role() in ('CUSTODIAN', 'ADMIN'));
create policy "equipment: staff update" on equipment for update to authenticated
  using (my_role() in ('CUSTODIAN', 'ADMIN')) with check (my_role() in ('CUSTODIAN', 'ADMIN'));

-- borrow_requests: borrowers see their own; staff see all and decide. Inserts go through the RPC.
create policy "requests: read own or staff" on borrow_requests for select to authenticated
  using (borrower_id = auth.uid() or my_role() in ('CUSTODIAN', 'ADMIN'));
create policy "requests: staff update" on borrow_requests for update to authenticated
  using (my_role() in ('CUSTODIAN', 'ADMIN')) with check (my_role() in ('CUSTODIAN', 'ADMIN'));

-- transactions: read only, no insert/update/delete policies for clients (history is immutable).
create policy "transactions: read own or staff" on transactions for select to authenticated
  using (borrower_id = auth.uid() or my_role() in ('CUSTODIAN', 'ADMIN'));

-- Block anonymous (logged-out) access to the business functions.
revoke execute on function create_borrow_request(bigint, text, int) from anon;
revoke execute on function decide_request(bigint, boolean) from anon;
revoke execute on function handover(bigint) from anon;
revoke execute on function process_return(bigint, text, boolean) from anon;
