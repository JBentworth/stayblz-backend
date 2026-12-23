-- Drops only the trigram horse-name indexes added by 202612290017.
-- Does not delete horse records or drop pg_trgm.

begin;

drop index if exists public.stayblz_horses_horse_name_trgm;
drop index if exists public.formfav_entries_horse_name_trgm;
drop index if exists public.formfav_horses_horse_name_trgm;
drop index if exists public.horse_career_starts_horse_name_trgm;
drop index if exists public.racing_horses_name_trgm;

notify pgrst, 'reload schema';
commit;
