-- ============================================================================
-- FollowFK Cloud: 005: cloud reminders (pg_cron -> Edge Function "reminders")
-- Run AFTER tools/deploy_reminders.py has deployed the function and stored the
-- secret 'followfk_cron_secret' in Vault (the script does both, then runs this).
-- ============================================================================
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- The cloud engine's own "already pushed" marker (the PC engine keeps notified_for_at).
alter table public.clients add column if not exists pushed_for_at timestamptz;
create index if not exists idx_clients_due_push on public.clients (followup_at) where status = 'Pending';

-- Every minute: call the Edge Function with the shared secret from Vault.
select cron.unschedule('followfk-reminders')
where exists (select 1 from cron.job where jobname = 'followfk-reminders');

select cron.schedule(
  'followfk-reminders',
  '* * * * *',
  $job$
  select net.http_post(
    url     := 'https://wyggsdxplvduerqfeurq.supabase.co/functions/v1/reminders',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'followfk_cron_secret')
    ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $job$
);
