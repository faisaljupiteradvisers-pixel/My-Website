-- ============================================================================
-- FollowFK Cloud: 006: admin control switch, devices, cloud call processing
--
-- 1. app_config: one row the admin controls: the whole service on/off, new
--    signups on/off, a message shown to every user, the Android app version.
--    When the service is off, every non-admin loses data access at the
--    database level (RLS), not just in the app.
-- 2. devices: every phone / PC recorder reports in (model, Android version,
--    permissions, last upload, last error), so the admin can see who is set up.
-- 3. call_jobs: recorders only UPLOAD the audio and add a job; the cloud
--    (Edge Function "process-calls") makes the AI notes with the user's key.
--    Nothing is lost: failed jobs retry, and the user can see each one.
-- ============================================================================
begin;

-- ---------------------------------------------------------------------------
-- 1. App-wide control
-- ---------------------------------------------------------------------------
create table if not exists public.app_config (
  id                  int primary key default 1 check (id = 1),
  service_enabled     boolean not null default true,
  signups_enabled     boolean not null default true,
  notice              text    not null default '',
  android_latest_code int     not null default 0,
  android_latest_name text    not null default '',
  android_min_code    int     not null default 0,
  android_apk_url     text    not null default '',
  keep_audio_days     int     not null default 7,
  updated_at          timestamptz not null default now()
);
insert into public.app_config (id) values (1) on conflict (id) do nothing;

alter table public.app_config enable row level security;
drop policy if exists app_config_read on public.app_config;
create policy app_config_read on public.app_config for select to anon, authenticated using (true);
revoke all on public.app_config from anon, authenticated;
grant select on public.app_config to anon, authenticated;

create or replace function public.service_on()
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select service_enabled from public.app_config where id = 1), true);
$$;

-- Every data policy uses is_active_user(): the switch now applies everywhere.
create or replace function public.is_active_user()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and (p.role = 'admin'
           or (public.service_on() and p.status <> 'blocked' and p.expires_at > now()))
  );
$$;

create or replace function public.admin_set_config(cfg jsonb)
returns public.app_config language plpgsql security definer set search_path = public as $$
declare r public.app_config;
begin
  if not public.is_admin() then raise exception 'Only admin can do this'; end if;
  update public.app_config set
    service_enabled     = coalesce((cfg->>'service_enabled')::boolean, service_enabled),
    signups_enabled     = coalesce((cfg->>'signups_enabled')::boolean, signups_enabled),
    notice              = coalesce(cfg->>'notice', notice),
    android_latest_code = coalesce((cfg->>'android_latest_code')::int, android_latest_code),
    android_latest_name = coalesce(cfg->>'android_latest_name', android_latest_name),
    android_min_code    = coalesce((cfg->>'android_min_code')::int, android_min_code),
    android_apk_url     = coalesce(cfg->>'android_apk_url', android_apk_url),
    keep_audio_days     = coalesce((cfg->>'keep_audio_days')::int, keep_audio_days),
    updated_at          = now()
  where id = 1
  returning * into r;
  return r;
end $$;

-- New signups can be closed by the admin.
create or replace function public.block_signup_when_closed()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not coalesce((select signups_enabled from public.app_config where id = 1), true) then
    raise exception 'New signups are closed right now. Please contact FollowFK support.';
  end if;
  return new;
end $$;
drop trigger if exists block_signup_when_closed on auth.users;
create trigger block_signup_when_closed before insert on auth.users
  for each row execute function public.block_signup_when_closed();

-- ---------------------------------------------------------------------------
-- 2. Devices (recorders report in)
-- ---------------------------------------------------------------------------
create table if not exists public.devices (
  user_id        uuid not null default auth.uid() references auth.users(id) on delete cascade,
  device_id      text not null,
  platform       text not null default 'android' check (platform in ('android', 'pc', 'web', 'extension')),
  label          text not null default '',
  os_version     text not null default '',
  app_version    text not null default '',
  setup          jsonb not null default '{}'::jsonb,
  last_seen_at   timestamptz not null default now(),
  last_upload_at timestamptz,
  last_error     text not null default '',
  created_at     timestamptz not null default now(),
  primary key (user_id, device_id)
);
alter table public.devices enable row level security;
drop policy if exists devices_owner on public.devices;
create policy devices_owner on public.devices for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid() and public.is_active_user());
revoke all on public.devices from anon;
grant select, insert, update, delete on public.devices to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Cloud call processing queue
-- ---------------------------------------------------------------------------
create table if not exists public.call_jobs (
  id            bigserial primary key,
  owner_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  source        text not null default 'android' check (source in ('android', 'pc', 'web', 'extension')),
  device_id     text not null default '',
  file_key      text not null,                 -- stable id of the source file: no duplicates
  audio_path    text not null,                 -- recordings/<owner_id>/...
  file_name     text not null default '',
  mime          text not null default '',
  size_bytes    bigint not null default 0,
  duration_sec  real not null default 0,
  recorded_at   timestamptz not null default now(),
  mode          text not null default 'file' check (mode in ('file', 'pc', 'mic')),
  name_hint     text not null default '',      -- contact name from the phone / filename
  phone_hint    text not null default '',      -- number from the phone / filename
  status        text not null default 'queued' check (status in ('queued', 'processing', 'done', 'failed', 'skipped')),
  attempts      int  not null default 0,
  next_try_at   timestamptz not null default now(),
  last_error    text not null default '',
  call_log_id   bigint,
  audio_deleted boolean not null default false,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (owner_id, file_key)
);
create index if not exists idx_call_jobs_queue on public.call_jobs (status, next_try_at);
create index if not exists idx_call_jobs_owner on public.call_jobs (owner_id, created_at desc);

alter table public.call_jobs enable row level security;
drop policy if exists call_jobs_owner_read on public.call_jobs;
create policy call_jobs_owner_read on public.call_jobs for select to authenticated using (owner_id = auth.uid());
drop policy if exists call_jobs_owner_insert on public.call_jobs;
create policy call_jobs_owner_insert on public.call_jobs for insert to authenticated
  with check (owner_id = auth.uid() and public.is_active_user()
              and audio_path like auth.uid()::text || '/%' and status = 'queued' and attempts = 0);
revoke all on public.call_jobs from anon, authenticated;
grant select, insert on public.call_jobs to authenticated;
grant usage, select on sequence public.call_jobs_id_seq to authenticated;

-- The user may put a failed job back in the queue (e.g. after adding a Gemini key).
create or replace function public.retry_call_job(job_id bigint)
returns void language sql security definer set search_path = public as $$
  update public.call_jobs
     set status = 'queued', next_try_at = now(), last_error = '', updated_at = now()
   where id = job_id and owner_id = auth.uid() and status in ('failed', 'skipped') and not audio_deleted;
$$;
-- After a key is saved, every job that failed for a missing / bad key retries.
create or replace function public.retry_key_jobs()
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update public.call_jobs
     set status = 'queued', next_try_at = now(), attempts = 0, last_error = '', updated_at = now()
   where owner_id = auth.uid() and status = 'failed' and not audio_deleted
     and (last_error like 'nokey:%' or last_error like 'key:%' or last_error like 'quota:%');
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.retry_call_job(bigint) from public, anon;
revoke execute on function public.retry_key_jobs()       from public, anon;
grant  execute on function public.retry_call_job(bigint) to authenticated;
grant  execute on function public.retry_key_jobs()       to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Admin overview: devices + job health per user (never their notes)
-- ---------------------------------------------------------------------------
drop function if exists public.admin_list_users();
create or replace function public.admin_list_users()
returns table (
  id uuid, email text, full_name text, business_name text, role text, status text,
  expires_at timestamptz, created_at timestamptz, last_seen_at timestamptz,
  clients_count bigint, calls_count bigint,
  devices_count bigint, last_device_at timestamptz,
  jobs_waiting bigint, jobs_failed bigint, has_gemini_key boolean
)
language sql stable security definer set search_path = public as $$
  select p.id, p.email, p.full_name, p.business_name, p.role, p.status,
         p.expires_at, p.created_at, p.last_seen_at,
         (select count(*) from public.clients   c where c.owner_id = p.id),
         (select count(*) from public.call_logs l where l.owner_id = p.id),
         (select count(*) from public.devices d where d.user_id = p.id),
         (select max(d.last_seen_at) from public.devices d where d.user_id = p.id),
         (select count(*) from public.call_jobs j where j.owner_id = p.id and j.status in ('queued', 'processing')),
         (select count(*) from public.call_jobs j where j.owner_id = p.id and j.status = 'failed'),
         coalesce((select length(s.gemini_api_key) > 20 from public.user_settings s where s.user_id = p.id), false)
  from public.profiles p
  where public.is_admin()
  order by p.created_at desc;
$$;

create or replace function public.admin_list_devices()
returns table (
  user_id uuid, email text, device_id text, platform text, label text, os_version text,
  app_version text, setup jsonb, last_seen_at timestamptz, last_upload_at timestamptz, last_error text
)
language sql stable security definer set search_path = public as $$
  select d.user_id, p.email, d.device_id, d.platform, d.label, d.os_version, d.app_version,
         d.setup, d.last_seen_at, d.last_upload_at, d.last_error
  from public.devices d join public.profiles p on p.id = d.user_id
  where public.is_admin()
  order by d.last_seen_at desc;
$$;

revoke execute on function public.admin_list_users()         from public, anon;
revoke execute on function public.admin_list_devices()       from public, anon;
revoke execute on function public.admin_set_config(jsonb)    from public, anon;
grant  execute on function public.admin_list_users()         to authenticated;
grant  execute on function public.admin_list_devices()       to authenticated;
grant  execute on function public.admin_set_config(jsonb)    to authenticated;

commit;
