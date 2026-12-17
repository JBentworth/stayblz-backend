begin;
drop table if exists public.paid_feature_consents;
notify pgrst, 'reload schema';
commit;
