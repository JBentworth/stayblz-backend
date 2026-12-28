-- Drops only the horse-name search indexes added by 202612290015.
-- Does not delete entries, history, results, or horse records.

begin;

drop index if exists public.formfav_entries_horse_name_lower;
drop index if exists public.formfav_horses_horse_name_lower;
drop index if exists public.horse_career_starts_horse_name_lower;
drop index if exists public.racing_horses_name_lower;

notify pgrst, 'reload schema';
commit;
