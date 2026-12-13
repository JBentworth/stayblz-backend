-- Monthly multi-farm stallion rosters. Adds source config and listing state. Does not delete stallions.
begin;

create table if not exists public.stallion_roster_sources (
  id uuid primary key default gen_random_uuid(),
  farm text not null unique check (char_length(btrim(farm)) between 1 and 80),
  roster_url text not null default '' check (roster_url = '' or roster_url ~ '^https?://'),
  adapter text not null check (adapter in ('html', 'sitemap', 'json', 'manual')),
  selectors jsonb not null default '{}'::jsonb check (jsonb_typeof(selectors) = 'object'),
  enabled boolean not null default false,
  terms_ok boolean not null default false,
  last_run timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 500),
  created_at timestamptz not null default now()
);

create table if not exists public.stallion_roster_runs (
  id uuid primary key default gen_random_uuid(),
  source_id uuid references public.stallion_roster_sources(id) on delete set null,
  added int not null default 0,
  changed int not null default 0,
  not_listed int not null default 0,
  failed int not null default 0,
  report jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.stallion_index_targets (
  breed text primary key check (breed in ('quarter_horse', 'thoroughbred')),
  label text not null,
  total int not null check (total >= 0)
);
insert into public.stallion_index_targets (breed, label, total) values
  ('quarter_horse', 'QH eSearch', 202),
  ('thoroughbred', 'TB BloodHorse', 1209)
on conflict (breed) do update set label = excluded.label, total = excluded.total;

create table if not exists public.stallion_index_names (
  id uuid primary key default gen_random_uuid(),
  breed text not null check (breed in ('quarter_horse', 'thoroughbred')),
  name text not null check (char_length(btrim(name)) between 1 and 80),
  reason text not null default '' check (char_length(reason) <= 300),
  updated_at timestamptz not null default now(),
  unique (breed, name)
);

alter table public.stallions add column if not exists listing_state text not null default 'listed'
  check (listing_state in ('listed', 'not_currently_listed'));
alter table public.stallions add column if not exists photo_credit text not null default '';
alter table public.stallions add column if not exists photo_hidden boolean not null default false;
alter table public.stallions add column if not exists photo_embed_url text not null default '';

insert into public.stallion_roster_sources (farm, roster_url, adapter, enabled, terms_ok) values
  ('Lazy E', '', 'manual', true, true),
  ('Red River', '', 'manual', true, true),
  ('WestWin', '', 'manual', true, true)
on conflict (farm) do nothing;

alter table public.stallion_roster_sources enable row level security;
alter table public.stallion_roster_runs enable row level security;
alter table public.stallion_index_targets enable row level security;
alter table public.stallion_index_names enable row level security;
revoke all on public.stallion_roster_sources, public.stallion_roster_runs, public.stallion_index_targets, public.stallion_index_names from public, anon, authenticated;
grant select, insert, update, delete on public.stallion_roster_sources, public.stallion_roster_runs, public.stallion_index_targets, public.stallion_index_names to service_role;

notify pgrst, 'reload schema';
commit;
