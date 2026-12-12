-- ============================================================================
-- FollowFK Cloud — 003: 7-day trial + in-app (Web Push) notifications
-- Replaces ntfy: each phone/PC that installs the FollowFK app registers here.
-- ============================================================================
begin;

-- New accounts: 7-day free trial
alter table public.profiles alter column expires_at set default (now() + interval '7 days');

-- One row per device that allowed notifications
create table if not exists public.push_subscriptions (
  id          bigserial primary key,
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  endpoint    text not null unique,
  p256dh      text not null,
  auth        text not null,
  user_agent  text not null default '',
  created_at  timestamptz not null default now(),
  last_ok_at  timestamptz
);
create index if not exists idx_push_subs_user on public.push_subscriptions (user_id);

alter table public.push_subscriptions enable row level security;
drop policy if exists push_owner on public.push_subscriptions;
create policy push_owner on public.push_subscriptions for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
revoke all on public.push_subscriptions from anon;
grant select, insert, update, delete on public.push_subscriptions to authenticated;
grant usage, select on sequence public.push_subscriptions_id_seq to authenticated;

commit;
