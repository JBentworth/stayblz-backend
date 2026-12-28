-- Removes stored Claim Game black-type rows only. Does not delete catalog hips,
-- value reports, pedigree cache, or race cards.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.claim_game_horse_black_type;

notify pgrst, 'reload schema';
commit;
