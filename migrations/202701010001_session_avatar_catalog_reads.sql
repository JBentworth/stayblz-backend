-- LOCAL until a release is approved. Apply after 202612310008_registry_account_signature.sql.
-- Additive read indexes for catalog recent. Session and avatar lookups already use primary keys.
-- The API serves the same rows without these indexes. Safe to re-run. Removes no data.
--
-- GET /api/catalog/recent orders auction_hip_index by fetched_at and skips blank catalog links.
-- The damsire fill then reads auction_catalog_search by hip. Hip numbers repeat across sales,
-- and that table's primary key is hip_id, so a hip IN (...) without this index can scan.
begin;

create index if not exists auction_hip_index_recent
  on public.auction_hip_index (fetched_at desc)
  where catalog_url <> '';

create index if not exists auction_catalog_search_hip
  on public.auction_catalog_search (hip);

commit;
