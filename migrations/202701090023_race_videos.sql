-- Official race-replay references for horse profiles and past-race search.
-- Stores YouTube video ids and optional start/end seconds only. No video bytes.
-- Additive. Deploy does not apply this file. Until it is applied, the index
-- job skips writes and the past-race APIs still return results with video null.

begin;

create table if not exists public.race_videos (
  id uuid primary key default gen_random_uuid(),
  track text not null check (char_length(track) between 1 and 120),
  track_key text not null check (char_length(track_key) between 1 and 80),
  race_date date not null,
  race_number smallint not null check (race_number between 1 and 20),
  code text check (code is null or code in ('gallops', 'harness')),
  channel_id text not null check (channel_id ~ '^UC[A-Za-z0-9_-]{22}$'),
  video_id text not null check (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  start_sec integer check (start_sec is null or start_sec >= 0),
  end_sec integer check (end_sec is null or end_sec > 0),
  parade_start_sec integer check (parade_start_sec is null or parade_start_sec >= 0),
  parade_end_sec integer check (parade_end_sec is null or parade_end_sec > 0),
  segments jsonb not null default '[]'::jsonb,
  source_type text not null check (source_type in ('per_race_replay', 'broadcast_timestamp')),
  confidence numeric(4, 3) not null check (confidence >= 0 and confidence <= 1),
  match_reason text not null check (char_length(match_reason) between 1 and 240),
  title text check (title is null or char_length(title) <= 200),
  published_at timestamptz,
  duration_sec integer check (duration_sec is null or duration_sec > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (track_key, race_date, race_number),
  check (
    (source_type = 'per_race_replay' and start_sec is null and end_sec is null)
    or (source_type = 'broadcast_timestamp' and start_sec is not null and end_sec is not null and end_sec > start_sec)
  ),
  check (
    (parade_start_sec is null and parade_end_sec is null)
    or (parade_start_sec is not null and parade_end_sec is not null and parade_end_sec > parade_start_sec)
  )
);

create index if not exists race_videos_date_track
  on public.race_videos (race_date desc, track_key, race_number);

create index if not exists race_videos_video
  on public.race_videos (video_id);

create table if not exists public.race_video_runners (
  race_video_id uuid not null references public.race_videos(id) on delete cascade,
  horse_key text not null check (char_length(horse_key) between 3 and 120),
  horse_name text not null check (char_length(horse_name) between 1 and 100),
  code text not null check (code in ('gallops', 'harness')),
  finish_position smallint,
  primary key (race_video_id, horse_key)
);

create index if not exists race_video_runners_horse
  on public.race_video_runners (horse_key);

create table if not exists public.race_video_index_state (
  id text primary key default 'default' check (id = 'default'),
  last_run_at timestamptz,
  last_error text,
  last_quota_units integer not null default 0,
  backfill_done boolean not null default false,
  videos_seen integer not null default 0,
  matches_stored integer not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.race_videos enable row level security;
alter table public.race_video_runners enable row level security;
alter table public.race_video_index_state enable row level security;
revoke all on public.race_videos from public, anon, authenticated;
revoke all on public.race_video_runners from public, anon, authenticated;
revoke all on public.race_video_index_state from public, anon, authenticated;
grant select, insert, update, delete on public.race_videos to service_role;
grant select, insert, update, delete on public.race_video_runners to service_role;
grant select, insert, update, delete on public.race_video_index_state to service_role;

notify pgrst, 'reload schema';

commit;
