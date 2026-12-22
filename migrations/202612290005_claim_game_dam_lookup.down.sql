-- Drops only the Gemini dam-lookup columns. Does not delete pedigree-cache rows,
-- black-type rows, catalog hips, or race cards.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

alter table public.claim_game_pedigree_cache
  drop column if exists lookup_meta,
  drop column if exists source_urls,
  drop column if exists checked_at,
  drop column if exists own_stakes_placed,
  drop column if exists own_stakes_winner;

notify pgrst, 'reload schema';
commit;
