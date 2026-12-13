-- ============================================================================
-- FollowFK Cloud: 009: pay by bank transfer (Pakistan), approved by the admin
--
-- The user sends the monthly fee to the admin's bank account (details entered
-- by the admin on the Admin page, shown only to logged-in users), then submits
-- the transaction ID here. The admin checks the bank app and presses Approve:
-- only then access is extended (server side, security definer), so a user can
-- never give himself access. Card payments (Paddle, 008) stay possible later.
-- ============================================================================
begin;

create table if not exists public.pay_settings (
  id             int primary key default 1 check (id = 1),
  enabled        boolean not null default true,
  price_pkr      int     not null default 2000 check (price_pkr between 0 and 1000000),
  bank_name      text    not null default '',
  account_title  text    not null default '',
  account_number text    not null default '',
  iban           text    not null default '',
  note           text    not null default '',
  updated_at     timestamptz not null default now()
);
insert into public.pay_settings (id) values (1) on conflict (id) do nothing;
alter table public.pay_settings enable row level security;
drop policy if exists pay_settings_read on public.pay_settings;
create policy pay_settings_read on public.pay_settings for select to authenticated using (true);
revoke all on public.pay_settings from anon, authenticated;
grant select on public.pay_settings to authenticated;

create table if not exists public.payment_requests (
  id          bigint generated always as identity primary key,
  user_id     uuid not null references auth.users(id) on delete cascade,
  months      int  not null default 1 check (months between 1 and 12),
  amount      int  not null,
  reference   text not null check (length(reference) between 3 and 80),
  payer_name  text not null default '' check (length(payer_name) <= 120),
  paid_on     date,
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  admin_note  text not null default '' check (length(admin_note) <= 300),
  created_at  timestamptz not null default now(),
  reviewed_at timestamptz
);
create index if not exists idx_payreq_user on public.payment_requests (user_id, created_at desc);
create index if not exists idx_payreq_pending on public.payment_requests (status, created_at) where status = 'pending';
alter table public.payment_requests enable row level security;
drop policy if exists payreq_read on public.payment_requests;
create policy payreq_read on public.payment_requests for select to authenticated using (user_id = auth.uid() or public.is_admin());
revoke all on public.payment_requests from anon, authenticated;
grant select on public.payment_requests to authenticated;

-- user: "I have paid" (works even when the plan has expired)
create or replace function public.submit_payment(months int, reference text, payer_name text, paid_on date)
returns public.payment_requests language plpgsql security definer set search_path = public as $$
declare s public.pay_settings; r public.payment_requests; ref text := trim(coalesce(reference, ''));
begin
  if auth.uid() is null then raise exception 'Please log in first'; end if;
  select * into s from public.pay_settings where id = 1;
  if s is null or not s.enabled then raise exception 'Bank payment is not open right now. Please contact FollowFK support.'; end if;
  if months is null or months < 1 or months > 12 then raise exception 'Choose 1 to 12 months'; end if;
  if length(ref) < 3 then raise exception 'Enter the transaction ID / reference from your bank receipt'; end if;
  if (select count(*) from public.payment_requests p where p.user_id = auth.uid() and p.status = 'pending') >= 3 then
    raise exception 'You already have payments waiting for approval. Please wait for the admin to check them.';
  end if;
  if exists (select 1 from public.payment_requests p where lower(p.reference) = lower(ref) and p.status <> 'rejected') then
    raise exception 'This transaction ID was already submitted.';
  end if;
  insert into public.payment_requests (user_id, months, amount, reference, payer_name, paid_on)
  values (auth.uid(), months, s.price_pkr * months, left(ref, 80), left(trim(coalesce(payer_name, '')), 120),
          case when paid_on is null or paid_on > current_date + 1 then current_date else paid_on end)
  returning * into r;
  return r;
end $$;
revoke all on function public.submit_payment(int, text, text, date) from public, anon;
grant execute on function public.submit_payment(int, text, text, date) to authenticated;

-- admin: bank details + price
create or replace function public.admin_set_pay_settings(cfg jsonb)
returns public.pay_settings language plpgsql security definer set search_path = public as $$
declare r public.pay_settings;
begin
  if not public.is_admin() then raise exception 'Only admin can do this'; end if;
  update public.pay_settings set
    enabled        = coalesce((cfg->>'enabled')::boolean, enabled),
    price_pkr      = coalesce((cfg->>'price_pkr')::int, price_pkr),
    bank_name      = left(coalesce(trim(cfg->>'bank_name'), bank_name), 120),
    account_title  = left(coalesce(trim(cfg->>'account_title'), account_title), 120),
    account_number = left(coalesce(trim(cfg->>'account_number'), account_number), 60),
    iban           = left(coalesce(trim(cfg->>'iban'), iban), 60),
    note           = left(coalesce(trim(cfg->>'note'), note), 500),
    updated_at     = now()
  where id = 1 returning * into r;
  return r;
end $$;
revoke all on function public.admin_set_pay_settings(jsonb) from public, anon;
grant execute on function public.admin_set_pay_settings(jsonb) to authenticated;

-- admin: requests with who sent them
create or replace function public.admin_list_payment_requests()
returns table (id bigint, created_at timestamptz, email text, full_name text, months int, amount int, reference text,
               payer_name text, paid_on date, status text, admin_note text, reviewed_at timestamptz, expires_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only admin can do this'; end if;
  return query
    select r.id, r.created_at, u.email::text, p.full_name, r.months, r.amount, r.reference, r.payer_name, r.paid_on,
           r.status, r.admin_note, r.reviewed_at, p.expires_at
    from public.payment_requests r join auth.users u on u.id = r.user_id left join public.profiles p on p.id = r.user_id
    order by (r.status = 'pending') desc, r.created_at desc limit 300;
end $$;
revoke all on function public.admin_list_payment_requests() from public, anon;
grant execute on function public.admin_list_payment_requests() to authenticated;

-- admin: approve (extends access by the months paid) or reject
create or replace function public.admin_review_payment(req_id bigint, approve boolean, note text default '')
returns public.payment_requests language plpgsql security definer set search_path = public as $$
declare r public.payment_requests; p public.profiles; start_at timestamptz; until timestamptz;
begin
  if not public.is_admin() then raise exception 'Only admin can do this'; end if;
  select * into r from public.payment_requests where id = req_id for update;
  if r is null then raise exception 'Payment not found'; end if;
  if r.status <> 'pending' then raise exception 'This payment was already %', r.status; end if;
  if approve then
    select * into p from public.profiles where id = r.user_id for update;
    start_at := greatest(now(), coalesce(p.expires_at, now()));
    until := start_at + make_interval(days => 30 * r.months);
    if p.role <> 'admin' then
      update public.profiles set expires_at = until, status = 'active' where id = r.user_id;
    end if;
    insert into public.payments (user_id, provider, provider_txn_id, amount, currency, status, period_start, period_end)
    values (r.user_id, 'bank', 'bank-' || r.id || '-' || r.reference, r.amount, 'PKR', 'paid', start_at, until)
    on conflict (provider_txn_id) do nothing;
  end if;
  update public.payment_requests
     set status = case when approve then 'approved' else 'rejected' end,
         admin_note = left(coalesce(trim(note), ''), 300), reviewed_at = now()
   where id = req_id returning * into r;
  return r;
end $$;
revoke all on function public.admin_review_payment(bigint, boolean, text) from public, anon;
grant execute on function public.admin_review_payment(bigint, boolean, text) to authenticated;

commit;
