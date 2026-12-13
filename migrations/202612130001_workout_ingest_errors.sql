-- Records why a workout ingest stopped or skipped a clip. last_run_at already exists.
-- Apply before the ingest code that writes last_error. Does not change clips or sources.
begin;
alter table public.workout_ingest_state
  add column if not exists last_error text check (last_error is null or char_length(last_error) <= 500);
notify pgrst, 'reload schema';
commit;
