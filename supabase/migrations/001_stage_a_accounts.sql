-- ============================================================================
-- FollowFK Cloud — Stage A: accounts, licenses, per-user settings, storage
-- SAFE to run now: the current CRM + CallScribe keep working unchanged.
-- Run once: Supabase Dashboard -> SQL Editor -> New query -> paste -> Run
-- ============================================================================
begin;

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. Profiles: one row per signed-up user (created automatically on signup).
--    The license lives here: status + expires_at. Users cannot change these.
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  id            uuid primary key references auth.users(id) on delete cascade,
  email         text not null default '',
  full_name     text not null default '',
  business_name text not null default '',
  phone         text not null default '',
  role          text not null default 'user'  check (role in ('user', 'admin')),
  status        text not null default 'trial' check (status in ('trial', 'active', 'blocked')),
  expires_at    timestamptz not null default (now() + interval '14 days'),
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz
);

-- ---------------------------------------------------------------------------
-- 2. Private per-user settings. Each user gets a random, unguessable ntfy topic
--    (fixes the old shared public topic anyone could read/write).
-- ---------------------------------------------------------------------------
create table if not exists public.user_settings (
  user_id          uuid primary key references auth.users(id) on delete cascade,
  consultant_name  text  not null default '',
  company_name     text  not null default '',
  ntfy_topic       text  not null default ('ffk_' || encode(gen_random_bytes(12), 'hex')),
  gemini_api_key   text  not null default '',
  webinar_slots    jsonb not null default '[]'::jsonb,
  drip_strategy    jsonb not null default '{}'::jsonb,
  timezone         text  not null default 'Asia/Karachi',
  updated_at       timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 3. Auto-create profile + settings on signup
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, full_name, business_name)
  values (
    new.id,
    coalesce(new.email, ''),
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    coalesce(new.raw_user_meta_data ->> 'business_name', '')
  )
  on conflict (id) do nothing;
  -- FollowFK owner account is admin automatically
  if lower(coalesce(new.email, '')) = 'admin@your-domain.com' then
    update public.profiles set role = 'admin', status = 'active', expires_at = '2099-12-31' where id = new.id;
  end if;
  insert into public.user_settings (user_id, consultant_name, company_name)
  values (
    new.id,
    coalesce(new.raw_user_meta_data ->> 'full_name', ''),
    coalesce(new.raw_user_meta_data ->> 'business_name', '')
  )
  on conflict (user_id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- accounts that already existed before this script
insert into public.profiles (id, email) select id, coalesce(email, '') from auth.users on conflict (id) do nothing;
insert into public.user_settings (user_id) select id from auth.users on conflict (user_id) do nothing;
update public.profiles set role = 'admin', status = 'active', expires_at = '2099-12-31'
 where lower(email) = 'admin@your-domain.com';

-- ---------------------------------------------------------------------------
-- 4. Helpers used by every policy
-- ---------------------------------------------------------------------------
create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'admin');
$$;

create or replace function public.is_active_user()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and (p.role = 'admin' or (p.status <> 'blocked' and p.expires_at > now()))
  );
$$;

-- ---------------------------------------------------------------------------
-- 5. RLS for the new tables
-- ---------------------------------------------------------------------------
alter table public.profiles      enable row level security;
alter table public.user_settings enable row level security;

drop policy if exists profiles_self_read on public.profiles;
create policy profiles_self_read on public.profiles
  for select to authenticated using (id = auth.uid());

drop policy if exists profiles_self_update on public.profiles;
create policy profiles_self_update on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- users may edit only harmless columns (never role / status / expires_at)
revoke all on public.profiles from anon, authenticated;
grant select on public.profiles to authenticated;
grant update (full_name, business_name, phone) on public.profiles to authenticated;

drop policy if exists settings_owner on public.user_settings;
create policy settings_owner on public.user_settings
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
revoke all on public.user_settings from anon;
grant select, update on public.user_settings to authenticated;

-- ---------------------------------------------------------------------------
-- 6. Owner column on existing CRM tables (nullable for now; filled in Stage B)
-- ---------------------------------------------------------------------------
alter table public.clients           add column if not exists owner_id uuid default auth.uid() references auth.users(id) on delete cascade;
alter table public.call_logs         add column if not exists owner_id uuid default auth.uid() references auth.users(id) on delete cascade;
alter table public.webinar_templates add column if not exists owner_id uuid default auth.uid() references auth.users(id) on delete cascade;

create index if not exists idx_clients_owner_followup on public.clients (owner_id, status, followup_at);
create index if not exists idx_call_logs_owner_phone  on public.call_logs (owner_id, client_phone, call_date desc);

-- Owner-only policies for logged-in users (the old open policies are removed in Stage B)
drop policy if exists clients_owner on public.clients;
create policy clients_owner on public.clients for all to authenticated
  using (owner_id = auth.uid() and public.is_active_user())
  with check (owner_id = auth.uid() and public.is_active_user());

drop policy if exists call_logs_owner on public.call_logs;
create policy call_logs_owner on public.call_logs for all to authenticated
  using (owner_id = auth.uid() and public.is_active_user())
  with check (owner_id = auth.uid() and public.is_active_user());

drop policy if exists webinar_templates_owner on public.webinar_templates;
create policy webinar_templates_owner on public.webinar_templates for all to authenticated
  using (owner_id = auth.uid() and public.is_active_user())
  with check (owner_id = auth.uid() and public.is_active_user());

-- ---------------------------------------------------------------------------
-- 7. Private file storage: recordings/<user_id>/<file>
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('recordings', 'recordings', false, 104857600)
on conflict (id) do nothing;

drop policy if exists recordings_owner_select on storage.objects;
create policy recordings_owner_select on storage.objects for select to authenticated
  using (bucket_id = 'recordings' and (storage.foldername(name))[1] = auth.uid()::text and public.is_active_user());

drop policy if exists recordings_owner_insert on storage.objects;
create policy recordings_owner_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'recordings' and (storage.foldername(name))[1] = auth.uid()::text and public.is_active_user());

drop policy if exists recordings_owner_delete on storage.objects;
create policy recordings_owner_delete on storage.objects for delete to authenticated
  using (bucket_id = 'recordings' and (storage.foldername(name))[1] = auth.uid()::text);

-- ---------------------------------------------------------------------------
-- 8. Admin panel functions (admin sees users + counts, NEVER their notes)
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_users()
returns table (
  id uuid, email text, full_name text, business_name text, role text, status text,
  expires_at timestamptz, created_at timestamptz, last_seen_at timestamptz,
  clients_count bigint, calls_count bigint
)
language sql stable security definer set search_path = public as $$
  select p.id, p.email, p.full_name, p.business_name, p.role, p.status,
         p.expires_at, p.created_at, p.last_seen_at,
         (select count(*) from public.clients   c where c.owner_id = p.id),
         (select count(*) from public.call_logs l where l.owner_id = p.id)
  from public.profiles p
  where public.is_admin()
  order by p.created_at desc;
$$;

create or replace function public.admin_update_user(target uuid, new_status text, new_expires_at timestamptz)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Only admin can do this';
  end if;
  if new_status is not null and new_status not in ('trial', 'active', 'blocked') then
    raise exception 'Invalid status %', new_status;
  end if;
  update public.profiles
     set status     = coalesce(new_status, status),
         expires_at = coalesce(new_expires_at, expires_at)
   where id = target and role <> 'admin';
end $$;

create or replace function public.touch_last_seen()
returns void language sql security definer set search_path = public as $$
  update public.profiles set last_seen_at = now() where id = auth.uid();
$$;

revoke execute on function public.admin_list_users()                          from public, anon;
revoke execute on function public.admin_update_user(uuid, text, timestamptz)  from public, anon;
revoke execute on function public.touch_last_seen()                           from public, anon;
grant  execute on function public.admin_list_users()                          to authenticated;
grant  execute on function public.admin_update_user(uuid, text, timestamptz)  to authenticated;
grant  execute on function public.touch_last_seen()                           to authenticated;

commit;
