-- Undo Stayblz pool texting tables. Does not drop stable_sms_numbers.

begin;

drop table if exists public.sms_number_monthly_charges;
drop table if exists public.stable_sms_addons;
drop table if exists public.sms_pool_opt_outs;
drop table if exists public.sms_pool_routes;
drop table if exists public.sms_pool_numbers;

drop index if exists public.billing_clients_stable_phone;

notify pgrst, 'reload schema';
commit;
