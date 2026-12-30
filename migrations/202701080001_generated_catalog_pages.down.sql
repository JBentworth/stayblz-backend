-- Removes generated catalog page storage. Horse records and official catalogs stay.
begin;

drop table if exists public.generated_catalog_health;
drop table if exists public.generated_catalog_pages;

notify pgrst, 'reload schema';
commit;
