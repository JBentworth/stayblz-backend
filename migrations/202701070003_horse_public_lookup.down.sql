-- Removes public horse lookup tables. Does not change owner_horses or race records.
begin;

drop table if exists public.horse_public_lookup_runs;
drop table if exists public.horse_public_lookup_jobs;
drop table if exists public.horse_public_lookup_cache;
drop table if exists public.horse_public_profiles;
drop table if exists public.horse_career_highlights;
drop table if exists public.horse_career_seasons;
drop table if exists public.horse_career_summaries;

notify pgrst, 'reload schema';
commit;
