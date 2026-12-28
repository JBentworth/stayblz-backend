-- Catalog match confirmations are stored against the horse profile id.
-- That id is a racing horse or a community horse (owner_horses).
-- The original foreign key allowed only racing_horses, so a community profile could not save a match.
-- Apply after 202612140001_catalog_hip_index.sql. Deploy does not run this file.
begin;

alter table public.auction_hip_suggestions
  drop constraint if exists auction_hip_suggestions_horse_id_fkey;

create index if not exists auction_hip_suggestions_horse_status
  on public.auction_hip_suggestions (horse_id, status);

notify pgrst, 'reload schema';
commit;
