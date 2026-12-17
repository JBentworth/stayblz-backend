-- Drops the stakes sync tables only. Published nomination races stay.
begin;

drop table if exists public.stakes_change_proposals;
drop table if exists public.stakes_source_snapshots;
drop table if exists public.stakes_sources;

notify pgrst, 'reload schema';
commit;
