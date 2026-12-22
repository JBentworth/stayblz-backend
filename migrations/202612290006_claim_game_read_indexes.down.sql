-- Drops only the Claim Game board read indexes. Does not delete race cards,
-- catalog hips, pedigree-cache rows, or black-type rows.

begin;

drop index if exists public.auction_hips_dam_name;
drop index if exists public.auction_hips_dam_key;
drop index if exists public.claim_game_value_entries_horse_name;
drop index if exists public.racing_horses_name;
drop index if exists public.formfav_horse_profiles_horse_name;
drop index if exists public.formfav_horses_horse_name;

notify pgrst, 'reload schema';
commit;
