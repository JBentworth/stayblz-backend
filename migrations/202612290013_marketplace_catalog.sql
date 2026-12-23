-- Marketplace catalog fields for Fasig-Tipton-style listing pages.
-- Additive. Deploy does not apply this file. Existing listing rows stay valid.
-- A field that is not on file stays null. Nothing here is invented.
-- Apply after 202611190002_marketplace_description.sql and 202611150003_marketplace_video.sql.

begin;

alter table public.marketplace_listings
  add column if not exists horse_id uuid references public.owner_horses(id) on delete set null,
  add column if not exists sire text check (sire is null or char_length(sire) <= 80),
  add column if not exists dam text check (dam is null or char_length(dam) <= 80),
  add column if not exists broodmare_sire text check (broodmare_sire is null or char_length(broodmare_sire) <= 80),
  add column if not exists second_dam text check (second_dam is null or char_length(second_dam) <= 80),
  add column if not exists female_family_highlights text check (female_family_highlights is null or char_length(female_family_highlights) <= 2000),
  add column if not exists foaled_year smallint check (foaled_year is null or (foaled_year between 1980 and 2100)),
  add column if not exists state_bred text check (state_bred is null or char_length(state_bred) <= 40),
  add column if not exists registration_number text check (registration_number is null or char_length(registration_number) <= 40),
  add column if not exists tattoo_or_microchip text check (tattoo_or_microchip is null or char_length(tattoo_or_microchip) <= 40),
  add column if not exists consignor_name text check (consignor_name is null or char_length(consignor_name) <= 120),
  add column if not exists barn_name text check (barn_name is null or char_length(barn_name) <= 80),
  add column if not exists pedigree_tree jsonb,
  add column if not exists race_record jsonb,
  add column if not exists training_status text check (training_status is null or char_length(training_status) <= 80),
  add column if not exists soundness_notes text check (soundness_notes is null or char_length(soundness_notes) <= 2000),
  add column if not exists catalog_videos jsonb,
  add column if not exists repository_docs jsonb,
  add column if not exists breeding_status jsonb,
  add column if not exists catalog_narrative text check (catalog_narrative is null or char_length(catalog_narrative) <= 4000);

create index if not exists marketplace_listings_horse_idx
  on public.marketplace_listings (horse_id)
  where horse_id is not null;

alter table public.marketplace_files
  add column if not exists angle text check (angle is null or char_length(angle) <= 40),
  add column if not exists video_kind text check (
    video_kind is null or video_kind in ('walking', 'breeze', 'gallop', 'race_replay', 'other')
  );

notify pgrst, 'reload schema';
commit;
