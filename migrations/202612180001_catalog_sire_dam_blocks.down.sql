begin;

alter table public.catalog_qh_pages drop constraint if exists catalog_qh_pages_house_sale_session_hip_key;
alter table public.catalog_qh_pages drop column if exists session;
alter table public.catalog_qh_pages
  add constraint catalog_qh_pages_house_sale_code_hip_key unique (house, sale_code, hip);

alter table public.auction_hip_index drop constraint if exists auction_hip_index_house_sale_session_hip_key;
alter table public.auction_hip_index drop column if exists session;
alter table public.auction_hip_index
  add constraint auction_hip_index_house_sale_code_hip_key unique (house, sale_code, hip);

drop table if exists public.catalog_block_runs;
drop table if exists public.catalog_dam_blocks;
drop table if exists public.catalog_sire_blocks;

notify pgrst, 'reload schema';
commit;
