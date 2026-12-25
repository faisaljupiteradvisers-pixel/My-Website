-- FollowFK Cloud: 023: the WhatsApp agent repeats a message until the client replies, and carries out CRM orders at a later time.
alter table public.wa_tasks add column if not exists payload jsonb not null default '{}'::jsonb;
alter table public.wa_tasks add column if not exists client_id bigint references public.clients(id) on delete cascade;
alter table public.wa_tasks drop constraint if exists wa_tasks_kind_check;
-- message = payload {text, every_days, sent}: goes to client_id every few days until the client writes
-- order   = payload {updates: [...]}: CRM changes (never a message) done at that time
alter table public.wa_tasks add constraint wa_tasks_kind_check check (kind in ('reminder', 'job', 'message', 'order'));
