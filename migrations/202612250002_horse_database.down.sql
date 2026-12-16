-- Removes the horse-database tables only. Does not delete owner horses, racing horses, or catalog rows.
begin;

drop table if exists public.horses_pedigree_confirmations;
drop table if exists public.horses_pedigree_sources;
drop table if exists public.horses_pedigree;
drop table if exists public.formfav_line_copy;
drop table if exists public.formfav_result_copy;
drop table if exists public.formfav_payload_copy;
drop table if exists public.formfav_horse_copy;

notify pgrst, 'reload schema';
commit;
