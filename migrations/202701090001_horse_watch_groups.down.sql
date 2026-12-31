-- Drops private horse watch groups. Apply only after this API is no longer deployed.
begin;

drop table if exists public.horse_watch_group_alert_log;
drop table if exists public.horse_watch_group_comments;
drop table if exists public.horse_watch_group_horses;
drop table if exists public.horse_watch_group_invites;
drop table if exists public.horse_watch_group_members;
drop table if exists public.horse_watch_groups;

delete from public.notification_kinds where kind in (
  'watch_group_invite',
  'watch_group_comment',
  'watch_group_entry',
  'watch_group_sale'
);
delete from public.notification_categories where key = 'watch_groups';

notify pgrst, 'reload schema';
commit;
