-- FollowFK database self-test. Run: python run_sql.py selftest.sql
-- Creates a throw-away user INSIDE a transaction, checks signup, trial, privacy (RLS),
-- data writes, expiry, admin switch and signup switch, then raises an exception so
-- EVERYTHING is rolled back. Nothing is saved. The result is the exception text:
--   SELFTEST {"ok": true/false, ...each check...}
do $$
declare
  uid uuid := gen_random_uuid();
  uid2 uuid := gen_random_uuid();
  r jsonb := '{}';
  fails text[] := '{}';
  p record;
  n int;
  cid bigint;
  procedure_ok boolean;

  -- helper results
begin
  -- ---------------------------------------------------------------- A. signup
  insert into auth.users (instance_id, id, aud, role, email, raw_user_meta_data, raw_app_meta_data, created_at, updated_at, email_confirmed_at)
  values ('00000000-0000-0000-0000-000000000000', uid, 'authenticated', 'authenticated', 'ffk-selftest@example.invalid',
          '{"full_name":"Self Test","business_name":"Test Co"}', '{"provider":"email","providers":["email"]}', now(), now(), now());
  select * into p from public.profiles where id = uid;
  r := r || jsonb_build_object('A1_profile_created', p.id is not null,
                               'A2_status', p.status, 'A3_trial_days', round(extract(epoch from p.expires_at - now()) / 86400.0, 1),
                               'A4_role', p.role, 'A5_name_saved', p.full_name = 'Self Test');
  if p.id is null then fails := fails || 'A1'; end if;
  if p.status is distinct from 'trial' then fails := fails || 'A2'; end if;
  if abs(extract(epoch from p.expires_at - now()) / 86400.0 - 7) > 0.1 then fails := fails || 'A3'; end if;
  if p.role is distinct from 'user' then fails := fails || 'A4'; end if;

  -- ---------------------------------------------------------------- B. as the new user
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';

  r := r || jsonb_build_object('B1_active', public.is_active_user());
  if not public.is_active_user() then fails := fails || 'B1'; end if;

  select count(*) into n from public.clients;            -- must not see anybody else's clients
  r := r || jsonb_build_object('B2_sees_other_clients', n);
  if n <> 0 then fails := fails || 'B2'; end if;
  select count(*) into n from public.call_logs;
  if n <> 0 then fails := fails || 'B2b'; end if;
  select count(*) into n from public.profiles;            -- only own profile
  r := r || jsonb_build_object('B3_profiles_visible', n);
  if n <> 1 then fails := fails || 'B3'; end if;

  insert into public.clients (client_name, phone, status, followup_at) values ('Test Client', '+923001234567', 'Pending', now() + interval '1 day')
    returning id into cid;
  update public.clients set discussion_notes = 'note' where id = cid;
  insert into public.call_logs (client_phone, client_name, call_date, crm_notes) values ('+923001234567', 'Test Client', now(), 'notes');
  select count(*) into n from public.clients where owner_id = uid;
  r := r || jsonb_build_object('B4_client_saved', n = 1);
  if n <> 1 then fails := fails || 'B4'; end if;

  begin  -- a recording job for own folder: allowed
    insert into public.call_jobs (file_key, audio_path, source, mode) values ('t1', uid::text || '/android/t1.m4a', 'android', 'file');
    r := r || jsonb_build_object('B5_own_job', true);
  exception when others then r := r || jsonb_build_object('B5_own_job', sqlerrm); fails := fails || 'B5'; end;

  begin  -- a job pointing into someone else's folder: must fail
    insert into public.call_jobs (file_key, audio_path, source, mode) values ('t2', gen_random_uuid()::text || '/x.m4a', 'android', 'file');
    r := r || jsonb_build_object('B6_foreign_job_blocked', false); fails := fails || 'B6';
  exception when others then r := r || jsonb_build_object('B6_foreign_job_blocked', true); end;

  begin  -- a user may not give himself more days
    update public.profiles set expires_at = now() + interval '5 years', status = 'active' where id = uid;
    select expires_at into p.expires_at from public.profiles where id = uid;
    if p.expires_at > now() + interval '1 year' then r := r || jsonb_build_object('B7_cannot_extend_self', false); fails := fails || 'B7';
    else r := r || jsonb_build_object('B7_cannot_extend_self', true); end if;
  exception when others then r := r || jsonb_build_object('B7_cannot_extend_self', true); end;

  begin
    update public.profiles set full_name = 'Renamed' where id = uid;
    r := r || jsonb_build_object('B8_can_edit_name', true);
  exception when others then r := r || jsonb_build_object('B8_can_edit_name', sqlerrm); fails := fails || 'B8'; end;

  begin
    perform * from public.admin_list_users();
    r := r || jsonb_build_object('B9_admin_list_blocked', false); fails := fails || 'B9';
  exception when others then r := r || jsonb_build_object('B9_admin_list_blocked', true); end;

  begin
    perform public.admin_set_config('{"service_enabled": false}');
    r := r || jsonb_build_object('B10_admin_config_blocked', false); fails := fails || 'B10';
  exception when others then r := r || jsonb_build_object('B10_admin_config_blocked', true); end;

  select count(*) into n from public.app_config;
  r := r || jsonb_build_object('B11_reads_app_config', n = 1);
  if n <> 1 then fails := fails || 'B11'; end if;

  -- ---------------------------------------------------------------- C. trial over
  execute 'reset role';
  update public.profiles set expires_at = now() - interval '1 minute' where id = uid;
  execute 'set local role authenticated';
  r := r || jsonb_build_object('C1_expired_inactive', not public.is_active_user());
  if public.is_active_user() then fails := fails || 'C1'; end if;
  select count(*) into n from public.clients;
  r := r || jsonb_build_object('C2_expired_sees_clients', n);
  if n <> 0 then fails := fails || 'C2'; end if;
  begin
    insert into public.clients (client_name, phone) values ('After expiry', '+923009999999');
    r := r || jsonb_build_object('C3_expired_write_blocked', false); fails := fails || 'C3';
  exception when others then r := r || jsonb_build_object('C3_expired_write_blocked', true); end;
  select count(*) into n from public.profiles where id = uid;  -- still sees own profile (for the "renew" screen)
  r := r || jsonb_build_object('C4_expired_sees_own_profile', n = 1);
  if n <> 1 then fails := fails || 'C4'; end if;

  -- ---------------------------------------------------------------- D. admin switch off
  execute 'reset role';
  update public.profiles set expires_at = now() + interval '3 days' where id = uid;
  update public.app_config set service_enabled = false where id = 1;
  execute 'set local role authenticated';
  r := r || jsonb_build_object('D1_service_off_locks_user', not public.is_active_user());
  if public.is_active_user() then fails := fails || 'D1'; end if;
  execute 'reset role';
  update public.app_config set service_enabled = true where id = 1;

  -- ---------------------------------------------------------------- E. signups closed
  update public.app_config set signups_enabled = false where id = 1;
  begin
    insert into auth.users (instance_id, id, aud, role, email, created_at, updated_at)
    values ('00000000-0000-0000-0000-000000000000', uid2, 'authenticated', 'authenticated', 'ffk-selftest2@example.invalid', now(), now());
    r := r || jsonb_build_object('E1_closed_signup_blocked', false); fails := fails || 'E1';
  exception when others then r := r || jsonb_build_object('E1_closed_signup_blocked', true); end;

  r := jsonb_build_object('ok', cardinality(fails) = 0, 'failed', to_jsonb(fails)) || r;
  raise exception 'SELFTEST %', r;  -- rolls everything back
end $$;
