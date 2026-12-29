-- Restores rows removed by 202701030009_us_only_racing.sql from the us_only_bak_* tables.
-- Apply only with approval. Does not drop owner_horses or owner_horse_records.
-- Backup tables stay in place so a second restore is possible until they are dropped by hand.

begin;

insert into public.racing_tracks
select * from public.us_only_bak_racing_tracks
on conflict (id) do nothing;

insert into public.racing_days
select * from public.us_only_bak_racing_days
on conflict (id) do nothing;

insert into public.racing_races
select * from public.us_only_bak_racing_races
on conflict (id) do nothing;

insert into public.racing_runners
select * from public.us_only_bak_racing_runners
on conflict (id) do nothing;

insert into public.racing_workouts
select * from public.us_only_bak_racing_workouts
on conflict (id) do nothing;

insert into public.racing_horse_history
select * from public.us_only_bak_racing_horse_history
on conflict (id) do nothing;

insert into public.formfav_races overriding system value
select * from public.us_only_bak_formfav_races
on conflict (id) do nothing;

insert into public.formfav_starts
select * from public.us_only_bak_formfav_starts;

insert into public.formfav_meetings overriding system value
select * from public.us_only_bak_formfav_meetings
on conflict (id) do nothing;

insert into public.formfav_cards overriding system value
select * from public.us_only_bak_formfav_cards
on conflict (id) do nothing;

insert into public.formfav_entries overriding system value
select * from public.us_only_bak_formfav_entries
on conflict (id) do nothing;

insert into public.formfav_predictions overriding system value
select * from public.us_only_bak_formfav_predictions
on conflict (id) do nothing;

insert into public.formfav_track_bias overriding system value
select * from public.us_only_bak_formfav_track_bias
on conflict (id) do nothing;

insert into public.formfav_horse_profiles
select * from public.us_only_bak_formfav_horse_profiles
on conflict (horse_key) do nothing;

insert into public.formfav_archive overriding system value
select * from public.us_only_bak_formfav_archive
on conflict (id) do nothing;

insert into public.entries_ahead_cards
select * from public.us_only_bak_entries_ahead_cards
on conflict (race_date, code, track_slug) do nothing;

insert into public.results_archive_races
select * from public.us_only_bak_results_archive_races
on conflict (race_date, track_slug, code, race_number) do nothing;

notify pgrst, 'reload schema';
commit;
