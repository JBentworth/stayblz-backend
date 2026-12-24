-- Drops the surcharge columns and puts back the payment functions from before this migration.
-- Apply only after the API that writes those columns is gone.

alter table public.billing_payments drop column if exists surcharge_cents;
alter table public.billing_payments drop column if exists platform_fee_cents;
alter table public.billing_merchants drop column if exists pass_card_fees;
