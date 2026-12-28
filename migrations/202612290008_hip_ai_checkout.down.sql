begin;
alter table public.billing_settings drop column if exists hip_ai_month_pass_cents;
alter table public.billing_settings drop column if exists hip_ai_pack_cents;
alter table public.billing_settings drop column if exists hip_ai_price_cents;
alter table public.billing_settings drop column if exists hip_ai_free_lookups;
drop table if exists public.hip_ai_free_promises;
drop table if exists public.hip_ai_value_hips;
drop table if exists public.hip_ai_value_days;
drop table if exists public.hip_ai_value_signals;
drop table if exists public.hip_ai_checkouts;
drop table if exists public.hip_ai_card_prompts;
drop table if exists public.hip_ai_payment_methods;
drop table if exists public.hip_ai_month_passes;
alter table public.hip_ai_paywall_events drop constraint if exists hip_ai_paywall_events_event_check;
alter table public.hip_ai_paywall_events add constraint hip_ai_paywall_events_event_check
  check (event in ('hip_ai_paywall_shown', 'purchase_started', 'purchased', 'free_used', 'sale_pass_purchased'));
notify pgrst, 'reload schema';
commit;
