-- SB-040: community search matches owner_horses.name with ILIKE '%q%'.
-- Not applied until an owner-approved apply request is merged. Search still answers without this index.
-- The test database has no pg_trgm, so the index is created only when that extension exists.
-- Safe to re-run. Removes no data. The apply runner wraps this file in a transaction, so do not use CONCURRENTLY.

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
    execute 'create index if not exists owner_horses_name_trgm on public.owner_horses using gin (name gin_trgm_ops)';
  end if;
end $$;

commit;
