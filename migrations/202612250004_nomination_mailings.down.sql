-- Removes nomination mail rows. Does not delete horses, races, payees, or payments.
begin;

drop table if exists public.nomination_mailings;

notify pgrst, 'reload schema';
commit;
