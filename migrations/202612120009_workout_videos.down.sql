-- Reverses 202612120009_workout_videos.sql. Does not delete stored video files.
begin;
drop table if exists public.workout_clip_horses;
drop table if exists public.workout_clips;
drop table if exists public.youtube_channels;
drop table if exists public.workout_ingest_state;
drop table if exists public.workout_sources;
notify pgrst, 'reload schema';
commit;
