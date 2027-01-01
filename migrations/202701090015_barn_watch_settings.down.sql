-- Reverses 202701090015. Leaves the original 003 monitoring table in place.
drop table if exists public.barn_watch_escalations;
drop table if exists public.barn_watch_settings_audit;
alter table if exists public.barn_watch_monitoring drop column if exists updated_by;
alter table if exists public.barn_watch_monitoring drop column if exists severity_overrides;
alter table if exists public.barn_watch_monitoring drop column if exists watchdog_enabled;
