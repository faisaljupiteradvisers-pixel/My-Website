-- Which program the call was in ("Zoom", "WhatsApp", "Teams" ...), sent by the PC recorder 1.2.6+.
-- The notes of a Zoom meeting are marked "Zoom Meeting". Older recorders do not send it.
alter table public.call_jobs add column if not exists app text not null default '';
