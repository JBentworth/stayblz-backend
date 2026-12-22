-- NOT applied to production. Apply after 202612290005_claim_game_dam_lookup.sql.
-- Deploy does not apply this file. Safe to re-run.
--
-- Read indexes for Claim Game board facts. The board still answers without them.
-- These lookups currently filter horse_name, racing horse name, value-row name,
-- and catalog dam_key with IN lists.

begin;

create index if not exists formfav_horses_horse_name
  on public.formfav_horses (horse_name);

create index if not exists formfav_horse_profiles_horse_name
  on public.formfav_horse_profiles (horse_name);

create index if not exists racing_horses_name
  on public.racing_horses (name);

create index if not exists claim_game_value_entries_horse_name
  on public.claim_game_value_entries (horse_name);

create index if not exists auction_hips_dam_key
  on public.auction_hips (dam_key)
  where dam_key <> '';

create index if not exists auction_hips_dam_name
  on public.auction_hips (dam)
  where dam <> '';

notify pgrst, 'reload schema';
commit;
