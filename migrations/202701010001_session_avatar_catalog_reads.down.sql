-- Drops only the hip index added by 202701010001_session_avatar_catalog_reads.sql.
-- auction_hip_index_recent is shared with 202612250001_read_indexes.sql and is left in place.
begin;

drop index if exists public.auction_catalog_search_hip;

commit;
