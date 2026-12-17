-- Reverses 202612270001_dashboard_growth_automation.sql. Drops only what that file added.
begin;

delete from public.chat_alerts where kind in ('horse_discovery', 'weekly_racing_digest');
delete from public.notification_kinds where kind in ('horse_discovery', 'weekly_racing_digest');
delete from public.notification_categories where key in ('horse_discovery', 'weekly_racing_digest');

drop function if exists public.horse_discovery_claim(uuid, text, uuid, uuid, uuid, text, integer);
drop function if exists public.weekly_digest_due(text, integer);

drop table if exists public.horse_shares;
drop table if exists public.weekly_digest_sends;
drop table if exists public.horse_discovery_receipts;
drop table if exists public.member_dashboard;

notify pgrst, 'reload schema';
commit;
