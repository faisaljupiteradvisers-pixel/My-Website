-- FollowFK Cloud: 022: how long the WhatsApp agent took for each order (milliseconds)
alter table public.wa_commands add column if not exists ms integer;
