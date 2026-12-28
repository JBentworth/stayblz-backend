-- Drops Marketplace catalog columns only.
-- Does not delete listings, photos, videos, documents, or horse records.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop index if exists public.marketplace_listings_horse_idx;

alter table if exists public.marketplace_listings
  drop column if exists horse_id,
  drop column if exists sire,
  drop column if exists dam,
  drop column if exists broodmare_sire,
  drop column if exists second_dam,
  drop column if exists female_family_highlights,
  drop column if exists foaled_year,
  drop column if exists state_bred,
  drop column if exists registration_number,
  drop column if exists tattoo_or_microchip,
  drop column if exists consignor_name,
  drop column if exists barn_name,
  drop column if exists pedigree_tree,
  drop column if exists race_record,
  drop column if exists training_status,
  drop column if exists soundness_notes,
  drop column if exists catalog_videos,
  drop column if exists repository_docs,
  drop column if exists breeding_status,
  drop column if exists catalog_narrative;

alter table if exists public.marketplace_files
  drop column if exists angle,
  drop column if exists video_kind;

notify pgrst, 'reload schema';
commit;
