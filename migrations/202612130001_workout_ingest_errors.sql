-- Records why a workout ingest stopped or skipped a clip. last_run_at already exists.
-- Apply before the ingest code that writes last_error. Does not change clips or sources.
begin;
alter table public.workout_ingest_state
  add column if not exists last_error text check (last_error is null or char_length(last_error) <= 500);
-- Names come from the Los Alamitos Horse column or a YouTube title. The file name is only a date and set number.
alter table public.workout_clips
  add column if not exists horse_name text not null default '' check (char_length(horse_name) <= 200);
notify pgrst, 'reload schema';
commit;
