-- Drops the Keeneland loader log. Leaves auction_hip_index rows and sales in place.
-- Clears duplicate_of marks, then drops the column.
begin;

drop table if exists public.catalog_coverage_alerts;
drop table if exists public.keeneland_catalog_books;
drop table if exists public.keeneland_catalog_runs;

alter table public.auction_sales drop column if exists duplicate_of;

notify pgrst, 'reload schema';
commit;
