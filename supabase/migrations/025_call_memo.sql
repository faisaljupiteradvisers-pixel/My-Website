-- FollowFK Cloud: 025: what is already written down of a long call, so the next run of process-calls goes on there. Emptied when the notes are saved.
alter table public.call_jobs add column if not exists memo jsonb;
