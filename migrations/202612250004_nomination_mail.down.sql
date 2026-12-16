-- Reverses 202612250004_nomination_mail.sql.
begin;

drop table if exists public.nomination_mailings;

notify pgrst, 'reload schema';
commit;
