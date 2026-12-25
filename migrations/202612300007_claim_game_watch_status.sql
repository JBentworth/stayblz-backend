-- NOT applied to production. Apply after 202612280002_claim_game.sql.
-- Deploy does not apply this file. Safe to re-run.
--
-- My Targets status for a watched horse that is not a Claim Game value-report row.
-- Status stays on that member's watchlist. This does not invent a value entry.

begin;

alter table public.claim_game_watchlist
  add column if not exists review_status text not null default 'watching';

alter table public.claim_game_watchlist
  drop constraint if exists claim_game_watchlist_review_status_check;

alter table public.claim_game_watchlist
  add constraint claim_game_watchlist_review_status_check
  check (review_status in ('new', 'shortlisted', 'watching', 'claimed', 'dismissed'));

notify pgrst, 'reload schema';
commit;
