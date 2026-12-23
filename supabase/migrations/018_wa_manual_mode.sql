-- WhatsApp agent: "manual" mode. The agent writes no message by itself; only what the user orders and confirms is sent.
alter table public.wa_settings drop constraint if exists wa_settings_mode_check;
alter table public.wa_settings add constraint wa_settings_mode_check check (mode in ('manual', 'draft', 'auto'));
alter table public.wa_settings alter column mode set default 'manual';
update public.wa_settings set mode = 'manual' where mode = 'draft';