-- Reverses 202701090018. Leaves the original monitoring and event tables in place.
alter table if exists public.barn_watch_device_events drop column if exists suppressed_reason;
alter table if exists public.barn_watch_device_events drop column if exists confidence;
alter table if exists public.barn_watch_monitoring drop column if exists profile;
notify pgrst, 'reload schema';
