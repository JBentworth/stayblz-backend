-- Keeneland catalog loader run log, per-book status, and a non-destructive duplicate mark on sales.
-- Additive. Pair: 202701070005_keeneland_catalog_loader.down.sql
begin;

alter table public.auction_sales
  add column if not exists duplicate_of uuid references public.auction_sales(id) on delete set null;

create table if not exists public.keeneland_catalog_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running' check (status in ('running', 'ok', 'partial', 'failed')),
  sales_seen integer not null default 0,
  hips_loaded integer not null default 0,
  note text not null default '' check (char_length(note) <= 400)
);

create table if not exists public.keeneland_catalog_books (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.keeneland_catalog_runs(id) on delete cascade,
  sale_code text not null check (sale_code ~ '^[A-Za-z0-9_-]{1,40}$'),
  book integer not null check (book between 1 and 20),
  status text not null check (status in ('ok', 'missing', 'too_large', 'timeout', 'parse_failed', 'http_error')),
  hips integer not null default 0 check (hips >= 0),
  bytes integer check (bytes is null or bytes >= 0),
  published_hips integer check (published_hips is null or published_hips >= 0),
  note text not null default '' check (char_length(note) <= 400),
  fetched_at timestamptz not null default now(),
  unique (run_id, sale_code, book)
);

create table if not exists public.catalog_coverage_alerts (
  id uuid primary key default gen_random_uuid(),
  sale_code text not null check (sale_code ~ '^[A-Za-z0-9_-]{1,40}$'),
  loaded integer not null check (loaded >= 0),
  published integer not null check (published >= 0),
  ratio numeric(6, 4) not null,
  created_at timestamptz not null default now()
);

alter table public.keeneland_catalog_runs enable row level security;
alter table public.keeneland_catalog_books enable row level security;
alter table public.catalog_coverage_alerts enable row level security;
revoke all on public.keeneland_catalog_runs from public, anon, authenticated;
revoke all on public.keeneland_catalog_books from public, anon, authenticated;
revoke all on public.catalog_coverage_alerts from public, anon, authenticated;
grant select, insert, update, delete on public.keeneland_catalog_runs to service_role;
grant select, insert, update, delete on public.keeneland_catalog_books to service_role;
grant select, insert, update, delete on public.catalog_coverage_alerts to service_role;

notify pgrst, 'reload schema';
commit;
