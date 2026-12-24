-- FollowFK Cloud: 021 (admin account only): name <-> number lookup from the phone's contacts, and joining a client that is saved twice.
create table if not exists public.contact_book (
  owner_id uuid not null references auth.users(id) on delete cascade,
  phone    text not null check (phone ~ '^\d{9,15}$'),
  name     text not null check (length(name) between 1 and 120),
  primary key (owner_id, phone)
);
alter table public.contact_book enable row level security;
drop policy if exists contact_book_read on public.contact_book;
create policy contact_book_read on public.contact_book for select to authenticated using (owner_id = auth.uid() and public.is_admin());
revoke all on public.contact_book from anon, authenticated;
grant select on public.contact_book to authenticated;

-- The phone app sends the whole list each time; an empty list removes the copy.
create or replace function public.set_contact_book(items jsonb) returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  if not public.is_admin() then raise exception 'Not allowed'; end if;
  if jsonb_typeof(items) <> 'array' or jsonb_array_length(items) > 20000 then raise exception 'Bad list'; end if;
  delete from contact_book where owner_id = auth.uid();
  insert into contact_book (owner_id, phone, name)
    select distinct on (x->>'phone') auth.uid(), x->>'phone', left(trim(x->>'name'), 120)
    from jsonb_array_elements(items) x
    where x->>'phone' ~ '^\d{9,15}$' and length(trim(coalesce(x->>'name', ''))) > 0
    order by x->>'phone';
  get diagnostics n = row_count;
  return n;
end $$;

-- What a join changed, so that it can be taken back.
create table if not exists public.client_merges (
  id         bigserial primary key,
  owner_id   uuid not null references auth.users(id) on delete cascade,
  kept       jsonb not null,
  removed    jsonb not null,
  call_ids   bigint[] not null default '{}',
  wa_ids     bigint[] not null default '{}',
  contact_ids bigint[] not null default '{}',
  undone     boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.client_merges enable row level security;
revoke all on public.client_merges from anon, authenticated;

-- Everything of drop_id (calls, notes, chat, number, follow-up) goes to keep_id. Returns the number of the join (for undo).
create or replace function public.merge_clients(keep_id bigint, drop_id bigint) returns bigint
language plpgsql security definer set search_path = public as $$
declare k clients; d clients; calls bigint[]; was bigint[]; cons bigint[]; m bigint; extra text; take boolean;
begin
  if not public.is_admin() then raise exception 'Not allowed'; end if;
  if keep_id = drop_id then raise exception 'This is the same client'; end if;
  perform 1 from clients where id in (keep_id, drop_id) and owner_id = auth.uid() order by id for update;
  select * into k from clients where id = keep_id and owner_id = auth.uid();
  if not found then raise exception 'Client not found'; end if;
  select * into d from clients where id = drop_id and owner_id = auth.uid();
  if not found then raise exception 'Client not found'; end if;

  select coalesce(array_agg(id), '{}') into calls from call_logs where owner_id = k.owner_id and client_phone = d.phone;
  select coalesce(array_agg(id), '{}') into was from wa_messages where owner_id = k.owner_id and client_id = d.id;
  select coalesce(array_agg(id), '{}') into cons from phone_contacts where owner_id = k.owner_id and client_id = d.id;
  insert into client_merges (owner_id, kept, removed, call_ids, wa_ids, contact_ids)
    values (k.owner_id, to_jsonb(k), to_jsonb(d), calls, was, cons) returning id into m;

  update call_logs set client_phone = k.phone where id = any(calls);
  update wa_messages set client_id = k.id where id = any(was);
  update phone_contacts set client_id = k.id where id = any(cons);
  delete from clients where id = d.id;

  extra := '--- From the double entry "' || coalesce(d.client_name, '') || '"'
    || case when d.phone not like 'unlinked%' and k.phone not like 'unlinked%' then ', number ' || d.phone else '' end
    || case when d.followup_at is not null and d.status = 'Pending' and k.followup_at is not null and k.status = 'Pending'
         then ', follow-up was ' || d.followup_date || ' ' || d.followup_time else '' end || ' ---';
  -- the follow-up of the kept client stays; only when it has none it takes over the other one
  take := not (k.status = 'Pending' and k.followup_at is not null) and d.status = 'Pending' and d.followup_at is not null;
  update clients set
    phone = case when k.phone like 'unlinked%' and d.phone not like 'unlinked%' then d.phone else k.phone end,
    client_name = case when trim(coalesce(k.client_name, '')) = '' then d.client_name else k.client_name end,
    visa_country = case when trim(coalesce(k.visa_country, '')) = '' then d.visa_country else k.visa_country end,
    lead_quality = case when trim(coalesce(k.lead_quality, '')) = '' then d.lead_quality else k.lead_quality end,
    discussion_notes = case when trim(coalesce(d.discussion_notes, '')) = '' or d.discussion_notes = k.discussion_notes then k.discussion_notes
      else ltrim(coalesce(k.discussion_notes, '') || E'\n' || extra || E'\n' || d.discussion_notes, E'\n') end,
    status = case when take then d.status else k.status end,
    followup_date = case when take then d.followup_date else k.followup_date end,
    followup_time = case when take then d.followup_time else k.followup_time end,
    followup_at = case when take then d.followup_at else k.followup_at end,
    notified_for_at = case when take then d.notified_for_at else k.notified_for_at end,
    pushed_for_at = case when take then d.pushed_for_at else k.pushed_for_at end,
    whatsapp_msg = case when take then d.whatsapp_msg else k.whatsapp_msg end,
    webinar_slot = case when take then d.webinar_slot else k.webinar_slot end,
    is_office_visit = case when take then d.is_office_visit else k.is_office_visit end,
    chained_next_steps = case when take then d.chained_next_steps else k.chained_next_steps end
  where id = k.id;
  return m;
end $$;

create or replace function public.undo_merge_clients(merge_id bigint) returns void
language plpgsql security definer set search_path = public as $$
declare m client_merges; k clients; d clients;
begin
  if not public.is_admin() then raise exception 'Not allowed'; end if;
  select * into m from client_merges where id = merge_id and owner_id = auth.uid() and not undone for update;
  if not found then raise exception 'Nothing to undo'; end if;
  k := jsonb_populate_record(null::clients, m.kept);
  d := jsonb_populate_record(null::clients, m.removed);
  update clients set (client_name, phone, visa_country, lead_quality, whatsapp_msg, discussion_notes, is_office_visit, followup_date, followup_time,
      followup_at, status, webinar_slot, chained_next_steps, notified_for_at, pushed_for_at)
    = (k.client_name, k.phone, k.visa_country, k.lead_quality, k.whatsapp_msg, k.discussion_notes, k.is_office_visit, k.followup_date, k.followup_time,
      k.followup_at, k.status, k.webinar_slot, k.chained_next_steps, k.notified_for_at, k.pushed_for_at)
    where id = k.id and owner_id = auth.uid();
  if not found then raise exception 'The joined client is not there any more'; end if;
  insert into clients select d.*;
  update call_logs set client_phone = d.phone where id = any(m.call_ids) and owner_id = auth.uid();
  update wa_messages set client_id = d.id where id = any(m.wa_ids) and owner_id = auth.uid();
  update phone_contacts set client_id = d.id where id = any(m.contact_ids) and owner_id = auth.uid();
  update client_merges set undone = true where id = m.id;
end $$;
revoke all on function public.set_contact_book(jsonb), public.merge_clients(bigint, bigint), public.undo_merge_clients(bigint) from public, anon;
grant execute on function public.set_contact_book(jsonb), public.merge_clients(bigint, bigint), public.undo_merge_clients(bigint) to authenticated;