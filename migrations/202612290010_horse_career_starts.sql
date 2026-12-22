-- Cached full-career race starts for public horse history.
-- NOT applied by deploy. Safe to re-run.
-- Sporting Life profile pages publish the career list. FormFav rows stay the
-- source for purse, claiming price, and Stayblz TV matching. Nothing here is invented:
-- a field the source did not publish stays null.

begin;

create table if not exists public.horse_career_starts (
  id bigint generated always as identity primary key,
  horse_key text not null check (char_length(horse_key) between 3 and 160),
  horse_name text not null check (char_length(btrim(horse_name)) between 1 and 120),
  source text not null check (char_length(source) between 1 and 40),
  source_horse_id text check (source_horse_id is null or char_length(source_horse_id) between 1 and 40),
  race_date date not null,
  track_name text check (track_name is null or char_length(track_name) <= 120),
  track_norm text not null check (char_length(track_norm) between 1 and 120),
  race_number integer not null check (race_number >= 1 and race_number <= 30),
  race_type text check (race_type is null or char_length(race_type) <= 120),
  breed text check (breed is null or char_length(breed) <= 40),
  distance text check (distance is null or char_length(distance) <= 40),
  surface text check (surface is null or char_length(surface) <= 40),
  condition text check (condition is null or char_length(condition) <= 40),
  finish_position integer check (finish_position is null or (finish_position >= 1 and finish_position <= 40)),
  field_size integer check (field_size is null or (field_size >= 1 and field_size <= 40)),
  jockey text check (jockey is null or char_length(jockey) <= 120),
  trainer text check (trainer is null or char_length(trainer) <= 120),
  odds text check (odds is null or char_length(odds) <= 20),
  weight text check (weight is null or char_length(weight) <= 20),
  post_position integer check (post_position is null or (post_position >= 1 and post_position <= 40)),
  rating integer check (rating is null or (rating >= 0 and rating <= 200)),
  winner_time text check (winner_time is null or char_length(winner_time) <= 40),
  final_time text check (final_time is null or char_length(final_time) <= 40),
  beaten_lengths text check (beaten_lengths is null or char_length(beaten_lengths) <= 40),
  chart_url text check (chart_url is null or char_length(chart_url) <= 400),
  source_url text check (source_url is null or char_length(source_url) <= 400),
  fetched_at timestamptz not null default now(),
  unique (horse_key, race_date, track_norm, race_number)
);

create index if not exists horse_career_starts_horse_date
  on public.horse_career_starts (horse_key, race_date desc);

create index if not exists horse_career_starts_source_url
  on public.horse_career_starts (source_url)
  where source_url is not null;

create table if not exists public.horse_career_sync_state (
  horse_key text primary key check (char_length(horse_key) between 3 and 160),
  source text not null check (char_length(source) between 1 and 40),
  source_horse_id text check (source_horse_id is null or char_length(source_horse_id) between 1 and 40),
  source_profile_url text check (source_profile_url is null or char_length(source_profile_url) <= 400),
  last_synced_at timestamptz,
  status text not null check (status in ('pending', 'ok', 'failed', 'not_found', 'ambiguous')),
  last_error text check (last_error is null or char_length(last_error) <= 300),
  updated_at timestamptz not null default now()
);

alter table public.horse_career_starts enable row level security;
alter table public.horse_career_sync_state enable row level security;

revoke all on public.horse_career_starts from public, anon, authenticated;
revoke all on public.horse_career_sync_state from public, anon, authenticated;
grant select, insert, update, delete on public.horse_career_starts to service_role;
grant select, insert, update, delete on public.horse_career_sync_state to service_role;

notify pgrst, 'reload schema';
commit;
