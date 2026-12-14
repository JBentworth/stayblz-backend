-- Quarter Horse hips in the catalog index. Apply after the Stayblz catalog page migration.
-- Adds breed, sale year, and catalog page number. Does not write user accounts or horse records.
begin;

alter table public.auction_hip_index drop constraint if exists auction_hip_index_house_check;
alter table public.auction_hip_index add constraint auction_hip_index_house_check
  check (house in ('fasig', 'keeneland', 'obs', 'heritage', 'ruidoso', 'robinglenn', 'nmhb', 'losalamitos'));

alter table public.auction_hip_index
  add column if not exists breed text not null default 'TB' check (breed in ('TB', 'QH')),
  add column if not exists sale_year integer check (sale_year is null or sale_year between 1980 and 2100),
  add column if not exists page_no integer check (page_no is null or page_no between 1 and 5000);

create index if not exists auction_hip_index_breed_name
  on public.auction_hip_index (breed, name_key);

create table if not exists public.catalog_qh_pages (
  id uuid primary key default gen_random_uuid(),
  house text not null check (house in ('heritage', 'ruidoso', 'robinglenn', 'nmhb', 'losalamitos')),
  sale_code text not null check (sale_code ~ '^[A-Za-z0-9_-]{1,40}$'),
  hip text not null check (hip ~ '^[0-9]{1,5}[A-Za-z]?$'),
  page_no integer check (page_no is null or page_no between 1 and 5000),
  page_text text not null check (length(page_text) between 20 and 100000),
  source_url text not null check (length(source_url) <= 500 and source_url ~ '^https://'),
  fetched_at timestamptz not null default now(),
  unique (house, sale_code, hip)
);

alter table public.catalog_qh_pages enable row level security;
revoke all on public.catalog_qh_pages from public, anon, authenticated;
grant select, insert, update, delete on public.catalog_qh_pages to service_role;

notify pgrst, 'reload schema';
commit;
