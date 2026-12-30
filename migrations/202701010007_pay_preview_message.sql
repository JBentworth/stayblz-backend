-- Per-barn invoice link preview message. Default is "Thank you for your business."
-- Empty string hides the message. Plain text, one line, at most 80 characters.
-- Additive. Not applied by deploy. Until this is applied, previews use the default
-- message and settings writes of this field answer schema_pending.
-- Undo: migrations/202701010007_pay_preview_message.down.sql

begin;

alter table public.billing_merchants
  add column if not exists pay_preview_message text not null default 'Thank you for your business.';

alter table public.billing_merchants
  drop constraint if exists billing_merchants_pay_preview_message_check;

alter table public.billing_merchants
  add constraint billing_merchants_pay_preview_message_check
  check (
    char_length(pay_preview_message) <= 80
    and pay_preview_message !~ E'[\\r\\n]'
  );

notify pgrst, 'reload schema';
commit;
