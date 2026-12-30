-- Undo 202701010007. Drops only the preview-message column. Safe to re-run.

begin;

alter table public.billing_merchants
  drop constraint if exists billing_merchants_pay_preview_message_check;

alter table public.billing_merchants
  drop column if exists pay_preview_message;

notify pgrst, 'reload schema';
commit;
