-- Nominations hub refresh. Additive. Not applied to production by this file.
-- The API writes these rows. Browsers cannot.
begin;

create table if not exists public.nomination_hub_refresh_runs (
  id uuid primary key default gen_random_uuid(),
  slot text not null unique check (char_length(slot) between 1 and 40),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'running' check (status in ('running', 'ok', 'failed')),
  note text not null default '' check (char_length(note) <= 500)
);

create table if not exists public.nomination_hub_refresh_tracks (
  track_id text primary key check (char_length(track_id) between 1 and 80),
  status text not null check (status in ('ok', 'failed')),
  detail text not null default '' check (char_length(detail) <= 500),
  checked_at timestamptz not null default now()
);

create table if not exists public.nomination_hub_fields (
  track_id text not null check (char_length(track_id) between 1 and 80),
  field text not null check (char_length(field) between 1 and 80),
  value text not null default '' check (char_length(value) <= 2000),
  hidden boolean not null default false,
  misses int not null default 0 check (misses >= 0),
  checked_at timestamptz not null default now(),
  primary key (track_id, field)
);

create table if not exists public.nomination_hub_refresh_changes (
  id uuid primary key default gen_random_uuid(),
  track_id text not null check (char_length(track_id) between 1 and 80),
  field text not null check (char_length(field) between 1 and 80),
  old_value text,
  new_value text,
  changed_at timestamptz not null default now()
);

create index if not exists nomination_hub_refresh_changes_time_idx
  on public.nomination_hub_refresh_changes (changed_at desc);

do $$
declare t text;
begin
  foreach t in array array[
    'nomination_hub_refresh_runs',
    'nomination_hub_refresh_tracks',
    'nomination_hub_fields',
    'nomination_hub_refresh_changes'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

notify pgrst, 'reload schema';
commit;
