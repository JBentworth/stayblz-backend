begin;

drop table if exists public.catalog_resolve_cache;
drop index if exists public.auction_hip_index_name;
alter table public.auction_hip_index drop column if exists covering_sire;
alter table public.auction_hip_index drop column if exists page_image_url;
alter table public.auction_hip_index drop column if exists name_key;
alter table public.auction_hip_index drop column if exists registered_name;
alter table public.auction_hip_index drop constraint if exists auction_hip_index_house_check;
alter table public.auction_hip_index add constraint auction_hip_index_house_check
  check (house in ('fasig', 'keeneland', 'obs'));

notify pgrst, 'reload schema';
commit;
