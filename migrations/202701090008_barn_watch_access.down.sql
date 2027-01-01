-- Drops only the Barn Watch access tables and invite notification kind added by 202701090008.
drop table if exists public.barn_watch_on_call;
drop table if exists public.barn_watch_alert_prefs;
drop table if exists public.barn_watch_viewers;
drop table if exists public.barn_watch_invites;
delete from public.notification_kinds where kind = 'barn_watch_invite';
delete from public.notification_categories where key = 'barn_watch';
