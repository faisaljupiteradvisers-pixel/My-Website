-- FollowFK Cloud: 020: recorder on / off from the CRM. The recorder reads this switch and never overwrites it with its report.
alter table public.devices add column if not exists recording_on boolean not null default true;
