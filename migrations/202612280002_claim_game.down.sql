-- Removes Claim Game only. Does not delete races, FormFav rows, accounts, cards, or subscriptions.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.claim_game_scout_briefs;
drop table if exists public.claim_game_scout_reports;
drop table if exists public.claim_game_watchlist;
drop table if exists public.claim_game_profiles;
drop table if exists public.claim_game_consents;

notify pgrst, 'reload schema';
commit;
