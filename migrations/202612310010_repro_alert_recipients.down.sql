-- Drops foaling alert recipients and delivery logs added by 202612310010.
-- Apply only after this API no longer reads those rows, and only with approval.
begin;

drop table if exists public.repro_alert_deliveries;
drop table if exists public.repro_alert_recipients;

notify pgrst, 'reload schema';
commit;
