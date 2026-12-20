-- Removes Claim Game scout rules only. Does not delete accounts, Claim Game
-- consent, watchlists, value reports, or other Claim Game tables.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.claim_game_scout_rules;

notify pgrst, 'reload schema';
commit;
