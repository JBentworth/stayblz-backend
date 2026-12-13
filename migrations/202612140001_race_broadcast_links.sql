-- Links a race to the moment it starts inside a Stayblz TV broadcast.
-- Does not depend on unmerged TV-alerts work.
-- TODO: when public.tv_alerts exists (PR #60, not on main), widen its alert_type check to include race_start.
-- Not applied until Jason approves it.
begin;

alter table public.racing_tracks
  add column if not exists time_zone text not null default ''
  check (time_zone = '' or time_zone ~ '^[A-Za-z]+/[A-Za-z0-9_+\-]+$');

update public.racing_tracks
set time_zone = 'America/Los_Angeles'
where time_zone = ''
  and (lower(name) like '%los alamitos%' or code in ('LA', 'LOS', 'LRC'));

alter table public.racing_races
  add column if not exists source text not null default ''
  check (source = '' or source ~ '^[a-z0-9_-]{2,30}$');

alter table public.racing_runners
  add column if not exists source text not null default ''
  check (source = '' or source ~ '^[a-z0-9_-]{2,30}$');

alter table public.racing_runners
  add column if not exists suggestion_status text not null default ''
  check (suggestion_status in ('', 'suggested'));

alter table public.racing_runners
  add column if not exists suggested_owner_horse_id uuid references public.owner_horses(id) on delete set null;

-- No foreign key: the workout-horse stub table is not on main until that migration is applied.
alter table public.racing_runners
  add column if not exists suggested_stub_id uuid;

create table if not exists public.race_video_segments (
  id uuid primary key default gen_random_uuid(),
  race_id uuid not null references public.racing_races(id) on delete cascade,
  youtube_video_id text not null check (youtube_video_id ~ '^[A-Za-z0-9_-]{11}$'),
  start_sec integer check (start_sec is null or start_sec >= 0),
  end_sec integer check (end_sec is null or end_sec >= 0),
  method text not null check (method in ('title', 'chapter', 'post_offset', 'staff_mark')),
  confidence text not null check (confidence in ('high', 'medium', 'low')),
  status text not null default 'auto' check (status in ('auto', 'confirmed', 'hidden')),
  marked_by uuid references public.accounts(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (race_id, youtube_video_id),
  check (end_sec is null or start_sec is null or end_sec >= start_sec)
);
create index if not exists race_video_segments_video on public.race_video_segments (youtube_video_id);

alter table public.race_video_segments enable row level security;
revoke all on public.race_video_segments from public, anon, authenticated;
grant select, insert, update, delete on public.race_video_segments to service_role;

notify pgrst, 'reload schema';
commit;
