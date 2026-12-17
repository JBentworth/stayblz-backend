-- Removes the public sale calendar columns and the daily sync log. Sales, hips, and houses stay.
begin;

drop table if exists public.auction_calendar_runs;

alter table public.auction_sales drop constraint if exists auction_sales_listed_hips;
alter table public.auction_sales drop constraint if exists auction_sales_country_code;
alter table public.auction_sales drop constraint if exists auction_sales_location_len;
alter table public.auction_sales
  drop column if exists last_synced_at,
  drop column if exists listed_hips,
  drop column if exists country,
  drop column if exists location;

notify pgrst, 'reload schema';
commit;
