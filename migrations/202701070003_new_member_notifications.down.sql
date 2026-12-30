-- Drops new member notification queue tables and the New members preference.
-- Apply only after this API is no longer deployed.
-- Existing admin member-join alerts stay. Saved new_member_join bell rows are removed.
begin;

delete from public.chat_alerts where kind = 'new_member_join';
delete from public.notification_kinds where kind = 'new_member_join';
delete from public.notification_categories where key = 'new_member_joins';

drop table if exists public.new_member_deferred;
drop table if exists public.new_member_recipient_sends;
drop table if exists public.new_member_batch_members;
drop table if exists public.new_member_batches;
drop table if exists public.new_member_fanout_health;

notify pgrst, 'reload schema';
commit;
