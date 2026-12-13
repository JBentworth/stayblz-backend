-- Drops the horse-page function and the clip index. The column stays.
begin;

drop function if exists public.workout_horse_page(uuid, uuid);
drop index if exists public.workout_clip_horses_index_horse_idx;

commit;
