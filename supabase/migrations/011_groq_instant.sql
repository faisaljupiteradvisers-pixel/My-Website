-- ============================================================================
-- FollowFK Cloud: 011: optional Groq key (fast Whisper transcription) +
-- start processing the moment a recording is queued (cron stays as backup)
-- ============================================================================
alter table public.user_settings add column if not exists groq_api_key text not null default '';

create or replace function public.kick_process_calls()
returns trigger
language plpgsql
security definer
set search_path = public, extensions, net, vault
as $$
begin
  begin
    perform net.http_post(
      url     := 'https://wyggsdxplvduerqfeurq.supabase.co/functions/v1/process-calls',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'followfk_cron_secret')
      ),
      body    := '{}'::jsonb,
      timeout_milliseconds := 10000
    );
  exception when others then
    null; -- never block an insert because of this
  end;
  return null;
end;
$$;
revoke all on function public.kick_process_calls() from public, anon, authenticated;

drop trigger if exists call_jobs_kick on public.call_jobs;
create trigger call_jobs_kick
  after insert on public.call_jobs
  for each statement execute function public.kick_process_calls();