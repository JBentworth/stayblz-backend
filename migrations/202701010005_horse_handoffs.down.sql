-- Drops the multi-horse handoff tables added by 202701010005_horse_handoffs.
-- Apply only after this API is no longer deployed, and only with approval.
-- Removes every handoff record. Existing horses, accounts, and care records are untouched.
begin;

drop table if exists public.horse_handoff_horses;
drop table if exists public.horse_handoffs;

notify pgrst, 'reload schema';
commit;
