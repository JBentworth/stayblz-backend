-- Trigram indexes so leading-wildcard horse-name search stays fast.
-- Additive. Deploy does not apply this file. Safe to re-run.
-- Search still answers without these indexes.
-- The test database has no pg_trgm, so the indexes are created only when that extension exists.

begin;

do $$
begin
  create extension if not exists pg_trgm;
exception when others then
  null;
end $$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_trgm') then
    execute 'create index if not exists stayblz_horses_horse_name_trgm on public.stayblz_horses using gin (horse_name gin_trgm_ops)';
    execute 'create index if not exists formfav_entries_horse_name_trgm on public.formfav_entries using gin (horse_name gin_trgm_ops)';
    execute 'create index if not exists formfav_horses_horse_name_trgm on public.formfav_horses using gin (horse_name gin_trgm_ops)';
    execute 'create index if not exists horse_career_starts_horse_name_trgm on public.horse_career_starts using gin (horse_name gin_trgm_ops)';
    execute 'create index if not exists racing_horses_name_trgm on public.racing_horses using gin (name gin_trgm_ops)';
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
