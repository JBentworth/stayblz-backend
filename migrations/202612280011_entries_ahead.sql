-- Thoroughbred cards FormFav did not list. NOT applied by deploy. Apply by hand.
-- Read only when FEATURE_ENTRIES_AHEAD is exactly on. Safe to re-run.
-- Equibase is not a source. Harness and greyhound rows are allowed by the check
-- and stay empty until a source actually returns them.

begin;

create table if not exists public.entries_ahead_cards (
  race_date date not null,
  code text not null check (code in ('gallops', 'harness', 'greyhounds')),
  track_slug text not null check (track_slug ~ '^[a-z0-9-]{2,80}$'),
  country text not null check (country in ('us', 'ca')),
  track_name text not null,
  races jsonb not null check (jsonb_typeof(races) = 'array'),
  fetched_at timestamptz not null default now(),
  primary key (race_date, code, track_slug)
);

create table if not exists public.entries_ahead_scans (
  race_date date primary key,
  na_count integer not null check (na_count >= 0),
  ok boolean not null,
  fetched_at timestamptz not null default now()
);

alter table public.entries_ahead_cards enable row level security;
alter table public.entries_ahead_scans enable row level security;

revoke all on public.entries_ahead_cards from public, anon, authenticated;
revoke all on public.entries_ahead_scans from public, anon, authenticated;
grant select, insert, update, delete on public.entries_ahead_cards to service_role;
grant select, insert, update, delete on public.entries_ahead_scans to service_role;

notify pgrst, 'reload schema';

commit;
