-- Reverses 202612300008_pre_race_alerts.sql. Drops only what that file added.
-- Safe to re-run. Does not delete accounts, follows, or Virtual Stayblz horses.

begin;

delete from public.chat_alerts where kind in ('pre_race_followed', 'pre_race_community');
delete from public.notification_kinds where kind in ('pre_race_followed', 'pre_race_community');
delete from public.notification_categories where key in ('pre_race_followed', 'pre_race_community');

drop function if exists public.pre_race_broadcast_claim(text, date, uuid[], integer);
drop table if exists public.pre_race_broadcast_receipts;

notify pgrst, 'reload schema';
commit;
