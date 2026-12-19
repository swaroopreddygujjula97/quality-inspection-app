-- Quality Inspection — Supabase schema (free tier friendly)
-- Run in Supabase Dashboard -> SQL Editor. Roles: admin, supervisor, inspector, viewer.
-- Auth: Supabase Auth users; profile row carries the app role. RLS enforces permissions server-side.

create extension if not exists pgcrypto;

create type app_role as enum ('admin','supervisor','inspector','viewer');
create type sheet_status as enum ('draft','published');

create table if not exists profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null,
  role app_role not null default 'viewer',
  created_at timestamptz not null default now()
);

create table if not exists check_sheets (
  id uuid primary key default gen_random_uuid(),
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

create table if not exists inspections (
  id uuid primary key default gen_random_uuid(),
  sheet_id uuid not null references check_sheets(id) on delete restrict,
  sheet_name text not null,
  part text not null default '',
  line text not null default '',
  shift text not null check (shift in ('1st','2nd','3rd')),
  operator_id uuid references profiles(id),
  operator_name text not null default '',
  result text not null check (result in ('pass','fail')),
  defects jsonb not null default '{}'::jsonb,
  answers jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists inspections_created_idx on inspections (created_at desc);
create index if not exists inspections_line_idx on inspections (line, created_at desc);

-- Helper: current user's role (security definer avoids RLS recursion on profiles)
create or replace function public.my_role() returns app_role
language sql stable security definer set search_path = public as $$
  select role from profiles where id = auth.uid()
$$;

alter table profiles enable row level security;
alter table check_sheets enable row level security;
alter table inspections enable row level security;

-- profiles: everyone signed in can read directory; only admin manages; user can read own row
create policy profiles_read on profiles for select to authenticated using (true);
create policy profiles_admin_write on profiles for all to authenticated
  using (public.my_role() = 'admin') with check (public.my_role() = 'admin');

-- check_sheets: admin/supervisor design; inspector/viewer read published only
create policy sheets_read on check_sheets for select to authenticated
  using (status = 'published' or public.my_role() in ('admin','supervisor'));
create policy sheets_design on check_sheets for all to authenticated
  using (public.my_role() in ('admin','supervisor'))
  with check (public.my_role() in ('admin','supervisor'));

-- inspections: admin/supervisor/inspector insert; admin/supervisor/viewer read all;
-- inspector reads own submissions
create policy inspections_insert on inspections for insert to authenticated
  with check (public.my_role() in ('admin','supervisor','inspector'));
create policy inspections_read on inspections for select to authenticated
  using (public.my_role() in ('admin','supervisor','viewer') or operator_id = auth.uid());
create policy inspections_admin_update on inspections for update to authenticated
  using (public.my_role() = 'admin') with check (public.my_role() = 'admin');
create policy inspections_admin_delete on inspections for delete to authenticated
  using (public.my_role() = 'admin');

-- After creating Auth users, add their profile rows (replace UUIDs/names):
-- insert into profiles (id, name, role) values
--   ('00000000-0000-0000-0000-000000000000', 'Your Name', 'admin');
