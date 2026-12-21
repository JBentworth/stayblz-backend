-- Drops member alert-text tables only.
-- Apply only after this API is no longer deployed, and only with approval.
-- It does not delete accounts, barn texting tables, sms_messages, or sms_opt_outs.

begin;

drop table if exists public.sms_alert_sends;
drop table if exists public.stayblz_sms_sender;
drop table if exists public.member_sms_settings;

notify pgrst, 'reload schema';
commit;
