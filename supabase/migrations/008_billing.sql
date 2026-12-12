-- ============================================================================
-- FollowFK Cloud: 008: paid plan ($10 / month by card, through Paddle)
--
-- New accounts keep the 7-day free trial (003). After that a user pays with a
-- card in Paddle's own checkout. Paddle tells our Edge Function
-- "paddle-webhook" (signed message) that the payment went through; only then
-- the function extends profiles.expires_at to the end of the paid month.
-- The browser can never extend access itself: profiles.status / expires_at
-- stay writable only by the server (001).
--
-- Payout bank details live only in the admin's Paddle account: nothing about
-- them is stored here or shown to users.
-- Paddle's client-side token and price id are public by design (Paddle.js
-- needs them in the browser); the webhook secret is an Edge Function secret.
-- ============================================================================
begin;

alter table public.app_config
  add column if not exists billing_enabled     boolean not null default false,
  add column if not exists price_usd           numeric not null default 10,
  add column if not exists paddle_env          text    not null default 'sandbox',
  add column if not exists paddle_client_token text    not null default '',
  add column if not exists paddle_price_id     text    not null default '';
do $$ begin
  alter table public.app_config add constraint app_config_paddle_env check (paddle_env in ('sandbox', 'production'));
exception when duplicate_object then null; end $$;

-- every confirmed payment (one row per Paddle transaction; duplicates ignored)
create table if not exists public.payments (
  id              bigint generated always as identity primary key,
  user_id         uuid not null references auth.users(id) on delete cascade,
  provider        text not null default 'paddle',
  provider_txn_id text not null unique,
  subscription_id text,
  customer_id     text,
  amount          numeric,
  currency        text,
  status          text not null,
  period_start    timestamptz,
  period_end      timestamptz,
  created_at      timestamptz not null default now()
);
create index if not exists idx_payments_user on public.payments (user_id, created_at desc);

-- a user's Paddle subscription (renewals find the user through it)
create table if not exists public.billing_subscriptions (
  subscription_id    text primary key,
  user_id            uuid not null references auth.users(id) on delete cascade,
  customer_id        text,
  status             text not null default 'active',
  current_period_end timestamptz,
  updated_at         timestamptz not null default now()
);
create index if not exists idx_billing_subs_user on public.billing_subscriptions (user_id);

alter table public.payments enable row level security;
alter table public.billing_subscriptions enable row level security;
drop policy if exists payments_read on public.payments;
create policy payments_read on public.payments for select to authenticated using (user_id = auth.uid() or public.is_admin());
drop policy if exists billing_subs_read on public.billing_subscriptions;
create policy billing_subs_read on public.billing_subscriptions for select to authenticated using (user_id = auth.uid() or public.is_admin());
revoke all on public.payments, public.billing_subscriptions from anon, authenticated;
grant select on public.payments, public.billing_subscriptions to authenticated;

-- admin settings now include billing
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
    billing_enabled     = coalesce((cfg->>'billing_enabled')::boolean, billing_enabled),
    price_usd           = coalesce((cfg->>'price_usd')::numeric, price_usd),
    paddle_env          = coalesce(cfg->>'paddle_env', paddle_env),
    paddle_client_token = coalesce(trim(cfg->>'paddle_client_token'), paddle_client_token),
    paddle_price_id     = coalesce(trim(cfg->>'paddle_price_id'), paddle_price_id),
    updated_at          = now()
  where id = 1
  returning * into r;
  return r;
end $$;

-- admin: every payment with the user's email
create or replace function public.admin_list_payments()
returns table (created_at timestamptz, email text, amount numeric, currency text, status text,
               period_end timestamptz, provider_txn_id text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only admin can do this'; end if;
  return query
    select p.created_at, u.email::text, p.amount, p.currency, p.status, p.period_end, p.provider_txn_id
    from public.payments p join auth.users u on u.id = p.user_id
    order by p.created_at desc limit 500;
end $$;
revoke all on function public.admin_list_payments() from public, anon;
grant execute on function public.admin_list_payments() to authenticated;

commit;
