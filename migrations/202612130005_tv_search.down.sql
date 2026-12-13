-- Reverses 202612130005_tv_search.sql. Drops the search indexes and functions only.
-- Leaves pg_trgm in place: other databases may already use it.
begin;
drop index if exists public.workout_clip_horses_name_trgm;
drop index if exists public.workout_clips_title_trgm;
drop index if exists public.workout_clips_track_trgm;
drop index if exists public.workout_clips_horse_trgm;
drop index if exists public.owner_horses_name_trgm;
drop function if exists public.tv_search_suggest(int, text);
drop function if exists public.tv_search_catalog(text, int);
drop function if exists public.tv_search_key(text);
drop function if exists public.tv_horse_names(text);
notify pgrst, 'reload schema';
commit;
