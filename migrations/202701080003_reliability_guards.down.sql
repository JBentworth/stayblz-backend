begin;

delete from public.notification_kinds where kind = 'reliability';
drop table if exists public.reliability_alert_sends;
drop table if exists public.pipeline_runs;

notify pgrst, 'reload schema';
commit;
