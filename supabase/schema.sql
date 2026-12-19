-- Quality Inspection — Supabase schema v2 (multi-tenant SaaS)
-- Run in Supabase Dashboard -> SQL Editor. Safe to re-run: tables/columns use
-- IF NOT EXISTS and every policy is dropped before it is recreated.
--
-- Model: organizations (tenants) -> profiles (org_id + role),
-- check_sheets / inspections / invites / audit_log all carry org_id.
-- Roles: admin, supervisor, inspector, viewer. RLS scopes every row to the
-- caller's organization. The anon key is public; RLS is the security boundary.
-- NEVER expose the service_role key in frontend code.

create extension if not exists pgcrypto;

do $$ begin
  create type app_role as enum ('admin','supervisor','inspector','viewer');
exception when duplicate_object then null; end $$;
do $$ begin
  create type sheet_status as enum ('draft','published');
exception when duplicate_object then null; end $$;

-- ---------- Tables ----------
create table if not exists organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  plant text not null default '',
  lines jsonb not null default '[]'::jsonb,
  shifts jsonb not null default '["1st","2nd","3rd"]'::jsonb,
  plan text not null default 'free' check (plan in ('free','plant','enterprise')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  org_id uuid references organizations(id) on delete cascade,
  name text not null default '',
  email text not null default '',
  role app_role not null default 'viewer',
  created_at timestamptz not null default now()
);
-- Upgrade path from schema v1:
alter table profiles add column if not exists org_id uuid references organizations(id) on delete cascade;
alter table profiles add column if not exists email text not null default '';
alter table profiles add column if not exists active boolean not null default true;

create table if not exists check_sheets (
  id uuid primary key default gen_random_uuid(),
  org_id uuid references organizations(id) on delete cascade,
  name text not null,
  part text not null default '',
  line text not null default '',
  station text not null default '',
  status sheet_status not null default 'draft',
  version int not null default 1,
  fields jsonb not null default '[]'::jsonb,  -- flexible designer fields
  created_by uuid references profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table check_sheets add column if not exists org_id uuid references organizations(id) on delete cascade;

create table if not exists inspections (
  id uuid primary key default gen_random_uuid(),
  org_id uuid references organizations(id) on delete cascade,
  sheet_id uuid references check_sheets(id) on delete set null,
  sheet_name text not null default '',
  part text not null default '',
  line text not null default '',
  shift text not null default '1st',
  operator_id uuid references profiles(id),
  operator_name text not null default '',
  result text not null check (result in ('pass','fail')),
  defects jsonb not null default '{}'::jsonb,
  answers jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table inspections add column if not exists org_id uuid references organizations(id) on delete cascade;
-- v1 -> v2: custom shift names are allowed now, and sheet_id may be null
-- (e.g. an offline-queued inspection whose sheet was later deleted).
alter table inspections drop constraint if exists inspections_shift_check;
alter table inspections alter column sheet_id drop not null;

create table if not exists invites (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references organizations(id) on delete cascade,
  email text not null,
  role app_role not null default 'inspector',
  status text not null default 'pending' check (status in ('pending','accepted','revoked')),
  invited_by uuid references profiles(id),
  created_at timestamptz not null default now(),
  unique (org_id, email)
);

create table if not exists audit_log (
  id uuid primary key default gen_random_uuid(),
  org_id uuid references organizations(id) on delete cascade,
  actor_id uuid,
  actor_name text not null default '',
  event text not null,
  detail text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists waitlist (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  plan text not null default 'plant',
  created_at timestamptz not null default now()
);

create index if not exists profiles_org_idx on profiles (org_id);
create index if not exists sheets_org_idx on check_sheets (org_id, status);
create index if not exists inspections_org_created_idx on inspections (org_id, created_at desc);
create index if not exists inspections_line_idx on inspections (line, created_at desc);
create index if not exists invites_org_idx on invites (org_id, status);
create index if not exists audit_org_created_idx on audit_log (org_id, created_at desc);

-- ---------- Helpers (security definer avoids RLS recursion on profiles) ----------
create or replace function public.current_org_id() returns uuid
language sql stable security definer set search_path = public as $$
  select org_id from profiles where id = auth.uid()
$$;

create or replace function public.current_role() returns app_role
language sql stable security definer set search_path = public as $$
  select role from profiles where id = auth.uid()
$$;

create or replace function public.org_has_profiles(p_org uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where org_id = p_org)
$$;

-- Invite acceptance check (security definer avoids RLS recursion): true only
-- when a pending invite exists for the caller's email with exactly this
-- org + role, so an invitee cannot self-assign a different org or role.
create or replace function public.has_pending_invite(p_org uuid, p_role app_role)
returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from invites
    where org_id = p_org and role = p_role and status = 'pending'
      and lower(email) = lower(auth.jwt() ->> 'email')
  )
$$;

-- Backwards-compatible alias from schema v1:
create or replace function public.my_role() returns app_role
language sql stable security definer set search_path = public as $$
  select public.current_role()
$$;

create or replace function public.set_updated_at() returns trigger
language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

drop trigger if exists organizations_updated on organizations;
create trigger organizations_updated before update on organizations
  for each row execute function public.set_updated_at();
drop trigger if exists check_sheets_updated on check_sheets;
create trigger check_sheets_updated before update on check_sheets
  for each row execute function public.set_updated_at();

-- ---------- Row-level security ----------
alter table organizations enable row level security;
alter table profiles enable row level security;
alter table check_sheets enable row level security;
alter table inspections enable row level security;
alter table invites enable row level security;
alter table audit_log enable row level security;
alter table waitlist enable row level security;

-- organizations: members read their org; any signed-in user may create one
-- (first-user bootstrap); only that org's admin updates/deletes it.
drop policy if exists org_read on organizations;
create policy org_read on organizations for select to authenticated
  using (id = public.current_org_id());
-- Bootstrap window: a just-created org has no profiles yet, so its creator
-- (profile not yet inserted) may read it. Once any profile exists this
-- policy no longer applies and org_read governs.
drop policy if exists org_select_bootstrap_orphan on organizations;
create policy org_select_bootstrap_orphan on organizations for select to authenticated
  using (not public.org_has_profiles(id));
drop policy if exists org_insert on organizations;
create policy org_insert on organizations for insert to authenticated
  with check (true);
drop policy if exists org_update on organizations;
create policy org_update on organizations for update to authenticated
  using (id = public.current_org_id() and public.current_role() = 'admin')
  with check (id = public.current_org_id() and public.current_role() = 'admin');
drop policy if exists org_delete on organizations;
create policy org_delete on organizations for delete to authenticated
  using (id = public.current_org_id() and public.current_role() = 'admin');

-- profiles: org members read the directory; a user may insert only their own
-- row (bootstrap: first user inserts org, then own profile with role admin);
-- only org admins change roles or remove members. NOTE: the self-insert
-- policy is the bootstrap path — harden later with a security-definer RPC
-- that creates org+profile atomically and only when no profile exists.
drop policy if exists profiles_read on profiles;
create policy profiles_read on profiles for select to authenticated
  using (org_id = public.current_org_id() or id = auth.uid());
drop policy if exists profiles_insert_self on profiles;
create policy profiles_insert_self on profiles for insert to authenticated
  with check (id = auth.uid() and not public.org_has_profiles(org_id));
-- Invite acceptance: insert own profile only into the inviting org with
-- exactly the invited role, backed by a pending invite for this email.
drop policy if exists profiles_insert_invited on profiles;
create policy profiles_insert_invited on profiles for insert to authenticated
  with check (id = auth.uid()
              and public.has_pending_invite(org_id, role));
drop policy if exists profiles_admin_insert on profiles;
create policy profiles_admin_insert on profiles for insert to authenticated
  with check (public.current_role() = 'admin' and org_id = public.current_org_id());
drop policy if exists profiles_admin_update on profiles;
create policy profiles_admin_update on profiles for update to authenticated
  using (public.current_role() = 'admin' and org_id = public.current_org_id())
  with check (public.current_role() = 'admin' and org_id = public.current_org_id());
drop policy if exists profiles_admin_delete on profiles;
create policy profiles_admin_delete on profiles for delete to authenticated
  using (public.current_role() = 'admin' and org_id = public.current_org_id());
-- Remove v1 policies if present:
drop policy if exists profiles_admin_write on profiles;

-- check_sheets: org-scoped. Admin/supervisor design; inspector/viewer read
-- published sheets only.
drop policy if exists sheets_read on check_sheets;
create policy sheets_read on check_sheets for select to authenticated
  using (org_id = public.current_org_id()
         and (status = 'published' or public.current_role() in ('admin','supervisor')));
drop policy if exists sheets_insert on check_sheets;
create policy sheets_insert on check_sheets for insert to authenticated
  with check (org_id = public.current_org_id()
              and public.current_role() in ('admin','supervisor'));
drop policy if exists sheets_update on check_sheets;
create policy sheets_update on check_sheets for update to authenticated
  using (org_id = public.current_org_id()
         and public.current_role() in ('admin','supervisor'))
  with check (org_id = public.current_org_id()
              and public.current_role() in ('admin','supervisor'));
drop policy if exists sheets_delete on check_sheets;
create policy sheets_delete on check_sheets for delete to authenticated
  using (org_id = public.current_org_id()
         and public.current_role() in ('admin','supervisor'));
drop policy if exists sheets_design on check_sheets;

-- inspections: org-scoped. Admin/supervisor/inspector submit;
-- admin/supervisor/viewer read all in org; inspector reads own submissions.
drop policy if exists inspections_insert on inspections;
create policy inspections_insert on inspections for insert to authenticated
  with check (org_id = public.current_org_id()
              and public.current_role() in ('admin','supervisor','inspector'));
drop policy if exists inspections_read on inspections;
create policy inspections_read on inspections for select to authenticated
  using (org_id = public.current_org_id()
         and (public.current_role() in ('admin','supervisor','viewer')
              or operator_id = auth.uid()));
drop policy if exists inspections_admin_update on inspections;
create policy inspections_admin_update on inspections for update to authenticated
  using (org_id = public.current_org_id() and public.current_role() = 'admin')
  with check (org_id = public.current_org_id() and public.current_role() = 'admin');
drop policy if exists inspections_admin_delete on inspections;
create policy inspections_admin_delete on inspections for delete to authenticated
  using (org_id = public.current_org_id() and public.current_role() = 'admin');

-- invites: admin manages, supervisor can view pending invites in the org.
-- The invitee (matched by JWT email, before any profile exists) can read
-- their own pending invite and mark it accepted; the update check pins
-- org+role to the profile they just created, so acceptance cannot be used
-- to move the invite to another org or escalate its role.
drop policy if exists invites_read on invites;
create policy invites_read on invites for select to authenticated
  using (org_id = public.current_org_id()
         and public.current_role() in ('admin','supervisor'));
drop policy if exists invites_invitee_read on invites;
create policy invites_invitee_read on invites for select to authenticated
  using (lower(email) = lower(auth.jwt() ->> 'email'));
drop policy if exists invites_invitee_update on invites;
create policy invites_invitee_update on invites for update to authenticated
  using (lower(email) = lower(auth.jwt() ->> 'email') and status = 'pending')
  with check (lower(email) = lower(auth.jwt() ->> 'email')
              and status = 'accepted'
              and org_id = public.current_org_id()
              and role = public.current_role());
drop policy if exists invites_admin_write on invites;
create policy invites_admin_write on invites for all to authenticated
  using (org_id = public.current_org_id() and public.current_role() = 'admin')
  with check (org_id = public.current_org_id() and public.current_role() = 'admin');

-- audit_log: org members append their own events; admin/supervisor read.
drop policy if exists audit_insert on audit_log;
create policy audit_insert on audit_log for insert to authenticated
  with check (org_id = public.current_org_id() and actor_id = auth.uid());
drop policy if exists audit_read on audit_log;
create policy audit_read on audit_log for select to authenticated
  using (org_id = public.current_org_id()
         and public.current_role() in ('admin','supervisor'));

-- waitlist: anyone may join (pricing page); nobody reads it through the API.
-- Read it in the Supabase dashboard / with the service_role key server-side.
drop policy if exists waitlist_insert on waitlist;
create policy waitlist_insert on waitlist for insert to anon, authenticated
  with check (true);
drop policy if exists waitlist_no_read on waitlist;
create policy waitlist_no_read on waitlist for select to anon, authenticated
  using (false);

grant insert on waitlist to anon, authenticated;
grant select, insert, update, delete on organizations, profiles, check_sheets,
  inspections, invites, audit_log to authenticated;

-- ---------- Bootstrap (first admin) ----------
-- Preferred: sign up in the app. The client inserts an organizations row,
-- then a profiles row (id = your auth user id, role = 'admin', org_id set).
-- Manual alternative after creating an Auth user in the dashboard:
--   insert into organizations (name, plant) values ('My Plant Co', 'Plant 1')
--     returning id;  -- copy the id
--   insert into profiles (id, org_id, name, email, role) values
--     ('00000000-0000-0000-0000-000000000000', '<org-id>', 'Your Name',
--      'you@example.com', 'admin');
