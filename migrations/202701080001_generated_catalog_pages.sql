-- Generated Stayblz catalog pages. Additive. Deploy does not apply this file.
-- A page is shown only when status is ready. Incomplete and conflict rows stay stored
-- with reasons and are never returned as a catalog page.
-- Pair: 202701080001_generated_catalog_pages.down.sql
begin;

create table if not exists public.generated_catalog_pages (
  id uuid primary key default gen_random_uuid(),
  horse_kind text not null check (horse_kind in ('owner', 'racing', 'stayblz')),
  horse_id uuid not null,
  version integer not null check (version >= 1),
  kind text not null check (kind in ('official_recreation', 'stayblz_generated')),
  status text not null check (status in ('ready', 'incomplete', 'conflict')),
  reasons jsonb not null default '[]'::jsonb check (jsonb_typeof(reasons) = 'array' and octet_length(reasons::text) <= 20000),
  checklist jsonb not null default '{}'::jsonb check (jsonb_typeof(checklist) = 'object' and octet_length(checklist::text) <= 20000),
  identity jsonb not null default '{}'::jsonb check (jsonb_typeof(identity) = 'object' and octet_length(identity::text) <= 8000),
  page jsonb not null default '{}'::jsonb check (jsonb_typeof(page) = 'object' and octet_length(page::text) <= 400000),
  input_hash text not null check (char_length(input_hash) between 16 and 128),
  official_url text check (official_url is null or (char_length(official_url) <= 500 and official_url ~ '^https://')),
  created_at timestamptz not null default now(),
  unique (horse_kind, horse_id, version)
);

create index if not exists generated_catalog_pages_horse
  on public.generated_catalog_pages (horse_kind, horse_id, version desc);
create index if not exists generated_catalog_pages_status
  on public.generated_catalog_pages (status, created_at desc);
create index if not exists generated_catalog_pages_hash
  on public.generated_catalog_pages (horse_kind, horse_id, input_hash);

create table if not exists public.generated_catalog_health (
  id smallint primary key default 1 check (id = 1),
  ready_count integer not null default 0 check (ready_count >= 0),
  incomplete_count integer not null default 0 check (incomplete_count >= 0),
  conflict_count integer not null default 0 check (conflict_count >= 0),
  previous_ready_count integer not null default 0 check (previous_ready_count >= 0),
  ready_drop integer not null default 0 check (ready_drop >= 0),
  alert text not null default '' check (char_length(alert) <= 400),
  checked_at timestamptz not null default now()
);

insert into public.generated_catalog_health (id) values (1)
on conflict (id) do nothing;

alter table public.generated_catalog_pages enable row level security;
alter table public.generated_catalog_health enable row level security;
revoke all on public.generated_catalog_pages from public, anon, authenticated;
revoke all on public.generated_catalog_health from public, anon, authenticated;
grant select, insert, update, delete on public.generated_catalog_pages to service_role;
grant select, insert, update, delete on public.generated_catalog_health to service_role;

notify pgrst, 'reload schema';
commit;
