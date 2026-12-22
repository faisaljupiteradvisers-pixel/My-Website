-- FollowFK Cloud: 013: the user's own WhatsApp follow-up messages.
-- When the list is not empty, wa-agent sends these (word for word, {name} / {country} filled in) instead of AI-written ones.
alter table public.wa_settings add column if not exists templates jsonb not null default '[]'::jsonb;
alter table public.wa_settings drop constraint if exists wa_settings_templates_array;
alter table public.wa_settings add constraint wa_settings_templates_array
  check (jsonb_typeof(templates) = 'array' and pg_column_size(templates) < 200000);
grant update (templates) on public.wa_settings to authenticated;
