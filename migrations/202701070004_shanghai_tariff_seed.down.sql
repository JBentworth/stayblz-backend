-- Removes the owner-provided Shanghai Tariff seed rows. Does not delete the horse or her photos.
begin;

delete from public.horse_career_highlights
  where owner_horse_id = '0162226a-4f78-4e28-ba1d-8db635c7fb09' and source_kind = 'owner';
delete from public.horse_career_seasons
  where owner_horse_id = '0162226a-4f78-4e28-ba1d-8db635c7fb09' and source_kind = 'owner';
delete from public.horse_career_summaries
  where owner_horse_id = '0162226a-4f78-4e28-ba1d-8db635c7fb09' and source_kind = 'owner';
delete from public.horse_public_profiles
  where owner_horse_id = '0162226a-4f78-4e28-ba1d-8db635c7fb09' and source_kind = 'owner';

notify pgrst, 'reload schema';
commit;
