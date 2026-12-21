-- Daily completed race charts for Stayblz Data Results. NOT applied by deploy. Apply by hand.
-- Read only when FEATURE_RESULTS_ARCHIVE is exactly on. Safe to re-run.
-- Equibase is not a source.

begin;

create table if not exists public.results_archive_races (
  race_date date not null,
  track_slug text not null check (track_slug ~ '^[a-z0-9-]{2,80}$'),
  track_code text,
  track_name text not null,
  country text not null check (country in ('us', 'ca')),
  code text not null check (code in ('gallops', 'harness', 'greyhounds')),
  breed text,
  race_number integer not null check (race_number >= 1 and race_number <= 20),
  distance text,
  surface text,
  track_condition text,
  race_class text,
  purse text,
  off_time text,
  fractional_splits jsonb not null default '[]'::jsonb check (jsonb_typeof(fractional_splits) = 'array'),
  final_time text,
  starters integer check (starters is null or (starters >= 0 and starters <= 40)),
  finishing_order jsonb not null default '[]'::jsonb check (jsonb_typeof(finishing_order) = 'array'),
  wps_payouts jsonb not null default '[]'::jsonb check (jsonb_typeof(wps_payouts) = 'array'),
  exotic_payouts jsonb not null default '[]'::jsonb check (jsonb_typeof(exotic_payouts) = 'array'),
  scratches jsonb not null default '[]'::jsonb check (jsonb_typeof(scratches) = 'array'),
  trip_note text,
  chart_url text,
  source text not null,
  search_text text not null default '',
  finalized boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (race_date, track_slug, code, race_number)
);

create table if not exists public.results_archive_days (
  race_date date primary key,
  track_count integer not null default 0 check (track_count >= 0),
  race_count integer not null default 0 check (race_count >= 0),
  finalized boolean not null default false,
  source text,
  fetched_at timestamptz not null default now()
);

create index if not exists results_archive_races_date_idx
  on public.results_archive_races (race_date desc);
create index if not exists results_archive_races_track_idx
  on public.results_archive_races (track_slug);
create index if not exists results_archive_races_search_idx
  on public.results_archive_races using gin (to_tsvector('simple', coalesce(search_text, '')));

do $$
begin
  create extension if not exists pg_trgm;
exception when others then
  null;
end $$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_trgm') then
    execute 'create index if not exists results_archive_races_search_trgm on public.results_archive_races using gin (search_text gin_trgm_ops)';
  end if;
end $$;

alter table public.results_archive_races enable row level security;
alter table public.results_archive_days enable row level security;

revoke all on public.results_archive_races from public, anon, authenticated;
revoke all on public.results_archive_days from public, anon, authenticated;
grant select, insert, update, delete on public.results_archive_races to service_role;
grant select, insert, update, delete on public.results_archive_days to service_role;

notify pgrst, 'reload schema';

commit;
