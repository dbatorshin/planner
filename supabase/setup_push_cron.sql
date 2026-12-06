-- Enable extensions required for 1-minute scheduled Edge Function calls
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Remove old schedule if re-running
select cron.unschedule('planner-check-task-alarms')
where exists (
  select 1 from cron.job where jobname = 'planner-check-task-alarms'
);

-- Run check-task-alarms every minute
select cron.schedule(
  'planner-check-task-alarms',
  '* * * * *',
  $$
  select net.http_post(
    url := 'https://zslokbquzrqhgcjsvzoq.supabase.co/functions/v1/check-task-alarms',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer YOUR_SUPABASE_ANON_KEY'
    ),
    body := '{}'::jsonb
  ) as request_id;
  $$
);
