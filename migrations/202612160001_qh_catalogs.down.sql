-- Removes Quarter Horse catalog pages and the hip-index columns added for them.
-- Does not delete user accounts, horse records, or thoroughbred catalog pages.
begin;

drop table if exists public.catalog_qh_pages;

delete from public.auction_hip_index
 where breed = 'QH'
    or house in ('robinglenn', 'nmhb', 'losalamitos');

alter table public.auction_hip_index drop constraint if exists auction_hip_index_breed_check;
alter table public.auction_hip_index drop constraint if exists auction_hip_index_sale_year_check;
alter table public.auction_hip_index drop constraint if exists auction_hip_index_page_no_check;
alter table public.auction_hip_index drop column if exists page_no;
alter table public.auction_hip_index drop column if exists sale_year;
alter table public.auction_hip_index drop column if exists breed;

drop index if exists auction_hip_index_breed_name;

alter table public.auction_hip_index drop constraint if exists auction_hip_index_house_check;
alter table public.auction_hip_index add constraint auction_hip_index_house_check
  check (house in ('fasig', 'keeneland', 'obs', 'heritage', 'ruidoso'));

notify pgrst, 'reload schema';
commit;
