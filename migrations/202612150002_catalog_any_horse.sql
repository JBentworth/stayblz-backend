-- Stayblz-built catalog pages and the sales that sit beside them. Apply after catalog resolve.
-- Does not write user accounts or horse records.
begin;

create table if not exists public.catalog_built_pages (
  query_key text primary key check (length(btrim(query_key)) between 2 and 200),
  identity text not null check (identity in ('exact', 'suggested')),
  payload jsonb not null check (jsonb_typeof(payload) = 'object' and octet_length(payload::text) <= 500000),
  fetched_at timestamptz not null default now()
);

create table if not exists public.catalog_sale_history (
  id uuid primary key default gen_random_uuid(),
  query_key text not null check (length(btrim(query_key)) between 2 and 200),
  sale text not null default '' check (length(sale) <= 160),
  hip text not null default '' check (length(hip) <= 12),
  sale_date text not null default '' check (length(sale_date) <= 20),
  price text not null default '' check (length(price) <= 40),
  buyer text not null default '' check (length(buyer) <= 80),
  consignor text not null default '' check (length(consignor) <= 160),
  source_url text not null default '' check (source_url = '' or (length(source_url) <= 500 and source_url ~ '^https://')),
  fetched_at timestamptz not null default now(),
  unique (query_key, hip, source_url)
);

alter table public.catalog_built_pages enable row level security;
alter table public.catalog_sale_history enable row level security;
revoke all on public.catalog_built_pages from public, anon, authenticated;
revoke all on public.catalog_sale_history from public, anon, authenticated;
grant select, insert, update, delete on public.catalog_built_pages to service_role;
grant select, insert, update, delete on public.catalog_sale_history to service_role;

notify pgrst, 'reload schema';
commit;
