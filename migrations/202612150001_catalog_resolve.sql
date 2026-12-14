-- Catalog lookup can name a hip and remember a fetch. Apply after the hip index.
-- Does not write user accounts or horse records.
begin;

alter table public.auction_hip_index drop constraint if exists auction_hip_index_house_check;
alter table public.auction_hip_index add constraint auction_hip_index_house_check
  check (house in ('fasig', 'keeneland', 'obs', 'heritage', 'ruidoso'));

alter table public.auction_hip_index
  add column if not exists registered_name text not null default '' check (length(registered_name) <= 80),
  add column if not exists name_key text not null default '' check (length(name_key) <= 80),
  add column if not exists page_image_url text not null default '' check (page_image_url = '' or (length(page_image_url) <= 500 and page_image_url ~ '^https://')),
  add column if not exists covering_sire text not null default '' check (length(covering_sire) <= 80);

create index if not exists auction_hip_index_name on public.auction_hip_index (name_key);

create table if not exists public.catalog_resolve_cache (
  query_key text primary key check (length(btrim(query_key)) between 2 and 200),
  fetched_at timestamptz not null default now(),
  payload jsonb not null check (jsonb_typeof(payload) = 'object' and octet_length(payload::text) <= 500000)
);

alter table public.catalog_resolve_cache enable row level security;
revoke all on public.catalog_resolve_cache from public, anon, authenticated;
grant select, insert, update, delete on public.catalog_resolve_cache to service_role;

notify pgrst, 'reload schema';
commit;
