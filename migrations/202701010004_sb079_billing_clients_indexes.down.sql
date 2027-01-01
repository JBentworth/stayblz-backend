-- Drops only the five indexes added by 202701010004_sb079_billing_clients_indexes.sql.
-- Earlier billing and accounts indexes are left in place. Safe to re-run. Removes no data.
begin;

drop index if exists public.accounts_lower_email;
drop index if exists public.billing_charges_stable_client_status;
drop index if exists public.billing_horse_owners_client_stable;
drop index if exists public.billing_invoices_stable_client_created;
drop index if exists public.billing_invoices_stable_open;

commit;
