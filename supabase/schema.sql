-- ============================================================
-- Хэн авчваа: database schema for Supabase
-- Run this whole file in: Supabase -> SQL Editor -> New query -> Run
-- ============================================================

-- 1. TABLES ----------------------------------------------------

create table profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text not null,
  student_code text unique,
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

-- QR codes live in their own table so borrowers cannot read them from the equipment list.
create table equipment_qr (
  equipment_id bigint primary key references equipment(id) on delete cascade,
  qr_code text not null unique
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

create table notifications (
  id bigint generated always as identity primary key,
  user_id uuid not null references profiles(id) on delete cascade,
  message text not null,
  is_read boolean not null default false,
  created_at timestamptz not null default now()
);

-- Only sees non-sensitive name fields, so equipment holders can be shown to everyone.
create view public_profiles as select id, full_name from profiles;
grant select on public_profiles to authenticated;

-- 2. HELPERS ---------------------------------------------------

-- Returns the role of the logged-in user, or null if suspended/not logged in.
create or replace function my_role() returns text
language sql stable security definer set search_path = public as $$
  select role from profiles where id = auth.uid() and not is_suspended
$$;

-- Only @student.edu.mn accounts can register (FR-01). Creates the profile automatically.
create or replace function handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.email not like '%@student.edu.mn' then
    raise exception 'Only @student.edu.mn school accounts can register';
  end if;
  insert into profiles (id, email, full_name, student_code)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'full_name', new.email),
    nullif(new.raw_user_meta_data->>'student_code', '')
  );
  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();

-- 3. BUSINESS LOGIC (RPC functions called from the website) -----

-- FR-05 / FR-06: borrower submits a request. If the item is not available, it is auto-rejected.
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
    insert into notifications (user_id, message)
    values (me, 'Request rejected: ' || eq.name || ' is not available right now.');
    return 'REJECTED';
  end if;

  insert into borrow_requests (equipment_id, borrower_id, purpose, days, status)
  values (p_equipment_id, me, p_purpose, p_days, 'PENDING') returning id into req_id;

  insert into notifications (user_id, message)
  select id, 'New borrow request for ' || eq.name || ' (request #' || req_id || ')'
  from profiles where role in ('CUSTODIAN', 'ADMIN') and not is_suspended;

  return 'PENDING';
end $$;

-- UC-08: custodian approves or rejects a pending request.
create or replace function decide_request(p_request_id bigint, p_approve boolean)
returns void
language plpgsql security definer set search_path = public as $$
declare
  req borrow_requests%rowtype;
  eq_name text;
begin
  if my_role() not in ('CUSTODIAN', 'ADMIN') then raise exception 'Staff only'; end if;

  select * into req from borrow_requests where id = p_request_id for update;
  if req.id is null or req.status <> 'PENDING' then raise exception 'Request is not pending'; end if;

  select name into eq_name from equipment where id = req.equipment_id;

  update borrow_requests
     set status = case when p_approve then 'APPROVED' else 'REJECTED' end
   where id = p_request_id;

  insert into notifications (user_id, message)
  values (req.borrower_id, 'Your request for ' || eq_name || case
    when p_approve then ' was approved. Scan the device QR code when you meet the custodian.'
    else ' was rejected.' end);
end $$;

-- UC-04 / NFR-03: borrower scans the device QR to receive it. Row locks ensure only one handover succeeds.
create or replace function confirm_handover(p_request_id bigint, p_qr text)
returns void
language plpgsql security definer set search_path = public as $$
declare
  req borrow_requests%rowtype;
  eq equipment%rowtype;
begin
  select * into req from borrow_requests
   where id = p_request_id and borrower_id = auth.uid() for update;
  if req.id is null then raise exception 'Request not found'; end if;
  if req.status <> 'APPROVED' then raise exception 'Request is not approved'; end if;

  select e.* into eq from equipment e
    join equipment_qr q on q.equipment_id = e.id
   where e.id = req.equipment_id and q.qr_code = p_qr
   for update of e;
  if eq.id is null then raise exception 'Wrong QR code: this is not the requested device'; end if;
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
create or replace function process_return(p_qr text, p_note text, p_damaged boolean)
returns text
language plpgsql security definer set search_path = public as $$
declare
  eq equipment%rowtype;
  holder uuid;
  late boolean;
  delta int := 5;
  new_status text;
begin
  if my_role() not in ('CUSTODIAN', 'ADMIN') then raise exception 'Staff only'; end if;

  select e.* into eq from equipment e
    join equipment_qr q on q.equipment_id = e.id
   where q.qr_code = p_qr
   for update of e;
  if eq.id is null then raise exception 'Unknown QR code'; end if;
  if eq.status <> 'IN_USE' then raise exception 'This device is not checked out'; end if;

  holder := eq.current_holder;
  late := eq.due_date is not null and now() > eq.due_date;

  if late then delta := delta - 10; end if;
  if p_damaged then
    delta := delta - 15;
    new_status := 'REPAIR';
  else
    new_status := 'AVAILABLE';
  end if;

  update equipment set status = new_status, current_holder = null, due_date = null where id = eq.id;

  update profiles
     set trust_score = greatest(0, least(100, trust_score + delta))
   where id = holder;

  insert into transactions (equipment_id, borrower_id, type, condition_note)
  values (eq.id, holder, 'RETURN',
          coalesce(p_note, '') || case when p_damaged then ' [DAMAGED]' else '' end
            || case when late then ' [LATE]' else '' end);

  insert into notifications (user_id, message)
  values (holder, 'Return recorded for ' || eq.name || '. Trust score change: ' || delta);

  return new_status;
end $$;

-- FR-12: reminder for devices due within 24 hours. Run it on a schedule (see the PDF guide, optional).
create or replace function send_due_reminders() returns int
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  insert into notifications (user_id, message)
  select e.current_holder, 'Reminder: ' || e.name || ' is due within 24 hours.'
    from equipment e
   where e.status = 'IN_USE'
     and e.due_date between now() and now() + interval '24 hours'
     and not exists (
       select 1 from notifications x
        where x.user_id = e.current_holder
          and x.message like 'Reminder: ' || e.name || '%'
          and x.created_at > now() - interval '24 hours');
  get diagnostics n = row_count;
  return n;
end $$;

-- Only the database owner (scheduler) may run the reminder job directly.
revoke execute on function send_due_reminders() from public, anon, authenticated;

-- 4. ROW LEVEL SECURITY ----------------------------------------

alter table profiles enable row level security;
alter table equipment enable row level security;
alter table equipment_qr enable row level security;
alter table borrow_requests enable row level security;
alter table transactions enable row level security;
alter table notifications enable row level security;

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

-- equipment_qr: staff only.
create policy "qr: staff read" on equipment_qr for select to authenticated
  using (my_role() in ('CUSTODIAN', 'ADMIN'));
create policy "qr: staff insert" on equipment_qr for insert to authenticated
  with check (my_role() in ('CUSTODIAN', 'ADMIN'));

-- borrow_requests: borrowers see their own; staff see all and decide. Inserts go through the RPC.
create policy "requests: read own or staff" on borrow_requests for select to authenticated
  using (borrower_id = auth.uid() or my_role() in ('CUSTODIAN', 'ADMIN'));
create policy "requests: staff update" on borrow_requests for update to authenticated
  using (my_role() in ('CUSTODIAN', 'ADMIN')) with check (my_role() in ('CUSTODIAN', 'ADMIN'));

-- transactions: read only, no insert/update/delete policies for clients (history is immutable).
create policy "transactions: read own or staff" on transactions for select to authenticated
  using (borrower_id = auth.uid() or my_role() in ('CUSTODIAN', 'ADMIN'));

-- notifications: users read and mark their own as read.
create policy "notifications: read own" on notifications for select to authenticated
  using (user_id = auth.uid());
create policy "notifications: mark own read" on notifications for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Block anonymous (logged-out) access to the business functions.
revoke execute on function create_borrow_request(bigint, text, int) from anon;
revoke execute on function decide_request(bigint, boolean) from anon;
revoke execute on function confirm_handover(bigint, text) from anon;
revoke execute on function process_return(text, text, boolean) from anon;
