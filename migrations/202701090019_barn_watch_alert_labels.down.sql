-- Reverses 202701090019. Leaves barn_watch_device_events rows in place.

drop table if exists public.barn_watch_alert_labels;

notify pgrst, 'reload schema';
