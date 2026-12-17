-- Weekly official stakes sync. Additive. Not applied by this file.
-- The API is the only writer, and only an admin (or the weekly job token) may call it.
begin;

create table if not exists public.stakes_sources (
  id uuid primary key default gen_random_uuid(),
  track_slug text not null check (track_slug ~ '^[a-z0-9-]{2,80}$'),
  url text not null check (char_length(url) <= 500 and url ~ '^https://'),
  source_type text not null check (source_type in ('pdf', 'page')),
  title text not null check (char_length(btrim(title)) between 1 and 160),
  active boolean not null default true,
  last_checked_at timestamptz,
  last_hash text check (last_hash is null or char_length(last_hash) = 64),
  last_status text check (last_status is null or last_status in ('ok', 'unchanged', 'robots', 'blocked', 'too_large', 'error')),
  last_error text check (last_error is null or char_length(last_error) <= 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.stakes_source_snapshots (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references public.stakes_sources(id) on delete cascade,
  fetched_at timestamptz not null default now(),
  hash text not null check (char_length(hash) = 64),
  text text not null default '' check (char_length(text) <= 200000),
  storage_path text check (storage_path is null or char_length(storage_path) <= 200)
);

create table if not exists public.stakes_change_proposals (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references public.stakes_sources(id) on delete cascade,
  track_slug text not null check (track_slug ~ '^[a-z0-9-]{2,80}$'),
  stakes_key text not null check (stakes_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(stakes_key) <= 80),
  kind text not null check (kind in ('new', 'changed', 'removed')),
  before jsonb not null default '{}',
  after jsonb not null default '{}',
  evidence_excerpt text not null default '' check (char_length(evidence_excerpt) <= 1200),
  evidence_page int check (evidence_page is null or evidence_page between 1 and 500),
  low_confidence boolean not null default false,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by text check (reviewed_by is null or char_length(reviewed_by) <= 80),
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists stakes_change_proposals_pending_idx
  on public.stakes_change_proposals (track_slug, status);

alter table public.stakes_sources enable row level security;
alter table public.stakes_source_snapshots enable row level security;
alter table public.stakes_change_proposals enable row level security;
revoke all on public.stakes_sources, public.stakes_source_snapshots, public.stakes_change_proposals from public, anon, authenticated;
grant select, insert, update, delete on public.stakes_sources, public.stakes_source_snapshots, public.stakes_change_proposals to service_role;

notify pgrst, 'reload schema';
commit;
