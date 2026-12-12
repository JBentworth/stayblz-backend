-- Stayblz TV workout and racing clips. Apply after 202612120007_stallion_breeding_reports.sql.
-- Not applied until Jason approves it.
begin;

create table if not exists public.workout_sources (
  key text primary key check (key in ('losalamitos', 'youtube')),
  enabled boolean not null default true,
  credit text not null
);
insert into public.workout_sources (key, credit) values
  ('losalamitos', 'Video: Los Alamitos Race Course'),
  ('youtube', 'Video: the channel named on the clip')
on conflict (key) do nothing;

create table if not exists public.workout_ingest_state (
  source text primary key references public.workout_sources(key),
  backfill_done boolean not null default false,
  last_run_at timestamptz
);

create table if not exists public.youtube_channels (
  channel_id text primary key check (channel_id ~ '^UC'),
  name text not null check (char_length(name) between 1 and 80),
  category text not null check (category in ('workouts', 'races', 'sales', 'shows', 'handicapping')),
  uploads_playlist_id text not null,
  enabled boolean not null default true,
  embed_ok boolean not null default false
);

create table if not exists public.workout_clips (
  id uuid primary key default gen_random_uuid(),
  source text not null references public.workout_sources(key),
  external_id text not null check (char_length(external_id) between 1 and 80),
  title text not null default '',
  track text not null default '',
  breed text not null default '',
  category text not null check (category in ('workouts', 'races', 'sales', 'shows', 'handicapping')),
  work_date date,
  set_number int,
  time_text text not null default '',
  trainer text not null default '',
  owner_name text not null default '',
  source_url text not null default '',
  page_url text not null default '',
  credit text not null,
  storage_path text,
  poster_path text,
  bytes bigint,
  youtube_id text,
  channel_id text references public.youtube_channels(channel_id) on delete set null,
  published_at timestamptz,
  checked_at timestamptz,
  hidden boolean not null default false,
  created_at timestamptz not null default now(),
  unique (source, external_id)
);
create index if not exists workout_clips_date_idx on public.workout_clips (work_date desc, created_at desc);

create table if not exists public.workout_clip_horses (
  id uuid primary key default gen_random_uuid(),
  clip_id uuid not null references public.workout_clips(id) on delete cascade,
  horse_name text not null,
  gate text not null default '' check (gate in ('', 'inside', 'outside')),
  sire text not null default '',
  dam text not null default '',
  owner_horse_id uuid references public.owner_horses(id) on delete set null,
  racing_horse_id uuid references public.racing_horses(id) on delete set null,
  match_status text not null check (match_status in ('suggested', 'confirmed', 'unmatched')),
  confidence numeric not null default 0 check (confidence >= 0 and confidence <= 1),
  second_key text not null default '',
  unique (clip_id, horse_name, gate)
);

-- Channels whose embedding was checked (oEmbed HTTP 200) on 2026-12-12.
insert into public.youtube_channels (channel_id, name, category, uploads_playlist_id, embed_ok) values
  ('UCwfDNxjL1VPZ8iFyAVUQqZA', 'Santa Anita Park', 'workouts', 'UUwfDNxjL1VPZ8iFyAVUQqZA', true),
  ('UCl3m4QcA2-gkGDl3KC9WqFQ', 'AQHA Triple Crown Report', 'shows', 'UUl3m4QcA2-gkGDl3KC9WqFQ', true),
  ('UCYwI2K0zZuY9MjWZvN7e07g', 'Ocala Breeders'' Sales', 'sales', 'UUYwI2K0zZuY9MjWZvN7e07g', true),
  ('UC6wTFTarWdPSV0Gizg7JZhw', 'RaceView Network', 'races', 'UU6wTFTarWdPSV0Gizg7JZhw', true),
  ('UCxRmRUB3kX-X-_9YsNFhq3g', 'NYRA', 'races', 'UUxRmRUB3kX-X-_9YsNFhq3g', true),
  ('UCjtpY_CgDJ2GNdRzlXdmiGA', 'Kentucky Derby', 'shows', 'UUjtpY_CgDJ2GNdRzlXdmiGA', true),
  ('UC3bM6RsgOCI6IKlkzOglUPA', 'Fasig-Tipton', 'sales', 'UU3bM6RsgOCI6IKlkzOglUPA', true),
  ('UC5OHLkjF6EHBqEwgwG7ip2Q', 'Keeneland', 'races', 'UU5OHLkjF6EHBqEwgwG7ip2Q', true)
on conflict (channel_id) do nothing;

alter table public.workout_sources enable row level security;
alter table public.workout_ingest_state enable row level security;
alter table public.youtube_channels enable row level security;
alter table public.workout_clips enable row level security;
alter table public.workout_clip_horses enable row level security;
revoke all on public.workout_sources, public.workout_ingest_state, public.youtube_channels, public.workout_clips, public.workout_clip_horses from public, anon, authenticated;
grant select, insert, update, delete on public.workout_sources, public.workout_ingest_state, public.youtube_channels, public.workout_clips, public.workout_clip_horses to service_role;

notify pgrst, 'reload schema';
commit;
