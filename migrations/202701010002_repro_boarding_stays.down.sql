-- Drops foaling boarding stays and the billing_charges link added by 202701010002.
-- Apply only after this API no longer writes those rows, and only with approval.
begin;

drop function if exists public.repro_bill_boarding_stay(uuid, uuid, date, uuid);

drop index if exists public.billing_charges_boarding_stay;
drop index if exists public.billing_charges_stable_horse_status;
alter table public.billing_charges drop column if exists boarding_stay_id;

drop table if exists public.repro_boarding_stays;

notify pgrst, 'reload schema';
commit;
