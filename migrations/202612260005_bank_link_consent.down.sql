begin;
alter table public.bank_items drop column if exists consent_accepted_by;
alter table public.bank_items drop column if exists consent_accepted_at;
notify pgrst, 'reload schema';
commit;
