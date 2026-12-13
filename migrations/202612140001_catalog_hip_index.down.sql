begin;

alter table public.auction_catalog_pages drop column if exists parser_version;
alter table public.auction_catalog_pages drop column if exists source_sha256;
drop table if exists public.auction_hip_suggestions;
drop table if exists public.auction_hip_index;

notify pgrst, 'reload schema';
commit;
