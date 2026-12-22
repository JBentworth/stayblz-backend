-- Removes the Claim Game pedigree cache only. Does not delete black-type rows,
-- catalog hips, value reports, or race cards.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.claim_game_pedigree_cache;

notify pgrst, 'reload schema';
commit;
