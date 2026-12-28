-- Drops only the Supreme Q Racing Challenge tables added by 202612300001.
-- Does not delete accounts, owner horses, or the nominations calendar.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.challenge_rank_snapshots;
drop table if exists public.challenge_fee_ledger;
drop table if exists public.challenge_quarterly_payouts;
drop table if exists public.challenge_race_results;
drop table if exists public.challenge_nominations;
drop table if exists public.challenge_stallion_slots;
drop table if exists public.challenge_config;

notify pgrst, 'reload schema';
commit;
