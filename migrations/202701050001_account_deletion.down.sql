-- Drops only the self-service close function. Closed accounts stay closed.
begin;
drop function if exists public.close_own_account(uuid);
notify pgrst, 'reload schema';
commit;
