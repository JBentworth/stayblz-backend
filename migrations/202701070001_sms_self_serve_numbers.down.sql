-- Undo barn self-serve texting numbers. Restores the original unique from_e164
-- constraint after inactive rows are removed. Does not drop stable_sms_numbers.

begin;

drop table if exists public.sms_number_monthly_charges;
drop table if exists public.sms_number_provision_locks;

drop index if exists public.stable_sms_numbers_from_active;

delete from public.stable_sms_numbers where status <> 'active';

alter table public.stable_sms_numbers
  drop column if exists released_at;
alter table public.stable_sms_numbers
  drop column if exists monthly_fee_cents;
alter table public.stable_sms_numbers
  drop column if exists telnyx_order_id;
alter table public.stable_sms_numbers
  drop column if exists source;

alter table public.stable_sms_numbers
  add constraint stable_sms_numbers_from_e164_key unique (from_e164);

notify pgrst, 'reload schema';
commit;
