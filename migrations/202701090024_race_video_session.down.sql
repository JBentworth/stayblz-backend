-- Reverses 202701090024_race_video_session.

begin;

alter table public.race_videos
  drop constraint if exists race_videos_track_key_race_date_race_number_session_key;

alter table public.race_videos
  drop constraint if exists race_videos_session_check;

alter table public.race_videos
  drop column if exists session;

alter table public.race_videos
  drop constraint if exists race_videos_track_key_race_date_race_number_key;

alter table public.race_videos
  add constraint race_videos_track_key_race_date_race_number_key
  unique (track_key, race_date, race_number);

notify pgrst, 'reload schema';

commit;
