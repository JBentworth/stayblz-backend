-- Reverses 202701090018. Leaves the original monitoring and event tables in place.
-- suppressed_reason belongs to 017 and stays.
alter table if exists public.barn_watch_device_events drop column if exists confidence;
alter table if exists public.barn_watch_monitoring drop column if exists profile;
notify pgrst, 'reload schema';
