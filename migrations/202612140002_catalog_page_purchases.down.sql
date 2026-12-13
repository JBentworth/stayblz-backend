begin;
drop table if exists public.catalog_page_purchases;
notify pgrst, 'reload schema';
commit;
