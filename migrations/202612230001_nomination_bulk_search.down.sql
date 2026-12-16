-- Reverses 202612230001_nomination_bulk_search.sql.
begin;

drop function if exists public.nomination_bulk_unverify(uuid, uuid[], boolean, boolean);
drop function if exists public.nomination_bulk_verify(uuid, uuid[], boolean, boolean);
drop function if exists public.nomination_race_http(uuid);

drop table if exists public.nomination_verify_batch_rows;
drop table if exists public.nomination_verify_batches;

drop index if exists public.nomination_deadlines_due_idx;
drop index if exists public.nomination_races_track_status_idx;
drop index if exists public.nomination_races_state_idx;

drop trigger if exists nomination_races_state_fill on public.nomination_races;
drop function if exists public.nomination_race_state_fill();

alter table public.nomination_deadlines drop column if exists verified_at;
alter table public.nomination_races drop column if exists verified_at;
alter table public.nomination_races drop column if exists state;

drop trigger if exists nomination_tracks_slug_fill on public.nomination_tracks;
drop function if exists public.nomination_track_slug_fill();
drop index if exists public.nomination_tracks_slug_idx;
alter table public.nomination_tracks drop column if exists slug;

drop function if exists public.nomination_track_slug(text, uuid);
drop function if exists public.nomination_state_code(text);

notify pgrst, 'reload schema';
commit;
