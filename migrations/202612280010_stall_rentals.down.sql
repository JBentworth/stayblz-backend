-- Removes stall rental tables only. Does not delete accounts, barn billing,
-- invoices, payments, or ledger rows.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.stall_rental_payments;
drop table if exists public.stall_rental_charges;
drop table if exists public.stall_rentals;

notify pgrst, 'reload schema';
commit;
