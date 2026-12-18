-- Removes Stayblz AI consent and usage only. Does not delete horses, stallions, invoices, accounts, or payment methods.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.stayblz_ai_usage_logs;
drop table if exists public.stayblz_ai_consents;

notify pgrst, 'reload schema';
commit;
