-- ============================================================================
-- FollowFK Cloud: 007: run the call processor every minute
-- (needs Edge Function "process-calls" and the Vault secret from 005)
-- ============================================================================
select cron.unschedule('followfk-process-calls')
where exists (select 1 from cron.job where jobname = 'followfk-process-calls');

select cron.schedule(
  'followfk-process-calls',
  '* * * * *',
  $job$
  select net.http_post(
    url     := 'https://wyggsdxplvduerqfeurq.supabase.co/functions/v1/process-calls',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'followfk_cron_secret')
    ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 10000
  );
  $job$
);

-- keep the pg_net / cron history tables small on the free plan
select cron.unschedule('followfk-cleanup-logs')
where exists (select 1 from cron.job where jobname = 'followfk-cleanup-logs');
select cron.schedule(
  'followfk-cleanup-logs',
  '17 3 * * *',
  $job$
  delete from cron.job_run_details where end_time < now() - interval '3 days';
  $job$
);
