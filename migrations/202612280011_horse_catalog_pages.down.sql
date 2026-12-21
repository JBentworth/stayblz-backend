-- Drops only the saved horse catalog pages added by 202612280011_horse_catalog_pages.sql.
-- Does not delete horses, auction hips, sale results, or catalog PDFs.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.horse_catalog_pages;

notify pgrst, 'reload schema';
commit;
