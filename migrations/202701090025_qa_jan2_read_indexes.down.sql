-- Reverse 202701090025_qa_jan2_read_indexes.sql. Drops only the indexes this migration added.

begin;

drop index if exists public.marketplace_listings_name_idx;
drop index if exists public.owner_horses_owner_idx;
drop index if exists public.community_follows_followee_idx;
drop index if exists public.nomination_races_published_track_idx;
drop index if exists public.nomination_deadlines_race_status_idx;

commit;
