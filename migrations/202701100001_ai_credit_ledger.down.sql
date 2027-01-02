-- Reverse 202701100001_ai_credit_ledger.sql. Run only after paid AI runs are off
-- and this API is no longer deployed. Does not touch Barn Office billing tables.

begin;

drop function if exists public.ai_credit_apply(uuid, integer, text, text, text, integer, text, text, integer, text);
drop function if exists public.ai_credit_balance(uuid);
drop table if exists public.ai_credit_settings;
drop table if exists public.ai_credit_ledger;

notify pgrst, 'reload schema';
commit;
