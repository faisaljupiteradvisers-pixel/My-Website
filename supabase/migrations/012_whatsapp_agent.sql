-- ============================================================================
-- FollowFK Cloud: 012: WhatsApp follow-up agent (admin account only for now)
--
-- The Edge Function "wa-agent" (pg_cron every 2 min) does everything:
--   plan    : a Pending follow-up whose time has come gets ONE message, written by Gemini
--             (draft mode: waits for approval in the app; auto mode: goes straight to the queue)
--   schedule: queued messages get a random send time inside working hours, with random gaps
--   send    : "typing…" for a few seconds, then the text, through the user's Evolution API server
--   listen  : Evolution's webhook posts every chat message here; a client's reply cancels the
--             queued message and the agent reads the chat and sets the next follow-up itself
--
-- Follow-ups that were already due BEFORE the switch was turned on (enabled_at) are never sent.
-- ============================================================================

create table if not exists public.wa_settings (
  user_id        uuid primary key references auth.users(id) on delete cascade,
  enabled        boolean not null default false,
  enabled_at     timestamptz,                      -- set by trigger when switched on; older follow-ups are skipped
  mode           text    not null default 'draft' check (mode in ('draft', 'auto')),
  agent_enabled  boolean not null default true,    -- read replies + set the next follow-up
  evo_url        text    not null default '',
  evo_key        text    not null default '',
  instance       text    not null default 'followfk',
  webhook_token  text    not null default encode(gen_random_bytes(18), 'hex'),
  daily_cap      int     not null default 20 check (daily_cap between 1 and 60),
  start_hour     int     not null default 10 check (start_hour between 0 and 23),
  end_hour       int     not null default 19 check (end_hour between 1 and 24),
  min_gap_min    int     not null default 8  check (min_gap_min between 2 and 120),
  max_gap_min    int     not null default 35 check (max_gap_min between 3 and 240),
  work_days      text    not null default '1,2,3,4,5,6',   -- 0 = Sunday … 6 = Saturday
  style_notes    text    not null default '',   -- sample messages / tone the AI should copy
  signoff        text    not null default '',   -- e.g. "Regards, Faisal – Jupiter Advisers" (optional)
  conn_state     text    not null default '',
  last_run_at    timestamptz,
  last_error     text    not null default '',
  updated_at     timestamptz not null default now()
);

create or replace function public.wa_settings_guard()
returns trigger language plpgsql as $$
begin
  if new.enabled and (tg_op = 'INSERT' or not old.enabled) then new.enabled_at := now(); end if;
  if new.max_gap_min < new.min_gap_min then new.max_gap_min := new.min_gap_min; end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists wa_settings_guard on public.wa_settings;
create trigger wa_settings_guard before insert or update on public.wa_settings
  for each row execute function public.wa_settings_guard();

alter table public.wa_settings enable row level security;
drop policy if exists wa_settings_owner on public.wa_settings;
create policy wa_settings_owner on public.wa_settings for all to authenticated
  using (user_id = auth.uid() and public.is_admin())
  with check (user_id = auth.uid() and public.is_admin());
revoke all on public.wa_settings from anon, authenticated;
grant select, insert on public.wa_settings to authenticated;
grant update (enabled, mode, agent_enabled, evo_url, evo_key, instance, daily_cap, start_hour, end_hour,
              min_gap_min, max_gap_min, work_days, style_notes, signoff) on public.wa_settings to authenticated;

-- ---------------------------------------------------------------------------
create table if not exists public.wa_messages (
  id              bigserial primary key,
  owner_id        uuid not null references auth.users(id) on delete cascade,
  client_id       bigint references public.clients(id) on delete set null,
  phone           text not null default '',
  jid             text not null default '',
  direction       text not null check (direction in ('in', 'out')),
  kind            text not null default 'chat' check (kind in ('followup', 'chat', 'test')),
  status          text not null default 'received'
                  check (status in ('draft', 'scheduled', 'sending', 'sent', 'failed', 'skipped', 'cancelled', 'received')),
  body            text not null default '',
  for_followup_at timestamptz,          -- the follow-up time this message belongs to
  send_at         timestamptz,
  sent_at         timestamptz,
  error           text not null default '',
  evo_id          text not null default '',
  analyzed        boolean not null default true,  -- false = client message the agent has not read yet
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create unique index if not exists wa_msg_one_per_followup on public.wa_messages (client_id, for_followup_at) where kind = 'followup';
create unique index if not exists wa_msg_evo_id on public.wa_messages (owner_id, evo_id) where evo_id <> '';
create index if not exists wa_msg_queue on public.wa_messages (owner_id, status, send_at);
create index if not exists wa_msg_client on public.wa_messages (client_id, created_at desc);
create index if not exists wa_msg_unread on public.wa_messages (owner_id, created_at) where analyzed = false;

alter table public.wa_messages enable row level security;
drop policy if exists wa_messages_owner_read on public.wa_messages;
create policy wa_messages_owner_read on public.wa_messages for select to authenticated
  using (owner_id = auth.uid() and public.is_admin());
revoke all on public.wa_messages from anon, authenticated;
grant select on public.wa_messages to authenticated;

-- Approve / edit / skip / send now, from the app (only the owner's own drafts and queued messages)
create or replace function public.wa_review(msg_id bigint, action text, new_body text default null)
returns void language plpgsql security definer set search_path = public as $$
declare m public.wa_messages;
begin
  select * into m from public.wa_messages where id = msg_id and owner_id = auth.uid() and direction = 'out';
  if not found then raise exception 'Message not found'; end if;
  if m.status not in ('draft', 'scheduled', 'failed') then raise exception 'This message is already %', m.status; end if;
  if action = 'skip' then
    update public.wa_messages set status = 'skipped', updated_at = now() where id = msg_id;
  elsif action in ('approve', 'send_now') then
    if coalesce(trim(coalesce(new_body, m.body)), '') = '' then raise exception 'Message is empty'; end if;
    update public.wa_messages
       set status = 'scheduled', error = '',
           body = coalesce(nullif(trim(new_body), ''), body),
           send_at = case when action = 'send_now' then now() else null end,
           updated_at = now()
     where id = msg_id;
  elsif action = 'edit' then
    update public.wa_messages set body = coalesce(nullif(trim(new_body), ''), body), updated_at = now() where id = msg_id;
  else
    raise exception 'Unknown action %', action;
  end if;
end $$;
revoke execute on function public.wa_review(bigint, text, text) from public, anon;
grant execute on function public.wa_review(bigint, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- every 2 minutes (random send times are picked inside the function)
select cron.unschedule('followfk-wa-agent')
where exists (select 1 from cron.job where jobname = 'followfk-wa-agent');
select cron.schedule(
  'followfk-wa-agent',
  '*/2 * * * *',
  $job$
  select net.http_post(
    url     := 'https://wyggsdxplvduerqfeurq.supabase.co/functions/v1/wa-agent',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'followfk_cron_secret')
    ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 10000
  );
  $job$
);
