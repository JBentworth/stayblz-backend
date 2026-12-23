-- Drops only the Stayblz horse table added by 202612290016.
-- Does not delete entries, FormFav history, results, follows, or racing horses.
-- Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.stayblz_horses;

notify pgrst, 'reload schema';
commit;
