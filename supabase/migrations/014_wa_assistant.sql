-- FollowFK Cloud: 014: WhatsApp assistant.
-- The user sends a voice note or text to himself ("Message yourself"); wa-agent updates the CRM and answers there.
-- One row per command: stops the same message being handled twice, gives context for "yes" / "the second one", and allows undo.
create table if not exists public.wa_commands (
  id          bigserial primary key,
  owner_id    uuid not null references auth.users(id) on delete cascade,
  evo_id      text not null,
  kind        text not null default 'text' check (kind in ('text', 'voice')),
  body        text not null default '',
  reply       text not null default '',
  status      text not null default 'working' check (status in ('working', 'done', 'asked', 'answered', 'failed', 'undone')),
  changes     jsonb not null default '[]'::jsonb,   -- [{ client_id, name, before, after }]
  created_at  timestamptz not null default now(),
  unique (owner_id, evo_id)
);
create index if not exists wa_commands_recent on public.wa_commands (owner_id, created_at desc);
alter table public.wa_commands enable row level security;
drop policy if exists wa_commands_owner_read on public.wa_commands;
create policy wa_commands_owner_read on public.wa_commands for select to authenticated
  using (owner_id = auth.uid() and public.is_admin());
revoke all on public.wa_commands from anon, authenticated;
grant select on public.wa_commands to authenticated;
