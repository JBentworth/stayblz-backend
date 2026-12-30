-- Drops the Supreme Q Racing Challenge admin audit log.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.challenge_admin_audit_log;

notify pgrst, 'reload schema';
commit;
