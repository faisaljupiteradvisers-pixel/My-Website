-- FollowFK Cloud: 024: fixed first and last lines of the messages to clients; the agent only writes the part in between.
alter table public.wa_settings add column if not exists msg_start text not null default '';
alter table public.wa_settings add column if not exists msg_end text not null default '';
