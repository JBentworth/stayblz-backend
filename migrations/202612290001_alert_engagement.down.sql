-- Rollback for 202612290001_alert_engagement.sql. Drops only what that file added.
begin;

drop function if exists public.alert_sms_start(text);
drop function if exists public.alert_sms_stop(text);
drop function if exists public.alert_set_phone(uuid, text, boolean);
drop function if exists public.alert_set_sms_opt_in(uuid, boolean, text);
drop function if exists public.alert_set_push_enabled(uuid, boolean, text);
drop function if exists public.touch_last_active(uuid, integer);

delete from public.chat_alerts where kind in (
  'tv_live', 'follow_got', 'new_members', 'welcome', 'horse_added',
  'results_ready', 'win_back', 'week_summary', 'push_nudge'
);
delete from public.notification_kinds where kind in (
  'tv_live', 'follow_got', 'new_members', 'welcome', 'horse_added',
  'results_ready', 'win_back', 'week_summary', 'push_nudge'
);
delete from public.notification_categories where key in (
  'live_racing', 'follows', 'new_members', 'welcome', 'horse_added',
  'results_ready', 'win_back', 'week_summary', 'push_nudge'
);

drop table if exists public.alert_email_unsubs;
drop table if exists public.alert_bundles;
drop table if exists public.alert_deliveries;
drop table if exists public.alert_prefs;
drop table if exists public.app_events;

alter table public.accounts drop constraint if exists accounts_push_opt_in_source_check;
alter table public.accounts drop constraint if exists accounts_sms_opt_in_source_check;
alter table public.accounts drop constraint if exists accounts_phone_e164_check;
alter table public.accounts drop column if exists push_opt_in_source;
alter table public.accounts drop column if exists push_opt_in_at;
alter table public.accounts drop column if exists push_enabled;
alter table public.accounts drop column if exists email_unsubscribed_at;
alter table public.accounts drop column if exists sms_opt_out_at;
alter table public.accounts drop column if exists sms_opt_in_source;
alter table public.accounts drop column if exists sms_opt_in_at;
alter table public.accounts drop column if exists phone_verified_at;
alter table public.accounts drop column if exists phone_e164;
alter table public.accounts drop column if exists last_active_at;

notify pgrst, 'reload schema';
commit;
