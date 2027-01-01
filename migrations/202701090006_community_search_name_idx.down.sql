-- Drops only the community search name index. The pg_trgm extension stays, in case another object uses it.
begin;

drop index if exists public.owner_horses_name_trgm;

commit;
