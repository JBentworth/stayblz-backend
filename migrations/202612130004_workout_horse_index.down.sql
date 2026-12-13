-- Reverses 202612130004_workout_horse_index.sql. Clip rows stay. Confirmed owner links stay.
begin;
alter table public.workout_clip_horses drop column if exists workout_index_horse_id;
drop table if exists public.workout_index_reviews;
drop table if exists public.workout_index_follows;
drop table if exists public.workout_index_horses;
notify pgrst, 'reload schema';
commit;
