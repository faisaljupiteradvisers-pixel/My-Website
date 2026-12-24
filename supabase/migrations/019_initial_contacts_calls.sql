-- FollowFK Cloud: 019: first message per country, contacts the phone app has to save, and the phone's call list
-- (only calls with CRM clients). Admin account only, like the whole WhatsApp agent.
alter table public.wa_settings add column if not exists initial_messages jsonb not null default '[]'::jsonb; -- [{country, text}]

create table if not exists public.phone_contacts (
  id          bigserial primary key,
  owner_id    uuid not null references auth.users(id) on delete cascade,
  client_id   bigint references public.clients(id) on delete set null,
  name        text not null check (length(name) between 1 and 120),
  phone       text not null check (phone ~ '^\d{9,15}$'),
  status      text not null default 'pending' check (status in ('pending', 'saved', 'exists', 'failed')),
  error       text not null default '' check (length(error) <= 300),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists phone_contacts_pending on public.phone_contacts (owner_id, id) where status = 'pending';

create table if not exists public.phone_calls (
  id           bigserial primary key,
  owner_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  phone        text not null check (phone ~ '^\d{9,15}$'),
  direction    text not null check (direction in ('in', 'out', 'missed')),
  started_at   timestamptz not null,
  duration_sec integer not null default 0 check (duration_sec >= 0),
  created_at   timestamptz not null default now(),
  unique (owner_id, phone, started_at)
);
create index if not exists phone_calls_time on public.phone_calls (owner_id, started_at desc);

alter table public.phone_contacts enable row level security;
drop policy if exists phone_contacts_read on public.phone_contacts;
create policy phone_contacts_read on public.phone_contacts for select to authenticated using (owner_id = auth.uid() and public.is_admin());
drop policy if exists phone_contacts_result on public.phone_contacts;
create policy phone_contacts_result on public.phone_contacts for update to authenticated
  using (owner_id = auth.uid() and public.is_admin()) with check (owner_id = auth.uid() and public.is_admin());
revoke all on public.phone_contacts from anon, authenticated;
grant select on public.phone_contacts to authenticated;
grant update (status, error, updated_at) on public.phone_contacts to authenticated;

alter table public.phone_calls enable row level security;
drop policy if exists phone_calls_read on public.phone_calls;
create policy phone_calls_read on public.phone_calls for select to authenticated using (owner_id = auth.uid() and public.is_admin());
drop policy if exists phone_calls_add on public.phone_calls;
create policy phone_calls_add on public.phone_calls for insert to authenticated with check (owner_id = auth.uid() and public.is_admin());
revoke all on public.phone_calls from anon, authenticated;
grant select, insert on public.phone_calls to authenticated;
grant usage, select on sequence public.phone_calls_id_seq to authenticated;
