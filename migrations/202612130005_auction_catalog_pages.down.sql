-- Removes structured catalog pages. Does not delete hips, sale results, or private catalog PDFs.
begin;

drop table if exists public.auction_catalog_pages;

notify pgrst, 'reload schema';
commit;
