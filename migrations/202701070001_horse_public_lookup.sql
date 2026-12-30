-- Public horse lookup, career summaries, and cited profile facts.
-- Additive. Not applied by deploy. Pair: 202701070001_horse_public_lookup.down.sql
-- Owner-entered rows win over public_web. Unknown stays null. Equibase is never fetched.
begin;

create table if not exists public.horse_career_summaries (
  owner_horse_id uuid primary key references public.owner_horses(id) on delete cascade,
  starts integer check (starts is null or starts between 0 and 500),
  wins integer check (wins is null or wins between 0 and 500),
  seconds integer check (seconds is null or seconds between 0 and 500),
  thirds integer check (thirds is null or thirds between 0 and 500),
  earnings_cents bigint check (earnings_cents is null or earnings_cents between 0 and 100000000000),
  peak_figure integer check (peak_figure is null or peak_figure between 0 and 200),
  peak_figure_source text check (peak_figure_source is null or char_length(peak_figure_source) <= 80),
  first_race_year integer check (first_race_year is null or first_race_year between 1980 and 2100),
  last_race_year integer check (last_race_year is null or last_race_year between 1980 and 2100),
  source_kind text not null check (source_kind in ('owner', 'public_web', 'catalog', 'licensed')),
  source_label text not null default '' check (char_length(source_label) <= 80),
  citations jsonb not null default '[]'::jsonb check (jsonb_typeof(citations) = 'array' and octet_length(citations::text) <= 20000),
  season_mismatch boolean not null default false,
  fetched_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.horse_career_seasons (
  id uuid primary key default gen_random_uuid(),
  owner_horse_id uuid not null references public.owner_horses(id) on delete cascade,
  year integer not null check (year between 1980 and 2100),
  age integer check (age is null or age between 1 and 30),
  starts integer check (starts is null or starts between 0 and 100),
  wins integer check (wins is null or wins between 0 and 100),
  seconds integer check (seconds is null or seconds between 0 and 100),
  thirds integer check (thirds is null or thirds between 0 and 100),
  earnings_cents bigint check (earnings_cents is null or earnings_cents between 0 and 100000000000),
  peak_figure integer check (peak_figure is null or peak_figure between 0 and 200),
  source_kind text not null check (source_kind in ('owner', 'public_web', 'catalog', 'licensed')),
  citations jsonb not null default '[]'::jsonb check (jsonb_typeof(citations) = 'array' and octet_length(citations::text) <= 20000),
  fetched_at timestamptz not null default now(),
  unique (owner_horse_id, year, source_kind)
);
create index if not exists horse_career_seasons_horse on public.horse_career_seasons (owner_horse_id, year);

create table if not exists public.horse_career_highlights (
  id uuid primary key default gen_random_uuid(),
  owner_horse_id uuid not null references public.owner_horses(id) on delete cascade,
  kind text not null check (kind in ('highlight', 'stakes')),
  race text check (race is null or char_length(race) <= 120),
  grade text check (grade is null or char_length(grade) <= 40),
  track text check (track is null or char_length(track) <= 80),
  race_date date,
  finish integer check (finish is null or finish between 1 and 30),
  text text not null check (char_length(btrim(text)) between 1 and 400),
  source_kind text not null check (source_kind in ('owner', 'public_web', 'catalog', 'licensed')),
  citations jsonb not null default '[]'::jsonb check (jsonb_typeof(citations) = 'array' and octet_length(citations::text) <= 20000),
  fetched_at timestamptz not null default now()
);
create index if not exists horse_career_highlights_horse on public.horse_career_highlights (owner_horse_id, kind);

create table if not exists public.horse_public_profiles (
  owner_horse_id uuid primary key references public.owner_horses(id) on delete cascade,
  identity jsonb not null default '{}'::jsonb check (jsonb_typeof(identity) = 'object' and octet_length(identity::text) <= 20000),
  pedigree jsonb not null default '{}'::jsonb check (jsonb_typeof(pedigree) = 'object' and octet_length(pedigree::text) <= 40000),
  sire_details jsonb not null default '{}'::jsonb check (jsonb_typeof(sire_details) = 'object' and octet_length(sire_details::text) <= 20000),
  produce jsonb not null default '[]'::jsonb check (jsonb_typeof(produce) = 'array' and octet_length(produce::text) <= 40000),
  covering jsonb not null default '{}'::jsonb check (jsonb_typeof(covering) = 'object' and octet_length(covering::text) <= 8000),
  trainers jsonb not null default '[]'::jsonb check (jsonb_typeof(trainers) = 'array' and octet_length(trainers::text) <= 8000),
  racing_owners jsonb not null default '[]'::jsonb check (jsonb_typeof(racing_owners) = 'array' and octet_length(racing_owners::text) <= 8000),
  about jsonb not null default '{}'::jsonb check (jsonb_typeof(about) = 'object' and octet_length(about::text) <= 8000),
  photos jsonb not null default '[]'::jsonb check (jsonb_typeof(photos) = 'array' and octet_length(photos::text) <= 8000),
  sales jsonb not null default '[]'::jsonb check (jsonb_typeof(sales) = 'array' and octet_length(sales::text) <= 20000),
  catalog jsonb not null default '{}'::jsonb check (jsonb_typeof(catalog) = 'object' and octet_length(catalog::text) <= 8000),
  source_kind text not null check (source_kind in ('owner', 'public_web', 'catalog', 'licensed')),
  citations jsonb not null default '[]'::jsonb check (jsonb_typeof(citations) = 'array' and octet_length(citations::text) <= 20000),
  fetched_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.horse_public_lookup_cache (
  cache_key text primary key check (char_length(cache_key) between 2 and 240),
  owner_horse_id uuid references public.owner_horses(id) on delete cascade,
  status text not null check (status in ('found', 'partial', 'not_found')),
  payload jsonb not null check (jsonb_typeof(payload) = 'object' and octet_length(payload::text) <= 200000),
  expires_at timestamptz not null,
  fetched_at timestamptz not null default now()
);
create index if not exists horse_public_lookup_cache_horse on public.horse_public_lookup_cache (owner_horse_id);

create table if not exists public.horse_public_lookup_jobs (
  owner_horse_id uuid primary key references public.owner_horses(id) on delete cascade,
  status text not null check (status in ('pending', 'running', 'found', 'partial', 'not_found', 'error')),
  reason text check (reason is null or char_length(reason) <= 240),
  attempts integer not null default 0 check (attempts between 0 and 20),
  next_retry_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.horse_public_lookup_runs (
  id uuid primary key default gen_random_uuid(),
  owner_horse_id uuid references public.owner_horses(id) on delete set null,
  user_id uuid references public.accounts(id) on delete set null,
  trigger text not null check (trigger in ('fill', 'create', 'page_view', 'backfill', 'manual')),
  status text not null check (status in ('found', 'partial', 'not_found', 'error', 'pending', 'skipped')),
  reason text check (reason is null or char_length(reason) <= 240),
  provider text check (provider is null or provider in ('gemini', 'xai', 'cache', 'none')),
  billed boolean not null default false,
  duration_ms integer check (duration_ms is null or duration_ms between 0 and 600000),
  created_at timestamptz not null default now()
);
create index if not exists horse_public_lookup_runs_created on public.horse_public_lookup_runs (created_at desc);
create index if not exists horse_public_lookup_runs_horse on public.horse_public_lookup_runs (owner_horse_id, created_at desc);

alter table public.horse_career_summaries enable row level security;
alter table public.horse_career_seasons enable row level security;
alter table public.horse_career_highlights enable row level security;
alter table public.horse_public_profiles enable row level security;
alter table public.horse_public_lookup_cache enable row level security;
alter table public.horse_public_lookup_jobs enable row level security;
alter table public.horse_public_lookup_runs enable row level security;

revoke all on public.horse_career_summaries from public, anon, authenticated;
revoke all on public.horse_career_seasons from public, anon, authenticated;
revoke all on public.horse_career_highlights from public, anon, authenticated;
revoke all on public.horse_public_profiles from public, anon, authenticated;
revoke all on public.horse_public_lookup_cache from public, anon, authenticated;
revoke all on public.horse_public_lookup_jobs from public, anon, authenticated;
revoke all on public.horse_public_lookup_runs from public, anon, authenticated;

grant select, insert, update, delete on public.horse_career_summaries to service_role;
grant select, insert, update, delete on public.horse_career_seasons to service_role;
grant select, insert, update, delete on public.horse_career_highlights to service_role;
grant select, insert, update, delete on public.horse_public_profiles to service_role;
grant select, insert, update, delete on public.horse_public_lookup_cache to service_role;
grant select, insert, update, delete on public.horse_public_lookup_jobs to service_role;
grant select, insert, update, delete on public.horse_public_lookup_runs to service_role;

notify pgrst, 'reload schema';
commit;
