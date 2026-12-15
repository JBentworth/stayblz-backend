begin;

drop table if exists public.catalog_block_runs;
drop table if exists public.catalog_dam_blocks;
drop table if exists public.catalog_sire_blocks;

notify pgrst, 'reload schema';
commit;
