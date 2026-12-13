-- Light hip index for on-demand catalog lookup. Apply after 202612130006_auction_catalog_search.sql.
-- A row is a public hip listing (sire, dam, year), not a copied catalog page.
begin;

create table if not exists public.auction_hip_index (
  id uuid primary key default gen_random_uuid(),
  house text not null check (house in ('fasig', 'keeneland', 'obs')),
  sale_code text not null check (sale_code ~ '^[A-Za-z0-9_-]{1,40}$'),
  sale_name text not null check (length(btrim(sale_name)) between 2 and 160),
  sale_date date,
  hip text not null check (hip ~ '^[0-9]{1,5}[A-Za-z]?$'),
  sire text not null default '' check (length(sire) <= 80),
  dam text not null default '' check (length(dam) <= 80),
  sire_key text not null default '' check (length(sire_key) <= 80),
  dam_key text not null default '' check (length(dam_key) <= 80),
  foaling_year integer check (foaling_year is null or foaling_year between 1980 and 2100),
  sex text not null default '' check (length(sex) <= 20),
  color text not null default '' check (length(color) <= 40),
  consignor text not null default '' check (length(consignor) <= 160),
  catalog_url text not null default '' check (catalog_url = '' or (length(catalog_url) <= 500 and catalog_url ~ '^https://')),
  source_url text not null default '' check (source_url = '' or (length(source_url) <= 500 and source_url ~ '^https://')),
  fetched_at timestamptz not null default now(),
  unique (house, sale_code, hip)
);

create index if not exists auction_hip_index_parents
  on public.auction_hip_index (sire_key, dam_key, foaling_year);

create table if not exists public.auction_hip_suggestions (
  id uuid primary key default gen_random_uuid(),
  hip_index_id uuid not null references public.auction_hip_index(id) on delete cascade,
  horse_id uuid not null references public.racing_horses(id) on delete cascade,
  status text not null default 'suggested' check (status in ('suggested', 'confirmed', 'dismissed')),
  confirmed_by uuid references public.accounts(id),
  confirmed_at timestamptz,
  unique (hip_index_id, horse_id)
);

alter table public.auction_catalog_pages
  add column if not exists source_sha256 text check (source_sha256 is null or source_sha256 ~ '^[a-f0-9]{64}$'),
  add column if not exists parser_version text check (parser_version is null or length(parser_version) <= 40);

alter table public.auction_hip_index enable row level security;
alter table public.auction_hip_suggestions enable row level security;
revoke all on public.auction_hip_index from public, anon, authenticated;
revoke all on public.auction_hip_suggestions from public, anon, authenticated;
grant select, insert, update, delete on public.auction_hip_index to service_role;
grant select, insert, update, delete on public.auction_hip_suggestions to service_role;

notify pgrst, 'reload schema';
commit;
