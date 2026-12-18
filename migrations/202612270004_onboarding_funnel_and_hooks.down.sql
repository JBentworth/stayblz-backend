-- Reverses 202612270004_onboarding_funnel_and_hooks.sql. Drops only what that file added.
begin;

delete from public.chat_alerts where kind = 'onboarding_nudge';
delete from public.notification_kinds where kind = 'onboarding_nudge';
delete from public.notification_categories where key = 'onboarding_return';

drop function if exists public.onboarding_funnel_summary();
drop function if exists public.onboarding_nudge_claim(uuid, text);
drop function if exists public.onboarding_nudge_candidates(text, integer);
drop function if exists public.onboarding_state_touch(uuid, boolean, boolean, boolean, boolean, boolean);

drop table if exists public.onboarding_events;
drop table if exists public.growth_automation_state;

notify pgrst, 'reload schema';
commit;
