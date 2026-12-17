begin;
drop table if exists public.bank_rules;
drop table if exists public.bank_transactions;
drop table if exists public.bank_accounts;
drop table if exists public.bank_items;
notify pgrst, 'reload schema';
commit;
