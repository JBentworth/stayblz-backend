-- Drops the cached career-start tables only. Does not delete FormFav, racing,
-- or Stayblz TV rows. Apply only after this API is no longer deployed, and only with approval.

begin;

drop table if exists public.horse_career_starts;
drop table if exists public.horse_career_sync_state;

notify pgrst, 'reload schema';
commit;
