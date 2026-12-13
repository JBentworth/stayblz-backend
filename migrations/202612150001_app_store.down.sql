-- Undo app-store tables. Does not restore a closed account's name.
begin;
drop function if exists public.delete_my_account(uuid);
drop table if exists public.native_push_tokens;
drop table if exists public.content_reports;
notify pgrst, 'reload schema';
commit;
