-- Official track YouTube uploads kept for the replay library, including videos
-- that are not yet matched to a race or horse. Video ids and metadata only.
-- Additive. Deploy does not apply this file.

begin;

create table if not exists public.race_video_library (
  video_id text primary key check (video_id ~ '^[A-Za-z0-9_-]{11}$'),
  channel_id text not null check (channel_id ~ '^UC[A-Za-z0-9_-]{22}$'),
  track text not null check (char_length(track) between 1 and 120),
  track_key text not null check (char_length(track_key) between 1 and 80),
  race_date date,
  title text not null check (char_length(title) between 1 and 200),
  kind text not null check (kind in ('per_race', 'full_day', 'other')),
  race_number smallint check (race_number is null or race_number between 1 and 20),
  duration_sec integer check (duration_sec is null or duration_sec > 0),
  embeddable boolean,
  published_at timestamptz,
  watch_url text not null,
  embed_url text not null,
  updated_at timestamptz not null default now()
);

create index if not exists race_video_library_track_date
  on public.race_video_library (track_key, race_date desc, published_at desc);

alter table public.race_video_library enable row level security;
revoke all on public.race_video_library from public, anon, authenticated;
grant select, insert, update, delete on public.race_video_library to service_role;

notify pgrst, 'reload schema';

commit;
