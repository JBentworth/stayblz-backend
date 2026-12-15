-- Reusable sire and dam sections for catalog pages. Apply after the hip index.
-- Does not write user accounts or horse records.
begin;

create table if not exists public.catalog_sire_blocks (
  sire_key text primary key check (length(btrim(sire_key)) between 2 and 80),
  sire text not null check (length(sire) between 2 and 80),
  body text not null check (length(body) between 1 and 20000),
  spans jsonb not null default '[]'::jsonb check (jsonb_typeof(spans) = 'array'),
  source_url text not null default '' check (source_url = '' or (length(source_url) <= 500 and source_url ~ '^https://')),
  source_date text not null default '' check (length(source_date) <= 40),
  sort_date text not null default '' check (length(sort_date) <= 20),
  fetched_at timestamptz not null default now(),
  provenance text not null default '' check (length(provenance) <= 400),
  relation text not null default 'sire_book' check (length(relation) <= 40)
);

create table if not exists public.catalog_dam_blocks (
  dam_key text not null check (length(btrim(dam_key)) between 2 and 80),
  generation smallint not null check (generation between 0 and 4),
  dam text not null check (length(dam) between 2 and 80),
  body text not null check (length(body) between 1 and 20000),
  spans jsonb not null default '[]'::jsonb check (jsonb_typeof(spans) = 'array'),
  source_url text not null default '' check (source_url = '' or (length(source_url) <= 500 and source_url ~ '^https://')),
  source_date text not null default '' check (length(source_date) <= 40),
  sort_date text not null default '' check (length(sort_date) <= 20),
  fetched_at timestamptz not null default now(),
  provenance text not null default '' check (length(provenance) <= 400),
  relation text not null default 'maternal_half' check (length(relation) <= 40),
  primary key (dam_key, generation)
);

create table if not exists public.catalog_block_runs (
  id uuid primary key default gen_random_uuid(),
  house text not null check (length(house) between 2 and 40),
  status text not null check (status in ('ok', 'failed', 'idle')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  detail text not null default '' check (length(detail) <= 500),
  pages integer not null default 0 check (pages >= 0)
);

create index if not exists catalog_block_runs_house_started
  on public.catalog_block_runs (house, started_at desc);

alter table public.catalog_sire_blocks enable row level security;
alter table public.catalog_dam_blocks enable row level security;
alter table public.catalog_block_runs enable row level security;
revoke all on public.catalog_sire_blocks from public, anon, authenticated;
revoke all on public.catalog_dam_blocks from public, anon, authenticated;
revoke all on public.catalog_block_runs from public, anon, authenticated;
grant select, insert, update, delete on public.catalog_sire_blocks to service_role;
grant select, insert, update, delete on public.catalog_dam_blocks to service_role;
grant select, insert, update, delete on public.catalog_block_runs to service_role;

-- Quarter Horse sessions. Heritage repeats hip numbers across sessions of one sale.
-- The key is sale (sale_code, which includes the year) + session + hip.
-- Thoroughbred rows keep session '' so their existing sale and hip still identify them.
alter table public.auction_hip_index
  add column if not exists session text not null default '' check (session ~ '^[A-Za-z0-9_-]{0,8}$');

alter table public.auction_hip_index drop constraint if exists auction_hip_index_house_sale_code_hip_key;
alter table public.auction_hip_index
  add constraint auction_hip_index_house_sale_session_hip_key unique (house, sale_code, session, hip);

alter table public.catalog_qh_pages
  add column if not exists session text not null default '' check (session ~ '^[A-Za-z0-9_-]{0,8}$');

alter table public.catalog_qh_pages drop constraint if exists catalog_qh_pages_house_sale_code_hip_key;
alter table public.catalog_qh_pages
  add constraint catalog_qh_pages_house_sale_session_hip_key unique (house, sale_code, session, hip);

notify pgrst, 'reload schema';
commit;
