-- Drops the global assistant tables added by 202612300005.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.global_assistant_feedback;
drop table if exists public.global_assistant_messages;
drop table if exists public.global_assistant_reminders;
drop table if exists public.global_assistant_knowledge;
drop table if exists public.global_assistant_threads;

notify pgrst, 'reload schema';
commit;
