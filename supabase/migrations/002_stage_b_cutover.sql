-- ============================================================================
-- FollowFK Cloud — Stage B: CUTOVER to private per-user data
-- DO NOT RUN YET. Run only when the new FollowFK web app + updated CallScribe
-- sync are deployed (they use owner_id and on_conflict=owner_id,phone).
--
-- Before running: sign up in the new app with the admin email admin@your-domain.com.
-- ============================================================================
begin;

do $$
declare admin_id uuid;
begin
  select id into admin_id from auth.users where lower(email) = 'admin@your-domain.com';
  if admin_id is null then
    raise exception 'Admin account not found. Sign up in the FollowFK app first.';
  end if;

  update public.profiles
     set role = 'admin', status = 'active', expires_at = '2099-12-31'
   where id = admin_id;

  -- all existing data belongs to the admin (you)
  update public.clients           set owner_id = admin_id where owner_id is null;
  update public.call_logs         set owner_id = admin_id where owner_id is null;
  update public.webinar_templates set owner_id = admin_id where owner_id is null;
end $$;

alter table public.clients           alter column owner_id set not null;
alter table public.call_logs         alter column owner_id set not null;
alter table public.webinar_templates alter column owner_id set not null;

-- Uniqueness becomes per user (two users may have the same client number)
alter table public.call_logs drop constraint if exists call_logs_client_phone_fkey;
alter table public.clients   drop constraint if exists clients_phone_key;
alter table public.clients   add  constraint clients_owner_phone_key unique (owner_id, phone);

alter table public.call_logs add constraint call_logs_owner_client_fkey
  foreign key (owner_id, client_phone) references public.clients (owner_id, phone)
  on update cascade on delete cascade;

alter table public.call_logs drop constraint if exists call_logs_recording_id_key;
alter table public.call_logs add  constraint call_logs_owner_recording_key unique (owner_id, recording_id);

alter table public.webinar_templates drop constraint if exists webinar_templates_pkey;
alter table public.webinar_templates add  primary key (owner_id, slot);

-- Remove the old "everyone can do everything" policies and anonymous access
drop policy if exists crm_clients_all           on public.clients;
drop policy if exists crm_call_logs_all         on public.call_logs;
drop policy if exists crm_webinar_templates_all on public.webinar_templates;
revoke all on public.clients, public.call_logs, public.webinar_templates from anon;

-- Old key-based license table: lock it (kept only for history)
drop policy if exists crm_licenses_all on public.licenses;
revoke all on public.licenses from anon, authenticated;

commit;
