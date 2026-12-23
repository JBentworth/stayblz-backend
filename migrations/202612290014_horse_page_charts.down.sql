-- Drops the horse-page chart cache only. Does not delete FormFav, results archive,
-- career starts, or horse records. Apply only after this API is no longer deployed,
-- and only with approval.

begin;

drop table if exists public.horse_race_charts;

notify pgrst, 'reload schema';
commit;
