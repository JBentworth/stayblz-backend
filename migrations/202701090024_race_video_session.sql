-- Day and night cards at the same track can share a race number.
-- Session keeps those official video references apart.
-- Additive. Deploy does not apply this file.

begin;

alter table public.race_videos
  add column if not exists session text not null default '';

alter table public.race_videos
  drop constraint if exists race_videos_track_key_race_date_race_number_key;

alter table public.race_videos
  drop constraint if exists race_videos_session_check;

alter table public.race_videos
  add constraint race_videos_session_check
  check (session in ('', 'day', 'night'));

alter table public.race_videos
  drop constraint if exists race_videos_track_key_race_date_race_number_session_key;

alter table public.race_videos
  add constraint race_videos_track_key_race_date_race_number_session_key
  unique (track_key, race_date, race_number, session);

notify pgrst, 'reload schema';

commit;
