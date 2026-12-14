begin;

drop table if exists public.catalog_sale_history;
drop table if exists public.catalog_built_pages;

notify pgrst, 'reload schema';
commit;
