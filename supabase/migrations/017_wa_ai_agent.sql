-- FollowFK Cloud: 017: the WhatsApp assistant becomes an AI agent: lasting memory + things it does by itself on time.
create table if not exists public.wa_memory (
  id          bigserial primary key,
  owner_id    uuid not null references auth.users(id) on delete cascade,
  kind        text not null default 'general' check (kind in ('general', 'message')), -- message = how messages to clients are written
  body        text not null check (length(body) between 1 and 500),
  created_at  timestamptz not null default now()
);
create index if not exists wa_memory_owner on public.wa_memory (owner_id, id);

create table if not exists public.wa_tasks (
  id          bigserial primary key,
  owner_id    uuid not null references auth.users(id) on delete cascade,
  kind        text not null check (kind in ('reminder', 'job')), -- reminder = the text itself; job = the agent looks things up and reports
  body        text not null check (length(body) between 1 and 1000),
  due_at      timestamptz not null,             -- the time the user asked for
  run_at      timestamptz not null,             -- next try (later than due_at after a failure)
  repeat      text not null default '' check (repeat in ('', 'daily', 'workdays', 'weekly')),
  status      text not null default 'active' check (status in ('active', 'done', 'cancelled')),
  last_run_at timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists wa_tasks_due on public.wa_tasks (run_at) where status = 'active';

do $$ declare t text; begin
  foreach t in array array['wa_memory', 'wa_tasks'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_owner_read', t);
    execute format('create policy %I on public.%I for select to authenticated using (owner_id = auth.uid() and public.is_admin())', t || '_owner_read', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select on public.%I to authenticated', t);
  end loop;
end $$;
