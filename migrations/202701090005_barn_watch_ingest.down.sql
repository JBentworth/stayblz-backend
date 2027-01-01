-- Drops only the Barn Watch ingest tables added by 202701090005.
drop table if exists public.barn_watch_test_runs;
drop table if exists public.barn_watch_test_schedules;
drop table if exists public.barn_watch_push_subscriptions;
drop table if exists public.barn_watch_alert_attempts;
drop table if exists public.barn_watch_device_events;
drop table if exists public.barn_watch_camera_heartbeats;
