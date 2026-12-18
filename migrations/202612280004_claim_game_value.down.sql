-- Removes Claim Game value reports only. Does not delete scout briefs, watchlists, consents,
-- races, FormFav rows, accounts, or payment methods.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop function if exists public.claim_game_import_value_report(text, uuid);
drop table if exists public.claim_game_value_actions;
drop table if exists public.claim_game_value_entries;
drop table if exists public.claim_game_value_reports;

notify pgrst, 'reload schema';
commit;
