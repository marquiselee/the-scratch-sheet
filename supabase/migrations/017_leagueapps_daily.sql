-- The Scratch Sheet — migration 017 (part 2): run the LeagueApps schedule refresh every day.
-- Run once in Supabase → SQL Editor → New query → Run, after 017_leagueapps_sync.sql. Safe to re-run.
--
-- Uses Supabase's built-in scheduler (pg_cron) and web requests (pg_net). Every day at 10:00 UTC
-- (5 AM Eastern in winter, 6 AM in summer) it asks the match-report function to refresh every league
-- that has a LeagueApps link with daily updates on. The function does only that job when called this way,
-- and at most once an hour per league, so the call needs no key.
--
-- If this fails with "extension ... is not available", turn on pg_cron and pg_net first:
-- Supabase → Database → Extensions → search "pg_cron" → enable, then "pg_net" → enable. Then run this again.

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$ begin
  perform cron.unschedule('scratch-leagueapps-daily');
exception when others then null; end $$;

select cron.schedule(
  'scratch-leagueapps-daily',
  '0 10 * * *',
  $job$
  select net.http_post(
    url := 'https://httcvbpsrlhrfgxmeqbt.supabase.co/functions/v1/match-report?job=leagueapps-daily',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
  $job$
);

-- To check it later:  select * from cron.job_run_details order by start_time desc limit 5;
-- To stop it:         select cron.unschedule('scratch-leagueapps-daily');
