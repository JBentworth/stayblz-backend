-- Drops only the indexes added by 202612250001_read_indexes.sql.
begin;

drop index if exists public.racing_runners_race_finish;
drop index if exists public.auction_sales_year_name;
drop index if exists public.auction_hip_index_recent;

commit;
