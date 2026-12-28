-- Removes My Targets status from the watchlist. Does not delete watch rows,
-- scout briefs, value reports, consents, or accounts.

begin;

alter table public.claim_game_watchlist
  drop constraint if exists claim_game_watchlist_review_status_check;

alter table public.claim_game_watchlist
  drop column if exists review_status;

notify pgrst, 'reload schema';
commit;
