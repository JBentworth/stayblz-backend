-- Reverses 202612120008_horse_registration_markings.sql.
-- Drops the horse-level photo index and the markings row. Does not delete stored files
-- and does not touch registry_filing_files or earlier tables.
begin;
drop table if exists public.horse_registration_markings;
drop table if exists public.horse_registration_photos;
notify pgrst, 'reload schema';
commit;
