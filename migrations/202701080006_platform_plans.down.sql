-- Drops only the platform plan tables. Does not delete accounts, cards, barn invoices, or consent rows.
begin;
drop table if exists public.platform_stripe_events;
drop table if exists public.platform_plan_prompts;
drop table if exists public.platform_usage_events;
drop table if exists public.platform_usage_months;
drop table if exists public.platform_plan_subscriptions;
commit;
