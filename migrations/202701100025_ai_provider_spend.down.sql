-- Reverses 202701100025_ai_provider_spend. Drops the additive spend tables only.

begin;

drop table if exists public.ai_spend_markups;
drop table if exists public.ai_provider_spend_alerts;
drop table if exists public.ai_provider_prepaid_balances;
drop table if exists public.ai_provider_spend_events;

notify pgrst, 'reload schema';
commit;
