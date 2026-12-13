-- Reverses 202612130002_tv_alerts.sql. Does not delete the bell alerts already saved.
begin;
drop table if exists public.tv_alert_deliveries;
drop table if exists public.tv_alert_preferences;
drop table if exists public.tv_alert_subscriptions;
delete from public.notification_kinds where kind = 'tv_alert';
delete from public.notification_categories where key = 'tv';
notify pgrst, 'reload schema';
commit;
