-- Reverses 202612130001_workout_ingest_errors.sql. Does not drop clips or the ingest state row.
begin;
alter table public.workout_clips drop column if exists horse_name;
alter table public.workout_ingest_state drop column if exists last_error;
notify pgrst, 'reload schema';
commit;
