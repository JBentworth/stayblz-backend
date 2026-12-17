-- Public sale calendar fields and a daily sync log. Additive. Not applied by this file.
-- Auction sales already exist. These columns hold the place, country, a published hip count,
-- and when that row was last refreshed. The run log records each daily pass.
begin;

alter table public.auction_sales
  add column if not exists location text not null default '',
  add column if not exists country text not null default '',
  add column if not exists listed_hips integer,
  add column if not exists last_synced_at timestamptz;

alter table public.auction_sales drop constraint if exists auction_sales_location_len;
alter table public.auction_sales
  add constraint auction_sales_location_len check (length(location) <= 120);

alter table public.auction_sales drop constraint if exists auction_sales_country_code;
alter table public.auction_sales
  add constraint auction_sales_country_code check (country = '' or country ~ '^[A-Z]{2}$');

alter table public.auction_sales drop constraint if exists auction_sales_listed_hips;
alter table public.auction_sales
  add constraint auction_sales_listed_hips check (listed_hips is null or listed_hips between 1 and 20000);

create table if not exists public.auction_calendar_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running' check (status in ('running', 'ok', 'partial', 'failed')),
  created_count integer not null default 0 check (created_count >= 0),
  updated_count integer not null default 0 check (updated_count >= 0),
  sources jsonb not null default '[]' check (jsonb_typeof(sources) = 'array' and octet_length(sources::text) <= 20000),
  error text not null default '' check (length(error) <= 500)
);

alter table public.auction_calendar_runs enable row level security;
revoke all on public.auction_calendar_runs from public, anon, authenticated;
grant select, insert, update, delete on public.auction_calendar_runs to service_role;

notify pgrst, 'reload schema';
commit;
