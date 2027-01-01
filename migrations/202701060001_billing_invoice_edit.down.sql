-- Undo 202701060001. Drops only the invoice-edit functions. billing_invoice_save and billing_pay_start stay.
-- Safe to re-run.

begin;

drop function if exists public.billing_pay_start_checked(uuid, uuid, text, uuid, jsonb, bigint, text, uuid, boolean, text, text, text, boolean, bigint);
drop function if exists public.billing_invoice_edit(uuid, uuid, uuid, jsonb, text, date, timestamptz);

notify pgrst, 'reload schema';
commit;
