-- Undo 202612230001_horse_workout_lookup.sql. Drops only those two indexes.
begin;

drop index if exists public.workout_clip_horses_racing_horse_idx;
drop index if exists public.workout_clip_horses_owner_horse_idx;

commit;
