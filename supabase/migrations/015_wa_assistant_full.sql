-- FollowFK Cloud: 015: WhatsApp assistant with full CRM control.
alter table public.wa_commands add column if not exists pending jsonb;            -- waits for the user's "yes"
alter table public.wa_messages add column if not exists by_user boolean not null default false; -- dictated by the user: never rewritten, moves with the follow-up
