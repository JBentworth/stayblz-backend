-- Reverses 202701090023_race_videos.

drop table if exists public.race_video_runners;
drop table if exists public.race_videos;
drop table if exists public.race_video_index_state;

notify pgrst, 'reload schema';
