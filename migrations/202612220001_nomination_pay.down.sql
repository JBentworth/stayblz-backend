-- Reverses 202612220001_nomination_pay.sql.
begin;

drop table if exists public.nomination_payments;
drop table if exists public.nomination_filled_forms;
drop table if exists public.nomination_form_templates;

alter table public.nomination_payees
  drop column if exists verified_at;

notify pgrst, 'reload schema';
commit;
