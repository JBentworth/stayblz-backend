-- Reverses 202612250003_nominations_hub_refresh.sql.
begin;

drop table if exists public.nomination_hub_refresh_changes;
drop table if exists public.nomination_hub_fields;
drop table if exists public.nomination_hub_refresh_tracks;
drop table if exists public.nomination_hub_refresh_runs;

notify pgrst, 'reload schema';
commit;
