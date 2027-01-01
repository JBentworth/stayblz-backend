-- Reverses 202701090017. Leaves barn_watch_device_events rows in place.

drop table if exists public.barn_watch_alert_actions;
drop table if exists public.barn_watch_rollup_windows;
drop table if exists public.barn_watch_quiet_windows;
drop table if exists public.barn_watch_camera_pauses;

alter table if exists public.barn_watch_device_events drop column if exists rollup_parent_id;
alter table if exists public.barn_watch_device_events drop column if exists rollup_since;
alter table if exists public.barn_watch_device_events drop column if exists rollup_count;
alter table if exists public.barn_watch_device_events drop column if exists alert_action_at;
alter table if exists public.barn_watch_device_events drop column if exists alert_action_by;
alter table if exists public.barn_watch_device_events drop column if exists alert_action;
alter table if exists public.barn_watch_device_events drop column if exists suppressed_reason;

notify pgrst, 'reload schema';
