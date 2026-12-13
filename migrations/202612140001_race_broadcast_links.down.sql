-- Reverses 202612140001_race_broadcast_links.sql. Race cards stay. Segments go.
begin;
drop table if exists public.race_video_segments;
alter table public.racing_runners drop column if exists suggested_stub_id;
alter table public.racing_runners drop column if exists suggested_owner_horse_id;
alter table public.racing_runners drop column if exists suggestion_status;
alter table public.racing_runners drop column if exists source;
alter table public.racing_races drop column if exists source;
alter table public.racing_tracks drop column if exists time_zone;
notify pgrst, 'reload schema';
commit;
