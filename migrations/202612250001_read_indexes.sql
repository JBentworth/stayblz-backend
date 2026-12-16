-- Indexes for the public reads that sort or filter without a matching index.
-- Not applied. The API serves the same rows without these indexes.
-- Apply after 202612240001_nomination_reminder_days.sql.
begin;

-- GET /api/catalog/recent orders the hip index by fetched_at and skips blank catalog links.
create index if not exists auction_hip_index_recent
  on public.auction_hip_index (fetched_at desc)
  where catalog_url <> '';

-- GET /api/auction/sales orders by year then name. The house index does not serve that order.
create index if not exists auction_sales_year_name
  on public.auction_sales (year desc, name);

-- racing_section and racing_leaders count finishers inside a race.
-- unique (race_id, horse_id) does not lead with finish_position.
create index if not exists racing_runners_race_finish
  on public.racing_runners (race_id, finish_position)
  where finish_position is not null;

commit;
